import { isSameOrDescendantPath } from "../path-utils.js";
import { compareUtf8Binary } from "../pagination/sortable-pager.js";
import type {
  AgentListItemPayload,
  AgentSnapshotPayload,
  RecentProviderSessionDescriptorPayload,
} from "../messages.js";
import type { SerializableAgentConfig, StoredAgentRecord } from "./agent-storage.js";
import type {
  AgentCapabilityFlags,
  AgentOptionControl,
  AgentMetadata,
  AgentMetric,
  AgentMode,
  AgentPermissionRequest,
  AgentPersistenceHandle,
  AgentSessionConfig,
  AgentSlashCommand,
  AgentRuntimeInfo,
  AgentUsage,
  ImportableProviderSession,
} from "./agent-sdk-types.js";
import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import type { AgentManager, AttentionState, ManagedAgent } from "./agent-manager.js";
import type { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import { featuresFromControls } from "@getpaseo/protocol/option-controls";
import type { JsonValue } from "../json-utils.js";
import {
  isStoredAgentProviderAvailable,
  resolveStoredAgentUpdatedAtMs,
  toAgentPersistenceHandle,
} from "../persistence-hooks.js";
export type { ManagedAgent };

export function resolveAgentTitle(
  stored: Pick<StoredAgentRecord, "title"> | null | undefined,
  live: Pick<ManagedAgent, "config"> | null | undefined,
): string | undefined {
  return stored?.title ?? live?.config.title ?? undefined;
}

interface ProjectionOptions {
  title?: string | null;
  createdAt?: string;
  internal?: boolean;
  /**
   * Archive timestamp, supplied by a caller holding the stored record. A live
   * managed agent cannot know this: an archived agent is resumed back into
   * memory to serve a history read, so being in the manager is not evidence
   * that it is active. Storage stays the single owner.
   */
  archivedAt?: string | null;
}

interface RecentProviderSessionProjectionOptions {
  providerLabel: string;
}

export function normalizeThinkingOptionId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

function normalizeLabels(labels: Record<string, unknown> | undefined): Record<string, string> {
  if (!labels) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(labels).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

export function resolveEffectiveThinkingOptionId(options: {
  runtimeInfo?: AgentRuntimeInfo | null;
  configuredThinkingOptionId?: string | null;
}): string | null {
  const runtimeInfo = options.runtimeInfo;
  if (runtimeInfo && "thinkingOptionId" in runtimeInfo) {
    return normalizeThinkingOptionId(runtimeInfo.thinkingOptionId);
  }
  return normalizeThinkingOptionId(options.configuredThinkingOptionId);
}

export function dedupeSlashCommands<T extends { name: string }>(commands: readonly T[]): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const command of commands) {
    if (seen.has(command.name)) continue;
    seen.add(command.name);
    unique.push(command);
  }
  return unique;
}

