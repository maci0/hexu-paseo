import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from "node:fs";
import { createTempDirSync } from "../../test-utils/temp-dir.js";
import { waitForProcessExit } from "../../test-utils/process-probe.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import pino from "pino";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import {
  MockLoadTestAgentClient,
  MockLoadTestAgentSession,
} from "../agent/providers/mock-load-test-agent.js";
import type {
  ImportProviderSessionContext,
  ImportProviderSessionInput,
  AgentStreamEvent,
} from "../agent/agent-sdk-types.js";
import { importSessionFromPersistence } from "../agent/provider-session-import.js";
import { parseHistory } from "./history.js";
import { processes } from "./processes.js";
import { handoff } from "./handoff.js";

const shim = String.raw`
import json,os,signal,socket,sys,time
from pathlib import Path
info=json.loads(Path('config').read_text())
log=open(info['file'],'a',encoding='utf8')
def message(role,text):
    if info['provider']=='claude':
        item=dict(type=role,message=dict(role=role,content=text),sessionId=info['id'],cwd=os.getcwd())
    else:
        item=dict(type='response_item',payload=dict(type='message',role=role,content=[dict(type='input_text' if role=='user' else 'output_text',text=text)]))
    log.write(json.dumps(item)+'\n')
    log.flush()
def close(*unused):
    Path('signal').write_text('after import' if Path('imported').exists() else 'before import')
    if Path('ignore').exists(): return
    message('user','last prompt')
    message('assistant','flushed reply')
    log.close()
    # Tk catches SystemExit inside a window callback. Leave the event loop normally.
    if os.name=='nt':
        Path('done').touch()
        root.destroy()
    else:
        sys.exit(0)
if os.name=='nt':
    import tkinter
    root=tkinter.Tk()
    root.title(info['id'])
    root.protocol('WM_DELETE_WINDOW',close)
    root.update()
else:
    signal.signal(signal.SIGTERM,close)
message('user','first prompt')
message('assistant','first reply')
listener=socket.socket()
listener.bind(('127.0.0.1',0))
listener.listen()
Path('ready').write_text(str(listener.getsockname()[1]))
while not Path('done').exists() and Path('config').exists():
    if Path('begin').exists():
        Path('begin').unlink()
        message('user','in flight')
        time.sleep(1)
        message('assistant','finished')
    if os.name=='nt': root.update()
    time.sleep(.03)
`;

interface Fixture {
  pid: number;
  cwd: string;
  file: string;
  provider: string;
  id: string;
}

function launch(root: string, provider: string, marker?: string): Fixture {
  const id = randomUUID();
  const cwd = path.join(root, id);
  const file =
    provider === "claude"
      ? path.join(root, "claude", "projects", id, id + ".jsonl")
      : path.join(root, "codex", "sessions", "2026", "01", "01", "rollout-" + id + ".jsonl");
  mkdirSync(cwd);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(path.join(cwd, "config"), JSON.stringify({ provider, file, id }));
  writeFileSync(path.join(cwd, provider + ".py"), shim);
  const env = { ...process.env };
  delete env.HEXU_AGENT_ID;
  delete env.PASEO_AGENT_ID;
  if (marker) env[marker] = "managed";
  // Launch from a short-lived parent so the CLI is genuinely outside the
  // in-process test daemon's tree. Keep native process discovery unmodified.
  const args = [provider + ".py"];
  if (provider === "codex" || process.platform === "win32") args.push("--resume", id);
  const pid = Number(
    execFileSync(
      process.platform === "win32" ? "python" : "python3",
      [
        "-c",
        "import os,sys,subprocess; print(subprocess.Popen([sys.executable,*sys.argv[1:]],stdin=subprocess.DEVNULL,stdout=open('out','w'),stderr=open('err','w'),start_new_session=os.name!='nt').pid)",
        ...args,
      ],
      { cwd, env, encoding: "utf8" },
    ),
  );
  return { pid, cwd, file, id, provider };
}

function descriptor(f: Fixture) {
  return {
    providerHandleId: f.id,
    cwd: f.cwd,
    title: "Live " + f.provider,
    firstPromptPreview: "first prompt",
    lastPromptPreview: null,
    lastActivityAt: statSync(f.file).mtime,
  };
}

