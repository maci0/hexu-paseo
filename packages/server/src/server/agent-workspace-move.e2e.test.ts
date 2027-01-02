import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { afterEach, expect, test, vi } from "vitest";

import { getAskModeConfig } from "./daemon-e2e/agent-configs.js";
import { MockLoadTestAgentClient } from "./agent/providers/mock-load-test-agent.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import { createDaemonTestContext, type DaemonTestContext } from "./test-utils/index.js";
import { createTempDirSync } from "../test-utils/temp-dir.js";

let ctx: DaemonTestContext;

afterEach(async () => {
  await ctx.cleanup();
});

const makeTempDir = () => createTempDirSync("agent-workspace-move-");

async function start(options?: Parameters<typeof createDaemonTestContext>[0]) {
  const mock = new MockLoadTestAgentClient();
  ctx = await createDaemonTestContext({
    isDev: true,
    agentClients: { ...createTestAgentClients(), mock },
    ...options,
  });
  return mock;
}

async function createWorkspace(
  source: Parameters<typeof ctx.client.createWorkspace>[0]["source"],
): Promise<string> {
  const result = await ctx.client.createWorkspace({ source, title: "Shared" });
  if (!result.workspace) throw new Error(result.error ?? "Failed to create workspace");
  return result.workspace.id;
}

const createAgent = (workspaceId: string, cwd: string, title: string, parentId?: string) =>
  ctx.client.createAgent({
    provider: "mock",
    model: "five-minute-stream",
    cwd,
    workspaceId,
    title,
    ...(parentId ? { labels: { [PARENT_AGENT_ID_LABEL]: parentId } } : {}),
  });

const workspaceOf = async (agentId: string) =>
  (await ctx.client.fetchAgent({ agentId }))?.agent.workspaceId;

const workspaceStatuses = async () =>
  new Map((await ctx.client.fetchWorkspaces()).entries.map((entry) => [entry.id, entry.status]));

test("a running agent keeps its session, turn and queue while it moves", async () => {
  const mock = await start();
  const createSession = vi.spyOn(mock, "createSession");
  const resumeSession = vi.spyOn(mock, "resumeSession");
  const cwd = makeTempDir();
  const shared = await createWorkspace({ kind: "directory", path: cwd });
  const agent = await createAgent(shared, cwd, "Mover");
  const other = await createAgent(shared, cwd, "Other");
  await ctx.client.sendMessage(agent.id, "stay running");
  await ctx.client.waitForAgentUpsert(agent.id, (snapshot) => snapshot.status === "running");
  await ctx.client.sendMessage(agent.id, "after this turn", { activeTurnBehavior: "queue" });

  const live = () => {
    const current = ctx.daemon.daemon.agentManager.getAgent(agent.id);
    if (!current || !("session" in current) || !current.session) throw new Error("No live session");
    return current;
  };
  const before = live();
  const interrupt = vi.spyOn(before.session!, "interrupt");
  const close = vi.spyOn(before.session!, "close");
  const timeline = await ctx.client.fetchAgentTimeline(agent.id);
  const queue = (await ctx.client.listAgentQueue(agent.id)).items;
  expect(queue).toHaveLength(1);

  const workspace = await ctx.client.moveAgentToNewWorkspace(agent.id);

  const after = live();
  expect(after.session).toBe(before.session);
  expect(after.activeForegroundTurnId).toBe(before.activeForegroundTurnId);
  expect(after.activeForegroundTurnId).toBeTruthy();
  expect({ ...after, workspaceId: null, updatedAt: null }).toMatchObject({
    lifecycle: "running",
    id: before.id,
    labels: before.labels,
    config: before.config,
    cwd: before.cwd,
  });
  expect((await ctx.client.listAgentQueue(agent.id)).items).toEqual(queue);
  expect(interrupt).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  expect(createSession).toHaveBeenCalledTimes(2);
  expect(resumeSession).not.toHaveBeenCalled();

  expect(workspace).toMatchObject({ title: "Mover", workspaceDirectory: cwd });
  expect(workspace.id).not.toBe(shared);
  expect(await workspaceOf(agent.id)).toBe(workspace.id);
  expect(await workspaceOf(other.id)).toBe(shared);
  expect(await workspaceStatuses()).toEqual(
    new Map([
      [shared, "done"],
      [workspace.id, "running"],
    ]),
  );

  // The same turn goes on writing into the same timeline.
  await expect
    .poll(
      async () => {
        const now = await ctx.client.fetchAgentTimeline(agent.id);
        expect(now.epoch).toBe(timeline.epoch);
        return now.window.maxSeq;
      },
      { timeout: 10_000 },
    )
    .toBeGreaterThan(timeline.window.maxSeq);
  expect(live().activeForegroundTurnId).toBe(before.activeForegroundTurnId);
}, 30_000);

