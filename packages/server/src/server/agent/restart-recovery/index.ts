import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import pLimit from "p-limit";
import { z } from "zod";
import type { Logger } from "pino";
import {
  InterruptedSessionsBatchSchema,
  InterruptedSessionSummarySchema,
  normalizeResumeOnStartup,
  type AgentsResolveInterruptedFailure,
  type InterruptedSessionsBatch,
  type InterruptedSessionSummary,
  type ResumeOnStartupMode,
  type ResumeOnStartupValue,
} from "@getpaseo/protocol/messages";
import { writePrivateFileAtomic } from "../../private-files.js";
import type { AgentManager, PendingResumeCancellation } from "../agent-manager.js";
import type { AgentMessageDelivery } from "../agent-messages/index.js";
import { AgentTurnBusyError, sendPromptToAgent } from "../agent-prompt.js";
import { isMidTurn, type AgentStorage, type StoredAgentRecord } from "../agent-storage.js";

/** The provider processes an earlier daemon left running. */
export interface InterruptedProcesses {
  agentIds(): string[];
  /** Agents whose process died with work under way, which an idle record does not show. */
  lostAgentIds(): string[];
  /** Reopen the agent on its running process. False when it had to start another one. */
  takeOver(agentId: string): Promise<boolean>;
  discard(agentId: string): Promise<void>;
}

export interface RestartRecoverySettings {
  /** Restart recovery mode ("off" | "prompt" | "auto"), accepting legacy booleans. */
  mode?: ResumeOnStartupValue;
  /** Legacy boolean flag kept for callers/tests predating three-mode recovery. */
  enabled?: boolean;
  /** Prompt used by automatic startup resume. */
  prompt: string;
  /** Optional default prompt used when resolving interrupted sessions via RPC. */
  resolvePrompt?: string;
}

export interface InterruptedSessionContext {
  lastTurnSummary?: string | null;
  hadActiveGoal?: boolean;
}

export interface ResolveInterruptedInput {
  batchId?: string | null;
  restoreIds?: readonly string[];
  dismissIds?: readonly string[];
  dismissAll?: boolean;
  prompt?: string;
}

export interface ResolveInterruptedResult extends InterruptedSessionsBatch {
  restoredIds: string[];
  dismissedIds: string[];
  failed: AgentsResolveInterruptedFailure[];
}

export interface RestartRecoveryController {
  prepareStartup(): Promise<void>;
  captureRunningAgents(): Promise<void>;
  resumePending(): void;
  hasPending(agentId: string): boolean;
  supersedePending(agentId: string): boolean;
  cancelPending(agentId: string): PendingResumeCancellation | null;
  close(): void;
  waitForResume(agentId: string, signal: AbortSignal): Promise<void>;
  listInterrupted(): Promise<InterruptedSessionsBatch>;
  resolveInterrupted(input: ResolveInterruptedInput): Promise<ResolveInterruptedResult>;
}

export const DEFAULT_RESOLVE_INTERRUPTED_PROMPT = "Continue where you left off.";
export const MAX_INTERRUPTED_SESSIONS = 100;
const persistedBatchSchema = InterruptedSessionsBatchSchema.extend({
  sessions: z.array(InterruptedSessionSummarySchema),
});
const MAX_TITLE_CHARS = 160;
const MAX_SUMMARY_CHARS = 240;
const MAX_ERROR_CHARS = 200;

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_SLOT_LEASE_MS = 30_000;
/** The longest delay a Node timer honours. */
const MAX_TIMER_MS = 2_147_483_647;

const DIRECT_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{20,})\b/g,
];

const KEY_VALUE_SECRET_PATTERN =
  /\b(password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)\s*([=:])\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;

function stripControlChars(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? " " : raw[i]!;
  }
  return out;
}

