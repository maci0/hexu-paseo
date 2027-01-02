import { describe, expect, it } from "vitest";
import { external, parseLsof, parsePs, parseStat, providerFor, sameIdentity } from "./processes.js";
import { parseCim } from "./windows.js";
import { correlate } from "./discovery.js";
import { parseHistory, verifyHistory, onlyResumeContext } from "./history.js";

const row = {
  pid: 100,
  parent: 1,
  start: "123",
  startedAt: 1000,
  argv: ["codex"],
  provider: "codex",
  cwd: "/work",
};
const descriptor = (providerHandleId: string, mtime: number) => ({
  provider: "codex",
  providerHandleId,
  cwd: "/work",
  title: null,
  firstPromptPreview: null,
  lastPromptPreview: null,
  lastActivityAt: new Date(mtime),
});

describe("process tables", () => {
  it("Linux stat uses the final closing parenthesis and the raw start ticks", () => {
    expect(parseStat("100 (some ) name) S 32 " + "0 ".repeat(17) + "1234 42")).toEqual({
      parent: 32,
      start: "1234",
      zombie: false,
    });
  });
  it("macOS ps and lsof keep spaces and reject malformed dates", () => {
    const [p] = parsePs("  123   42 Fri Jan  1 12:11:10 2027 /opt/bin/claude -r abc\nbad");
    expect(p).toMatchObject({ pid: 123, parent: 42, argv: ["/opt/bin/claude", "-r", "abc"] });
    expect(
      parseLsof(
        "p123\nfcwd\nn/work with spaces\nf12\nn/foo/abc.jsonl\nf13\nn/foo/opencode.db\nf14\nn/tmp/unrelated",
      ),
    ).toEqual({ cwd: "/work with spaces", files: ["/foo/abc.jsonl", "/foo/opencode.db"] });
  });
  it("Windows CIM handles single objects, arrays, inaccessible processes and quoted paths", () => {
    const input = {
      ProcessId: 123,
      ParentProcessId: 42,
      Name: "codex.exe",
      ExecutablePath: "C:\\Program Files\\codex.exe",
      CommandLine: '"C:\\Program Files\\codex.exe" --cd "C:\\my work" resume abc',
      CreationDate: "2026-02-03T03:04:05.1234567Z",
    };
    const [p] = parseCim("\ufeff" + JSON.stringify(input));
    expect(p).toMatchObject({
      pid: 123,
      parent: 42,
      start: input.CreationDate,
      argv: [input.ExecutablePath, "--cd", "C:\\my work", "resume", "abc"],
    });
    expect(parseCim(JSON.stringify([input, { ...input, CommandLine: null }]))[1]?.managed).toBe(
      true,
    );
    expect(parseCim("")).toEqual([]);
  });
  it("excludes agent trees, marked processes, CLI launch wrappers and server workers", () => {
    expect(
      external(
        [row, { ...row, pid: 200, parent: 100, argv: ["sh"] }, { ...row, pid: 300, parent: 200 }],
        100,
      ),
    ).toEqual([]);
    expect(external([{ ...row, managed: true }])).toEqual([]);
    expect(external([row, { ...row, pid: 200, parent: 100 }]).map((p) => p.pid)).toEqual([200]);
    expect(providerFor(["/usr/bin/node", "/opt/claude-code/cli.js"])).toBe("claude");
    expect(providerFor(["sh", "-c", "claude"])).toBeUndefined();
    expect(providerFor(["codex", "app-server"])).toBeUndefined();
    expect(external([row, { ...row, pid: 200, parent: 100, argv: ["tool"] }])[0]?.busy).toBe(true);
  });
  it("refuses identity changes and self ownership", () => {
    for (const change of [
      { pid: 101 },
      { start: "321" },
      { argv: ["codex", "resume", "x"] },
      { managed: true },
      { cwd: "/other" },
    ])
      expect(sameIdentity(row, { ...row, ...change })).toBe(false);
  });
});