class FileProvider extends MockLoadTestAgentClient {
  fail = false;
  truncate = false;
  constructor(
    override readonly provider: string,
    private fixtures: Fixture[],
  ) {
    super();
  }
  override async listImportableSessions() {
    return this.fixtures.filter((f) => f.provider === this.provider).map(descriptor);
  }
  override async importSession(
    input: ImportProviderSessionInput,
    context: ImportProviderSessionContext,
  ) {
    if (this.fail) throw new Error("Simulated import failure");
    const f = this.fixtures.find((item) => item.id === input.providerHandleId)!;
    const history: AgentStreamEvent[] = parseHistory(readFileSync(f.file)).messages.map(
      ({ role, text }) => ({
        type: "timeline",
        provider: this.provider,
        item: { type: role === "user" ? "user_message" : "assistant_message", text },
      }),
    );
    if (this.truncate) history.pop();
    const imported = await importSessionFromPersistence({
      provider: this.provider,
      request: input,
      context,
      resumeSession: async () => {
        const session = new MockLoadTestAgentSession({
          config: {
            ...context.config,
            providerOptions: {
              mockAssistantResponse: "continued " + f.id + " after " + history.length,
            },
          },
          sessionId: f.id,
          history,
        });
        Object.defineProperty(session, "provider", { value: this.provider });
        return session;
      },
    });
    if (!this.truncate)
      writeFileSync(path.join(f.cwd, "imported"), String(imported.timeline.length));
    return imported;
  }
}

