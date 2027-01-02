import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { SWARM_POST_ID_BASE, type Post } from "./board.js";

const MAX_SWARM_POSTS = 250;

export interface SwarmThreadInfo {
  id: string;
  title: string;
  goal?: string;
  tasks: string[];
}

export interface SwarmBoardMetadata {
  swarmId: string;
  coordinatorAgentId: string;
  title?: string;
  goalTitle?: string;
  goalLine?: string;
  threads: SwarmThreadInfo[];
}

export interface BoardMemberRecord {
  id: string;
  name: string;
  handle: string;
  status: string;
  role?: string;
  model?: string;
  task?: string;
  swarmConversationId?: string;
  coordinatorAgentId?: string;
}

export interface SwarmBoardSnapshot {
  metadata: SwarmBoardMetadata;
  members: BoardMemberRecord[];
  posts: Post[];
  stamp: string;
}

export interface WorkspaceAgentSummary {
  id: string;
  provider?: string;
  title?: string | null;
  status: string;
  nativeSessionId?: string | null;
}

function isSafeId(id: string): boolean {
  return id.length > 0 && id !== "." && id !== ".." && !/[\\/]/.test(id) && !id.includes("\0");
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeHandle(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function normalizeSwarmTimestamp(raw: unknown, fallbackIso: string): string {
  const value = trimmedString(raw);
  if (!value) return fallbackIso;
  if (/^\d{4}-\d{2}-\d{2}T/.test(value)) {
    return Number.isNaN(Date.parse(value)) ? fallbackIso : value;
  }
  const spaceIso = value.replace(" ", "T");
  const candidate = /[zZ]|[+-]\d{2}:\d{2}$/.test(spaceIso) ? spaceIso : `${spaceIso}Z`;
  return Number.isNaN(Date.parse(candidate)) ? fallbackIso : candidate;
}

function swarmMemberStatus(item: Record<string, unknown>): string {
  const phase = trimmedString(item.phase);
  const desired = trimmedString(item.desired_state);
  const wakeMode = trimmedString(item.wake_mode);
  if (item.killed === true || phase === "KILLED" || desired === "KILLED") return "killed";
  if (phase === "STOPPED" || desired === "STOPPED") return "stopped";
  if (wakeMode === "working") return "working";
  return "waiting";
}

function leadingAddresses(text: string): string[] {
  if (!text.startsWith("@")) return [];
  const out: string[] = [];
  for (const word of text.split(/\s+/)) {
    const match = /^@([\w-]+)[,:]?$/.exec(word);
    if (!match) break;
    out.push(match[1]!.toLowerCase());
  }
  return out;
}

export async function discoverAntigravityAppDataDirs(
  pluginDataDir: string,
  extraDirs: readonly string[] = [],
): Promise<string[]> {
  const candidates = new Set<string>();
  for (const dir of extraDirs) {
    const clean = dir.trim();
    if (clean) candidates.add(path.resolve(clean));
  }
  const envExtra = process.env.PASEO_ANTIGRAVITY_APP_DATA_DIRS;
  if (envExtra) {
    for (const part of envExtra.split(path.delimiter)) {
      const clean = part.trim();
      if (clean) candidates.add(path.resolve(clean));
    }
  }
  if (process.env.ANTIGRAVITY_HOME?.trim()) {
    candidates.add(path.resolve(process.env.ANTIGRAVITY_HOME.trim()));
  }
  candidates.add(path.join(homedir(), ".gemini", "antigravity-cli"));

  const paseoHomes = new Set<string>();
  if (pluginDataDir) {
    paseoHomes.add(path.resolve(pluginDataDir, "..", ".."));
  }
  if (process.env.PASEO_HOME?.trim()) {
    paseoHomes.add(path.resolve(process.env.PASEO_HOME.trim()));
  }
  for (const paseoHome of paseoHomes) {
    const homesDir = path.join(paseoHome, "paseo-subscriptions", "data", "homes");
    try {
      const entries = await readdir(homesDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name.startsWith("antigravity-")) {
          candidates.add(path.join(homesDir, entry.name, ".gemini", "antigravity-cli"));
        }
      }
    } catch {
      // No subscription homes directory.
    }
  }
  return [...candidates];
}

interface ParsedMembersFile {
  title?: string;
  entries: Array<{
    name: string;
    conversationId: string;
    role: string;
    status: string;
    model?: string;
  }>;
}

function parseMembersFile(raw: unknown): ParsedMembersFile | null {
  if (!isRecord(raw)) return null;
  const membersObj = raw.members;
  if (!isRecord(membersObj)) return null;
  const entries: ParsedMembersFile["entries"] = [];
  for (const [key, value] of Object.entries(membersObj)) {
    if (!isRecord(value)) continue;
    const conversationId = trimmedString(value.conversation_id);
    if (!conversationId || !isSafeId(conversationId)) continue;
    const name = trimmedString(value.name) ?? trimmedString(key);
    if (!name) continue;
    const role = trimmedString(value.role) ?? (name === "coordinator" ? "coordinator" : "worker");
    const model = trimmedString(
      value.model_display_name ?? value.applied_model ?? value.model ?? value.desired_model,
    );
    entries.push({
      name,
      conversationId,
      role,
      status: swarmMemberStatus(value),
      ...(model ? { model } : {}),
    });
  }
  return {
    title: trimmedString(raw.title),
    entries,
  };
}

interface ParsedPlanFile {
  goalTitle?: string;
  goalLine?: string;
  tasks: Record<string, string>;
  threads: SwarmThreadInfo[];
}

function parsePlanFile(raw: unknown): ParsedPlanFile | null {
  if (!isRecord(raw)) return null;
  const goal = isRecord(raw.goal) ? raw.goal : null;
  const tasks: Record<string, string> = {};
  if (isRecord(raw.tasks)) {
    for (const [name, task] of Object.entries(raw.tasks)) {
      const cleanName = trimmedString(name);
      const cleanTask = trimmedString(task);
      if (cleanName && cleanTask) tasks[cleanName] = cleanTask;
    }
  }
  const threads: SwarmThreadInfo[] = [];
  if (Array.isArray(raw.threads)) {
    for (const entry of raw.threads) {
      if (!isRecord(entry)) continue;
      const id = trimmedString(entry.id);
      const title = trimmedString(entry.title);
      if (!id || !title) continue;
      const goalText = trimmedString(entry.goal);
      const threadTasks = Array.isArray(entry.tasks)
        ? entry.tasks
            .map((task) => trimmedString(task))
            .filter((task): task is string => Boolean(task))
        : [];
      threads.push({
        id,
        title,
        ...(goalText ? { goal: goalText } : {}),
        tasks: threadTasks,
      });
    }
  }
  return {
    goalTitle: trimmedString(goal?.title),
    goalLine: trimmedString(goal?.line),
    tasks,
    threads,
  };
}

async function fileStamp(filePath: string): Promise<string> {
  try {
    const info = await stat(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return "missing";
  }
}

function mapThreadsByWorker(threads: readonly SwarmThreadInfo[]): Map<string, string> {
  const threadByWorker = new Map<string, string>();
  for (const thread of threads) {
    for (const worker of thread.tasks) {
      threadByWorker.set(worker.toLowerCase(), thread.id);
    }
  }
  return threadByWorker;
}

function buildSwarmMetadata(
  swarmId: string,
  coordinatorAgentId: string,
  parsedMembers: ParsedMembersFile | null,
  parsedPlan: ParsedPlanFile | null,
): SwarmBoardMetadata {
  return {
    swarmId,
    coordinatorAgentId,
    ...(parsedMembers?.title ? { title: parsedMembers.title } : {}),
    ...(parsedPlan?.goalTitle ? { goalTitle: parsedPlan.goalTitle } : {}),
    ...(parsedPlan?.goalLine ? { goalLine: parsedPlan.goalLine } : {}),
    threads: parsedPlan?.threads ?? [],
  };
}

async function latestSwarmMtime(swarmDir: string): Promise<number> {
  let mtimeMs = 0;
  for (const name of ["board.jsonl", "members.json", "plan.json", "swarm.json"]) {
    try {
      const info = await stat(path.join(swarmDir, name));
      if (info.mtimeMs > mtimeMs) mtimeMs = info.mtimeMs;
    } catch {
      // Optional file.
    }
  }
  return mtimeMs;
}

interface SwarmRoster {
  members: BoardMemberRecord[];
  memberByHandle: Map<string, BoardMemberRecord>;
}

function buildSwarmRoster(
  entries: ParsedMembersFile["entries"],
  coordinator: WorkspaceAgentSummary,
  tasks: Record<string, string>,
): SwarmRoster {
  const members: BoardMemberRecord[] = [];
  const memberByHandle = new Map<string, BoardMemberRecord>();
  for (const entry of entries) {
    const isCoord = entry.role === "coordinator" || entry.name === "coordinator";
    const handle = normalizeHandle(entry.name) || entry.conversationId;
    const member: BoardMemberRecord = {
      id: isCoord ? coordinator.id : entry.conversationId,
      name: isCoord ? coordinator.title?.trim() || "Coordinator" : entry.name,
      handle,
      status: isCoord ? coordinator.status : entry.status,
      role: entry.role,
      ...(entry.model ? { model: entry.model } : {}),
      ...(tasks[entry.name] ? { task: tasks[entry.name] } : {}),
      swarmConversationId: entry.conversationId,
      coordinatorAgentId: coordinator.id,
    };
    members.push(member);
    memberByHandle.set(handle, member);
    memberByHandle.set(entry.name.toLowerCase(), member);
  }
  return { members, memberByHandle };
}

function resolveRecipientIds(
  addresses: readonly string[],
  { members, memberByHandle }: SwarmRoster,
  authorId: string | undefined,
): Set<string> {
  const recipientIds = new Set<string>();
  for (const addr of addresses) {
    const direct = addr === "all" ? undefined : memberByHandle.get(addr);
    if (direct && direct.id !== authorId) {
      recipientIds.add(direct.id);
      continue;
    }
    for (const m of members) {
      const addressed = addr === "all" || m.handle.replace(/-\d+$/, "") === addr;
      if (addressed && m.id !== authorId) recipientIds.add(m.id);
    }
  }
  return recipientIds;
}

function findSwarmThreadId(
  agentName: string,
  addresses: readonly string[],
  threadByWorker: ReadonlyMap<string, string>,
): string | undefined {
  const authorThreadId = threadByWorker.get(agentName.toLowerCase());
  if (authorThreadId) return authorThreadId;
  for (const addr of addresses) {
    const threadId = threadByWorker.get(addr);
    if (threadId) return threadId;
  }
  return undefined;
}

async function readSwarmPosts(
  boardPath: string,
  roster: SwarmRoster,
  threadByWorker: ReadonlyMap<string, string>,
  swarmId: string,
  fallbackIso: string,
): Promise<Post[]> {
  const posts: Post[] = [];
  try {
    const rawBoard = await readFile(boardPath, "utf8");
    const lines = rawBoard.split(/\r?\n/);
    let autoSeq = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
      if (!text) continue;
      const rawSeq =
        typeof parsed.seq === "number" && Number.isInteger(parsed.seq) && parsed.seq > 0
          ? parsed.seq
          : ++autoSeq;
      if (rawSeq > autoSeq) autoSeq = rawSeq;

      const agentName = trimmedString(parsed.agent) ?? "coordinator";
      const member =
        roster.memberByHandle.get(agentName.toLowerCase()) ??
        roster.memberByHandle.get(normalizeHandle(agentName));
      const addresses = leadingAddresses(text);
      const recipientIds = resolveRecipientIds(addresses, roster, member?.id);

      const kind = trimmedString(parsed.kind);
      const swarmThreadId = findSwarmThreadId(agentName, addresses, threadByWorker);

      posts.push({
        id: SWARM_POST_ID_BASE + rawSeq,
        time: normalizeSwarmTimestamp(parsed.time, fallbackIso),
        author: member?.name ?? agentName,
        agentId: member?.id ?? `swarm:${agentName}`,
        recipients: [...recipientIds],
        text,
        ...(kind ? { kind } : {}),
        swarmSeq: rawSeq,
        swarmId,
        ...(swarmThreadId ? { swarmThreadId } : {}),
      });
    }
  } catch {
    // Optional or not-yet-created board.jsonl.
  }
  return posts;
}

export class AntigravitySwarmBridge {
  private readonly cache = new Map<string, SwarmBoardSnapshot>();

  constructor(
    private readonly pluginDataDir: string,
    private readonly extraAppDataDirs: readonly string[] = [],
  ) {}

  private async findSwarmDir(
    sessionId: string,
    appDataDirs: readonly string[],
  ): Promise<string | null> {
    if (!isSafeId(sessionId)) return null;
    for (const dir of appDataDirs) {
      const swarmDir = path.join(dir, "brain", sessionId, ".system_generated", "swarm");
      try {
        const info = await stat(swarmDir);
        if (info.isDirectory()) return swarmDir;
      } catch {
        // Not in this app data directory.
      }
    }
    return null;
  }

  private async findNewestSwarm(
    agents: readonly WorkspaceAgentSummary[],
    appDataDirs: readonly string[],
  ): Promise<{ agent: WorkspaceAgentSummary; swarmDir: string } | null> {
    let chosen: { agent: WorkspaceAgentSummary; swarmDir: string; mtimeMs: number } | null = null;
    for (const agent of agents) {
      const swarmDir = await this.findSwarmDir(agent.nativeSessionId!, appDataDirs);
      if (!swarmDir) continue;
      const mtimeMs = await latestSwarmMtime(swarmDir);
      if (!chosen || mtimeMs > chosen.mtimeMs) {
        chosen = { agent, swarmDir, mtimeMs };
      }
    }
    return chosen;
  }

  async readForWorkspace(
    agents: readonly WorkspaceAgentSummary[],
  ): Promise<SwarmBoardSnapshot | null> {
    const agyAgents = agents.filter(
      (agent) =>
        (!agent.provider || agent.provider === "antigravity") &&
        typeof agent.nativeSessionId === "string" &&
        isSafeId(agent.nativeSessionId),
    );
    if (agyAgents.length === 0) return null;

    const appDataDirs = await discoverAntigravityAppDataDirs(
      this.pluginDataDir,
      this.extraAppDataDirs,
    );

    const chosen = await this.findNewestSwarm(agyAgents, appDataDirs);
    if (!chosen) return null;

    const { agent: coordinator, swarmDir } = chosen;
    const swarmJsonPath = path.join(swarmDir, "swarm.json");
    const membersPath = path.join(swarmDir, "members.json");
    const planPath = path.join(swarmDir, "plan.json");
    const boardPath = path.join(swarmDir, "board.jsonl");

    const stamp = [
      coordinator.id,
      await fileStamp(swarmJsonPath),
      await fileStamp(membersPath),
      await fileStamp(planPath),
      await fileStamp(boardPath),
    ].join("|");

    const cached = this.cache.get(swarmDir);
    if (cached && cached.stamp === stamp) {
      return cached;
    }

    let swarmId = coordinator.nativeSessionId!;
    let fallbackIso = new Date().toISOString();
    try {
      const swarmJson = JSON.parse(await readFile(swarmJsonPath, "utf8")) as Record<
        string,
        unknown
      >;
      swarmId = trimmedString(swarmJson.swarm_id) ?? swarmId;
      fallbackIso = normalizeSwarmTimestamp(swarmJson.created_at, fallbackIso);
    } catch {
      // Optional swarm.json.
    }

    let parsedMembers: ParsedMembersFile | null = null;
    try {
      parsedMembers = parseMembersFile(JSON.parse(await readFile(membersPath, "utf8")));
    } catch {
      // Optional members.json.
    }

    let parsedPlan: ParsedPlanFile | null = null;
    try {
      parsedPlan = parsePlanFile(JSON.parse(await readFile(planPath, "utf8")));
    } catch {
      // Optional plan.json.
    }

    const tasks = parsedPlan?.tasks ?? {};
    const threadByWorker = mapThreadsByWorker(parsedPlan?.threads ?? []);

    const roster = buildSwarmRoster(parsedMembers?.entries ?? [], coordinator, tasks);
    const posts = await readSwarmPosts(boardPath, roster, threadByWorker, swarmId, fallbackIso);

    const boundedPosts =
      posts.length > MAX_SWARM_POSTS ? posts.slice(posts.length - MAX_SWARM_POSTS) : posts;
    const snapshot: SwarmBoardSnapshot = {
      metadata: buildSwarmMetadata(swarmId, coordinator.id, parsedMembers, parsedPlan),
      members: roster.members,
      posts: boundedPosts,
      stamp,
    };

    if (this.cache.size >= 64) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) this.cache.delete(oldestKey);
    }
    this.cache.set(swarmDir, snapshot);
    return snapshot;
  }
}