function sanitizeCapabilityFlags(flags: AgentCapabilityFlags): AgentCapabilityFlags {
  const sanitized: AgentCapabilityFlags = {
    supportsStreaming: flags.supportsStreaming,
    supportsSessionPersistence: flags.supportsSessionPersistence,
    supportsDynamicModes: flags.supportsDynamicModes,
    supportsMcpServers: flags.supportsMcpServers,
    supportsReasoningStream: flags.supportsReasoningStream,
    supportsToolInvocations: flags.supportsToolInvocations,
  };
  for (const [key, value] of Object.entries(flags)) {
    if (typeof value === "boolean") {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

function cloneSlashCommands(commands: readonly AgentSlashCommand[]): AgentSlashCommand[] {
  return commands.map((command) => ({ ...command }));
}

function projectPersistedSessionTruth(
  agent: ManagedAgent,
): Pick<StoredAgentRecord, "lastCapabilities" | "lastAvailableModes" | "lastCommands"> {
  const result: Pick<
    StoredAgentRecord,
    "lastCapabilities" | "lastAvailableModes" | "lastCommands"
  > = {};
  if (agent.capabilitiesLoaded) {
    result.lastCapabilities = sanitizeCapabilityFlags(projectCapabilities(agent));
  }
  if (agent.availableModesLoaded) {
    result.lastAvailableModes = cloneAvailableModes(agent.availableModes);
  }
  if (agent.commands !== undefined) {
    result.lastCommands = agent.commands === null ? null : cloneSlashCommands(agent.commands);
  }
  return result;
}

export function toStoredAgentRecord(
  agent: ManagedAgent,
  options?: ProjectionOptions,
): StoredAgentRecord {
  const createdAt = options?.createdAt ?? agent.createdAt.toISOString();
  const config = buildSerializableConfig(agent.config);
  const persistence = sanitizePersistenceHandle(agent.persistence);
  const runtimeInfo = sanitizeRuntimeInfo(agent.runtimeInfo);

  return {
    id: agent.id,
    provider: agent.provider,
    cwd: agent.cwd,
    workspaceId: agent.workspaceId,
    createdAt,
    updatedAt: agent.updatedAt.toISOString(),
    lastActivityAt: agent.updatedAt.toISOString(),
    lastUserMessageAt: agent.lastUserMessageAt ? agent.lastUserMessageAt.toISOString() : null,
    title: options?.title ?? null,
    labels: agent.labels,
    metadata: agent.metadata,
    lastStatus: agent.lifecycle,
    lastModeId: agent.currentModeId ?? config?.modeId ?? null,
    config: config ?? null,
    launchEnv: agent.launchEnv ? { ...agent.launchEnv } : undefined,
    runtimeInfo,
    controls: normalizeControls(agent.controls),
    ...projectPersistedSessionTruth(agent),
    persistence,
    ...projectSessionMetrics(agent.sessionMetrics),
    lastError: agent.lastError ?? undefined,
    ...(agent.lastSettledTurnId ? { lastSettledTurnId: agent.lastSettledTurnId } : {}),
    requiresAttention: agent.attention.requiresAttention,
    attentionReason: agent.attention.requiresAttention ? agent.attention.attentionReason : null,
    attentionTimestamp: agent.attention.requiresAttention
      ? agent.attention.attentionTimestamp.toISOString()
      : null,
    internal: options?.internal,
    ...(agent.background ? { background: true } : {}),
    owner: agent.owner,
  } satisfies StoredAgentRecord;
}

/** Account discovery depends on the harness session and its model, so the key follows both. */
function projectUsageScopeKey(agent: ManagedAgent): string | undefined {
  const usageSession = agent.session?.usageSession?.();
  return usageSession ? `${usageSession.sessionKey}:${usageSession.model ?? ""}` : undefined;
}

function assignOptionalAgentPayloadFields(
  payload: AgentSnapshotPayload,
  agent: ManagedAgent,
  runtimeInfo: AgentRuntimeInfo | undefined,
): void {
  if (agent.workspaceId) payload.workspaceId = agent.workspaceId;
  if (runtimeInfo) payload.runtimeInfo = runtimeInfo;
  if (agent.effectiveOptions) payload.options = sanitizeEffectiveOptions(agent.effectiveOptions);
  if (agent.internal) payload.internal = true;
  if (agent.background) payload.background = true;
  if (agent.sessionMetrics?.length) {
    payload.sessionMetrics = agent.sessionMetrics.map((metric) => ({ ...metric }));
  }
  const usageScopeKey = projectUsageScopeKey(agent);
  if (usageScopeKey !== undefined) payload.usageScopeKey = usageScopeKey;
  const usage = sanitizeUsage(agent.lastUsage);
  if (usage !== undefined) payload.lastUsage = usage;
  if (agent.lastError !== undefined) payload.lastError = agent.lastError;
}

function projectAgentStatusAndTurn(
  agent: ManagedAgent,
): Pick<AgentSnapshotPayload, "status" | "activeTurn" | "nextTurnPending"> {
  const status = agent.lifecycle === "idle" && agent.pendingTurnClaim ? "running" : agent.lifecycle;
  const activeTurn = agent.activeTurnId
    ? {
        turnId: agent.activeTurnId,
        startedAt: agent.activeTurnStartedAt?.toISOString() ?? null,
      }
    : null;
  return {
    status,
    activeTurn,
    ...(agent.pendingTurnClaim ? { nextTurnPending: true } : {}),
  };
}

export function toAgentPayload(
  agent: ManagedAgent,
  options?: ProjectionOptions,
): AgentSnapshotPayload {
  const runtimeInfo = sanitizeRuntimeInfo(agent.runtimeInfo);
  const thinkingOptionId = agent.config.thinkingOptionId ?? null;
  const effectiveThinkingOptionId = resolveEffectiveThinkingOptionId({
    runtimeInfo,
    configuredThinkingOptionId: thinkingOptionId,
  });

  const payload: AgentSnapshotPayload = {
    id: agent.id,
    provider: agent.provider,
    cwd: agent.cwd,
    model: agent.config.model ?? null,
    thinkingOptionId,
    effectiveThinkingOptionId,
    createdAt: agent.createdAt.toISOString(),
    updatedAt: agent.updatedAt.toISOString(),
    lastUserMessageAt: agent.lastUserMessageAt ? agent.lastUserMessageAt.toISOString() : null,
    ...projectAgentStatusAndTurn(agent),
    lastSettledTurnId: agent.lastSettledTurnId ?? null,
    capabilities: projectCapabilities(agent),
    currentModeId: agent.currentModeId,
    availableModes: cloneAvailableModes(agent.availableModes),
    // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01.
    features: featuresFromControls({ controls: agent.controls, options: agent.effectiveOptions }),
    controls: normalizeControls(agent.controls),
    pendingPermissions: sanitizePendingPermissions(agent.pendingPermissions),
    persistence: projectPersistenceHandleForWire(agent.persistence),
    title: options?.title ?? null,
    labels: agent.labels,
    metadata: agent.metadata,
    archivedAt: options?.archivedAt ?? null,
    ...serializeAttention(agent.attention),
  };

  assignOptionalAgentPayloadFields(payload, agent, runtimeInfo);
  return payload;
}

function buildStoredRuntimeInfo(record: StoredAgentRecord): AgentRuntimeInfo | undefined {
  if (!record.runtimeInfo) return undefined;
  const ri = record.runtimeInfo;
  const runtimeInfo: AgentRuntimeInfo = {
    provider: ri.provider,
    sessionId: ri.sessionId,
  };
  if (Object.prototype.hasOwnProperty.call(ri, "model")) {
    runtimeInfo.model = ri.model ?? null;
  }
  if (Object.prototype.hasOwnProperty.call(ri, "thinkingOptionId")) {
    runtimeInfo.thinkingOptionId = ri.thinkingOptionId ?? null;
  }
  if (Object.prototype.hasOwnProperty.call(ri, "modeId")) {
    runtimeInfo.modeId = ri.modeId ?? null;
  }
  if (ri.extra) {
    runtimeInfo.extra = ri.extra;
  }
  return runtimeInfo;
}

/** The wire carries `internal` and `background` only when set. */
function visibilityFlags(agent: {
  internal?: boolean;
  background?: boolean;
}): Pick<AgentSnapshotPayload, "internal" | "background"> {
  return {
    ...(agent.internal ? { internal: true } : {}),
    ...(agent.background ? { background: true } : {}),
  };
}

function buildStoredOptionControls(
  record: StoredAgentRecord,
  effectiveOptions: ProviderOptions,
): Pick<AgentSnapshotPayload, "features" | "options" | "controls"> {
  const controls = normalizeControls(record.controls);
  const options = sanitizeEffectiveOptions(effectiveOptions);
  return {
    // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01.
    features: featuresFromControls({ controls, options }),
    options,
    controls,
  };
}

type StoredActivity = Pick<AgentSnapshotPayload, "backgroundWork" | "waitingOn" | "localWaitingOn">;

/** Archived and internal records need no live activity lookup, even for sorting. */
export function projectStoredStatus(record: StoredAgentRecord, readActivity: () => StoredActivity) {
  const status = {
    status: record.lastStatus,
    pendingPermissions: [],
    ...projectStoredAttention(record),
  };
  if (record.internal || record.archivedAt) return status;
  const { backgroundWork, waitingOn, localWaitingOn } = readActivity();
  return {
    ...status,
    ...(backgroundWork ? { backgroundWork } : {}),
    ...(waitingOn === undefined ? {} : { waitingOn }),
    ...(localWaitingOn === undefined ? {} : { localWaitingOn }),
  };
}

const DEFAULT_STORED_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: false,
  supportsSessionPersistence: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: true,
  supportsRewindConversation: false,
  supportsRewindFiles: false,
  supportsRewindBoth: false,
};

export interface AgentProjectorDeps {
  agentManager: Pick<
    AgentManager,
    | "effectiveOptionsFor"
    | "resolveCapabilitiesFor"
    | "getAgentBackgroundWorkSummary"
    | "getAgentWaitingOn"
    | "getAgentLocalWaitingOn"
  >;
  providerSnapshotManager: Pick<ProviderSnapshotManager, "listRegisteredProviderIds" | "peek">;
}

export interface ProjectStoredAgentOptions {
  waitingOn?: number;
  /** Provider membership already read by a caller projecting many records. */
  registeredProviders?: ReadonlySet<string>;
}

/** Projects stored agent records into wire payloads with resolved provider capabilities and modes. */
export class AgentProjector {
  constructor(private readonly deps: AgentProjectorDeps) {}

  projectStored(
    record: StoredAgentRecord,
    options?: ProjectStoredAgentOptions,
  ): AgentSnapshotPayload {
    const registeredProviders =
      options?.registeredProviders ??
      new Set(this.deps.providerSnapshotManager.listRegisteredProviderIds());
    const providerAvailable = isStoredAgentProviderAvailable(record, registeredProviders);
    const ownOptions = record.config?.providerOptions ?? undefined;
    const effectiveOptions = this.deps.agentManager.effectiveOptionsFor(
      record.provider,
      ownOptions,
    );
    const capabilities = providerAvailable
      ? (record.lastCapabilities ??
        this.deps.agentManager.resolveCapabilitiesFor(record.provider, effectiveOptions) ??
        DEFAULT_STORED_CAPABILITIES)
      : DEFAULT_STORED_CAPABILITIES;
    let availableModes: AgentMode[] = [];
    if (providerAvailable) {
      availableModes =
        record.lastAvailableModes !== undefined
          ? cloneAvailableModes(record.lastAvailableModes)
          : this.deps.providerSnapshotManager.peek(record.cwd, record.provider).modes;
    }
    const persistence = providerAvailable
      ? toAgentPersistenceHandle(registeredProviders, record.persistence)
      : null;
    return buildStoredAgentPayload(record, {
      providerAvailable,
      effectiveOptions,
      capabilities,
      availableModes,
      persistence,
      readActivity: () => ({
        backgroundWork: this.deps.agentManager.getAgentBackgroundWorkSummary(record.id),
        waitingOn: options?.waitingOn ?? this.deps.agentManager.getAgentWaitingOn(record.id),
        localWaitingOn: this.deps.agentManager.getAgentLocalWaitingOn(record.id),
      }),
    });
  }
}

interface ProjectedAttention {
  requiresAttention: boolean;
  attentionReason: NonNullable<AgentSnapshotPayload["attentionReason"]> | null;
  attentionTimestamp: string | null;
}

/**
 * Normalizes persisted attention fields without dropping unread status when
 * `attentionTimestamp` is missing (unlike `extractAttention` for live agents).
 */
export function projectStoredAttention(
  record: Pick<StoredAgentRecord, "requiresAttention" | "attentionReason" | "attentionTimestamp">,
): ProjectedAttention {
  if (!record.requiresAttention) {
    return {
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: null,
    };
  }
  return {
    requiresAttention: true,
    attentionReason: record.attentionReason ?? null,
    attentionTimestamp: record.attentionTimestamp ?? null,
  };
}

function serializeAttention(attention: AttentionState): ProjectedAttention {
  return projectStoredAttention(
    attention.requiresAttention
      ? {
          requiresAttention: true,
          attentionReason: attention.attentionReason,
          attentionTimestamp: attention.attentionTimestamp.toISOString(),
        }
      : { requiresAttention: false },
  );
}

function buildStoredAgentPayload(
  record: StoredAgentRecord,
  resolved: {
    providerAvailable: boolean;
    effectiveOptions: ProviderOptions;
    capabilities: AgentCapabilityFlags;
    availableModes: AgentMode[];
    persistence: AgentPersistenceHandle | null;
    readActivity: () => StoredActivity;
  },
): AgentSnapshotPayload {
  const createdAt = new Date(record.createdAt);
  const updatedAt = new Date(resolveStoredAgentUpdatedAtMs(record));
  const lastUserMessageAt = record.lastUserMessageAt ? new Date(record.lastUserMessageAt) : null;

  const runtimeInfo = buildStoredRuntimeInfo(record);
  const optionControls = buildStoredOptionControls(record, resolved.effectiveOptions);
  const persistence = projectPersistenceHandleForWire(resolved.persistence);
  const configuredThinkingOptionId = record.config?.thinkingOptionId ?? null;

  return {
    id: record.id,
    provider: record.provider,
    cwd: record.cwd,
    ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
    model: record.config?.model ?? null,
    thinkingOptionId: configuredThinkingOptionId,
    effectiveThinkingOptionId: resolveEffectiveThinkingOptionId({
      runtimeInfo,
      configuredThinkingOptionId,
    }),
    ...(runtimeInfo ? { runtimeInfo } : {}),
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    lastUserMessageAt: lastUserMessageAt ? lastUserMessageAt.toISOString() : null,
    ...projectStoredStatus(record, resolved.readActivity),
    lastSettledTurnId: record.lastSettledTurnId ?? null,
    capabilities: { ...resolved.capabilities },
    currentModeId: record.lastModeId ?? null,
    availableModes: resolved.availableModes,
    ...optionControls,
    persistence,
    title: record.title ?? null,
    archivedAt: record.archivedAt ?? null,
    ...visibilityFlags(record),
    labels: normalizeLabels(record.labels),
    metadata: record.metadata,
    ...(typeof record.lastError === "string" ? { lastError: record.lastError } : {}),
    ...projectSessionMetrics(record.sessionMetrics),
    ...(resolved.providerAvailable ? {} : { providerUnavailable: true }),
  };
}

export function toAgentListItemPayload(agent: AgentSnapshotPayload): AgentListItemPayload {
  return {
    id: agent.id,
    shortId: agent.id.slice(0, 7),
    title: agent.title,
    provider: agent.provider,
    model: agent.runtimeInfo?.model ?? agent.model,
    thinkingOptionId: agent.thinkingOptionId,
    effectiveThinkingOptionId: agent.effectiveThinkingOptionId,
    status: agent.status,
    ...(agent.backgroundWork ? { backgroundWork: agent.backgroundWork } : {}),
    ...(agent.waitingOn === undefined ? {} : { waitingOn: agent.waitingOn }),
    cwd: agent.cwd,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    lastUserMessageAt: agent.lastUserMessageAt,
    archivedAt: agent.archivedAt ?? null,
    requiresAttention: agent.requiresAttention ?? false,
    attentionReason: agent.attentionReason ?? null,
    attentionTimestamp: agent.attentionTimestamp ?? null,
    labels: agent.labels,
    ...(agent.providerUnavailable ? { providerUnavailable: true } : {}),
  };
}

export interface AgentActivityComparable {
  id: string;
  status: AgentSnapshotPayload["status"];
  requiresAttention?: boolean;
  updatedAt: string;
  lastUserMessageAt?: string | null;
  attentionTimestamp?: string | null;
  archivedAt?: string | null;
  createdAt: string;
}

function parseTimestamp(value: string | null | undefined): number {
  if (!value) {
    return 0;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export const AGENT_STATUS_SORT_ORDER: Record<string, number> = {
  running: 0,
  initializing: 1,
  idle: 2,
  error: 3,
  closed: 4,
};

export function compareAgentListItems(
  a: AgentActivityComparable,
  b: AgentActivityComparable,
): number {
  const attentionDelta =
    Number(b.requiresAttention ?? false) - Number(a.requiresAttention ?? false);
  if (attentionDelta !== 0) {
    return attentionDelta;
  }

  const statusDelta =
    (AGENT_STATUS_SORT_ORDER[a.status] ?? 4) - (AGENT_STATUS_SORT_ORDER[b.status] ?? 4);
  if (statusDelta !== 0) {
    return statusDelta;
  }

  const timeDelta = resolveAgentListActivityTime(b) - resolveAgentListActivityTime(a);
  if (timeDelta !== 0) {
    return timeDelta;
  }

  return compareUtf8Binary(a.id, b.id);
}

const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:\//;

interface AgentListCandidate {
  agent: AgentSnapshotPayload;
  attention: number;
  statusRank: number;
  activityTime: number;
  index: number;
}

function getAgentListStatusRank(status: string): number {
  switch (status) {
    case "running":
      return 0;
    case "initializing":
      return 1;
    case "idle":
      return 2;
    case "error":
      return 3;
    case "closed":
      return 4;
    default:
      return 4;
  }
}

function createCwdMatcher(basePath: string): (candidatePath: string) => boolean {
  const normalizedBase = basePath.replace(/\\/g, "/").replace(/\/$/, "");
  if (WINDOWS_DRIVE_PREFIX_RE.test(normalizedBase)) {
    return (candidatePath: string) =>
      isSameOrDescendantPath(basePath, candidatePath, { platform: "win32" });
  }
  const basePrefix = `${normalizedBase}/`;
  const baseLower = normalizedBase.toLowerCase();
  const baseLowerPrefix = `${baseLower}/`;

  return (candidatePath: string) => {
    if (candidatePath.indexOf("\\") !== -1) {
      return isSameOrDescendantPath(basePath, candidatePath);
    }
    const len = candidatePath.length;
    const normalizedCandidate =
      len > 0 && candidatePath.charCodeAt(len - 1) === 47
        ? candidatePath.slice(0, len - 1)
        : candidatePath;
    if (
      normalizedCandidate.length >= 3 &&
      normalizedCandidate.charCodeAt(1) === 58 &&
      normalizedCandidate.charCodeAt(2) === 47
    ) {
      const c0 = normalizedCandidate.charCodeAt(0);
      if ((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122)) {
        const lowerCandidate = normalizedCandidate.toLowerCase();
        return lowerCandidate === baseLower || lowerCandidate.startsWith(baseLowerPrefix);
      }
    }
    return normalizedCandidate === normalizedBase || normalizedCandidate.startsWith(basePrefix);
  };
}

export function resolveAgentListActivityTime(agent: AgentActivityComparable): number {
  const updatedAt = agent.updatedAt;
  let maxTime = parseTimestamp(updatedAt);

  const lastUserMessageAt = agent.lastUserMessageAt;
  if (lastUserMessageAt) {
    if (lastUserMessageAt !== updatedAt) {
      const parsed = parseTimestamp(lastUserMessageAt);
      if (parsed > maxTime) {
        maxTime = parsed;
      }
    }
  } else if (maxTime < 0) {
    maxTime = 0;
  }

  const attentionTimestamp = agent.attentionTimestamp;
  if (attentionTimestamp) {
    if (attentionTimestamp !== updatedAt) {
      const parsed = parseTimestamp(attentionTimestamp);
      if (parsed > maxTime) {
        maxTime = parsed;
      }
    }
  } else if (maxTime < 0) {
    maxTime = 0;
  }

  const archivedAt = agent.archivedAt;
  if (archivedAt) {
    if (archivedAt !== updatedAt) {
      const parsed = parseTimestamp(archivedAt);
      if (parsed > maxTime) {
        maxTime = parsed;
      }
    }
  } else if (maxTime < 0) {
    maxTime = 0;
  }

  const createdAt = agent.createdAt;
  if (createdAt) {
    if (createdAt !== updatedAt && createdAt !== lastUserMessageAt) {
      const parsed = parseTimestamp(createdAt);
      if (parsed > maxTime) {
        maxTime = parsed;
      }
    }
  } else if (maxTime < 0) {
    maxTime = 0;
  }

  return maxTime;
}

function compareAgentListCandidates(a: AgentListCandidate, b: AgentListCandidate): number {
  if (a.attention !== b.attention) {
    return b.attention - a.attention;
  }
  if (a.statusRank !== b.statusRank) {
    return a.statusRank - b.statusRank;
  }
  if (a.activityTime !== b.activityTime) {
    return b.activityTime - a.activityTime;
  }
  return a.index - b.index;
}

function isWorseCandidate(a: AgentListCandidate, b: AgentListCandidate): boolean {
  if (a.attention !== b.attention) {
    return a.attention < b.attention;
  }
  if (a.statusRank !== b.statusRank) {
    return a.statusRank > b.statusRank;
  }
  if (a.activityTime !== b.activityTime) {
    return a.activityTime < b.activityTime;
  }
  return a.index > b.index;
}

function siftDownMaxHeap(heap: AgentListCandidate[], startIndex: number, size: number): void {
  let index = startIndex;
  const item = heap[index];
  while (true) {
    const left = (index << 1) + 1;
    if (left >= size) {
      break;
    }
    let worstChild = left;
    const right = left + 1;
    if (right < size && isWorseCandidate(heap[right], heap[left])) {
      worstChild = right;
    }
    if (!isWorseCandidate(heap[worstChild], item)) {
      break;
    }
    heap[index] = heap[worstChild];
    index = worstChild;
  }
  heap[index] = item;
}

function buildMaxHeap(heap: AgentListCandidate[], size: number): void {
  for (let i = (size >> 1) - 1; i >= 0; i--) {
    siftDownMaxHeap(heap, i, size);
  }
}

function matchesStatusFilter(
  status: AgentSnapshotPayload["status"],
  singleStatus: AgentSnapshotPayload["status"] | null,
  statusFilter: Set<AgentSnapshotPayload["status"]> | null,
): boolean {
  if (singleStatus !== null) {
    return status === singleStatus;
  }
  return statusFilter === null || statusFilter.has(status);
}

function selectTopKAgentListCandidates(
  agents: readonly AgentSnapshotPayload[],
  maxItems: number,
  singleStatus: AgentSnapshotPayload["status"] | null,
  statusFilter: Set<AgentSnapshotPayload["status"]> | null,
  matchesCwd: ((candidatePath: string) => boolean) | null,
  sinceMs: number,
): AgentListCandidate[] {
  const candidates: AgentListCandidate[] = [];
  let heapified = false;

  for (let i = 0; i < agents.length; i++) {
    const agent = agents[i];
    if (!matchesStatusFilter(agent.status, singleStatus, statusFilter)) {
      continue;
    }
    if (matchesCwd !== null && !matchesCwd(agent.cwd)) {
      continue;
    }

    const attention = agent.requiresAttention ? 1 : 0;
    const statusRank = getAgentListStatusRank(agent.status);

    if (!heapified) {
      const activityTime = resolveAgentListActivityTime(agent);
      if (agent.archivedAt && activityTime < sinceMs) {
        continue;
      }

      candidates.push({ agent, attention, statusRank, activityTime, index: i });
      if (candidates.length === maxItems) {
        buildMaxHeap(candidates, maxItems);
        heapified = true;
      }
      continue;
    }

    const worst = candidates[0];
    if (
      attention < worst.attention ||
      (attention === worst.attention && statusRank > worst.statusRank)
    ) {
      continue;
    }

    const activityTime = resolveAgentListActivityTime(agent);
    if (agent.archivedAt && activityTime < sinceMs) {
      continue;
    }

    if (
      attention === worst.attention &&
      statusRank === worst.statusRank &&
      activityTime <= worst.activityTime
    ) {
      continue;
    }

    worst.agent = agent;
    worst.attention = attention;
    worst.statusRank = statusRank;
    worst.activityTime = activityTime;
    worst.index = i;
    siftDownMaxHeap(candidates, 0, maxItems);
  }

  return candidates;
}

function collectAllAgentListCandidates(
  agents: readonly AgentSnapshotPayload[],
  singleStatus: AgentSnapshotPayload["status"] | null,
  statusFilter: Set<AgentSnapshotPayload["status"]> | null,
  matchesCwd: ((candidatePath: string) => boolean) | null,
  sinceMs: number,
): AgentListCandidate[] {
  const candidates: AgentListCandidate[] = [];

  for (let i = 0; i < agents.length; i++) {
    const agent = agents[i];
    if (!matchesStatusFilter(agent.status, singleStatus, statusFilter)) {
      continue;
    }
    if (matchesCwd !== null && !matchesCwd(agent.cwd)) {
      continue;
    }

    const activityTime = resolveAgentListActivityTime(agent);
    if (agent.archivedAt && activityTime < sinceMs) {
      continue;
    }

    candidates.push({
      agent,
      attention: agent.requiresAttention ? 1 : 0,
      statusRank: getAgentListStatusRank(agent.status),
      activityTime,
      index: i,
    });
  }

  return candidates;
}

function resolveAgentListResultCount(
  candidateCount: number,
  rawLimit: number,
  hasFinitePositiveLimit: boolean,
  maxItems: number,
): number {
  if (rawLimit < 0) {
    return Math.max(0, candidateCount + Math.trunc(rawLimit));
  }
  if (hasFinitePositiveLimit && candidateCount > maxItems) {
    return maxItems;
  }
  return candidateCount;
}

function shouldUseBoundedTopK(
  hasFinitePositiveLimit: boolean,
  maxItems: number,
  count: number,
): boolean {
  return hasFinitePositiveLimit && maxItems < count && (maxItems <= 1024 || maxItems * 2 < count);
}

export function selectAgentListItems(
  agents: readonly AgentSnapshotPayload[],
  options: {
    cwd?: string;
    statuses?: AgentSnapshotPayload["status"][];
    sinceHours?: number;
    limit?: number;
  } = {},
): AgentListItemPayload[] {
  const count = agents.length;
  const rawLimit = options.limit ?? 50;
  if (count === 0 || Number.isNaN(rawLimit) || rawLimit === 0) {
    return [];
  }

  const hasFinitePositiveLimit = rawLimit > 0 && Number.isFinite(rawLimit);
  const maxItems = hasFinitePositiveLimit ? Math.trunc(rawLimit) : count;
  if (hasFinitePositiveLimit && maxItems === 0) {
    return [];
  }

  const statuses = options.statuses;
  const singleStatus = statuses?.length === 1 ? statuses[0] : null;
  const statusFilter = statuses && statuses.length > 1 ? new Set(statuses) : null;
  const matchesCwd = options.cwd ? createCwdMatcher(options.cwd) : null;
  const sinceMs = Date.now() - (options.sinceHours ?? 48) * 60 * 60 * 1000;

  const candidates = shouldUseBoundedTopK(hasFinitePositiveLimit, maxItems, count)
    ? selectTopKAgentListCandidates(
        agents,
        maxItems,
        singleStatus,
        statusFilter,
        matchesCwd,
        sinceMs,
      )
    : collectAllAgentListCandidates(agents, singleStatus, statusFilter, matchesCwd, sinceMs);

  candidates.sort(compareAgentListCandidates);

  const resultCount = resolveAgentListResultCount(
    candidates.length,
    rawLimit,
    hasFinitePositiveLimit,
    maxItems,
  );
  const result: AgentListItemPayload[] = [];
  for (let i = 0; i < resultCount; i++) {
    result.push(toAgentListItemPayload(candidates[i].agent));
  }
  return result;
}

export function toRecentProviderSessionDescriptorPayload(
  session: ImportableProviderSession & { provider: string },
  options: RecentProviderSessionProjectionOptions,
): RecentProviderSessionDescriptorPayload {
  return {
    providerId: session.provider,
    providerLabel: options.providerLabel,
    providerHandleId: session.providerHandleId,
    cwd: session.cwd,
    title: session.title,
    firstPromptPreview: session.firstPromptPreview,
    lastPromptPreview: session.lastPromptPreview,
    lastActivityAt: session.lastActivityAt.toISOString(),
    ...(session.partial ? { partial: session.partial } : {}),
    ...(session.skipped ? { skipped: session.skipped } : {}),
    ...(session.model ? { model: session.model } : {}),
    ...(session.tiny ? { tiny: true } : {}),
    ...(session.missingFolder ? { missingFolder: true } : {}),
    ...(session.alreadyImported ? { alreadyImported: true } : {}),
  };
}

function buildSerializableConfig(config: AgentSessionConfig): SerializableAgentConfig | null {
  const serializable: SerializableAgentConfig = {};
  if (config.modeId) {
    serializable.modeId = config.modeId;
  }
  if (config.model) {
    serializable.model = config.model;
  }
  if (config.thinkingOptionId) {
    serializable.thinkingOptionId = config.thinkingOptionId;
  }
  if (config.providerOptions !== undefined) {
    const providerOptions = sanitizeOptionalJson(config.providerOptions);
    if (providerOptions && isJsonObject(providerOptions)) {
      serializable.providerOptions = providerOptions;
    }
  }
  if (config.toolPolicy) {
    serializable.toolPolicy = structuredClone(config.toolPolicy);
  }
  if (config.systemPrompt) {
    serializable.systemPrompt = config.systemPrompt;
  }
  if (config.mcpServers) {
    serializable.mcpServers = config.mcpServers;
  }
  return Object.keys(serializable).length ? serializable : null;
}

function sanitizePendingPermissions(
  pending: Map<string, AgentPermissionRequest>,
): AgentPermissionRequest[] {
  if (pending.size === 0) {
    return [];
  }
  const result: AgentPermissionRequest[] = [];
  for (const request of pending.values()) {
    result.push(
      Object.assign({}, request, {
        input: sanitizeMetadata(request.input),
        suggestions: sanitizeMetadataArray(request.suggestions),
        actions: request.actions?.map((action) => Object.assign({}, action)),
        metadata: sanitizeMetadata(request.metadata),
      }),
    );
  }
  return result;
}

function sanitizePersistenceHandle(
  handle: AgentPersistenceHandle | null,
): AgentPersistenceHandle | null {
  if (!handle) {
    return null;
  }
  const sanitized: AgentPersistenceHandle = {
    provider: handle.provider,
    sessionId: handle.sessionId,
  };
  if (handle.nativeHandle !== undefined) {
    sanitized.nativeHandle = handle.nativeHandle;
  }
  const metadata = sanitizeMetadata(handle.metadata);
  if (metadata !== undefined) {
    sanitized.metadata = metadata;
  }
  return sanitized;
}

function projectPersistenceHandleForWire(
  handle: AgentPersistenceHandle | null,
): AgentPersistenceHandle | null {
  const projected = sanitizePersistenceHandle(handle);
  if (!projected?.metadata) {
    return projected;
  }
  delete projected.metadata.mcpServers;
  delete projected.metadata.pluginAppendSystemPrompt;
  delete projected.metadata.daemonAppendSystemPrompt;
  delete projected.metadata.paseoInstructionReceipt;
  delete projected.metadata.claudePromptSnapshot;
  if (Object.keys(projected.metadata).length === 0) {
    delete projected.metadata;
  }
  return projected;
}

function projectCapabilities(agent: ManagedAgent): AgentCapabilityFlags {
  return { ...(agent.session?.capabilities ?? agent.capabilities) };
}

function cloneAvailableModes(modes: AgentMode[]): AgentMode[] {
  if (modes.length === 0) {
    return [];
  }
  const cloned: AgentMode[] = [];
  for (let i = 0; i < modes.length; i += 1) {
    cloned.push({ ...modes[i]! });
  }
  return cloned;
}

function normalizeControls(
  controls: AgentOptionControl[] | null | undefined,
): AgentOptionControl[] {
  if (!Array.isArray(controls) || controls.length === 0) {
    return [];
  }
  const normalized: AgentOptionControl[] = [];
  for (let i = 0; i < controls.length; i += 1) {
    normalized.push({ ...controls[i]! });
  }
  return normalized;
}

function sanitizeEffectiveOptions(options: Record<string, unknown>): ProviderOptions {
  const sanitized = sanitizeOptionalJson(options);
  return sanitized && isJsonObject(sanitized) ? sanitized : {};
}

function sanitizeOptionalJson(value: unknown): JsonValue | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (Array.isArray(value)) {
    const sanitized: JsonValue[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const item = sanitizeOptionalJson(value[i]);
      if (item !== undefined) {
        sanitized.push(item);
      }
    }
    return sanitized;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const result: { [key: string]: JsonValue } = {};
    let hasKey = false;
    for (const key in record) {
      if (!Object.hasOwn(record, key)) {
        continue;
      }
      const sanitized = sanitizeOptionalJson(record[key]);
      if (sanitized !== undefined) {
        result[key] = sanitized;
        hasKey = true;
      }
    }
    return hasKey ? result : undefined;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  return undefined;
}

function isJsonObject(value: JsonValue): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeMetadata(value: unknown): AgentMetadata | undefined {
  const sanitized = sanitizeOptionalJson(value);
  if (!sanitized || !isJsonObject(sanitized)) {
    return undefined;
  }
  return sanitized;
}

function sanitizeMetadataArray(value: unknown): AgentMetadata[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const sanitized = value
    .map((entry) => sanitizeMetadata(entry))
    .filter((entry): entry is AgentMetadata => entry !== undefined);
  return sanitized.length > 0 ? sanitized : undefined;
}

/** A session with no metrics carries no field, on the wire and on disk. */
function projectSessionMetrics(metrics: AgentMetric[] | undefined): {
  sessionMetrics?: AgentMetric[];
} {
  return metrics?.length ? { sessionMetrics: metrics.map((metric) => ({ ...metric })) } : {};
}

type UsageNumericField = Exclude<keyof AgentUsage, never>;

const USAGE_NUMERIC_FIELDS: readonly UsageNumericField[] = [
  "inputTokens",
  "cachedInputTokens",
  "outputTokens",
  "totalCostUsd",
  "contextWindowMaxTokens",
  "contextWindowUsedTokens",
];

function sanitizeUsage(value: unknown): AgentUsage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Date) {
    return undefined;
  }
  const source = value as Record<string, unknown>;
  const result: AgentUsage = {};
  let hasField = false;
  for (let i = 0; i < USAGE_NUMERIC_FIELDS.length; i += 1) {
    const field = USAGE_NUMERIC_FIELDS[i];
    if (!Object.hasOwn(source, field)) {
      continue;
    }
    const raw = source[field];
    if (typeof raw === "number" && Number.isFinite(raw)) {
      result[field] = raw;
      hasField = true;
    } else if (raw !== undefined && raw !== null) {
      return undefined;
    }
  }
  return hasField ? result : undefined;
}

function sanitizeRuntimeInfo(
  runtimeInfo: AgentRuntimeInfo | undefined,
): AgentRuntimeInfo | undefined {
  if (!runtimeInfo) {
    return undefined;
  }
  const sanitized: AgentRuntimeInfo = {
    provider: runtimeInfo.provider,
    sessionId: runtimeInfo.sessionId,
  };
  if (runtimeInfo.model !== undefined) {
    sanitized.model = runtimeInfo.model;
  }
  if (runtimeInfo.thinkingOptionId !== undefined) {
    sanitized.thinkingOptionId = runtimeInfo.thinkingOptionId;
  }
  if (runtimeInfo.modeId !== undefined) {
    sanitized.modeId = runtimeInfo.modeId;
  }
  const extra = sanitizeMetadata(runtimeInfo.extra);
  if (extra !== undefined) {
    sanitized.extra = extra;
  }
  return sanitized;
}
