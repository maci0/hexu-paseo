import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { Boards, postSchema, type Post } from "./server/board.js";
import {
  AntigravitySwarmBridge,
  type BoardMemberRecord,
  type SwarmBoardSnapshot,
  type WorkspaceAgentSummary,
} from "./server/swarm-bridge.js";

type Paseo = PluginServerContext["paseo"];
const SWARM_POLL_INTERVAL_MS = 1_200;

const workspace = z.object({ workspaceId: z.string().min(1) });
const threadRef = z.object({
  parentId: z.number().int().positive().optional(),
  threadId: z.number().int().positive().optional(),
});
const message = z.object({ text: z.string().trim().min(1).max(4000) }).extend(threadRef.shape);

const memberSchema = z.object({
  id: z.string(),
  name: z.string(),
  handle: z.string(),
  status: z.string(),
  role: z.string().optional(),
  model: z.string().optional(),
  task: z.string().optional(),
  swarmConversationId: z.string().optional(),
  coordinatorAgentId: z.string().optional(),
});

const swarmThreadSchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string().optional(),
  tasks: z.array(z.string()),
});

const swarmSchema = z.object({
  swarmId: z.string(),
  coordinatorAgentId: z.string(),
  title: z.string().optional(),
  goalTitle: z.string().optional(),
  goalLine: z.string().optional(),
  threads: z.array(swarmThreadSchema),
});

const watch = defineSubscription({
  name: "watch",
  permissions: "workspace.read",
  input: workspace,
  event: z.object({
    posts: z.array(postSchema),
    members: z.array(memberSchema).optional(),
    pinnedIds: z.array(z.number().int().positive()).optional(),
    swarm: swarmSchema.nullable().optional(),
    replace: z.boolean().optional(),
  }),
});

const post = defineRpc({
  name: "post",
  permissions: "workspace.write",
  input: workspace.extend(message.shape),
  output: z.object({ post: postSchema, failed: z.array(z.string()) }),
});

const remove = defineRpc({
  name: "delete",
  permissions: "workspace.manage",
  input: workspace.extend({ postId: z.number().int().positive(), confirm: z.literal(true) }),
  output: z.object({ postId: z.number() }),
});

const pin = defineRpc({
  name: "pin",
  permissions: "workspace.write",
  input: workspace.extend({
    postId: z.number().int().positive(),
    pinned: z.boolean(),
  }),
  output: z.object({
    pinnedIds: z.array(z.number().int().positive()),
  }),
});

function resolveParentId(input: { parentId?: number; threadId?: number }): number | undefined {
  return input.parentId ?? input.threadId;
}

function normalizeHandle(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function dedupeHandles(roster: BoardMemberRecord[]): BoardMemberRecord[] {
  const names = new Set<string>();
  const duplicates = new Set(["all", "", ...roster.map((member) => member.id)]);
  for (const { handle } of roster) {
    if (names.has(handle)) duplicates.add(handle);
    names.add(handle);
  }
  for (const member of roster) {
    if (duplicates.has(member.handle)) member.handle = member.id;
  }
  return roster;
}

async function listWorkspaceAgents(paseo: Paseo, workspaceId: string) {
  const summaries: WorkspaceAgentSummary[] = [];
  const roster: BoardMemberRecord[] = [];
  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await paseo.agents.list({
      scope: "active",
      filter: { workspaceId },
      page: { limit: 200, cursor },
    });
    for (const { agent } of entries) {
      if (agent.workspaceId !== workspaceId || agent.archivedAt || agent.background) continue;
      const name = agent.title?.trim() || agent.id;
      roster.push({
        id: agent.id,
        name,
        status: agent.status,
        handle: normalizeHandle(name),
      });
      summaries.push({
        id: agent.id,
        provider: agent.provider,
        title: agent.title,
        status: agent.status,
        nativeSessionId: agent.persistence?.sessionId ?? null,
      });
    }
    cursor = pageInfo.nextCursor ?? undefined;
  } while (cursor);
  return { roster, summaries };
}

