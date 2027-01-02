import { describe, expect, it } from "vitest";

import type {
  AgentRecordChange,
  AgentRecordChangeListener,
  AgentStorage,
  StoredAgentRecord,
} from "./agent-storage.js";
import type { PersistedWorkspaceRecord, WorkspaceRegistry } from "../workspace-registry.js";
import { subscribeAgentTitleChanges, type AgentTitlePublisher } from "./title-events.js";

function makeAgent(overrides: Partial<StoredAgentRecord> = {}): StoredAgentRecord {
  return {
    id: "agent-1",
    provider: "codex",
    cwd: "/workspace/project",
    workspaceId: "ws-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    title: "Initial title",
    labels: {},
    metadata: {},
    lastStatus: "idle",
    config: null,
    ...overrides,
  };
}

function makeWorkspace(
  overrides: Partial<PersistedWorkspaceRecord> = {},
): PersistedWorkspaceRecord {
  return {
    workspaceId: "ws-1",
    projectId: "proj-1",
    cwd: "/workspace/project",
    kind: "local_checkout",
    displayName: "Project",
    title: null,
    branch: null,
    worktreeRoot: null,
    baseBranch: null,
    isPaseoOwnedWorktree: false,
    isPaseoOwnedDirectory: false,
    mainRepoRoot: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    autoArchivedChangeRequestUrl: null,
    pinnedAt: null,
    metadata: {},
    background: false,
    ...overrides,
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function createHarness(options?: {
  agents?: StoredAgentRecord[];
  workspaces?: PersistedWorkspaceRecord[];
  getAgent?: (agentId: string) => Promise<StoredAgentRecord | null>;
  getWorkspace?: (workspaceId: string) => Promise<PersistedWorkspaceRecord | null>;
  publish?: (workspaceId: string, agentId: string) => boolean;
  onError?: () => void;
}) {
  const agents = new Map<string, StoredAgentRecord>(
    (options?.agents ?? []).map((record) => [record.id, record]),
  );
  const workspaceMap = new Map<string, PersistedWorkspaceRecord>(
    (options?.workspaces ?? []).map((record) => [record.workspaceId, record]),
  );
  const listeners = new Set<AgentRecordChangeListener>();
  const retainedListeners: AgentRecordChangeListener[] = [];
  const storageGetCalls: string[] = [];
  const workspaceGetCalls: string[] = [];
  const publishedCalls: unknown[][] = [];
  const errorCalls: unknown[][] = [];
  let unsubscribeCount = 0;

  const storage: Pick<AgentStorage, "onRecordChange" | "get"> = {
    onRecordChange(listener) {
      listeners.add(listener);
      retainedListeners.push(listener);
      return () => {
        unsubscribeCount += 1;
        listeners.delete(listener);
      };
    },
    async get(agentId) {
      storageGetCalls.push(agentId);
      if (options?.getAgent) return options.getAgent(agentId);
      return agents.get(agentId) ?? null;
    },
  };

  const workspaces: Pick<WorkspaceRegistry, "get"> = {
    async get(workspaceId) {
      workspaceGetCalls.push(workspaceId);
      if (options?.getWorkspace) return options.getWorkspace(workspaceId);
      return workspaceMap.get(workspaceId) ?? null;
    },
  };

  const publisher: AgentTitlePublisher = {
    publishAgentTitleChanged(...args) {
      publishedCalls.push(args);
      const [workspaceId, agentId] = args;
      return options?.publish ? options.publish(workspaceId, agentId) : true;
    },
  };

  const onError = (...args: unknown[]) => {
    errorCalls.push(args);
    options?.onError?.();
  };

  const dispose = subscribeAgentTitleChanges(storage, workspaces, publisher, onError);

  return {
    agents,
    workspaceMap,
    storageGetCalls,
    workspaceGetCalls,
    publishedCalls,
    errorCalls,
    get unsubscribeCount() {
      return unsubscribeCount;
    },
    emit(change: AgentRecordChange) {
      for (const listener of Array.from(listeners)) {
        listener(change);
      }
    },
    emitRetained(change: AgentRecordChange) {
      for (const listener of retainedListeners) {
        listener(change);
      }
    },
    dispose,
  };
}

describe("subscribeAgentTitleChanges", () => {
  it("publishes only workspaceId and agentId when a workspace agent title changes", async () => {
    const initial = makeAgent({ title: null });
    const renamed = makeAgent({ title: "Top secret title" });
    const cleared = makeAgent({ title: null });
    const harness = createHarness({
      agents: [renamed],
      workspaces: [makeWorkspace()],
    });

    harness.emit({ previous: initial, next: renamed });
    await flushMicrotasks();

    harness.agents.set(cleared.id, cleared);
    harness.emit({ previous: renamed, next: cleared });
    await flushMicrotasks();

    const fromUndefined = makeAgent({ title: undefined });
    const toExplicit = makeAgent({ title: "Explicit title" });
    harness.agents.set(toExplicit.id, toExplicit);
    harness.emit({ previous: fromUndefined, next: toExplicit });
    await flushMicrotasks();

    expect(harness.publishedCalls).toEqual([
      ["ws-1", "agent-1"],
      ["ws-1", "agent-1"],
      ["ws-1", "agent-1"],
    ]);
    expect(harness.publishedCalls.every((args) => args.length === 2)).toBe(true);
    expect(JSON.stringify(harness.publishedCalls)).not.toContain("Top secret title");
    expect(JSON.stringify(harness.publishedCalls)).not.toContain("Explicit title");
    expect(harness.errorCalls).toEqual([]);
  });

  it("filters creates, deletes, unchanged titles, internal records, and absent or mismatched scope before any lookup", async () => {
    const base = makeAgent({ title: "Alpha" });
    const harness = createHarness({
      agents: [base],
      workspaces: [makeWorkspace({ workspaceId: "ws-1" }), makeWorkspace({ workspaceId: "ws-2" })],
    });

    const filteredChanges: AgentRecordChange[] = [
      // Create
      { previous: null, next: makeAgent({ title: "Created" }) },
      // Delete
      { previous: makeAgent({ title: "Deleted" }), next: null },
      // Unchanged title (including null/undefined equivalence)
      { previous: makeAgent({ title: "Alpha" }), next: makeAgent({ title: "Alpha" }) },
      { previous: makeAgent({ title: null }), next: makeAgent({ title: null }) },
      { previous: makeAgent({ title: undefined }), next: makeAgent({ title: undefined }) },
      { previous: makeAgent({ title: undefined }), next: makeAgent({ title: null }) },
      { previous: makeAgent({ title: null }), next: makeAgent({ title: undefined }) },
      // Internal on either side
      {
        previous: makeAgent({ title: "Alpha", internal: true }),
        next: makeAgent({ title: "Beta", internal: true }),
      },
      {
        previous: makeAgent({ title: "Alpha", internal: false }),
        next: makeAgent({ title: "Beta", internal: true }),
      },
      {
        previous: makeAgent({ title: "Alpha", internal: true }),
        next: makeAgent({ title: "Beta", internal: false }),
      },
      // Absent scope
      {
        previous: makeAgent({ workspaceId: undefined, title: "Alpha" }),
        next: makeAgent({ workspaceId: undefined, title: "Beta" }),
      },
      {
        previous: makeAgent({ workspaceId: "", title: "Alpha" }),
        next: makeAgent({ workspaceId: "", title: "Beta" }),
      },
      {
        previous: makeAgent({ workspaceId: "   ", title: "Alpha" }),
        next: makeAgent({ workspaceId: "   ", title: "Beta" }),
      },
      {
        previous: makeAgent({ workspaceId: "ws-1", title: "Alpha" }),
        next: makeAgent({ workspaceId: undefined, title: "Beta" }),
      },
      {
        previous: makeAgent({ workspaceId: undefined, title: "Alpha" }),
        next: makeAgent({ workspaceId: "ws-1", title: "Beta" }),
      },
      // Mismatched scope or agent id
      {
        previous: makeAgent({ workspaceId: "ws-1", title: "Alpha" }),
        next: makeAgent({ workspaceId: "ws-2", title: "Beta" }),
      },
      {
        previous: makeAgent({ id: "agent-1", title: "Alpha" }),
        next: makeAgent({ id: "agent-2", title: "Beta" }),
      },
      {
        previous: makeAgent({ id: "   ", title: "Alpha" }),
        next: makeAgent({ id: "   ", title: "Beta" }),
      },
    ];

    for (const change of filteredChanges) {
      harness.emit(change);
    }
    await flushMicrotasks();

    expect(harness.workspaceGetCalls).toEqual([]);
    expect(harness.storageGetCalls).toEqual([]);
    expect(harness.publishedCalls).toEqual([]);
    expect(harness.errorCalls).toEqual([]);
  });

  it("drops updates when the workspace is missing or returns a mismatched workspaceId", async () => {
    const previous = makeAgent({ title: "Alpha" });
    const next = makeAgent({ title: "Beta" });

    const missingWorkspace = createHarness({
      agents: [next],
      workspaces: [],
    });
    missingWorkspace.emit({ previous, next });
    await flushMicrotasks();

    expect(missingWorkspace.workspaceGetCalls).toEqual(["ws-1"]);
    expect(missingWorkspace.storageGetCalls).toEqual([]);
    expect(missingWorkspace.publishedCalls).toEqual([]);
    expect(missingWorkspace.errorCalls).toEqual([]);

    const mismatchedWorkspace = createHarness({
      agents: [next],
      getWorkspace: async () => makeWorkspace({ workspaceId: "ws-other" }),
    });
    mismatchedWorkspace.emit({ previous, next });
    await flushMicrotasks();

    expect(mismatchedWorkspace.workspaceGetCalls).toEqual(["ws-1"]);
    expect(mismatchedWorkspace.storageGetCalls).toEqual([]);
    expect(mismatchedWorkspace.publishedCalls).toEqual([]);
    expect(mismatchedWorkspace.errorCalls).toEqual([]);
  });

  it("verifies current agent membership after the async workspace lookup settles", async () => {
    const scenarios: Array<{
      name: string;
      mutate: (agents: Map<string, StoredAgentRecord>) => void;
    }> = [
      {
        name: "deleted during lookup",
        mutate: (agents) => {
          agents.delete("agent-1");
        },
      },
      {
        name: "moved to another workspace during lookup",
        mutate: (agents) => {
          agents.set("agent-1", makeAgent({ workspaceId: "ws-2", title: "Beta" }));
        },
      },
      {
        name: "lost workspaceId during lookup",
        mutate: (agents) => {
          agents.set("agent-1", makeAgent({ workspaceId: undefined, title: "Beta" }));
        },
      },
      {
        name: "marked internal during lookup",
        mutate: (agents) => {
          agents.set("agent-1", makeAgent({ internal: true, title: "Beta" }));
        },
      },
      {
        name: "storage returned mismatched agent id",
        mutate: (agents) => {
          agents.set("agent-1", makeAgent({ id: "agent-other", title: "Beta" }));
        },
      },
    ];

    for (const scenario of scenarios) {
      const workspaceLookup = createDeferred<PersistedWorkspaceRecord | null>();
      const previous = makeAgent({ title: "Alpha" });
      const next = makeAgent({ title: "Beta" });
      const harness = createHarness({
        agents: [next],
        getWorkspace: () => workspaceLookup.promise,
      });

      harness.emit({ previous, next });
      await flushMicrotasks();

      // Membership re-read must wait until the async workspace lookup completes.
      expect(harness.storageGetCalls, scenario.name).toEqual([]);

      scenario.mutate(harness.agents);
      workspaceLookup.resolve(makeWorkspace({ workspaceId: "ws-1" }));
      await flushMicrotasks();

      expect(harness.storageGetCalls, scenario.name).toEqual(["agent-1"]);
      expect(harness.publishedCalls, scenario.name).toEqual([]);
      expect(harness.errorCalls, scenario.name).toEqual([]);
    }
  });

  it("reports rejected publications with no arguments and keeps processing subsequent updates", async () => {
    const firstNext = makeAgent({ title: "First secret title" });
    const secondNext = makeAgent({ title: "Second secret title" });
    const responses = [false, true];
    const harness = createHarness({
      agents: [firstNext],
      workspaces: [makeWorkspace()],
      publish: () => responses.shift() ?? true,
    });

    harness.emit({ previous: makeAgent({ title: "Before" }), next: firstNext });
    await flushMicrotasks();

    expect(harness.publishedCalls).toEqual([["ws-1", "agent-1"]]);
    expect(harness.errorCalls).toEqual([[]]);

    harness.agents.set(secondNext.id, secondNext);
    harness.emit({ previous: firstNext, next: secondNext });
    await flushMicrotasks();

    expect(harness.publishedCalls).toEqual([
      ["ws-1", "agent-1"],
      ["ws-1", "agent-1"],
    ]);
    expect(harness.errorCalls).toEqual([[]]);
  });

  it("calls onError with no arguments when lookups or publisher fail and never leaks titles", async () => {
    const secretTitle = "Private customer incident title";
    const previous = makeAgent({ title: "Before" });
    const next = makeAgent({ title: secretTitle });

    const workspaceFailure = createHarness({
      agents: [next],
      getWorkspace: async () => {
        throw new Error(`workspace lookup failed for ${secretTitle}`);
      },
    });
    workspaceFailure.emit({ previous, next });
    await flushMicrotasks();

    expect(workspaceFailure.publishedCalls).toEqual([]);
    expect(workspaceFailure.errorCalls).toEqual([[]]);
    expect(JSON.stringify(workspaceFailure.errorCalls)).not.toContain(secretTitle);

    const storageFailure = createHarness({
      workspaces: [makeWorkspace()],
      getAgent: async () => {
        throw new Error(`storage lookup failed for ${secretTitle}`);
      },
    });
    storageFailure.emit({ previous, next });
    await flushMicrotasks();

    expect(storageFailure.publishedCalls).toEqual([]);
    expect(storageFailure.errorCalls).toEqual([[]]);

    const publishThrow = createHarness({
      agents: [next],
      workspaces: [makeWorkspace()],
      publish: () => {
        throw new Error(`publish failed for ${secretTitle}`);
      },
      onError: () => {
        throw new Error("onError throw must not escape");
      },
    });
    publishThrow.emit({ previous, next });
    await flushMicrotasks();

    expect(publishThrow.errorCalls).toEqual([[]]);
  });

  it("handles disposal idempotently and cancels in-flight lookups on resolve or reject", async () => {
    const previous = makeAgent({ title: "Before" });
    const next = makeAgent({ title: "After" });

    // Disposed before any event and idempotent across repeated calls.
    const idleHarness = createHarness({
      agents: [next],
      workspaces: [makeWorkspace()],
    });
    idleHarness.dispose();
    idleHarness.dispose();
    idleHarness.emitRetained({ previous, next });
    await flushMicrotasks();

    expect(idleHarness.unsubscribeCount).toBe(1);
    expect(idleHarness.workspaceGetCalls).toEqual([]);
    expect(idleHarness.storageGetCalls).toEqual([]);
    expect(idleHarness.publishedCalls).toEqual([]);
    expect(idleHarness.errorCalls).toEqual([]);

    // Disposed while workspace lookup is pending (resolves later).
    const pendingWorkspaceResolve = createDeferred<PersistedWorkspaceRecord | null>();
    const wsResolveHarness = createHarness({
      agents: [next],
      getWorkspace: () => pendingWorkspaceResolve.promise,
    });
    wsResolveHarness.emit({ previous, next });
    wsResolveHarness.dispose();
    pendingWorkspaceResolve.resolve(makeWorkspace());
    await flushMicrotasks();

    expect(wsResolveHarness.storageGetCalls).toEqual([]);
    expect(wsResolveHarness.publishedCalls).toEqual([]);
    expect(wsResolveHarness.errorCalls).toEqual([]);

    // Disposed while workspace lookup is pending (rejects later).
    const pendingWorkspaceReject = createDeferred<PersistedWorkspaceRecord | null>();
    const wsRejectHarness = createHarness({
      agents: [next],
      getWorkspace: () => pendingWorkspaceReject.promise,
    });
    wsRejectHarness.emit({ previous, next });
    wsRejectHarness.dispose();
    pendingWorkspaceReject.reject(new Error("database closed"));
    await flushMicrotasks();

    expect(wsRejectHarness.publishedCalls).toEqual([]);
    expect(wsRejectHarness.errorCalls).toEqual([]);

    // Disposed while storage membership lookup is pending (resolves later).
    const pendingAgentResolve = createDeferred<StoredAgentRecord | null>();
    const agentResolveHarness = createHarness({
      workspaces: [makeWorkspace()],
      getAgent: () => pendingAgentResolve.promise,
    });
    agentResolveHarness.emit({ previous, next });
    await flushMicrotasks();
    expect(agentResolveHarness.storageGetCalls).toEqual(["agent-1"]);

    agentResolveHarness.dispose();
    pendingAgentResolve.resolve(next);
    await flushMicrotasks();

    expect(agentResolveHarness.publishedCalls).toEqual([]);
    expect(agentResolveHarness.errorCalls).toEqual([]);

    // Disposed while storage membership lookup is pending (rejects later).
    const pendingAgentReject = createDeferred<StoredAgentRecord | null>();
    const agentRejectHarness = createHarness({
      workspaces: [makeWorkspace()],
      getAgent: () => pendingAgentReject.promise,
    });
    agentRejectHarness.emit({ previous, next });
    await flushMicrotasks();
    expect(agentRejectHarness.storageGetCalls).toEqual(["agent-1"]);

    agentRejectHarness.dispose();
    pendingAgentReject.reject(new Error("database closed"));
    await flushMicrotasks();

    expect(agentRejectHarness.publishedCalls).toEqual([]);
    expect(agentRejectHarness.errorCalls).toEqual([]);
  });
});
