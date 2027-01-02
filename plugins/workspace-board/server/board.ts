import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

export const SWARM_POST_ID_BASE = 1_000_000;

export const postSchema = z.object({
  id: z.number().int().positive(),
  time: z.string(),
  author: z.string(),
  agentId: z.string().nullable(),
  recipients: z.array(z.string()),
  text: z.string(),
  parentId: z.number().int().positive().optional(),
  kind: z.string().optional(),
  swarmSeq: z.number().int().positive().optional(),
  swarmId: z.string().optional(),
  swarmThreadId: z.string().optional(),
});
export type Post = z.infer<typeof postSchema>;

export interface BoardSnapshot {
  posts: Post[];
  pinnedIds: number[];
}

export interface BoardEvent {
  posts: Post[];
  pinnedIds?: number[];
}

type Listener = (event: BoardEvent) => Promise<void>;

const fileSchemaV1 = z.object({
  version: z.literal(1),
  workspaceId: z.string(),
  posts: z.array(postSchema),
});

const fileSchemaV2 = z.object({
  version: z.literal(2),
  workspaceId: z.string(),
  posts: z.array(postSchema),
  pinnedIds: z.array(z.number().int().positive()).default([]),
});

const fileSchema = z.union([fileSchemaV1, fileSchemaV2]);
const capacity = 250;

export interface AppendOptions {
  allowParentId?: boolean;
  signal?: AbortSignal;
}

export interface PinOptions {
  allowPostId?: boolean;
  signal?: AbortSignal;
}

export class Boards {
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(private readonly directory: string) {}

  private file(workspaceId: string) {
    const name = createHash("sha256").update(workspaceId).digest("hex");
    return path.join(this.directory, `${name}.json`);
  }

  // Serialize snapshot + listener registration with writes so a racing post appears exactly once.
  private async ordered<T>(workspaceId: string, run: () => Promise<T>) {
    const operation = (this.pending.get(workspaceId) ?? Promise.resolve()).then(run, run);
    this.pending.set(workspaceId, operation);
    try {
      return await operation;
    } finally {
      if (this.pending.get(workspaceId) === operation) this.pending.delete(workspaceId);
    }
  }

  private async writeSnapshot(
    workspaceId: string,
    snapshot: BoardSnapshot,
    signal?: AbortSignal,
  ): Promise<void> {
    const file = this.file(workspaceId);
    const temp = `${file}.${randomUUID()}.tmp`;
    const payload = {
      version: 2 as const,
      workspaceId,
      posts: snapshot.posts,
      pinnedIds: snapshot.pinnedIds,
    };
    try {
      await writeFile(temp, JSON.stringify(payload), {
        flag: "wx",
        mode: 0o600,
        signal,
      });
      await rename(temp, file);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  }

  async readState(workspaceId: string): Promise<BoardSnapshot> {
    let raw: string;
    try {
      raw = await readFile(this.file(workspaceId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { posts: [], pinnedIds: [] };
      }
      throw error;
    }
    const board = fileSchema.parse(JSON.parse(raw));
    if (board.workspaceId !== workspaceId) throw new Error("Board belongs to another workspace");
    const pinnedIds = board.version === 2 ? [...new Set(board.pinnedIds)] : [];
    return { posts: board.posts, pinnedIds };
  }

  async read(workspaceId: string): Promise<Post[]> {
    return (await this.readState(workspaceId)).posts;
  }

  watch(workspaceId: string, push: Listener) {
    return this.ordered(workspaceId, async () => {
      const state = await this.readState(workspaceId);
      await push({ posts: state.posts, pinnedIds: state.pinnedIds });
      const listeners = this.listeners.get(workspaceId) ?? new Set<Listener>();
      this.listeners.set(workspaceId, listeners);
      listeners.add(push);
      return () => {
        listeners.delete(push);
        if (!listeners.size) this.listeners.delete(workspaceId);
      };
    });
  }

  append(
    workspaceId: string,
    input: Omit<Post, "id" | "time">,
    signalOrOptions?: AbortSignal | AppendOptions,
  ) {
    const options: AppendOptions =
      signalOrOptions && "aborted" in signalOrOptions
        ? { signal: signalOrOptions }
        : (signalOrOptions ?? {});
    return this.ordered(workspaceId, async () => {
      const { posts, pinnedIds } = await this.readState(workspaceId);
      let parentId = input.parentId;
      if (parentId !== undefined) {
        const target = posts.find((candidate) => candidate.id === parentId);
        if (target) {
          // Keep threads flat under the root post.
          parentId = target.parentId ?? target.id;
        } else if (!options.allowParentId) {
          throw new Error(`Cannot reply to missing board post #${parentId}.`);
        }
      }
      const nextId = (posts.at(-1)?.id ?? 0) + 1;
      const post: Post = {
        ...input,
        ...(parentId !== undefined ? { parentId } : {}),
        id: nextId,
        time: new Date().toISOString(),
      };
      posts.push(post);
      let nextPinned = pinnedIds;
      if (posts.length > capacity) {
        const pinnedSet = new Set(pinnedIds);
        const dropIndex = posts.findIndex((entry) => !pinnedSet.has(entry.id));
        const removed = posts.splice(dropIndex >= 0 ? dropIndex : 0, 1)[0];
        if (removed && pinnedSet.has(removed.id)) {
          nextPinned = pinnedIds.filter((id) => id !== removed.id);
        }
      }
      await this.writeSnapshot(workspaceId, { posts, pinnedIds: nextPinned }, options.signal);
      for (const push of this.listeners.get(workspaceId) ?? []) {
        void push({ posts: [post] }).catch((error) => console.error("Board update failed", error));
      }
      return post;
    });
  }

  // Keep the ID for replies and the next append, even when deleting the newest post.
  remove(workspaceId: string, postId: number): Promise<void> {
    return this.ordered(workspaceId, async () => {
      const { posts, pinnedIds } = await this.readState(workspaceId);
      const post = posts.find((item) => item.id === postId);
      if (!post) throw new Error("Board post unavailable.");
      Object.assign(post, { text: "[deleted]", recipients: [], author: "", agentId: null });
      const next = pinnedIds.filter((id) => id !== postId);
      await this.writeSnapshot(workspaceId, { posts, pinnedIds: next });
      for (const push of this.listeners.get(workspaceId) ?? []) {
        void push({ posts: [post], pinnedIds: next }).catch((error) =>
          console.error("Board update failed", error),
        );
      }
    });
  }

  setPinned(
    workspaceId: string,
    postId: number,
    pinned: boolean,
    options?: PinOptions,
  ): Promise<number[]> {
    return this.ordered(workspaceId, async () => {
      const { posts, pinnedIds } = await this.readState(workspaceId);
      if (pinned) {
        const exists = posts.some((post) => post.id === postId) || options?.allowPostId === true;
        if (!exists) {
          throw new Error(`Cannot pin missing board post #${postId}.`);
        }
      }
      let nextPinned = pinnedIds;
      if (!pinned) {
        nextPinned = pinnedIds.filter((id) => id !== postId);
      } else if (!pinnedIds.includes(postId)) {
        nextPinned = [postId, ...pinnedIds];
      }
      if (
        nextPinned.length !== pinnedIds.length ||
        nextPinned.some((id, index) => id !== pinnedIds[index])
      ) {
        await this.writeSnapshot(workspaceId, { posts, pinnedIds: nextPinned }, options?.signal);
        for (const push of this.listeners.get(workspaceId) ?? []) {
          void push({ posts: [], pinnedIds: nextPinned }).catch((error) =>
            console.error("Board pin update failed", error),
          );
        }
      }
      return nextPinned;
    });
  }
}