function mergeMembers(
  base: BoardMemberRecord[],
  swarm: SwarmBoardSnapshot | null,
): BoardMemberRecord[] {
  if (!swarm) return dedupeHandles(base.map((m) => ({ ...m })));
  const byId = new Map<string, BoardMemberRecord>();
  for (const member of base) {
    byId.set(member.id, { ...member });
  }
  for (const sm of swarm.members) {
    const existing = byId.get(sm.id);
    if (existing) {
      byId.set(sm.id, {
        ...existing,
        role: sm.role ?? existing.role,
        model: sm.model ?? existing.model,
        task: sm.task ?? existing.task,
        swarmConversationId: sm.swarmConversationId ?? existing.swarmConversationId,
        coordinatorAgentId: sm.coordinatorAgentId ?? existing.coordinatorAgentId,
      });
    } else {
      byId.set(sm.id, { ...sm });
    }
  }
  return dedupeHandles([...byId.values()]);
}

function mergePosts(localPosts: Post[], swarm: SwarmBoardSnapshot | null): Post[] {
  if (!swarm || swarm.posts.length === 0) return localPosts;
  if (localPosts.length === 0) return swarm.posts;
  const combined = [...swarm.posts, ...localPosts];
  combined.sort((a, b) => {
    const timeDiff = Date.parse(a.time) - Date.parse(b.time);
    if (!Number.isNaN(timeDiff) && timeDiff !== 0) return timeDiff;
    return a.id - b.id;
  });
  return combined;
}

async function resolveRecipients(
  roster: BoardMemberRecord[],
  text: string,
  sender: string | null,
): Promise<{ ids: string[]; targets: Map<string, string> }> {
  // Only a leading address list wakes agents. Quoted messages and code stay inert.
  if (!text.startsWith("@")) return { ids: [], targets: new Map() };
  const addresses: string[] = [];
  for (const word of text.split(/\s+/)) {
    const match = /^@([\w-]+)[,:]?$/.exec(word);
    if (!match) break;
    addresses.push(match[1]!);
  }
  if (!addresses.length) return { ids: [], targets: new Map() };
  const ids = new Set<string>();
  const targets = new Map<string, string>();
  for (const address of addresses) {
    const name = address.toLowerCase();
    const direct = roster.find((m) => m.id === address || m.handle === name);
    let matches = roster;
    if (name !== "all") {
      matches = direct ? [direct] : roster.filter((m) => m.handle.replace(/-\d+$/, "") === name);
    }
    if (!matches.length) {
      throw new Error(`Unknown workspace address @${address}. Check the member list.`);
    }
    for (const member of matches) {
      if (member.id === sender) continue;
      ids.add(member.id);
      // Swarm workers live under their Paseo coordinator agent; route wakes there if needed.
      const deliveryAgentId =
        member.swarmConversationId &&
        member.coordinatorAgentId &&
        member.id !== member.coordinatorAgentId
          ? member.coordinatorAgentId
          : member.id;
      if (deliveryAgentId !== sender) {
        targets.set(deliveryAgentId, member.id);
      }
    }
  }
  return { ids: [...ids], targets };
}

async function checkWorkspace(paseo: Paseo, workspaceId: string) {
  if (!(await paseo.workspaces.ref(workspaceId).refresh()))
    throw new Error("Workspace unavailable");
}

function requireWorkspace(id: string | null) {
  if (!id) throw new Error("This agent has no workspace");
  return id;
}