/** Strips control characters, redacts common credentials, and bounds length for safe summaries. */
export function sanitizeInterruptedText(
  raw: string | null | undefined,
  maxChars: number,
): string | null {
  if (typeof raw !== "string") return null;
  let cleaned = stripControlChars(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  for (const pattern of DIRECT_SECRET_PATTERNS) {
    cleaned = cleaned.replace(pattern, "[REDACTED]");
  }
  cleaned = cleaned.replace(KEY_VALUE_SECRET_PATTERN, "$1$2[REDACTED]");
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

function emptyBatch(): InterruptedSessionsBatch {
  return { batchId: null, interruptedAt: null, sessions: [] };
}

function cloneSummary(session: InterruptedSessionSummary): InterruptedSessionSummary {
  return {
    id: session.id,
    agentId: session.agentId,
    title: session.title,
    workspaceId: session.workspaceId,
    provider: session.provider,
    interruptedAt: session.interruptedAt,
    lastTurnSummary: session.lastTurnSummary,
    hadActiveGoal: session.hadActiveGoal,
    status: session.status,
  };
}

function cloneBatch(batch: InterruptedSessionsBatch): InterruptedSessionsBatch {
  return {
    batchId: batch.batchId,
    interruptedAt: batch.interruptedAt,
    sessions: batch.sessions.map(cloneSummary),
  };
}

function visibleBatch(batch: InterruptedSessionsBatch): InterruptedSessionsBatch {
  return cloneBatch({ ...batch, sessions: batch.sessions.slice(0, MAX_INTERRUPTED_SESSIONS) });
}

function resolveMode(settings: RestartRecoverySettings): ResumeOnStartupMode {
  if (settings.mode !== undefined) return normalizeResumeOnStartup(settings.mode, "prompt");
  if (settings.enabled !== undefined) return settings.enabled ? "auto" : "off";
  return "prompt";
}

function detectActiveGoalFromRecord(record: StoredAgentRecord): boolean {
  const goal = record.metadata?.goal;
  if (goal && typeof goal === "object" && !Array.isArray(goal)) {
    const status = (goal as Record<string, unknown>).status;
    if (status === "active") return true;
  }
  const labelGoal = record.labels?.["hexu.goal.status"] ?? record.labels?.["goal.status"];
  return labelGoal === "active";
}

const ACTIVE_FREEZE_STATUSES = new Set(["frozen", "checkpointed", "preparing"]);

/**
 * Detects explicit freeze/checkpoint state recorded on an agent's metadata or labels
 * (for example by the `agent-freeze` plugin) so startup recovery never treats an
 * intentionally frozen worker as crash-interrupted or clobbers its state on reboot.
 */
export function isFrozenAgentRecord(record: StoredAgentRecord): boolean {
  const metaFreeze = record.metadata?.["agent-freeze"] ?? record.metadata?.freeze;
  if (metaFreeze && typeof metaFreeze === "object" && !Array.isArray(metaFreeze)) {
    const entry = metaFreeze as Record<string, unknown>;
    if (typeof entry.status === "string" && ACTIVE_FREEZE_STATUSES.has(entry.status)) {
      return true;
    }
    if (entry.frozen === true || entry.checkpointed === true) {
      return true;
    }
  }
  const labelStatus =
    record.labels?.["agent-freeze.status"] ?? record.labels?.["hexu.freeze.status"];
  if (typeof labelStatus === "string" && ACTIVE_FREEZE_STATUSES.has(labelStatus)) {
    return true;
  }
  return false;
}

function extractFallbackSummary(record: StoredAgentRecord): string | null {
  const metaSummary = record.metadata?.lastTurnSummary;
  if (typeof metaSummary === "string") {
    const sanitized = sanitizeInterruptedText(metaSummary, MAX_SUMMARY_CHARS);
    if (sanitized) return sanitized;
  }
  if (record.lastError) {
    return sanitizeInterruptedText(record.lastError, MAX_SUMMARY_CHARS);
  }
  return null;
}

interface Dependencies {
  storage: AgentStorage;
  processes?: InterruptedProcesses;
  /** Atomic file path for persisting the interrupted batch across restarts. */
  stateFile?: string;
  settings(): RestartRecoverySettings;
  eligible(record: StoredAgentRecord): Promise<boolean>;
  /**
   * Optional async check for external freeze/checkpoint records (such as `agent-freeze`
   * checkpoint manifests on disk). Frozen workers are preserved untouched across reboots.
   */
  isFrozen?: (record: StoredAgentRecord) => Promise<boolean>;
  /** Optional bounded summary lookup (e.g. from SQLite timeline tail). */
  summarizeSession?: (record: StoredAgentRecord) => Promise<InterruptedSessionContext | null>;
  /** Called whenever the persisted interrupted batch changes (push update to connected clients). */
  onInterruptedChanged?: (batch: InterruptedSessionsBatch) => void;
  /** Start the resume turn. Resolves without one if the agent already has a turn. */
  dispatch(agentId: string, prompt: string): Promise<unknown>;
  report(agentId: string, error: unknown): void;
  /** How many resumes start at once. */
  concurrency?: number;
  /** How long one resume may hold the next one back. It carries on after losing its slot. */
  slotLeaseMs?: number;
  /** Clock override for deterministic tests. */
  now?: () => Date;
}

/** A resume an agent is waiting for, from startup until it is sent or abandoned. */
interface PendingResume {
  sent: boolean;
  settled: Promise<void>;
  settle(): void;
}

function createPendingResume(): PendingResume {
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return { sent: false, settled, settle };
}

interface ResumeDispatchDependencies {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  /** Undefined until the daemon accepts agent messages. */
  agentMessages(): AgentMessageDelivery | undefined;
  logger: Logger;
}

/** A resume is a prompt that never replaces a running turn. */
export function createResumeDispatch({
  agentManager,
  agentStorage,
  agentMessages,
  logger,
}: ResumeDispatchDependencies) {
  return async (agentId: string, prompt: string): Promise<void> => {
    const delivery = agentMessages();
    if (!delivery) throw new Error("Daemon is not accepting agent messages");
    try {
      await sendPromptToAgent({
        agentMessages: delivery,
        agentId,
        prompt,
        agentManager,
        agentStorage,
        logger,
        unarchive: false,
        resumesTurn: true,
        idleOnly: true,
      });
    } catch (error) {
      // A turn that started in the meantime has taken the agent over.
      if (!(error instanceof AgentTurnBusyError)) throw error;
    }
  };
}

export function createRestartRecovery(deps: Dependencies): RestartRecoveryController {
  const slotLeaseMs = deps.slotLeaseMs ?? DEFAULT_SLOT_LEASE_MS;
  if (!(slotLeaseMs >= 1 && slotLeaseMs <= MAX_TIMER_MS)) {
    throw new RangeError(`slotLeaseMs must be between 1 and ${MAX_TIMER_MS}`);
  }
  const now = deps.now ?? (() => new Date());
  const slots = pLimit(deps.concurrency ?? DEFAULT_CONCURRENCY);
  const leases = new Set<NodeJS.Timeout>();
  // Candidates are chosen at startup and held here until each resume is sent or abandoned.
  const pending = new Map<string, PendingResume>();
  // Dropped resumes still being cleared, so a second Stop or archive waits for the same write.
  const clearing = new Map<string, Promise<void>>();
  let closed = false;

  // Single-owner interrupted batch state, serialized through `batchChain`.
  let interruptedBatch: InterruptedSessionsBatch = emptyBatch();
  let batchChain: Promise<void> = Promise.resolve();

  const withBatchLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const nextOp = batchChain.then(fn, fn);
    batchChain = nextOp.then(
      () => undefined,
      () => undefined,
    );
    return nextOp;
  };

  async function readPersistedBatch(): Promise<InterruptedSessionsBatch> {
    if (!deps.stateFile) return emptyBatch();
    try {
      const raw = await readFile(deps.stateFile, "utf8");
      const parsed = persistedBatchSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return emptyBatch();
      if (parsed.data.sessions.length === 0) return emptyBatch();
      return {
        batchId: parsed.data.batchId ?? randomUUID(),
        interruptedAt:
          parsed.data.interruptedAt ??
          parsed.data.sessions[0]?.interruptedAt ??
          now().toISOString(),
        sessions: parsed.data.sessions.map((entry) => ({
          id: entry.id || entry.agentId,
          agentId: entry.agentId || entry.id,
          title: sanitizeInterruptedText(entry.title, MAX_TITLE_CHARS),
          workspaceId: entry.workspaceId,
          provider: entry.provider,
          interruptedAt: entry.interruptedAt,
          lastTurnSummary: sanitizeInterruptedText(entry.lastTurnSummary, MAX_SUMMARY_CHARS),
          hadActiveGoal: entry.hadActiveGoal,
          status: entry.status,
        })),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyBatch();
      return emptyBatch();
    }
  }

  async function persistBatch(batch: InterruptedSessionsBatch): Promise<void> {
    interruptedBatch = batch.sessions.length > 0 ? cloneBatch(batch) : emptyBatch();
    if (!deps.stateFile) return;
    if (interruptedBatch.sessions.length === 0) {
      await rm(deps.stateFile, { force: true }).catch(() => {});
      return;
    }
    await writePrivateFileAtomic(deps.stateFile, `${JSON.stringify(interruptedBatch, null, 2)}\n`);
  }

  function notifyBatchChanged(): void {
    if (!deps.onInterruptedChanged) return;
    try {
      deps.onInterruptedChanged(visibleBatch(interruptedBatch));
    } catch (error) {
      deps.report("interrupted-batch", error);
    }
  }

  const isFrozenAgent = async (record: StoredAgentRecord): Promise<boolean> => {
    if (isFrozenAgentRecord(record)) return true;
    if (!deps.isFrozen) return false;
    try {
      return await deps.isFrozen(record);
    } catch (error) {
      deps.report("freeze-checkpoint", error);
      return true;
    }
  };
  const eligible = async (record: StoredAgentRecord) =>
    !record.archivedAt &&
    !record.internal &&
    !record.owner &&
    !(await isFrozenAgent(record)) &&
    (await deps.eligible(record));
  const running = new Set<string>();

  async function buildSummary(
    record: StoredAgentRecord,
    interruptedAt: string,
  ): Promise<InterruptedSessionSummary> {
    let context: InterruptedSessionContext | null = null;
    if (deps.summarizeSession) {
      try {
        context = await deps.summarizeSession(record);
      } catch {
        context = null;
      }
    }
    const lastTurnSummary =
      sanitizeInterruptedText(context?.lastTurnSummary, MAX_SUMMARY_CHARS) ??
      extractFallbackSummary(record);
    return {
      id: record.id,
      agentId: record.id,
      title: sanitizeInterruptedText(record.title, MAX_TITLE_CHARS),
      workspaceId: record.workspaceId ?? null,
      provider: record.provider,
      interruptedAt: record.lastActivityAt ?? record.updatedAt ?? interruptedAt,
      lastTurnSummary,
      hadActiveGoal: context?.hadActiveGoal ?? detectActiveGoalFromRecord(record),
      status: "interrupted",
    };
  }

  async function filterValidSessions(
    sessions: readonly InterruptedSessionSummary[],
    excludeIds?: ReadonlySet<string>,
  ): Promise<InterruptedSessionSummary[]> {
    const valid: InterruptedSessionSummary[] = [];
    for (const entry of sessions) {
      if (excludeIds?.has(entry.agentId)) continue;
      const record = await deps.storage.get(entry.agentId);
      if (!record || !(await eligible(record))) continue;
      valid.push({
        ...entry,
        title: sanitizeInterruptedText(record.title, MAX_TITLE_CHARS) ?? entry.title,
        workspaceId: record.workspaceId ?? entry.workspaceId,
      });
    }
    return valid;
  }

  async function appendInterruptedRecord(record: StoredAgentRecord): Promise<void> {
    await withBatchLock(async () => {
      if (interruptedBatch.sessions.some((entry) => entry.agentId === record.id)) return;
      const timestamp = now().toISOString();
      const summary = await buildSummary(record, timestamp);
      const nextSessions = [summary, ...interruptedBatch.sessions];
      await persistBatch({
        batchId: interruptedBatch.batchId ?? randomUUID(),
        interruptedAt: interruptedBatch.interruptedAt ?? timestamp,
        sessions: nextSessions,
      });
      notifyBatchChanged();
    });
  }

  function pruneInterruptedAgent(agentId: string): void {
    if (!interruptedBatch.sessions.some((entry) => entry.agentId === agentId)) return;
    void withBatchLock(async () => {
      const remaining = interruptedBatch.sessions.filter((entry) => entry.agentId !== agentId);
      if (remaining.length === interruptedBatch.sessions.length) return;
      const next =
        remaining.length > 0
          ? {
              batchId: interruptedBatch.batchId,
              interruptedAt: interruptedBatch.interruptedAt,
              sessions: remaining,
            }
          : emptyBatch();
      await persistBatch(next);
      notifyBatchChanged();
    }).catch((error) => deps.report(agentId, error));
  }

  /** A process that went on without the daemon needs no prompt to continue. */
  async function takeOver(agentId: string): Promise<boolean> {
    if (!deps.processes || !running.delete(agentId)) return false;
    try {
      return await deps.processes.takeOver(agentId);
    } catch (error) {
      deps.report(agentId, error);
      await deps.processes.discard(agentId);
      return false;
    }
  }

  async function selectRunning(processes: InterruptedProcesses) {
    for (const agentId of processes.agentIds()) {
      const record = await deps.storage.get(agentId);
      if (record && (await isFrozenAgent(record))) continue;
      if (record && !record.archivedAt && (await deps.eligible(record))) running.add(agentId);
      else void processes.discard(agentId);
    }
  }

  async function send(agentId: string, resume: PendingResume) {
    // A shutdown or a takeover can arrive during any of these awaits.
    const dropped = () => closed || pending.get(agentId) !== resume;
    if (dropped()) return;
    const initial = await deps.storage.get(agentId);
    if (!initial || (await isFrozenAgent(initial)) || dropped()) return;
    const continued = await takeOver(agentId);
    if (dropped()) return;
    // Cleared only now that the resume has a slot, so a shutdown leaves queued agents marked.
    await deps.storage.clearResumeOnStartup(agentId);
    if (continued) {
      resume.sent = true;
      return;
    }
    const record = await deps.storage.get(agentId);
    const mode = resolveMode(deps.settings());
    if (!record || !(await eligible(record)) || dropped()) return;
    if (mode === "auto") {
      resume.sent = true;
      await deps.dispatch(agentId, deps.settings().prompt);
    } else if (mode === "prompt") {
      resume.sent = true;
      await appendInterruptedRecord(record);
    }
  }

  async function run(agentId: string, resume: PendingResume) {
    try {
      await send(agentId, resume);
    } catch (error) {
      deps.report(agentId, error);
    } finally {
      // A resume that shutdown cut off before it was sent is still pending.
      if (!closed || resume.sent) {
        if (pending.get(agentId) === resume) pending.delete(agentId);
        resume.settle();
      }
    }
  }

  /** Keep a slot until the resume settles or its lease runs out, whichever is first. */
  async function holdSlot(resuming: Promise<void>): Promise<void> {
    let lease!: NodeJS.Timeout;
    const expired = new Promise<void>((resolve) => {
      lease = setTimeout(resolve, slotLeaseMs);
      lease.unref?.();
    });
    leases.add(lease);
    try {
      await Promise.race([resuming, expired]);
    } finally {
      clearTimeout(lease);
      leases.delete(lease);
    }
  }

  /** The resume still waiting for a slot. Shutdown freezes these for the next start. */
  function queued(agentId: string): PendingResume | null {
    const resume = pending.get(agentId);
    return closed || !resume || resume.sent ? null : resume;
  }

  /** Forget a queued resume and store that the record no longer asks for one. */
  function drop(agentId: string) {
    const resume = queued(agentId);
    if (!resume) return null;
    pending.delete(agentId);
    const persisted = deps.storage
      .clearResumeOnStartup(agentId)
      .catch((error) => deps.report(agentId, error))
      .finally(() => clearing.delete(agentId));
    clearing.set(agentId, persisted);
    return { resume, persisted };
  }

  function resolvePromptForRpc(explicitPrompt?: string): string {
    if (explicitPrompt !== undefined && explicitPrompt.trim().length > 0) {
      return explicitPrompt;
    }
    const settings = deps.settings();
    if (settings.resolvePrompt !== undefined && settings.resolvePrompt.trim().length > 0) {
      return settings.resolvePrompt;
    }
    if (settings.prompt.trim().length > 0) {
      return settings.prompt;
    }
    return DEFAULT_RESOLVE_INTERRUPTED_PROMPT;
  }

  function wasCutOff(record: StoredAgentRecord): boolean {
    return (
      record.resumeOnStartup === true ||
      record.lastStatus === "running" ||
      deps.processes?.lostAgentIds().includes(record.id) === true
    );
  }

  async function preparePromptStartup(records: StoredAgentRecord[]) {
    const timestamp = now().toISOString();
    const newlyInterrupted: InterruptedSessionSummary[] = [];
    const seen = new Set<string>();
    for (const record of records) {
      const wasInterrupted =
        wasCutOff(record) && !running.has(record.id) && (await eligible(record));
      if (wasInterrupted && !seen.has(record.id)) {
        seen.add(record.id);
        newlyInterrupted.push(await buildSummary(record, timestamp));
      }
    }
    await withBatchLock(async () => {
      const previous = await readPersistedBatch();
      const retained = await filterValidSessions(previous.sessions, running);
      const merged: InterruptedSessionSummary[] = [...newlyInterrupted];
      for (const entry of retained) {
        if (!seen.has(entry.agentId)) {
          seen.add(entry.agentId);
          merged.push(entry);
        }
      }
      if (merged.length === 0) {
        await persistBatch(emptyBatch());
      } else if (newlyInterrupted.length > 0) {
        await persistBatch({
          batchId: randomUUID(),
          interruptedAt: timestamp,
          sessions: merged,
        });
      } else {
        await persistBatch({
          batchId: previous.batchId ?? randomUUID(),
          interruptedAt: previous.interruptedAt ?? timestamp,
          sessions: merged,
        });
      }
    });
    // Persist the batch first, then clear running/resume markers so repeat restarts stay clean.
    // Explicitly frozen/checkpointed workers are left completely untouched for manual resume.
    for (const record of records) {
      if (await isFrozenAgent(record)) continue;
      const lastStatus = isMidTurn(record.lastStatus) ? "closed" : record.lastStatus;
      if (Boolean(record.resumeOnStartup) !== false || record.lastStatus !== lastStatus) {
        await deps.storage.upsert({ ...record, resumeOnStartup: false, lastStatus });
      }
    }
    for (const agentId of running) {
      if (!pending.has(agentId)) pending.set(agentId, createPendingResume());
    }
  }

  async function prepareAutoOrOffStartup(records: StoredAgentRecord[], autoEnabled: boolean) {
    // "auto" and "off" modes clear any stale prompted batch.
    await withBatchLock(async () => {
      await persistBatch(emptyBatch());
    });
    for (const record of records) {
      if (await isFrozenAgent(record)) continue;
      const resumes = autoEnabled && wasCutOff(record) && (await eligible(record));
      const lastStatus = isMidTurn(record.lastStatus) ? "closed" : record.lastStatus;
      // The daemon does not listen until this loop ends, so skip records that would not change.
      if (Boolean(record.resumeOnStartup) !== resumes || record.lastStatus !== lastStatus) {
        await deps.storage.upsert({ ...record, resumeOnStartup: resumes, lastStatus });
      }
      if (resumes) pending.set(record.id, createPendingResume());
    }
    for (const agentId of running) {
      if (!pending.has(agentId)) pending.set(agentId, createPendingResume());
    }
  }

  return {
    /** Choose candidates before anything else reads or repairs persisted running status. */
    async prepareStartup() {
      if (closed) return;
      // Rebuild cleanly from current storage and detached process state so any
      // post-flush cache reload during warm-standby activation never carries
      // stale pre-flush candidates.
      running.clear();
      for (const [agentId, resume] of pending) {
        if (!resume.sent) {
          pending.delete(agentId);
          resume.settle();
        }
      }
      if (deps.processes) await selectRunning(deps.processes);
      const mode = resolveMode(deps.settings());
      // Startup recovery repairs persisted running status once before agents are restored.
      const records = [
        ...(await deps.storage.listActive()),
        ...(await deps.storage.listArchivedMidTurn()),
      ];
      if (mode === "prompt") {
        await preparePromptStartup(records);
        return;
      }
      await prepareAutoOrOffStartup(records, mode === "auto");
    },
    async captureRunningAgents() {
      await deps.storage.flush();
      const mode = resolveMode(deps.settings());
      const resumeOnStartup = mode === "auto" || mode === "prompt";
      // Shutdown recovery captures running state once before the daemon exits.
      for (const record of await deps.storage.listActive()) {
        const interrupted =
          record.lastStatus === "running" || pending.get(record.id)?.sent === false;
        const changes = Boolean(record.resumeOnStartup) !== resumeOnStartup;
        if (interrupted && changes && (await eligible(record)))
          await deps.storage.upsert({ ...record, resumeOnStartup });
      }
    },
    /** Take over or resume every candidate in the background, a few at a time. */
    resumePending() {
      if (closed) return;
      for (const [agentId, resume] of pending) {
        void slots(() => holdSlot(run(agentId, resume)));
      }
    },
    hasPending: (agentId: string) => queued(agentId) !== null,
    /**
     * A prompt reached the agent. Its own turn now decides what the record asks for.
     * True when that replaced a queued resume.
     */
    supersedePending(agentId: string): boolean {
      pruneInterruptedAgent(agentId);
      const dropped = drop(agentId);
      dropped?.resume.settle();
      return dropped !== null;
    },
    /** The agent was stopped or put away. Its waiters are released once that is stored. */
    cancelPending(agentId: string): PendingResumeCancellation | null {
      pruneInterruptedAgent(agentId);
      const dropped = drop(agentId);
      if (dropped) {
        return { dropped: true, persisted: dropped.persisted.finally(dropped.resume.settle) };
      }
      const persisted = clearing.get(agentId);
      return persisted ? { dropped: false, persisted } : null;
    },
    /** Stop starting resumes. Those not sent stay pending, on disk and for their waiters. */
    close() {
      closed = true;
      slots.clearQueue();
      for (const lease of leases) clearTimeout(lease);
      leases.clear();
    },
    /** Wait until this agent's resume was sent or abandoned. Others return at once. */
    async waitForResume(agentId: string, signal: AbortSignal) {
      const resume = pending.get(agentId);
      if (!resume) return;
      let abort!: () => void;
      const aborted = new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
      try {
        await Promise.race([resume.settled, aborted]);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    },
    async listInterrupted(): Promise<InterruptedSessionsBatch> {
      return withBatchLock(async () => {
        if (interruptedBatch.sessions.length === 0) return emptyBatch();
        const valid = await filterValidSessions(interruptedBatch.sessions);
        if (valid.length !== interruptedBatch.sessions.length) {
          const next =
            valid.length > 0
              ? {
                  batchId: interruptedBatch.batchId,
                  interruptedAt: interruptedBatch.interruptedAt,
                  sessions: valid,
                }
              : emptyBatch();
          await persistBatch(next);
          notifyBatchChanged();
        }
        return visibleBatch(interruptedBatch);
      });
    },
    async resolveInterrupted(input: ResolveInterruptedInput): Promise<ResolveInterruptedResult> {
      return withBatchLock(async () => {
        if (interruptedBatch.sessions.length === 0) {
          return { ...emptyBatch(), restoredIds: [], dismissedIds: [], failed: [] };
        }
        if (
          input.batchId !== undefined &&
          input.batchId !== null &&
          input.batchId !== interruptedBatch.batchId
        ) {
          return {
            ...visibleBatch(interruptedBatch),
            restoredIds: [],
            dismissedIds: [],
            failed: [],
          };
        }

        const presentIds = new Set(interruptedBatch.sessions.map((entry) => entry.agentId));
        const restoreList: string[] = [];
        const restoreSet = new Set<string>();
        for (const id of input.restoreIds ?? []) {
          if (presentIds.has(id) && !restoreSet.has(id)) {
            restoreSet.add(id);
            restoreList.push(id);
          }
        }
        const dismissSet = new Set<string>();
        for (const id of input.dismissIds ?? []) {
          if (presentIds.has(id) && !restoreSet.has(id)) {
            dismissSet.add(id);
          }
        }
        if (input.dismissAll === true) {
          for (const id of presentIds) {
            if (!restoreSet.has(id)) dismissSet.add(id);
          }
        }

        if (restoreList.length === 0 && dismissSet.size === 0) {
          return {
            ...visibleBatch(interruptedBatch),
            restoredIds: [],
            dismissedIds: [],
            failed: [],
          };
        }

        const prompt = resolvePromptForRpc(input.prompt);
        const restoredIds: string[] = [];
        const dismissedIds = [...dismissSet];
        const failed: AgentsResolveInterruptedFailure[] = [];
        const failedIds = new Set<string>();
        const settledIds = new Set<string>(dismissSet);

        for (const agentId of restoreList) {
          const record = await deps.storage.get(agentId);
          if (!record || !(await eligible(record))) {
            dismissedIds.push(agentId);
            settledIds.add(agentId);
            continue;
          }
          try {
            await deps.dispatch(agentId, prompt);
            restoredIds.push(agentId);
            settledIds.add(agentId);
          } catch (error) {
            const rawMessage = error instanceof Error ? error.message : String(error);
            failed.push({
              agentId,
              error: sanitizeInterruptedText(rawMessage, MAX_ERROR_CHARS) ?? "Failed to restore",
            });
            failedIds.add(agentId);
          }
        }

        const remaining: InterruptedSessionSummary[] = [];
        for (const entry of interruptedBatch.sessions) {
          if (settledIds.has(entry.agentId)) continue;
          const copy = cloneSummary(entry);
          if (failedIds.has(entry.agentId)) copy.status = "failed";
          remaining.push(copy);
        }
        const nextBatch =
          remaining.length > 0
            ? {
                batchId: interruptedBatch.batchId,
                interruptedAt: interruptedBatch.interruptedAt,
                sessions: remaining,
              }
            : emptyBatch();
        await persistBatch(nextBatch);
        notifyBatchChanged();

        return {
          ...visibleBatch(interruptedBatch),
          restoredIds,
          dismissedIds,
          failed,
        };
      });
    },
  };
}
