import { setTimeout as sleep } from "node:timers/promises";
import {
  importProviderSession,
  ReplayFlushedHistory,
  type ImportProviderSessionInput,
} from "../agent/import-sessions.js";
import { providerSessionHandles } from "../agent/agent-storage.js";
import { type Candidate, type Context, owned, correlate } from "./discovery.js";
import { processes, sameIdentity, gracefulExit } from "./processes.js";
import { snapshot, backup, verifyHistory, onlyResumeContext } from "./history.js";

type Dependencies = Context &
  Pick<ImportProviderSessionInput, "workspaceProvisioning" | "logger"> & {
    home: string;
    signal: AbortSignal;
  };

async function checkProcess(candidate: Candidate, ctx: Dependencies) {
  ctx.signal.throwIfAborted();
  if (await owned(ctx, candidate.session)) throw new Error("Session already in Hexu.");
  const rows = await processes();
  const row = rows.find((p) => sameIdentity(candidate.row, p));
  if (candidate.file && row) {
    const otherLog = row.files?.some(
      (path) =>
        path.endsWith(".jsonl") && path !== candidate.file && !candidate.row.files?.includes(path),
    );
    const lostLog =
      candidate.row.files?.includes(candidate.file) && !row.files?.includes(candidate.file);
    if (
      otherLog ||
      lostLog ||
      rows.some((p) => p.pid !== row.pid && p.files?.includes(candidate.file!))
    ) {
      throw new Error("The open session changed. Re-scan before importing.");
    }
  }
  if (!row)
    throw new Error("PID " + candidate.row.pid + " changed or is no longer external. Re-scan.");
  return row;
}

// A directory match can go stale even when the PID and command stay unchanged.
async function verifyInferredSession(candidate: Candidate, ctx: Dependencies) {
  if (!candidate.inferred) return;
  const { provider, cwd, providerHandleId } = candidate.session;
  const { sessions, providerErrors } = await ctx.agentManager.listImportableSessions({
    providerFilter: new Set([provider]),
    cwd,
    limit: 500,
    scanLimit: 500,
  });
  const match = correlate(candidate.row, sessions);
  if (
    providerErrors.length ||
    !match ||
    match.ambiguous ||
    match.session.providerHandleId !== providerHandleId
  )
    throw new Error("The working directory no longer identifies one session. Re-scan.");
}

async function waitForIdle(file: string, candidate: Candidate, ctx: Dependencies) {
  const until = Date.now() + 8000;
  do {
    const row = await checkProcess(candidate, ctx);
    const history = await snapshot(file);
    if (
      !history.active &&
      !history.partial &&
      !row.busy &&
      Date.now() - Number(history.modified / 1000000n) >= 750
    )
      return history;
    await sleep(250, undefined, { signal: ctx.signal });
  } while (Date.now() < until);
  throw new Error(
    "PID " +
      candidate.row.pid +
      " still has an active turn or tool. Wait for it to finish, then re-scan.",
  );
}

export async function handoff(
  candidate: Candidate,
  stopExternal: boolean,
  requestId: string,
  ctx: Dependencies,
) {
  const { session, row, file } = candidate;
  const { provider, providerHandleId, cwd } = session;
  const request = { provider, providerHandleId, cwd, requestId };
  if (Date.now() > candidate.expires) throw new Error("Selection expired. Re-scan.");
  await verifyInferredSession(candidate, ctx);
  if (!stopExternal) {
    await checkProcess(candidate, ctx);
    return importProviderSession({ ...ctx, request });
  }
  if (!file) throw new Error("No verifiable session log. Choose snapshot only.");
  let history = await waitForIdle(file, candidate, ctx);
  if (!history.messages.length) throw new Error("Finish a turn before importing.");
  const saved = await backup(ctx.home, history.data);
  let exited = false;
  let recovery = saved;
  try {
    return await importProviderSession({
      ...ctx,
      request,
      beforePublish: async (agent, entries) => {
        if (
          !agent.session ||
          !agent.workspaceId ||
          !agent.persistence ||
          !providerSessionHandles(agent.persistence).some((p) => p.handle === providerHandleId) ||
          (await ctx.agentManager.describeTimeline(agent.id)).size < history.messages.length
        ) {
          throw new Error(
            "Could not verify the resumed agent and its history. Import rolled back.",
          );
        }
        verifyHistory(history.messages, entries);
        if (!exited) {
          const resumed = await snapshot(file);
          if (onlyResumeContext(provider, history.data, resumed.data)) {
            history = await waitForIdle(file, candidate, ctx);
            if (!history.data.equals(resumed.data))
              throw new Error("The terminal changed during import. Wait and re-scan.");
            recovery = await backup(ctx.home, history.data);
          }
          await verifyInferredSession(candidate, ctx);
          const current = await checkProcess(candidate, ctx);
          const latest = await snapshot(file);
          if (
            current.busy ||
            latest.modified !== history.modified ||
            !latest.data.equals(history.data)
          )
            throw new Error(
              "A new turn started. Import rolled back. Wait for it to finish and re-scan.",
            );
          ctx.signal.throwIfAborted();
          await gracefulExit(current, file, latest.modified);
          exited = true;
        }
        const final = await snapshot(file);
        if (
          !final.data.equals(history.data) &&
          !onlyResumeContext(provider, history.data, final.data)
        ) {
          recovery = await backup(ctx.home, final.data);
          if (!final.data.subarray(0, history.data.length).equals(history.data) || final.active)
            throw new Error("Session changed unexpectedly during exit.");
          history = final;
          throw new ReplayFlushedHistory();
        }
        verifyHistory(final.messages, entries);
      },
    });
  } catch (error) {
    if (!exited) throw error;
    throw new Error(
      "PID " +
        row.pid +
        " closed. Retry from Session Import. Recovery copy: " +
        recovery +
        ". " +
        (error instanceof Error ? error.message : "History verification failed."),
      { cause: error },
    );
  }
}