it("hands real terminal processes to the daemon without losing the last turn", async () => {
  const root = createTempDirSync("live-cli-");
  const exited = (f: Fixture) =>
    waitForProcessExit(
      {
        kind: "tcp",
        port: Number(readFileSync(path.join(f.cwd, "ready"), "utf8")),
      },
      { timeoutMs: 5000 },
    );
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(root, "claude"));
  vi.stubEnv("CODEX_HOME", path.join(root, "codex"));
  const fixtures: Fixture[] = [];
  const claude = new FileProvider("claude", fixtures);
  const codex = new FileProvider("codex", fixtures);
  const daemon = await createTestPaseoDaemon({
    agentClients: { claude, codex },
    logger: pino({ level: "silent" }),
  });
  const client = new DaemonClient({ url: "ws://127.0.0.1:" + daemon.port + "/ws" });
  const ready = async (f: Fixture) => {
    await vi.waitFor(
      () =>
        expect(
          existsSync(path.join(f.cwd, "ready")),
          readFileSync(path.join(f.cwd, "err"), "utf8"),
        ).toBe(true),
      { timeout: 10000 },
    );
  };
  const scan = async () => (await client.discoverLiveCliSessions()).sessions;
  const token = async (f: Fixture) => (await scan()).find((s) => s.pid === f.pid)!.token;
  try {
    await client.connect();
    for (const name of ["claude", "codex"]) fixtures.push(launch(root, name));
    fixtures.push(launch(root, "claude", "HEXU_AGENT_ID"), launch(root, "codex", "PASEO_AGENT_ID"));
    await Promise.all(fixtures.map(ready));
    const sessions = await scan();
    expect(sessions.map((s) => s.pid).sort()).toEqual(
      fixtures
        .slice(0, 2)
        .map((f) => f.pid)
        .sort(),
    );
    for (const f of fixtures.slice(0, 2)) {
      expect(sessions).toContainEqual(
        expect.objectContaining({
          pid: f.pid,
          provider: f.provider,
          cwd: f.cwd,
          sessionId: f.id,
          importable: true,
          canClose: true,
        }),
      );
    }
    console.log(
      process.platform,
      "RPC discovery",
      JSON.stringify(
        sessions.map(({ pid, cwd, provider, sessionId }) => ({ pid, cwd, provider, sessionId })),
      ),
      "excluded managed PIDs",
      fixtures.slice(2).map((f) => f.pid),
    );
    const first = fixtures[0]!;
    const row = (await processes()).find((p) => p.pid === first.pid)!;
    for (const changed of [{ start: "different" }, { argv: ["unrelated"] }]) {
      await expect(
        handoff(
          {
            row: { ...row, ...changed },
            file: first.file,
            expires: Date.now() + 60000,
            session: { ...descriptor(first), provider: first.provider },
          },
          true,
          "guard",
          {
            ...daemon.daemon,
            signal: new AbortController().signal,
            home: root,
          } as Parameters<typeof handoff>[3],
        ),
      ).rejects.toThrow(/changed/);
    }
    expect(existsSync(path.join(first.cwd, "signal"))).toBe(false);
    console.log("PID guard rejected mismatched start and command without signaling");
    for (const [index, f] of fixtures.slice(0, 2).entries()) {
      const provider = index ? codex : claude;
      const before = readFileSync(f.file);
      provider.fail = true;
      await expect(client.handoffLiveCliSession(await token(f))).rejects.toThrow(
        /Simulated import failure/,
      );
      provider.fail = false;
      process.kill(f.pid, 0);
      expect(readFileSync(f.file).equals(before)).toBe(true);
      expect(existsSync(path.join(f.cwd, "signal"))).toBe(false);
      expect(daemon.daemon.agentManager.listAgents()).toHaveLength(index);
      console.log(
        f.provider,
        f.pid,
        "import failed: alive, no signal, log unchanged, no provisional agent",
      );
      provider.truncate = true;
      await expect(client.handoffLiveCliSession(await token(f))).rejects.toThrow(
        /verify the resumed agent|saved messages verified/,
      );
      provider.truncate = false;
      process.kill(f.pid, 0);
      expect(readFileSync(f.file).equals(before)).toBe(true);
      expect(existsSync(path.join(f.cwd, "signal"))).toBe(false);
      expect(await daemon.daemon.agentStorage.listActive()).toHaveLength(index);
      console.log(
        f.provider,
        f.pid,
        "incomplete provider replay refused before close, original log intact",
      );
      const ticket = await token(f);
      writeFileSync(path.join(f.cwd, "begin"), "");
      await vi.waitFor(() => expect(readFileSync(f.file, "utf8")).toContain("in flight"));
      const result = await client.handoffLiveCliSession(ticket).catch((error) => {
        console.error("Close event delivered", existsSync(path.join(f.cwd, "signal")));
        console.error("Terminal stderr", readFileSync(path.join(f.cwd, "err"), "utf8"));
        throw error;
      });
      expect(result.externalClosed).toBe(true);
      expect(readFileSync(path.join(f.cwd, "imported"), "utf8")).toBe("6");
      expect(readFileSync(path.join(f.cwd, "signal"), "utf8")).toBe("after import");
      await exited(f);
      expect(result.agent.workspaceId).toBeTruthy();
      expect(result.agent.cwd).toBe(f.cwd);
      await client.sendMessage(result.agent.id, "next turn");
      await client.waitForFinish(result.agent.id, 15000);
      const timeline = await client.fetchAgentTimeline(result.agent.id, {
        direction: "tail",
        limit: 0,
        projection: "canonical",
      });
      const texts = timeline.entries.flatMap(({ item }) =>
        item.type === "user_message" || item.type === "assistant_message" ? [item.text] : [],
      );
      expect(texts).toEqual([
        "first prompt",
        "first reply",
        "in flight",
        "finished",
        "last prompt",
        "flushed reply",
        "next turn",
        "continued " + f.id + " after 6",
      ]);
      console.log(
        f.provider,
        f.pid,
        "active turn finished, import before graceful close, exited, workspace",
        result.agent.workspaceId,
        "history + follow-up",
        JSON.stringify(texts),
        "lost turns: 0",
      );
    }
    const stubborn = launch(root, "codex");
    fixtures.push(stubborn);
    await ready(stubborn);
    writeFileSync(path.join(stubborn.cwd, "ignore"), "");
    await expect(client.handoffLiveCliSession(await token(stubborn))).rejects.toThrow(
      new RegExp("PID " + stubborn.pid + " is still running"),
    );
    process.kill(stubborn.pid, 0);
    expect(readFileSync(path.join(stubborn.cwd, "signal"), "utf8")).toBe("after import");
    expect(daemon.daemon.agentManager.listAgents()).toHaveLength(2);
    expect(await daemon.daemon.agentStorage.listActive()).toHaveLength(2);
    console.log(
      stubborn.pid,
      "ignored graceful close: alive, no forced kill, provisional agent rolled back",
    );
    const kept = await client.handoffLiveCliSession(await token(stubborn), false);
    expect(kept.externalClosed).toBe(false);
    process.kill(stubborn.pid, 0);
    expect((await scan()).some((s) => s.pid === stubborn.pid)).toBe(false);
    console.log(stubborn.pid, "snapshot imported, terminal alive, owned handle excluded");
  } finally {
    for (const f of fixtures) writeFileSync(path.join(f.cwd, "done"), "");
    await Promise.all(fixtures.filter((f) => existsSync(path.join(f.cwd, "ready"))).map(exited));
    await client.close();
    await daemon.close();
    vi.unstubAllEnvs();
  }
}, 150_000);