describe("correlation", () => {
  const sessions = [descriptor("old", 200), descriptor("new", 1500)];
  it.each(["--resume", "--session-id", "-r", "resume"])(
    "prefers %s and never substitutes a different handle",
    (flag) => {
      expect(correlate({ ...row, argv: ["codex", flag, "old"] }, sessions)?.session).toBe(
        sessions[0],
      );
      expect(correlate({ ...row, argv: ["codex", flag, "missing"] }, sessions)).toBeUndefined();
    },
  );
  it("matches an open rollout before cwd and refuses ambiguous fallback", () => {
    expect(correlate({ ...row, files: ["/sessions/rollout-old.jsonl"] }, sessions)?.session).toBe(
      sessions[0],
    );
    expect(correlate(row, sessions)?.session).toBe(sessions[1]);
    expect(correlate(row, [...sessions, descriptor("other", 2000)])?.ambiguous).toBe(true);
    expect(correlate({ ...row, startedAt: 2000 }, sessions)).toBeUndefined();
  });
});

describe("turn boundaries", () => {
  const parse = (...items: unknown[]) =>
    parseHistory(Buffer.from(items.map((item) => JSON.stringify(item)).join("\n")));
  const user = { type: "user", message: { content: "hello" } };
  const reply = { type: "assistant", message: { content: "done" } };
  it("counts native Codex turns, excluding injected project context and retaining a trailing flush", () => {
    const completed = (type: string, text: string) => ({
      type: "event_msg",
      payload: { type: "item_completed", item: { type, content: [{ text }] } },
    });
    const history = parse(
      { type: "event_msg", payload: { type: "task_started" } },
      { type: "response_item", payload: { role: "user", content: "setup" } },
      { type: "response_item", payload: { role: "user", content: "question" } },
      completed("UserMessage", "question"),
      completed("AgentMessage", "answer"),
      { type: "response_item", payload: { role: "assistant", content: "answer" } },
      { type: "event_msg", payload: { type: "task_complete" } },
      user,
      reply,
    );
    expect(history.messages.map((m) => m.text)).toEqual(["question", "answer", "hello", "done"]);
    expect(history.active).toBe(false);
  });
  it("only accepts appended Codex developer messages as resume context", () => {
    const before = Buffer.from("{}\n");
    const append = (role: string) =>
      Buffer.from(
        "{}\n" +
          JSON.stringify({ type: "response_item", payload: { type: "message", role } }) +
          "\n",
      );
    expect(onlyResumeContext("codex", before, append("developer"))).toBe(true);
    expect(onlyResumeContext("codex", before, append("user"))).toBe(false);
    expect(
      onlyResumeContext("codex", before, Buffer.concat([append("developer"), append("user")])),
    ).toBe(false);
    expect(onlyResumeContext("claude", before, append("developer"))).toBe(false);
  });
  it("holds unfinished user, tool and reasoning turns", () => {
    expect(parse(user).active).toBe(true);
    expect(
      parse(user, { type: "assistant", message: { content: [{ type: "tool_use" }] } }).active,
    ).toBe(true);
    expect(parse(user, { type: "response_item", payload: { type: "function_call" } }).active).toBe(
      true,
    );
    expect(
      parse(user, { type: "event_msg", payload: { type: "task_started" } }, reply).active,
    ).toBe(true);
    expect(parse(user, reply).active).toBe(false);
  });
  it("keeps prior records on a torn final line and refuses damaged interior lines", () => {
    const raw = JSON.stringify(user) + "\n" + JSON.stringify(reply) + "\n{";
    const history = parseHistory(Buffer.from(raw));
    expect(history.partial).toBe(true);
    expect(history.messages).toHaveLength(2);
    expect(() => parseHistory(Buffer.from(raw + "\n{}"))).toThrow(/Unreadable/);
    expect(() => verifyHistory(history.messages, [])).toThrow(/0 of 2/);
  });
});
