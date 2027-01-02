import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { Boards } from "./board.js";

test("concurrent posts and subscriptions stay ordered across a reload", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-board-"));
  const boards = new Boards(dir);
  const workspace = "../alpha";
  const input = { agentId: null, author: "User", recipients: [], text: "A" };
  try {
    const ids: number[] = [];
    const [, unsubscribe] = await Promise.all([
      boards.append(workspace, input),
      boards.watch(workspace, async ({ posts }) => {
        ids.push(...posts.map((p) => p.id));
      }),
      boards.append(workspace, { ...input, text: "B" }),
    ]);
    unsubscribe();
    await boards.append(workspace, { ...input, text: "C" });
    expect(ids).toEqual([1, 2]);
    expect((await new Boards(dir).read(workspace)).map((p) => p.text)).toEqual(["A", "B", "C"]);
    expect(await boards.read("alpha")).toEqual([]);
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    const file = path.join(dir, files[0]);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);

    const posts = Array.from({ length: 250 }, (_, n) => ({
      ...input,
      id: n + 1,
      time: new Date(0).toISOString(),
    }));
    await writeFile(file, JSON.stringify({ version: 1, workspaceId: workspace, posts }));
    expect((await boards.append(workspace, input)).id).toBe(251);
    const retained = await boards.read(workspace);
    expect(retained).toHaveLength(250);
    expect(retained[0].id).toBe(2);

    const newer = JSON.stringify({ version: 3, workspaceId: workspace, posts: [] });
    await writeFile(file, newer);
    await expect(boards.append(workspace, input)).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(newer);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pins persist across reloads, protect pinned posts from eviction, and notify watchers", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-board-pins-"));
  const boards = new Boards(dir);
  const workspace = "wks-pins";
  const input = { agentId: null, author: "Owner", recipients: [], text: "Topic" };
  try {
    const first = await boards.append(workspace, { ...input, text: "Rules" });
    const second = await boards.append(workspace, { ...input, text: "Status" });
    const events: Array<{ posts: number[]; pinnedIds?: number[] }> = [];
    const unsubscribe = await boards.watch(workspace, async (event) => {
      events.push({
        posts: event.posts.map((p) => p.id),
        pinnedIds: event.pinnedIds,
      });
    });

    await expect(boards.setPinned(workspace, first.id, true)).resolves.toEqual([first.id]);
    await expect(boards.setPinned(workspace, second.id, true)).resolves.toEqual([
      second.id,
      first.id,
    ]);
    await expect(boards.setPinned(workspace, 999, true)).rejects.toThrow(/missing/i);
    await expect(boards.setPinned(workspace, second.id, false)).resolves.toEqual([first.id]);
    unsubscribe();

    expect(events).toEqual([
      { posts: [1, 2], pinnedIds: [] },
      { posts: [], pinnedIds: [1] },
      { posts: [], pinnedIds: [2, 1] },
      { posts: [], pinnedIds: [1] },
    ]);

    const reloaded = await new Boards(dir).readState(workspace);
    expect(reloaded.pinnedIds).toEqual([first.id]);

    for (let i = 0; i < 252; i += 1) {
      await boards.append(workspace, { ...input, text: `Update ${i}` });
    }
    const afterRetention = await boards.readState(workspace);
    expect(afterRetention.posts).toHaveLength(250);
    expect(afterRetention.posts.some((p) => p.id === first.id)).toBe(true);
    expect(afterRetention.pinnedIds).toEqual([first.id]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("thread replies validate parent existence and flatten nested replies onto the root post", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-board-threads-"));
  const boards = new Boards(dir);
  const workspace = "wks-threads";
  const input = { agentId: null, author: "Owner", recipients: [], text: "Root" };
  try {
    const root = await boards.append(workspace, input);
    const reply1 = await boards.append(workspace, {
      ...input,
      text: "First reply",
      parentId: root.id,
    });
    const reply2 = await boards.append(workspace, {
      ...input,
      text: "Reply to reply",
      parentId: reply1.id,
    });
    expect(reply1.parentId).toBe(root.id);
    expect(reply2.parentId).toBe(root.id);
    await expect(
      boards.append(workspace, { ...input, text: "Orphan", parentId: 9999 }),
    ).rejects.toThrow(/missing/i);
    const swarmReply = await boards.append(
      workspace,
      { ...input, text: "Swarm reply", parentId: 1_000_007 },
      { allowParentId: true },
    );
    expect(swarmReply.parentId).toBe(1_000_007);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deletion clears the pinned content on disk and in watchers without reusing IDs", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "board-"));
  const boards = new Boards(dir);
  const input = { author: "User", text: "private", agentId: null, recipients: [] };
  try {
    await boards.append("ws", input);
    await boards.setPinned("ws", 1, true);
    const seen: string[] = [];
    await boards.watch("ws", async ({ posts }) => {
      seen.push(...posts.map((post) => post.text));
    });
    await boards.remove("ws", 1);
    expect(seen).toEqual(["private", "[deleted]"]);
    expect(await new Boards(dir).readState("ws")).toMatchObject({
      posts: [{ id: 1, text: "[deleted]" }],
      pinnedIds: [],
    });
    await expect(boards.remove("ws", 999)).rejects.toThrow();
    expect((await boards.append("ws", input)).id).toBe(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