test("a permission request is still answered after the move", async () => {
  await start();
  const cwd = makeTempDir();
  const shared = await createWorkspace({ kind: "directory", path: cwd });
  await createAgent(shared, cwd, "Other");
  const agent = await ctx.client.createAgent({
    ...getAskModeConfig("codex"),
    cwd,
    workspaceId: shared,
  });
  await ctx.client.sendMessage(
    agent.id,
    'Use your shell tool to run: `printf "ok" > permission.txt`. Request permission and wait.',
  );
  const waiting = await ctx.client.waitForAgentUpsert(
    agent.id,
    (snapshot) => snapshot.pendingPermissions.length > 0,
  );

  const { id } = await ctx.client.moveAgentToNewWorkspace(agent.id);

  const moved = (await ctx.client.fetchAgent({ agentId: agent.id }))!.agent;
  expect(moved.workspaceId).toBe(id);
  expect(moved.pendingPermissions).toEqual(waiting.pendingPermissions);
  await ctx.client.respondToPermission(agent.id, waiting.pendingPermissions[0]!.id, {
    behavior: "allow",
  });
  await expect
    .poll(() => existsSync(path.join(cwd, "permission.txt")), { timeout: 10_000 })
    .toBe(true);
}, 30_000);

test("subagents follow their parent and agents that cannot move change nothing", async () => {
  await start();
  const cwd = makeTempDir();
  const shared = await createWorkspace({ kind: "directory", path: cwd });
  const parent = await createAgent(shared, cwd, "Parent");
  const child = await createAgent(shared, cwd, "Child", parent.id);
  const grandchild = await createAgent(shared, cwd, "Grandchild", child.id);

  await expect(ctx.client.moveAgentToNewWorkspace(child.id)).rejects.toThrow("Detach it first");
  await expect(ctx.client.moveAgentToNewWorkspace(parent.id)).rejects.toThrow("already alone");
  await expect(ctx.client.moveAgentToNewWorkspace("nobody")).rejects.toThrow("not found");
  expect([...(await workspaceStatuses()).keys()]).toEqual([shared]);

  const other = await createAgent(shared, cwd, "Other");
  const { id } = await ctx.client.moveAgentToNewWorkspace(parent.id);
  expect(
    await Promise.all([parent, child, grandchild, other].map((a) => workspaceOf(a.id))),
  ).toEqual([id, id, id, shared]);

  await ctx.client.archiveAgent(other.id);
  await expect(ctx.client.moveAgentToNewWorkspace(other.id)).rejects.toThrow("archived");
  expect([...(await workspaceStatuses()).keys()].sort()).toEqual([shared, id].sort());
}, 30_000);

test("the move survives a daemon restart", async () => {
  const paseoHomeRoot = makeTempDir();
  await start({ paseoHomeRoot, cleanup: false });
  const cwd = makeTempDir();
  const shared = await createWorkspace({ kind: "directory", path: cwd });
  const agent = await createAgent(shared, cwd, "Mover");
  const other = await createAgent(shared, cwd, "Other");
  const { id } = await ctx.client.moveAgentToNewWorkspace(agent.id);
  await ctx.cleanup();

  await start({ paseoHomeRoot });
  expect(await workspaceOf(agent.id)).toBe(id);
  expect(await workspaceOf(other.id)).toBe(shared);
  expect([...(await workspaceStatuses()).keys()].sort()).toEqual([shared, id].sort());
}, 60_000);

test("archiving the old worktree workspace leaves the moved agent its directory", async () => {
  await start();
  const repo = path.join(makeTempDir(), "repo");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["init", "-b", "main", repo], { stdio: "pipe" });
  git("config", "user.email", "test@getpaseo.local");
  git("config", "user.name", "Paseo Test");
  const toreDown = path.join(repo, "tore-down");
  const teardown = `node -e "require('fs').appendFileSync(process.env.PASEO_SOURCE_CHECKOUT_PATH + '/tore-down', 'x')"`;
  writeFileSync(path.join(repo, "paseo.json"), JSON.stringify({ worktree: { teardown } }));
  git("add", ".");
  git("commit", "-m", "initial");
  const shared = await createWorkspace({
    kind: "worktree",
    cwd: repo,
    worktreeSlug: "moved",
    baseBranch: "main",
  });
  const entry = (await ctx.client.fetchWorkspaces()).entries.find(({ id }) => id === shared)!;
  const worktree = entry.workspaceDirectory!;
  const agent = await createAgent(shared, worktree, "Mover");
  await createAgent(shared, worktree, "Other");

  const moved = await ctx.client.moveAgentToNewWorkspace(agent.id);
  expect(moved).toMatchObject({
    projectId: entry.projectId,
    workspaceKind: "worktree",
    workspaceDirectory: worktree,
  });
  writeFileSync(path.join(worktree, "unsaved.txt"), "work in progress");

  expect((await ctx.client.archiveWorkspace(shared, undefined, { force: true })).error).toBeNull();
  expect(existsSync(path.join(worktree, "unsaved.txt"))).toBe(true);
  expect(existsSync(toreDown)).toBe(false);
  expect(await workspaceOf(agent.id)).toBe(moved.id);

  // The last workspace on the worktree tears it down and removes it.
  expect(
    (await ctx.client.archiveWorkspace(moved.id, undefined, { force: true })).error,
  ).toBeNull();
  expect(existsSync(worktree)).toBe(false);
  expect(existsSync(toreDown)).toBe(true);
}, 60_000);
