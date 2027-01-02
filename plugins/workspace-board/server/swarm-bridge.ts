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
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const membersObj = record.members;
  if (typeof membersObj !== "object" || membersObj === null || Array.isArray(membersObj)) {
    return null;
  }
  const entries: ParsedMembersFile["entries"] = [];
  for (const [key, value] of Object.entries(membersObj as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const item = value as Record<string, unknown>;
    const conversationId = trimmedString(item.conversation_id);
    if (!conversationId || !isSafeId(conversationId)) continue;
    const name = trimmedString(item.name) ?? trimmedString(key);
    if (!name) continue;
    const role = trimmedString(item.role) ?? (name === "coordinator" ? "coordinator" : "worker");
    const model = trimmedString(
      item.model_display_name ?? item.applied_model ?? item.model ?? item.desired_model,
    );
    entries.push({
      name,
      conversationId,
      role,
      status: swarmMemberStatus(item),
      ...(model ? { model } : {}),
    });
  }
  return {
    title: trimmedString(record.title),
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
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const goal =
    typeof record.goal === "object" && record.goal !== null && !Array.isArray(record.goal)
      ? (record.goal as Record<string, unknown>)
      : null;
  const tasks: Record<string, string> = {};
  if (typeof record.tasks === "object" && record.tasks !== null && !Array.isArray(record.tasks)) {
    for (const [name, task] of Object.entries(record.tasks as Record<string, unknown>)) {
      const cleanName = trimmedString(name);
      const cleanTask = trimmedString(task);
      if (cleanName && cleanTask) tasks[cleanName] = cleanTask;
    }
  }
  const threads: SwarmThreadInfo[] = [];
  if (Array.isArray(record.threads)) {
    for (const entry of record.threads) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const item = entry as Record<string, unknown>;
      const id = trimmedString(item.id);
      const title = trimmedString(item.title);
      if (!id || !title) continue;
      const goalText = trimmedString(item.goal);
      const threadTasks = Array.isArray(item.tasks)
        ? item.tasks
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

    let chosen: { agent: WorkspaceAgentSummary; swarmDir: string; mtimeMs: number } | null = null;
    for (const agent of agyAgents) {
      const swarmDir = await this.findSwarmDir(agent.nativeSessionId!, appDataDirs);
      if (!swarmDir) continue;
      let mtimeMs = 0;
      for (const name of ["board.jsonl", "members.json", "plan.json", "swarm.json"]) {
        try {
          const info = await stat(path.join(swarmDir, name));
          if (info.mtimeMs > mtimeMs) mtimeMs = info.mtimeMs;
        } catch {
          // Optional file.
        }
      }
      if (!chosen || mtimeMs > chosen.mtimeMs) {
        chosen = { agent, swarmDir, mtimeMs };
      }
    }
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
    const threads = parsedPlan?.threads ?? [];
    const threadByWorker = new Map<string, string>();
    for (const thread of threads) {
      for (const worker of thread.tasks) {
        threadByWorker.set(worker.toLowerCase(), thread.id);
      }
    }

    const members: BoardMemberRecord[] = [];
    const memberByHandle = new Map<string, BoardMemberRecord>();
    for (const entry of parsedMembers?.entries ?? []) {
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
          memberByHandle.get(agentName.toLowerCase()) ??
          memberByHandle.get(normalizeHandle(agentName));
        const addresses = leadingAddresses(text);
        const recipientIds = new Set<string>();
        for (const addr of addresses) {
          if (addr === "all") {
            for (const m of members) {
              if (m.id !== member?.id) recipientIds.add(m.id);
            }
          } else {
            const direct = memberByHandle.get(addr);
            if (direct && direct.id !== member?.id) {
              recipientIds.add(direct.id);
            } else {
              for (const m of members) {
                if (m.handle.replace(/-\d+$/, "") === addr && m.id !== member?.id) {
                  recipientIds.add(m.id);
                }
              }
            }
          }
        }

        const kind = trimmedString(parsed.kind);
        let swarmThreadId = threadByWorker.get(agentName.toLowerCase());
        if (!swarmThreadId) {
          for (const addr of addresses) {
            const found = threadByWorker.get(addr);
            if (found) {
              swarmThreadId = found;
              break;
            }
          }
        }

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

    const boundedPosts =
      posts.length > MAX_SWARM_POSTS ? posts.slice(posts.length - MAX_SWARM_POSTS) : posts;
    const snapshot: SwarmBoardSnapshot = {
      metadata: {
        swarmId,
        coordinatorAgentId: coordinator.id,
        ...(parsedMembers?.title ? { title: parsedMembers.title } : {}),
        ...(parsedPlan?.goalTitle ? { goalTitle: parsedPlan.goalTitle } : {}),
        ...(parsedPlan?.goalLine ? { goalLine: parsedPlan.goalLine } : {}),
        threads,
      },
      members,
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