export default function contribute(server: PluginServerContext) {
  const boards = new Boards(server.dataDir);
  const swarmBridge = new AntigravitySwarmBridge(server.dataDir);

  async function workspaceContext(paseo: Paseo, workspaceId: string) {
    const { roster, summaries } = await listWorkspaceAgents(paseo, workspaceId);
    const swarm = await swarmBridge.readForWorkspace(summaries);
    const members = mergeMembers(roster, swarm);
    return { members, swarm, summaries };
  }

  async function publish(
    paseo: Paseo,
    workspaceId: string,
    input: Pick<Post, "agentId" | "author" | "text" | "parentId">,
    signal?: AbortSignal,
  ) {
    const { members, swarm } = await workspaceContext(paseo, workspaceId);
    const { ids, targets } = await resolveRecipients(members, input.text, input.agentId);
    const allowParentId =
      input.parentId !== undefined &&
      Boolean(swarm?.posts.some((post) => post.id === input.parentId));
    const saved = await boards.append(
      workspaceId,
      { ...input, recipients: ids },
      { allowParentId, signal },
    );
    const deliveryIds = [...targets.keys()];
    const replyTag = saved.parentId ? ` (reply in thread #${saved.parentId})` : "";
    const delivery = await Promise.allSettled(
      deliveryIds.map((id) =>
        paseo.agents
          .ref(id)
          .send(
            `[Workspace board #${saved.id}${replyTag} from ${saved.author}] ${saved.text}\nReply publicly with post_workspace_board if needed; no acknowledgement.`,
            { activeTurnBehavior: "queue", sourceAgentId: input.agentId ?? undefined },
          ),
      ),
    );
    const failed = deliveryIds.filter((_, i) => delivery[i]?.status === "rejected");
    return { post: saved, failed };
  }

  server.handle(watch, async ({ workspaceId }, { paseo, push, signal }) => {
    await checkWorkspace(paseo, workspaceId);
    const { members, swarm, summaries } = await workspaceContext(paseo, workspaceId);
    let lastSwarmStamp = swarm?.stamp ?? null;
    let initial = true;
    const unsubscribe = await boards.watch(workspaceId, async ({ posts, pinnedIds }) => {
      const snapshot = initial;
      initial = false;
      if (snapshot) {
        await push({
          posts: mergePosts(posts, swarm),
          members,
          pinnedIds: pinnedIds ?? [],
          ...(swarm ? { swarm: swarm.metadata } : {}),
        });
      } else {
        await push({
          posts,
          ...(pinnedIds !== undefined ? { pinnedIds } : {}),
        });
      }
    });

    const hasAntigravity = summaries.some(
      (agent) => !agent.provider || agent.provider === "antigravity",
    );
    let timer: ReturnType<typeof setInterval> | null = null;
    let polling = false;
    if (hasAntigravity && !signal.aborted) {
      timer = setInterval(async () => {
        if (polling || signal.aborted) return;
        polling = true;
        try {
          const next = await workspaceContext(paseo, workspaceId);
          const nextStamp = next.swarm?.stamp ?? null;
          if (nextStamp !== lastSwarmStamp) {
            lastSwarmStamp = nextStamp;
            const local = await boards.readState(workspaceId);
            await push({
              posts: mergePosts(local.posts, next.swarm),
              members: next.members,
              pinnedIds: local.pinnedIds,
              swarm: next.swarm?.metadata ?? null,
              replace: true,
            });
          }
        } catch {
          // Ignore transient polling failures; next tick retries.
        } finally {
          polling = false;
        }
      }, SWARM_POLL_INTERVAL_MS);
    }

    return () => {
      if (timer) clearInterval(timer);
      unsubscribe();
    };
  });

  server.handle(post, async ({ workspaceId, text, parentId, threadId }, { account, paseo }) => {
    await checkWorkspace(paseo, workspaceId);
    return publish(paseo, workspaceId, {
      agentId: null,
      author: account.label,
      text,
      parentId: resolveParentId({ parentId, threadId }),
    });
  });

  server.handle(remove, async ({ workspaceId, postId }, { paseo }) => {
    await checkWorkspace(paseo, workspaceId);
    await boards.remove(workspaceId, postId);
    return { postId };
  });

  server.handle(pin, async ({ workspaceId, postId, pinned }, { paseo }) => {
    await checkWorkspace(paseo, workspaceId);
    const { swarm } = await workspaceContext(paseo, workspaceId);
    const allowPostId = Boolean(swarm?.posts.some((entry) => entry.id === postId));
    const pinnedIds = await boards.setPinned(workspaceId, postId, pinned, { allowPostId });
    return { pinnedIds };
  });

  const readBoard = defineAgentTool({
    name: "read_workspace_board",
    description:
      "Read this workspace's shared board: agent handles, pinned post IDs, and recent posts, one thread, or the next page after a post number.",
    input: z.object({
      after: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(1).max(50).optional(),
      parentId: z.number().int().positive().optional(),
      threadId: z.number().int().positive().optional(),
    }),
    async execute({ after, limit = 20, parentId, threadId }, { agent, paseo }) {
      const workspaceId = requireWorkspace(agent.workspaceId);
      const [local, ctx] = await Promise.all([
        boards.readState(workspaceId),
        workspaceContext(paseo, workspaceId),
      ]);
      const allPosts = mergePosts(local.posts, ctx.swarm);
      const filterThread = resolveParentId({ parentId, threadId });
      const scoped =
        filterThread !== undefined
          ? allPosts.filter((p) => p.id === filterThread || p.parentId === filterThread)
          : allPosts;
      const page =
        after === undefined
          ? scoped.slice(-limit)
          : scoped.filter((p) => p.id > after).slice(0, limit);
      return {
        structuredContent: {
          self: agent.id,
          members: ctx.members,
          posts: page,
          pinnedIds: local.pinnedIds,
          ...(ctx.swarm ? { swarm: ctx.swarm.metadata } : {}),
          oldest: scoped[0]?.id ?? 0,
          latest: scoped.at(-1)?.id ?? 0,
        },
      };
    },
  });

  const postBoard = defineAgentTool({
    name: "post_workspace_board",
    description:
      "Share a brief, blocker or result in this workspace. parentId (or threadId) replies in a thread. Start with @handle, @group (numbered workers), or @all to queue turns for those agents; read_workspace_board lists handles. Check failed deliveries before retrying.",
    input: message,
    async execute({ text, parentId, threadId }, { agent, paseo, signal }) {
      return {
        structuredContent: await publish(
          paseo,
          requireWorkspace(agent.workspaceId),
          {
            agentId: agent.id,
            author: agent.title || agent.id,
            text,
            parentId: resolveParentId({ parentId, threadId }),
          },
          signal,
        ),
      };
    },
  });

  const pinBoard = defineAgentTool({
    name: "pin_workspace_board",
    description: "Pin or unpin a post on this workspace's board.",
    input: z.object({
      postId: z.number().int().positive(),
      pinned: z.boolean().default(true),
    }),
    async execute({ postId, pinned }, { agent, paseo, signal }) {
      const workspaceId = requireWorkspace(agent.workspaceId);
      const { swarm } = await workspaceContext(paseo, workspaceId);
      const allowPostId = Boolean(swarm?.posts.some((entry) => entry.id === postId));
      const pinnedIds = await boards.setPinned(workspaceId, postId, pinned, {
        allowPostId,
        signal,
      });
      return { structuredContent: { pinnedIds } };
    },
  });

  return server.addHook("agent.open.before", async ({ request }) => {
    const { capabilities } = request;
    if (!request.workspaceId || !capabilities.tools || request.purpose !== "interactive") return;
    const blocked = new Set(capabilities.disabledTools);
    if (blocked.has("list_agents")) return;
    const offered = blocked.has("send_agent_prompt")
      ? [readBoard]
      : [readBoard, postBoard, pinBoard];
    const tools = offered.filter((tool) => !blocked.has(tool.name));
    return { ...request, tools: [...request.tools, ...tools] };
  });
}
