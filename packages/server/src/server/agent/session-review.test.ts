import { mkdir, open, symlink, writeFile } from "node:fs/promises";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  folderKey,
  historyHomes,
  markMissingFolders,
  reviewHistory,
  withHistory,
} from "./session-review.js";

// Reproduce both sharing violations and Unix permission errors on either runner,
// including CI agents with permission to read mode-000 files.
vi.mock("node:fs/promises", async (load) => {
  const fs = await load<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (name: string, flags: string) => {
      for (const code of ["EBUSY", "EACCES", "EPERM"]) {
        if (name.endsWith(code + ".jsonl")) throw Object.assign(new Error(code), { code });
      }
      return fs.open(name, flags);
    },
  };
});

let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(async () => {
  home = await createTempDir("history-review-", { cleanup: "manual" });
  env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "Roaming"),
    LOCALAPPDATA: path.join(home, "Local"),
    XDG_CONFIG_HOME: path.join(home, "xdg"),
  };
});
afterEach(async () => {
  await removeTempDir(home);
});

async function fixture(name: string, data: string | Buffer) {
  const file = path.join(home, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, data);
  return file;
}

test("Windows paths fold mixed separators, drive and UNC case, including verbatim paths", () => {
  expect(folderKey("\\\\?\\C:\\Users\\Dev\\Repo")).toBe(folderKey("c:/USERS/dev/repo/"));
  expect(folderKey("\\\\?\\UNC\\Host\\Share\\dir")).toBe(folderKey("//host/share/DIR"));
  expect(folderKey("D:\\")).toBe(folderKey("d:/"));
  expect(folderKey("/work/Repo")).not.toBe(folderKey("/work/repo"));
  for (const provider of ["claude", "codex", "grok"] as const) {
    const homes = historyHomes(provider, env);
    expect(homes).toContain(path.join(home, "." + provider));
    for (const base of ["xdg", ".config", "Roaming", "Local"]) {
      expect(homes).toContain(path.join(home, base, provider));
    }
  }
  expect(historyHomes("claude", { ...env, CLAUDE_CONFIG_DIR: home })).toEqual([home]);
});

test("Claude recovers valid CRLF records, keeps forks separate and ignores subagents and cycles", async () => {
  const dir = ".claude/projects/C--Users-Dev-Repo";
  const id = "910dd104-9c48-4dab-b44e-554ca9a44349";
  const row = { sessionId: "parent", cwd: home, type: "user", message: { content: "first" } };
  await fixture(
    dir + "/" + id + ".jsonl",
    Buffer.concat([
      Buffer.from(JSON.stringify(row) + "\r\n"),
      Buffer.from([255, 254, 13, 10]),
      Buffer.from(JSON.stringify({ ...row, message: { content: [{ text: "last" }] } }) + "\r\n{"),
    ]),
  );
  await fixture(dir + "/subagents/worker.jsonl", JSON.stringify(row));
  await fixture(dir + "/worker.jsonl", JSON.stringify({ ...row, isSidechain: true }));
  await fixture(
    dir + "/legacy.jsonl",
    JSON.stringify({
      session_id: "old",
      working_directory: home,
      role: "user",
      content: "legacy",
      ts: 1700000000,
    }),
  );
  await symlink(
    home,
    path.join(home, dir, "loop"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const rows = await reviewHistory("claude", env);
  expect(rows).toHaveLength(2);
  expect(rows).toContainEqual(
    expect.objectContaining({
      providerHandleId: id,
      firstPromptPreview: "first",
      lastPromptPreview: "last",
      partial: expect.stringContaining("Unreadable"),
    }),
  );
  expect(rows.find((r) => r.providerHandleId === "old")?.lastActivityAt.getTime()).toBe(
    1700000000000,
  );
});

test("Codex rollouts, large sparse files, old layouts, duplicate IDs and missing folders", async () => {
  const meta = { type: "session_meta", payload: { id: "abc", cwd: home, model: "model-a" } };
  const prompt = {
    type: "response_item",
    payload: { type: "message", role: "user", content: [{ text: "hello" }] },
  };
  const file = await fixture(
    ".codex/sessions/2026/10/04/rollout-abc.jsonl",
    JSON.stringify(meta) + "\n" + JSON.stringify(prompt) + "\n",
  );
  const handle = await open(file, "r+");
  try {
    await handle.write(
      Buffer.from("\n" + JSON.stringify(prompt)),
      0,
      Buffer.byteLength("\n" + JSON.stringify(prompt)),
      55 * 1024 * 1024,
    );
  } finally {
    await handle.close();
  }
  const legacy = JSON.stringify({
    sessionId: "before",
    workingDirectory: path.join(home, "missing"),
    role: "user",
    text: "hello",
  });
  await fixture(".codex/rollouts/old.jsonl", legacy);
  await fixture("Local/codex/sessions/old.jsonl", legacy);
  const rows = await withHistory("codex", env, undefined, async () => []);
  await markMissingFolders(rows);
  expect(rows).toHaveLength(2);
  expect(rows.find((r) => r.providerHandleId === "abc")).toMatchObject({
    partial: expect.stringContaining("Large file"),
    model: "model-a",
    firstPromptPreview: "hello",
  });
  expect(rows.find((r) => r.providerHandleId === "before")?.missingFolder).toBe(true);
});

test("Grok versioned history, empty, corrupt and locked files coexist when the CLI fails", async () => {
  await fixture(
    "xdg/grok/v1/history/old.json",
    JSON.stringify(
      {
        id: "old",
        workingDirectory: home,
        messages: [{ role: "user", content: "old" }],
      },
      null,
      2,
    ),
  );
  await fixture(
    ".config/grok/history/v2/new.jsonl",
    JSON.stringify({
      sessionId: "new",
      cwd: home,
      message: { role: "user", content: "new" },
    }),
  );
  await fixture(
    "Roaming/grok/sessions/metadata.json",
    JSON.stringify({ sessionId: "empty", cwd: home }),
  );
  for (const name of ["EBUSY", "EACCES", "EPERM", "bad", "empty"]) {
    await fixture(".grok/sessions/" + name + ".jsonl", name === "empty" ? "" : "{");
  }
  const rows = await withHistory("grok", env, undefined, async () => {
    throw new Error("offline");
  });
  expect(
    rows
      .filter((r) => !r.skipped)
      .map((r) => r.providerHandleId)
      .sort(),
  ).toEqual(["new", "old"]);
  const reasons = rows.filter((r) => r.skipped).map((r) => r.skipped);
  expect(reasons).toHaveLength(7);
  for (const phrase of [
    "No user",
    "Empty",
    "Access denied",
    "File in use",
    "Unreadable",
    "CLI unavailable",
  ]) {
    expect(reasons.some((reason) => reason?.includes(phrase))).toBe(true);
  }
});
