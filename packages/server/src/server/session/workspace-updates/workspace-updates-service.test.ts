import { expect, test } from "vitest";
import { DirectorySyncService } from "../../directory-sync/index.js";
import type { SessionOutboundMessage, WorkspaceDescriptorPayload } from "../../messages.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { SessionDelivery, type OwnedSubscription } from "../owned-subscriptions/index.js";
import { createPersistedWorkspaceRecord } from "../../workspace-registry.js";
import {
  createWorkspaceUpdatesService,
  type WorkspaceUpdatesServiceDeps,
} from "./workspace-updates-service.js";

function workspace(
  id: string,
  overrides: Partial<WorkspaceDescriptorPayload> = {},
): WorkspaceDescriptorPayload {
  return {
    id,
    projectId: "project",
    projectDisplayName: "project",
    projectRootPath: "/repo",
    projectKind: "git",
    workspaceKind: "worktree",
    name: id,
    archivingAt: null,
    status: "done",
    statusEnteredAt: null,
    activityAt: "2026-03-01T12:00:00.000Z",
    diffStat: null,
    scripts: [],
    ...overrides,
  };
}

async function observeWorkspaces(
  registry?: WorkspaceUpdatesServiceDeps["workspaceRegistry"],
  forgetWorkspace: (id: string) => void = () => {},
  listEmptyProjects: WorkspaceUpdatesServiceDeps["workspaceDirectory"]["listEmptyProjects"] = async () => [],
) {
  const sent: SessionOutboundMessage[] = [];
  const delivery = new SessionDelivery((_source, message) => {
    sent.push(message);
  });
  const source = {};
  delivery.attach(source, true);
  let owner!: OwnedSubscription;
  await delivery.request(source, { type: "ping", requestId: "subscribe" }, async () => {
    owner = delivery.begin("workspaces", undefined, () => {});
  });

  const current = new Map<string, WorkspaceDescriptorPayload>();
  const service = createWorkspaceUpdatesService({
    workspaceRegistry: registry ?? { get: async () => null, listActive: async () => [] },
    workspaceDirectory: { matchesFilter: () => true, listEmptyProjects },
    describeWorkspaces: async () => current,
    directorySync: new DirectorySyncService(),
    observation: {
      forgetWorkspace,
      recordDescriptorState: () => {},
      onDescriptorUpsert: () => {},
      onDescriptorRemoved: () => {},
    },
    supportsProjectless: () => true,
    runForSource: (from, run) => delivery.forSource(from, run),
    emit: () => {},
    logger: createTestLogger(),
  });
  const subscription = service.subscribe({ owner, filter: {}, syncEnabled: false });
  return { service, owner, subscription, current, sent };
}

test("going live releases only the held updates that are newer than the snapshot", async () => {
  const { service, owner, subscription, current, sent } = await observeWorkspaces();
  subscription.seed({
    workspaces: [workspace("stale"), workspace("changed")],
    emptyProjects: [],
  });

  // Both are described while the observer is still waiting for its snapshot response.
  current.set("stale", workspace("stale", { activityAt: "2026-03-01T11:00:00.000Z" }));
  current.set("changed", workspace("changed", { status: "running" }));
  await service.emitForWorkspaceIds(["stale", "changed"]);
  expect(sent).toEqual([]);

  subscription.goLive();

  expect(sent).toEqual([
    {
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: current.get("changed"),
        subscriptionId: owner.id,
      },
    },
  ]);
});

test("project removal deduplicates visible workspaces and skips deferred ones", async () => {
  const record = (id: string) =>
    createPersistedWorkspaceRecord({
      workspaceId: id,
      projectId: "project",
      kind: "local_checkout",
      cwd: "/tmp/" + id,
      displayName: id,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
  const forgotten: string[] = [];
  const { service, subscription, sent } = await observeWorkspaces(
    {
      listActive: async () => ["visible", "hidden", "deferred"].map(record),
      isBroadcastDeferred: (id) => id === "deferred",
      get: async (id) => record(id),
    },
    (id) => forgotten.push(id),
    async () => [
      {
        projectId: "project",
        projectDisplayName: "project",
        projectRootPath: "/repo",
        projectKind: "git",
      },
    ],
  );
  subscription.seed({
    workspaces: [
      workspace("visible"),
      workspace("archived"),
      workspace("other", { projectId: "unrelated" }),
    ],
    emptyProjects: [],
  });
  subscription.goLive();
  await service.emitForWorkspaceIds(["archived"]);
  expect(sent.shift()).toMatchObject({
    payload: { kind: "remove", id: "archived", emptyProject: { projectId: "project" } },
  });
  await service.applyProjectMutation({ kind: "remove", projectId: "project", project: null });
  expect(forgotten).toEqual(["visible", "hidden", "archived"]);
  await expect.poll(() => sent.length, { timeout: 10_000 }).toBe(2);
  expect(sent).toMatchObject(
    ["visible", "archived"].map((id) => ({
      type: "workspace_update",
      payload: { kind: "remove", id, removedProjectId: "project" },
    })),
  );
});
