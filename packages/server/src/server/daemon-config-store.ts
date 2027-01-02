import { watchFile, unwatchFile, type Stats } from "node:fs";
import { getDaemonConfigPath } from "./daemon-config-layout.js";
import type { createDaemonListeners } from "./listeners.js";
import {
  loadPersistedConfig,
  savePersistedConfigAsync,
  loadPersistedConfigAsync,
  PersistedConfigSchema,
  type DaemonMcpServerConfig,
  type PersistedConfig,
} from "./persisted-config.js";
import { ProviderOverrideSchema, ProviderOverridesSchema } from "./agent/provider-launch-config.js";
import { normalizeAgentShell } from "./agent/agent-shell.js";
import {
  convertLegacyClaudeUltracode,
  convertLegacyOptions,
  foldProfileFeatureValues,
  resolveAdapter,
  withLegacyProfileFeatureValues,
} from "./agent/option-controls.js";
import type { AgentProfile } from "@getpaseo/protocol/agent-profile";
import {
  MutableDaemonConfigSchema,
  MutableDaemonConfigPatchSchema,
  normalizeResumeOnStartup,
} from "@getpaseo/protocol/messages";
import type { AgentSkillSelection, ResumeOnStartupValue } from "@getpaseo/protocol/messages";
import type { SpeechSettingsPatch } from "@getpaseo/protocol/speech/rpc-schemas";
import { mergeSpeechSettingsPatch, type SpeechSettingsOwner } from "./speech/speech-settings.js";
import {
  applyRelaySettingsChange,
  assertRelayChangeUnlocked,
  assertRelayEnabledUnlocked,
  type RelayLocks,
  type RelaySettingsChange,
} from "./relay-settings.js";
import { resolveDaemonToolsFromMutableConfig } from "./tools-config.js";

export type { MutableDaemonConfig, MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";

type MutableDaemonConfig = import("@getpaseo/protocol/messages").MutableDaemonConfig;
type MutableDaemonConfigPatch = import("@getpaseo/protocol/messages").MutableDaemonConfigPatch;
type ProviderOverride = import("./agent/provider-launch-config.js").ProviderOverride;

interface SupportedMutableConfigPatch {
  relay?: { enabled?: boolean; requireProtectedSecurity?: boolean };
  // COMPAT(legacyToolsConfig): added in v0.18.2, remove after 2027-06-01.
  mcp?: { injectIntoAgents?: boolean };
  tools?: {
    enabled?: boolean;
    groups?: {
      orchestration?: boolean;
      schedules?: boolean;
      changeRequests?: boolean;
      browser?: boolean;
    };
  };
  usage?: { enabled: boolean };
  // COMPAT(legacyToolsConfig): added in v0.18.2, remove after 2027-06-01.
  browserTools?: { enabled?: boolean };
  worktrees?: MutableDaemonConfigPatch["worktrees"];
  git?: {
    maxProcessesPerSecond?: number;
    maxProcessConcurrency?: number;
    useUgit?: boolean;
  };
  providers?: MutableDaemonConfig["providers"];
  removeProviders?: string[];
  metadataGeneration?: Partial<MutableDaemonConfig["metadataGeneration"]>;
  autoArchiveAfterMerge?: boolean;
  enableTerminalAgentHooks?: boolean;
  idleRuntimeCleanup?: boolean;
  resumeOnStartup?: ResumeOnStartupValue;
  resumePrompt?: string;
  agentShell?: string | null;
  appendSystemPrompt?: string;
  defaultSystemPrompt?: boolean;
  terminalProfiles?: MutableDaemonConfig["terminalProfiles"];
  agentProfiles?: MutableDaemonConfig["agentProfiles"];
  skills?: MutableDaemonConfig["skills"];
  pluginsEnabled?: boolean;
  plugins?: MutableDaemonConfig["plugins"];
  features?: SpeechSettingsPatch;
  workspaceSandbox?: MutableDaemonConfigPatch["workspaceSandbox"];
  agentIsolation?: MutableDaemonConfigPatch["agentIsolation"];
}

const SPEECH_PERSISTED_PATHS = ["features.dictation", "features.voiceMode"];

interface LoggerLike {
  child(bindings: Record<string, unknown>): LoggerLike;
  info(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
}

export interface DaemonConfigChangeDetails {
  removedProviders: readonly string[];
}

export interface DaemonConfigReloadResult {
  appliedPaths: string[];
  restartRequiredPaths: string[];
  overrideControlledPaths: string[];
}

export interface DaemonConfigReloadSource {
  resolve(persisted: PersistedConfig): {
    mutable: MutableDaemonConfig;
    listen?: string;
    overrideControlledPaths: readonly string[];
  };
}

type ConfigListener = (config: MutableDaemonConfig, details: DaemonConfigChangeDetails) => void;
type ConfigApplyRollback = () => void;
type ConfigApplyListener = (
  config: MutableDaemonConfig,
  previous: MutableDaemonConfig,
  details: DaemonConfigChangeDetails,
) => ConfigApplyRollback;
type FieldChangeHandler = (value: unknown) => void;

interface AppliedFieldChange {
  handler: FieldChangeHandler;
  previousValue: unknown;
}

function getLogger(logger: LoggerLike | undefined): LoggerLike | undefined {
  return logger?.child({ module: "daemon-config-store" });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge<T extends Record<string, unknown>>(
  current: T,
  patch: Record<string, unknown>,
): T {
  const next: Record<string, unknown> = { ...current };

  for (const [key, patchValue] of Object.entries(patch)) {
    if (patchValue === undefined) {
      continue;
    }
    const currentValue = next[key];
    if (isRecord(currentValue) && isRecord(patchValue)) {
      next[key] = deepMerge(currentValue, patchValue);
      continue;
    }
    next[key] = patchValue;
  }

  return next as T;
}

function omitProvidersFromConfig<T extends { providers?: Record<string, unknown> }>(
  config: T,
  providers: readonly string[],
): T {
  if (providers.length === 0 || !config.providers) {
    return config;
  }

  let changed = false;
  const nextProviders = { ...config.providers };
  for (const provider of providers) {
    if (provider in nextProviders) {
      delete nextProviders[provider];
      changed = true;
    }
  }

  return changed ? ({ ...config, providers: nextProviders } as T) : config;
}

function omitMetadataGenerationProvidersFromConfig<
  T extends { metadataGeneration?: { providers?: Array<{ provider?: unknown }> } },
>(config: T, providers: readonly string[]): T {
  if (providers.length === 0 || !config.metadataGeneration?.providers) {
    return config;
  }

  const removedProviderIds = new Set(providers);
  const nextProviders = config.metadataGeneration.providers.filter((entry) => {
    return typeof entry.provider !== "string" || !removedProviderIds.has(entry.provider);
  });
  if (nextProviders.length === config.metadataGeneration.providers.length) {
    return config;
  }

  return {
    ...config,
    metadataGeneration: {
      ...config.metadataGeneration,
      providers: nextProviders,
    },
  } as T;
}

function normalizeMetadataGeneration<
  T extends { metadataGeneration?: { providers?: unknown[]; instructions?: string } },
>(config: T): T {
  const metadataGeneration = config.metadataGeneration;
  if (!metadataGeneration || metadataGeneration.instructions === undefined) {
    return config;
  }

  const trimmed = metadataGeneration.instructions.trim();
  const { instructions: _ignored, ...rest } = metadataGeneration;
  return {
    ...config,
    metadataGeneration: trimmed.length > 0 ? { ...rest, instructions: trimmed } : rest,
  };
}

function omitProvidersFromOverrides(
  overrides: Record<string, ProviderOverride> | undefined,
  providers: readonly string[],
): Record<string, ProviderOverride> | undefined {
  if (!overrides) {
    return undefined;
  }

  const nextOverrides = { ...overrides };
  for (const provider of providers) {
    delete nextOverrides[provider];
  }

  return Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined;
}

// COMPAT(agentProfileSystemPrompt): added in v0.17.6, remove after 2027-06-01.
// Apps predating `systemPrompt` omit the key when saving an edited profile; preserve
// the stored prompt unless the write explicitly sends `systemPrompt` (empty clears it).
function foldProfileSystemPrompt(
  profile: AgentProfile,
  stored: AgentProfile | undefined,
  source: "stored" | "client write",
): AgentProfile {
  if (profile.systemPrompt === undefined) {
    if (source === "client write" && stored?.systemPrompt) {
      return { ...profile, systemPrompt: stored.systemPrompt };
    }
    return profile;
  }
  const trimmed = profile.systemPrompt.trim();
  const { systemPrompt: _ignored, ...rest } = profile;
  return trimmed.length > 0 ? { ...rest, systemPrompt: trimmed } : rest;
}

/**
 * Profiles are held and persisted with `options` only, in the current keys: a profile is old
 * data entering, so it is converted for the adapter its provider runs on, which `config.json`'s
 * `providers` section names through `extends`.
 */
function foldConfigProfiles<T extends { agentProfiles?: AgentProfile[] }>(input: {
  config: T;
  providers: Record<string, ProviderOverride> | undefined;
  source: "stored" | "client write";
  held?: AgentProfile[];
}): T {
  const { config, providers, source, held = [] } = input;
  if (!config.agentProfiles) return config;
  const convert = (provider: string, options: Record<string, unknown> | undefined) =>
    convertLegacyOptions({
      provider: resolveAdapter({ provider, extendsOf: (id) => providers?.[id]?.extends }),
      options,
    });
  const identity = (_provider: string, options: Record<string, unknown> | undefined) => options;
  const foldWith = (profile: AgentProfile, convertWith: typeof convert) => {
    const stored = held.find((candidate) => candidate.id === profile.id);
    const folded = foldProfileFeatureValues<
      Pick<AgentProfile, "provider" | "options" | "featureValues">
    >({
      profile,
      stored,
      source,
      convert: convertWith,
    });
    const { providerOptions, ...converted } = convertLegacyClaudeUltracode(
      { ...folded, thinkingOptionId: profile.thinkingOptionId, providerOptions: folded.options },
      resolveAdapter({ provider: profile.provider, extendsOf: (id) => providers?.[id]?.extends }),
    );
    return foldProfileSystemPrompt(
      { ...(converted as AgentProfile), options: providerOptions },
      stored,
      source,
    );
  };
  return {
    ...config,
    agentProfiles: config.agentProfiles.map((profile) => {
      // A malformed value rejects a client write before anything is committed.
      if (source === "client write") return foldWith(profile, convert);
      try {
        return foldWith(profile, convert);
      } catch {
        // A hand-edited `config.json` value that cannot convert must not stop the daemon from
        // starting; it keeps its keys and is rejected when an agent is created from it.
        return foldWith(profile, identity);
      }
    }),
  };
}

/** The config API boundary: the unchanged app reads profile options from `featureValues`. */
export function toWireDaemonConfig(config: MutableDaemonConfig): MutableDaemonConfig {
  if (!config.agentProfiles) return config;
  return { ...config, agentProfiles: config.agentProfiles.map(withLegacyProfileFeatureValues) };
}

function getValueAtPath(config: MutableDaemonConfig, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>((value, segment) => (isRecord(value) ? value[segment] : undefined), config);
}

function isEqualValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const RELOADABLE_PATHS = [
  "daemon.relay.enabled",
  "daemon.relay.requireProtectedSecurity",
  "daemon.relay.endpoint",
  "daemon.relay.publicEndpoint",
  "daemon.relay.useTls",
  "daemon.relay.publicUseTls",
  "daemon.mcp.enabled",
  "daemon.mcp.injectIntoAgents",
  "daemon.tools.enabled",
  "daemon.tools.groups.orchestration",
  "daemon.tools.groups.schedules",
  "daemon.tools.groups.changeRequests",
  "daemon.tools.groups.browser",
  "daemon.usage.enabled",
  "daemon.browserTools.enabled",
  "daemon.hostnames",
  "daemon.cors.allowedOrigins",
  "daemon.trustedProxies",
  "daemon.git.maxProcessesPerSecond",
  "daemon.git.maxProcessConcurrency",
  "daemon.git.useUgit",
  "daemon.autoArchiveAfterMerge",
  "daemon.enableTerminalAgentHooks",
  "daemon.appendSystemPrompt",
  "daemon.defaultSystemPrompt",
  "daemon.terminalProfiles",
  "daemon.agentProfiles",
  "app.baseUrl",
  "agents.idleRuntimeCleanup",
  "agents.resumeOnStartup",
  "agents.resumePrompt",
  "agents.shell",
  "agents.providers",
  "agents.catalogRefreshTimeoutMs",
  "agents.metadataGeneration",
  "agents.skills.selection",
  "pluginsEnabled",
] as const;

const PERSISTED_TO_MUTABLE_PATH = new Map<string, string>([
  ["daemon.relay.enabled", "relay.enabled"],
  ["daemon.relay.requireProtectedSecurity", "relay.requireProtectedSecurity"],
  ["daemon.relay.endpoint", "relay.endpoint"],
  ["daemon.relay.publicEndpoint", "relay.publicEndpoint"],
  ["daemon.relay.useTls", "relay.useTls"],
  ["daemon.relay.publicUseTls", "relay.publicUseTls"],
  ["daemon.mcp.enabled", "mcp.enabled"],
  ["daemon.mcp.injectIntoAgents", "mcp.injectIntoAgents"],
  ["daemon.tools.enabled", "tools.enabled"],
  ["daemon.tools.groups.orchestration", "tools.groups.orchestration"],
  ["daemon.tools.groups.schedules", "tools.groups.schedules"],
  ["daemon.tools.groups.changeRequests", "tools.groups.changeRequests"],
  ["daemon.tools.groups.browser", "tools.groups.browser"],
  ["daemon.usage.enabled", "usage.enabled"],
  ["daemon.browserTools.enabled", "browserTools.enabled"],
  ["daemon.hostnames", "hostnames"],
  ["daemon.cors.allowedOrigins", "cors.allowedOrigins"],
  ["daemon.trustedProxies", "trustedProxies"],
  ["daemon.git.maxProcessesPerSecond", "git.maxProcessesPerSecond"],
  ["daemon.git.maxProcessConcurrency", "git.maxProcessConcurrency"],
  ["daemon.git.useUgit", "git.useUgit"],
  ["daemon.autoArchiveAfterMerge", "autoArchiveAfterMerge"],
  ["daemon.enableTerminalAgentHooks", "enableTerminalAgentHooks"],
  ["daemon.appendSystemPrompt", "appendSystemPrompt"],
  ["daemon.defaultSystemPrompt", "defaultSystemPrompt"],
  ["daemon.terminalProfiles", "terminalProfiles"],
  ["daemon.agentProfiles", "agentProfiles"],
  ["app.baseUrl", "app.baseUrl"],
  ["agents.idleRuntimeCleanup", "idleRuntimeCleanup"],
  ["agents.resumeOnStartup", "resumeOnStartup"],
  ["agents.resumePrompt", "resumePrompt"],
  ["agents.shell", "agentShell"],
  ["agents.providers", "providers"],
  ["agents.catalogRefreshTimeoutMs", "catalogRefreshTimeoutMs"],
  ["agents.metadataGeneration", "metadataGeneration"],
  ["agents.skills.selection", "skills.selection"],
  ["pluginsEnabled", "pluginsEnabled"],
]);

// COMPAT(legacyToolsConfig): added in v0.18.2, remove after 2027-06-01.
// Legacy mcp/browserTools paths mirror into daemon.tools on the mutable snapshot;
// only report the persisted leaf that actually changed on disk during reload.
const ALIASED_TOOL_RELOAD_PATHS = new Set<string>([
  "daemon.mcp.enabled",
  "daemon.mcp.injectIntoAgents",
  "daemon.browserTools.enabled",
  "daemon.tools.enabled",
  "daemon.tools.groups.browser",
]);

// These follow another relay setting when unset, so they can change without anyone editing them.
const INHERITED_RELAY_PATHS = new Set<string>([
  "daemon.relay.publicEndpoint",
  "daemon.relay.useTls",
  "daemon.relay.publicUseTls",
]);

function pathBelongsTo(path: string, owner: string): boolean {
  return path === owner || path.startsWith(`${owner}.`);
}

function diffPaths(previous: unknown, next: unknown, prefix = ""): string[] {
  if (isEqualValue(previous, next)) return [];
  if (!isRecord(previous) || !isRecord(next)) {
    if (isRecord(previous)) return leafPaths(previous, prefix);
    if (isRecord(next)) return leafPaths(next, prefix);
    return prefix ? [prefix] : [];
  }

  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  return Array.from(keys).flatMap((key) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return diffPaths(previous[key], next[key], path);
  });
}

function leafPaths(record: Record<string, unknown>, prefix: string): string[] {
  return Object.entries(record).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return isRecord(value) ? leafPaths(value, path) : [path];
  });
}

function compactOwnedPaths(paths: readonly string[], owners: readonly string[]): string[] {
  const compacted = new Set<string>();
  for (const path of paths) {
    const owner = owners.find((candidate) => pathBelongsTo(path, candidate));
    compacted.add(owner ?? path);
  }
  return Array.from(compacted).sort();
}

function pickRelayPatch(
  relay: MutableDaemonConfigPatch["relay"],
): Pick<SupportedMutableConfigPatch, "relay"> {
  const picked: NonNullable<SupportedMutableConfigPatch["relay"]> = {
    ...(relay?.enabled !== undefined ? { enabled: relay.enabled } : {}),
    ...(relay?.requireProtectedSecurity !== undefined
      ? { requireProtectedSecurity: relay.requireProtectedSecurity }
      : {}),
  };
  return Object.keys(picked).length > 0 ? { relay: picked } : {};
}

function pickMetadataGenerationPatch(
  metadataGeneration: MutableDaemonConfigPatch["metadataGeneration"],
): Pick<SupportedMutableConfigPatch, "metadataGeneration"> {
  const picked: NonNullable<SupportedMutableConfigPatch["metadataGeneration"]> = {
    ...(metadataGeneration?.providers !== undefined
      ? { providers: metadataGeneration.providers }
      : {}),
    ...(metadataGeneration?.instructions !== undefined
      ? { instructions: metadataGeneration.instructions }
      : {}),
  };
  return Object.keys(picked).length > 0 ? { metadataGeneration: picked } : {};
}

function mergePatchedToolGroups(
  currentGroups: ReturnType<typeof resolveDaemonToolsFromMutableConfig>["groups"],
  patch: Pick<SupportedMutableConfigPatch, "tools" | "browserTools">,
) {
  const patchGroups = patch.tools?.groups;
  return {
    orchestration: patchGroups?.orchestration ?? currentGroups.orchestration,
    schedules: patchGroups?.schedules ?? currentGroups.schedules,
    changeRequests: patchGroups?.changeRequests ?? currentGroups.changeRequests,
    browser: patchGroups?.browser ?? patch.browserTools?.enabled ?? currentGroups.browser,
  };
}

function syncToolsConfigOnMerged(
  merged: MutableDaemonConfig,
  current: MutableDaemonConfig,
  patch: Pick<SupportedMutableConfigPatch, "tools" | "mcp" | "browserTools">,
): void {
  const hasToolsChange =
    patch.tools !== undefined ||
    patch.mcp?.injectIntoAgents !== undefined ||
    patch.browserTools?.enabled !== undefined;
  if (!hasToolsChange) return;
  const currentTools = resolveDaemonToolsFromMutableConfig(current);
  const nextTools = {
    enabled: patch.tools?.enabled ?? patch.mcp?.injectIntoAgents ?? currentTools.enabled,
    groups: mergePatchedToolGroups(currentTools.groups, patch),
  };
  merged.tools = nextTools;
  // COMPAT(legacyToolsConfig): added in v0.18.2, keep legacy wire fields synced for older clients.
  merged.mcp = { ...merged.mcp, injectIntoAgents: nextTools.enabled };
  merged.browserTools = { ...merged.browserTools, enabled: nextTools.groups.browser };
}

function mergeToolsDaemonPatch(
  next: NonNullable<PersistedConfig["daemon"]>,
  patch: Pick<SupportedMutableConfigPatch, "tools" | "mcp" | "browserTools">,
): void {
  if (patch.tools !== undefined) {
    next.tools = {
      ...next.tools,
      ...(patch.tools.enabled !== undefined ? { enabled: patch.tools.enabled } : {}),
      ...(patch.tools.groups ? { groups: { ...next.tools?.groups, ...patch.tools.groups } } : {}),
    };
  }
  // COMPAT(legacyToolsConfig): added in v0.18.2, remove after 2027-06-01.
  if (patch.mcp?.injectIntoAgents !== undefined) {
    next.mcp = { ...next.mcp, injectIntoAgents: patch.mcp.injectIntoAgents };
    if (patch.tools?.enabled === undefined && next.tools !== undefined) {
      next.tools = { ...next.tools, enabled: patch.mcp.injectIntoAgents };
    }
  }
  // COMPAT(legacyToolsConfig): added in v0.18.2, remove after 2027-06-01.
  if (patch.browserTools?.enabled !== undefined) {
    next.browserTools = { ...next.browserTools, enabled: patch.browserTools.enabled };
    if (patch.tools?.groups?.browser === undefined && next.tools?.groups?.browser !== undefined) {
      next.tools = {
        ...next.tools,
        groups: { ...next.tools.groups, browser: patch.browserTools.enabled },
      };
    }
  }
}

function pickToolsPatch(
  tools: MutableDaemonConfigPatch["tools"],
): Pick<SupportedMutableConfigPatch, "tools"> {
  if (!tools) return {};
  const groups: NonNullable<NonNullable<SupportedMutableConfigPatch["tools"]>["groups"]> = {
    ...(tools.groups?.orchestration !== undefined
      ? { orchestration: tools.groups.orchestration }
      : {}),
    ...(tools.groups?.schedules !== undefined ? { schedules: tools.groups.schedules } : {}),
    ...(tools.groups?.changeRequests !== undefined
      ? { changeRequests: tools.groups.changeRequests }
      : {}),
    ...(tools.groups?.browser !== undefined ? { browser: tools.groups.browser } : {}),
  };
  const picked: NonNullable<SupportedMutableConfigPatch["tools"]> = {
    ...(tools.enabled !== undefined ? { enabled: tools.enabled } : {}),
    ...(Object.keys(groups).length > 0 ? { groups } : {}),
  };
  return Object.keys(picked).length > 0 ? { tools: picked } : {};
}

// COMPAT(legacyToolsConfig): added in v0.18.2, remove after 2027-06-01.
function pickLegacyToolsPatch(
  patch: Pick<MutableDaemonConfigPatch, "mcp" | "browserTools">,
): Pick<SupportedMutableConfigPatch, "mcp" | "browserTools"> {
  return {
    ...(patch.mcp?.injectIntoAgents !== undefined
      ? { mcp: { injectIntoAgents: patch.mcp.injectIntoAgents } }
      : {}),
    ...(patch.browserTools?.enabled !== undefined
      ? { browserTools: { enabled: patch.browserTools.enabled } }
      : {}),
  };
}

function pickGitPatch(
  git: MutableDaemonConfigPatch["git"],
): Pick<SupportedMutableConfigPatch, "git"> {
  if (git === undefined) return {};
  return {
    git: {
      ...(git.maxProcessesPerSecond !== undefined
        ? { maxProcessesPerSecond: git.maxProcessesPerSecond }
        : {}),
      ...(git.maxProcessConcurrency !== undefined
        ? { maxProcessConcurrency: git.maxProcessConcurrency }
        : {}),
      ...(git.useUgit !== undefined ? { useUgit: git.useUgit } : {}),
    },
  };
}

function pickSupportedPatchFields(patch: MutableDaemonConfigPatch): SupportedMutableConfigPatch {
  return {
    ...pickRelayPatch(patch.relay),
    ...pickToolsPatch(patch.tools),
    usage: patch.usage,
    worktrees: patch.worktrees,
    ...pickLegacyToolsPatch(patch),
    ...pickGitPatch(patch.git),
    ...(patch.providers !== undefined ? { providers: patch.providers } : {}),
    ...(patch.removeProviders !== undefined ? { removeProviders: patch.removeProviders } : {}),
    ...pickMetadataGenerationPatch(patch.metadataGeneration),
    ...(patch.autoArchiveAfterMerge !== undefined
      ? { autoArchiveAfterMerge: patch.autoArchiveAfterMerge }
      : {}),
    ...(patch.enableTerminalAgentHooks !== undefined
      ? { enableTerminalAgentHooks: patch.enableTerminalAgentHooks }
      : {}),
    ...(patch.resumeOnStartup !== undefined
      ? { resumeOnStartup: normalizeResumeOnStartup(patch.resumeOnStartup) }
      : {}),
    ...(patch.resumePrompt !== undefined ? { resumePrompt: patch.resumePrompt } : {}),
    ...(patch.idleRuntimeCleanup !== undefined
      ? { idleRuntimeCleanup: patch.idleRuntimeCleanup }
      : {}),
    ...(patch.agentShell !== undefined
      ? { agentShell: normalizeAgentShell(patch.agentShell) }
      : {}),
    ...(patch.appendSystemPrompt !== undefined
      ? { appendSystemPrompt: patch.appendSystemPrompt }
      : {}),
    ...(patch.defaultSystemPrompt !== undefined
      ? { defaultSystemPrompt: patch.defaultSystemPrompt }
      : {}),
    ...(patch.terminalProfiles !== undefined ? { terminalProfiles: patch.terminalProfiles } : {}),
    ...(patch.agentProfiles !== undefined ? { agentProfiles: patch.agentProfiles } : {}),
    ...(patch.pluginsEnabled !== undefined ? { pluginsEnabled: patch.pluginsEnabled } : {}),
    ...(patch.plugins !== undefined ? { plugins: patch.plugins } : {}),
    ...(patch.features !== undefined ? { features: patch.features } : {}),
    ...(patch.workspaceSandbox !== undefined ? { workspaceSandbox: patch.workspaceSandbox } : {}),
    ...(patch.agentIsolation !== undefined ? { agentIsolation: patch.agentIsolation } : {}),
  };
}

export function applyMutableProviderConfigToOverrides(
  baseOverrides: Record<string, ProviderOverride> | undefined,
  mutableProviders: MutableDaemonConfig["providers"] | undefined,
): Record<string, ProviderOverride> | undefined {
  if (!baseOverrides && (!mutableProviders || Object.keys(mutableProviders).length === 0)) {
    return undefined;
  }

  const nextOverrides: Record<string, ProviderOverride> = { ...baseOverrides };
  for (const [providerId, providerConfig] of Object.entries(mutableProviders ?? {})) {
    const previousOverride = nextOverrides[providerId];
    const parsedOverride = ProviderOverrideSchema.strip().parse(providerConfig);
    nextOverrides[providerId] = withNormalizedShownModels({
      ...previousOverride,
      ...parsedOverride,
      ...(parsedOverride.paseoTools
        ? {
            paseoTools: {
              ...previousOverride?.paseoTools,
              ...parsedOverride.paseoTools,
            },
          }
        : {}),
    });
  }

  return nextOverrides;
}

/** Shown models keep their first-picked order; an empty list means show every model. */
function withNormalizedShownModels<T extends { shownModels?: string[] }>(provider: T): T {
  if (provider.shownModels === undefined) return provider;
  const { shownModels, ...rest } = provider;
  const unique = [...new Set(shownModels)];
  return (unique.length > 0 ? { ...rest, shownModels: unique } : rest) as T;
}

function withNormalizedProvidersShownModels(
  providers: MutableDaemonConfig["providers"],
): MutableDaemonConfig["providers"] {
  return Object.fromEntries(
    Object.entries(providers).map(([providerId, provider]) => [
      providerId,
      withNormalizedShownModels(provider),
    ]),
  );
}

type PersistedConfigEdit = (source: PersistedConfig) => PersistedConfig;

type MutableRelayConfig = NonNullable<MutableDaemonConfig["relay"]>;

export interface DaemonPasswordReloadOwner {
  reloadFromPersisted(persistedHash: string | undefined): { changed: boolean };
}

export interface DaemonWorkspaceSandboxReloadOwner {
  reloadFromPersisted(
    persisted: NonNullable<PersistedConfig["daemon"]>["workspaceSandbox"],
  ): Promise<{ changed: boolean }>;
  getWireConfig(): NonNullable<MutableDaemonConfig["workspaceSandbox"]>;
}

export interface DaemonAgentIsolationReloadOwner {
  reloadFromPersisted(
    persisted: NonNullable<PersistedConfig["daemon"]>["agentIsolation"],
  ): Promise<{ changed: boolean }>;
  getWireConfig(): NonNullable<MutableDaemonConfig["agentIsolation"]>;
}

export class DaemonConfigStore {
  private mutations: Promise<unknown> = Promise.resolve();
  private current: MutableDaemonConfig;
  private readonly paseoHome: string;
  private readonly logger: LoggerLike | undefined;
  private readonly changeListeners = new Set<ConfigListener>();
  private readonly applyListeners = new Set<ConfigApplyListener>();
  private readonly fieldChangeHandlers = new Map<string, Set<FieldChangeHandler>>();
  private readonly relayLocks: RelayLocks;
  private readonly reloadSource: DaemonConfigReloadSource | undefined;
  private readonly startupPersisted: PersistedConfig;
  private readonly speechOwner: SpeechSettingsOwner | undefined;
  private passwordOwner?: DaemonPasswordReloadOwner;
  private workspaceSandboxOwner?: DaemonWorkspaceSandboxReloadOwner;
  private agentIsolationOwner?: DaemonAgentIsolationReloadOwner;
  private listeners?: ReturnType<typeof createDaemonListeners>;
  private lastKnownPersisted: PersistedConfig;
  private stopConfigWatch?: () => Promise<void>;
  private readonly watchedAppliedPaths = new Set<string>();
  private readonly watchedOverrideControlledPaths = new Set<string>();

  constructor(
    paseoHome: string,
    initial: MutableDaemonConfig,
    logger?: LoggerLike,
    options: {
      relayLocks?: RelayLocks;
      reloadSource?: DaemonConfigReloadSource;
      startupPersisted?: PersistedConfig;
      speech?: SpeechSettingsOwner;
    } = {},
  ) {
    this.paseoHome = paseoHome;
    this.logger = getLogger(logger);
    this.relayLocks = options.relayLocks ?? {};
    this.reloadSource = options.reloadSource;
    this.speechOwner = options.speech;
    this.startupPersisted = options.startupPersisted ?? loadPersistedConfig(paseoHome, this.logger);
    this.lastKnownPersisted = this.startupPersisted;
    this.current = MutableDaemonConfigSchema.parse({
      ...foldConfigProfiles({ config: initial, providers: initial.providers, source: "stored" }),
      relay: initial.relay ?? { enabled: true },
      worktrees: this.readWorktrees(this.startupPersisted.worktrees?.root),
      ...this.readSpeech(this.startupPersisted),
      workspaceSandbox: this.readWorkspaceSandbox(this.startupPersisted),
      agentIsolation: this.readAgentIsolation(this.startupPersisted),
    });
  }

  public get(): MutableDaemonConfig {
    return this.current;
  }

  public patch(
    partial:
      | MutableDaemonConfigPatch
      | ((current: MutableDaemonConfig) => MutableDaemonConfigPatch),
  ): Promise<MutableDaemonConfig> {
    return this.enqueue(() =>
      this.applySupportedPatch(
        pickSupportedPatchFields(
          MutableDaemonConfigPatchSchema.parse(
            typeof partial === "function" ? partial(this.current) : partial,
          ),
        ),
      ),
    );
  }

  public setAgentSkillSelection(selection: AgentSkillSelection): Promise<MutableDaemonConfig> {
    return this.enqueue(() => this.applySupportedPatch({ skills: { selection } }));
  }

  private foldPatchProfiles<
    T extends { agentProfiles?: AgentProfile[]; providers?: Record<string, ProviderOverride> },
  >(submittedPatch: T): T {
    return foldConfigProfiles({
      config: submittedPatch,
      // The provider graph this request will commit, so `extends` survives a partial edit.
      providers: applyMutableProviderConfigToOverrides(
        this.current.providers,
        submittedPatch.providers,
      ),
      source: "client write",
      held: this.current.agentProfiles,
    });
  }

  private buildPatchedDaemonConfig(input: {
    parsedPatch: SupportedMutableConfigPatch;
    patch: SupportedMutableConfigPatch;
    removedProviders: readonly string[];
  }): MutableDaemonConfig {
    const { parsedPatch, patch, removedProviders } = input;
    const {
      features: speechPatch,
      providers: providersPatch,
      worktrees,
      workspaceSandbox,
      agentIsolation,
      ...configPatch
    } = patch;
    const merged = deepMerge(this.current, configPatch);
    if (worktrees !== undefined) {
      merged.worktrees = this.readWorktrees(worktrees.root);
    }
    if (workspaceSandbox !== undefined) {
      merged.workspaceSandbox = mergeWorkspaceSandboxPatch(
        this.current.workspaceSandbox,
        workspaceSandbox,
      );
    }
    if (agentIsolation !== undefined) {
      merged.agentIsolation = mergeAgentIsolationPatch(this.current.agentIsolation, agentIsolation);
    }
    if (providersPatch !== undefined) {
      merged.providers = mergePatchedProviderOverrides(this.current.providers, providersPatch);
    }
    merged.providers = withNormalizedProvidersShownModels(merged.providers);
    syncToolsConfigOnMerged(merged, this.current, patch);
    if (speechPatch !== undefined) Object.assign(merged, this.readPatchedSpeech(speechPatch));
    if (parsedPatch.skills?.selection !== undefined) {
      merged.skills = { selection: parsedPatch.skills.selection };
    }
    if (parsedPatch.plugins !== undefined) merged.plugins = parsedPatch.plugins;
    const next = MutableDaemonConfigSchema.parse(
      normalizeMetadataGeneration(
        omitMetadataGenerationProvidersFromConfig(
          omitProvidersFromConfig(merged, removedProviders),
          removedProviders,
        ),
      ),
    );
    assertPluginsDisableAllowed(next);
    return next;
  }

  private async applySupportedPatch(
    parsedPatch: SupportedMutableConfigPatch,
  ): Promise<MutableDaemonConfig> {
    if (parsedPatch.relay?.enabled !== undefined) assertRelayEnabledUnlocked(this.relayLocks);
    const { removeProviders = [], ...submittedPatch } = parsedPatch;
    const patch = this.foldPatchProfiles(submittedPatch);
    const removedProviders = Array.from(new Set(removeProviders));
    const next = this.buildPatchedDaemonConfig({ parsedPatch, patch, removedProviders });

    const configChanged = !isEqualValue(this.current, next);

    // A replaced API key leaves the speech view unchanged, so a speech patch always persists.
    // Profiles held folded in memory may still be on disk with `featureValues`; saving them writes `options`.
    const profilesStaleOnDisk =
      patch.agentProfiles !== undefined &&
      !isEqualValue(patch.agentProfiles, this.lastKnownPersisted.daemon?.agentProfiles);
    if (
      !configChanged &&
      removedProviders.length === 0 &&
      patch.features === undefined &&
      !profilesStaleOnDisk
    ) {
      return this.current;
    }

    const knownBefore = this.lastKnownPersisted;
    const previousCurrent = this.current;
    await this.commit(this.persistedPatch(patch, removedProviders), () => {
      if (configChanged) this.applyReplacement(next, { removedProviders });
      return true;
    });
    if (patch.workspaceSandbox !== undefined && this.workspaceSandboxOwner) {
      try {
        await this.workspaceSandboxOwner.reloadFromPersisted(
          this.lastKnownPersisted.daemon?.workspaceSandbox,
        );
        this.current = MutableDaemonConfigSchema.parse({
          ...this.current,
          workspaceSandbox: this.workspaceSandboxOwner.getWireConfig(),
        });
      } catch (error) {
        await savePersistedConfigAsync(this.paseoHome, knownBefore, this.logger).catch(() => {});
        this.lastKnownPersisted = knownBefore;
        this.applyReplacement(previousCurrent, { removedProviders: [] });
        throw error;
      }
    }
    if (patch.agentIsolation !== undefined && this.agentIsolationOwner) {
      try {
        await this.agentIsolationOwner.reloadFromPersisted(
          this.lastKnownPersisted.daemon?.agentIsolation,
        );
        this.current = MutableDaemonConfigSchema.parse({
          ...this.current,
          agentIsolation: this.agentIsolationOwner.getWireConfig(),
        });
      } catch (error) {
        await savePersistedConfigAsync(this.paseoHome, knownBefore, this.logger).catch(() => {});
        this.lastKnownPersisted = knownBefore;
        this.applyReplacement(previousCurrent, { removedProviders: [] });
        throw error;
      }
    }
    if (this.speechPersistedChanged(knownBefore, this.lastKnownPersisted)) {
      this.speechOwner?.apply(this.lastKnownPersisted);
    }

    return this.current;
  }

  private readWorkspaceSandbox(
    persisted: PersistedConfig,
  ): NonNullable<MutableDaemonConfig["workspaceSandbox"]> {
    if (this.workspaceSandboxOwner) {
      return this.workspaceSandboxOwner.getWireConfig();
    }
    const ws = persisted.daemon?.workspaceSandbox;
    return {
      mode: ws?.mode ?? "none",
      memory: ws?.memory ?? null,
      swap: ws?.swap ?? null,
      cpu: ws?.cpu ?? null,
      tasks: ws?.tasks ?? null,
    };
  }

  private readAgentIsolation(
    persisted: PersistedConfig,
  ): NonNullable<MutableDaemonConfig["agentIsolation"]> {
    if (this.agentIsolationOwner) {
      return this.agentIsolationOwner.getWireConfig();
    }
    const iso = persisted.daemon?.agentIsolation;
    const mode = iso?.mode ?? "off";
    return {
      mode,
      egressAudit: mode === "strict" ? true : iso?.egressAudit === true,
      allowFallback: iso?.allowFallback === true,
      extraAllowedPaths: iso?.extraAllowedPaths ?? [],
      extraAllowedEnv: iso?.extraAllowedEnv ?? [],
      allowedDomains: iso?.allowedDomains ?? [],
      blockedDomains: iso?.blockedDomains ?? [],
    };
  }

  private readWorktrees(
    rootPath: string | null | undefined,
  ): NonNullable<MutableDaemonConfig["worktrees"]> {
    const root = rootPath?.trim() || null;
    const startupRoot = this.startupPersisted.worktrees?.root?.trim() || null;
    return { root, restartRequired: root !== startupRoot };
  }

  private readSpeech(
    persisted: PersistedConfig,
  ): Pick<MutableDaemonConfig, "features" | "envOverrides"> {
    return this.speechOwner ? this.speechOwner.read(persisted) : {};
  }

  private readPatchedSpeech(
    speechPatch: SpeechSettingsPatch,
  ): Pick<MutableDaemonConfig, "features" | "envOverrides"> {
    if (!this.speechOwner) {
      throw new Error("Speech settings are unavailable for this daemon instance");
    }
    return this.speechOwner.read(this.speechOwner.merge(this.lastKnownPersisted, speechPatch));
  }

  private speechPersistedChanged(previous: PersistedConfig, next: PersistedConfig): boolean {
    return diffPaths(previous, next).some((path) =>
      SPEECH_PERSISTED_PATHS.some((owner) => pathBelongsTo(path, owner)),
    );
  }

  public attachListeners(listeners: ReturnType<typeof createDaemonListeners>) {
    this.listeners = listeners;
  }

  public attachPasswordOwner(owner: DaemonPasswordReloadOwner): void {
    this.passwordOwner = owner;
  }

  public attachWorkspaceSandboxOwner(owner: DaemonWorkspaceSandboxReloadOwner): void {
    this.workspaceSandboxOwner = owner;
    this.current = MutableDaemonConfigSchema.parse({
      ...this.current,
      workspaceSandbox: owner.getWireConfig(),
    });
  }

  public attachAgentIsolationOwner(owner: DaemonAgentIsolationReloadOwner): void {
    this.agentIsolationOwner = owner;
    this.current = MutableDaemonConfigSchema.parse({
      ...this.current,
      agentIsolation: owner.getWireConfig(),
    });
  }

  public persistAuthPasswordHash(hash: string | null): Promise<void> {
    return this.enqueue(async () => {
      const persisted = await this.readPersisted();
      const nextPersisted = applyAuthPasswordHashToPersisted(persisted, hash);
      const knownNext = applyAuthPasswordHashToPersisted(this.lastKnownPersisted, hash);
      await savePersistedConfigAsync(this.paseoHome, nextPersisted, this.logger);
      this.lastKnownPersisted = knownNext;
    });
  }

  public setTailscaleEnabled(
    enabled: boolean,
    localEndpoint: string | undefined,
    confirmed: boolean,
  ) {
    return this.enqueue(async () => {
      const listeners = this.listeners;
      if (!listeners) throw new Error("Tailscale is unavailable");
      const persisted = await this.readPersisted();
      const change = listeners.prepareTailscaleChange(
        persisted.daemon?.listen,
        enabled,
        localEndpoint,
        confirmed,
      );
      if (change.confirmationRequired) {
        return { confirmationRequired: true, ...listeners.status(localEndpoint) };
      }
      await savePersistedConfigAsync(
        this.paseoHome,
        {
          ...persisted,
          daemon: { ...persisted.daemon, listen: change.listen },
        },
        this.logger,
      );
      await change.apply();
      this.lastKnownPersisted = {
        ...this.lastKnownPersisted,
        daemon: { ...this.lastKnownPersisted.daemon, listen: change.listen },
      };
      return { confirmationRequired: false, ...listeners.status(localEndpoint) };
    });
  }

  /**
   * Saves and applies a relay change as one queued step. `approve` sees the relay settings the
   * daemon would run with, before the change is saved and again before it is applied. When it
   * returns false nothing changes and this resolves to false.
   */
  public updateRelay(
    change: RelaySettingsChange,
    approve: (next: MutableRelayConfig) => boolean,
  ): Promise<boolean> {
    return this.enqueue(async () => {
      assertRelayChangeUnlocked(change, this.relayLocks);
      if (!this.reloadSource) {
        throw new Error("Relay settings are unavailable for this daemon instance");
      }
      const edit: PersistedConfigEdit = (source) => ({
        ...source,
        daemon: {
          ...source.daemon,
          relay: applyRelaySettingsChange(source.daemon?.relay ?? {}, change),
        },
      });
      const { mutable } = this.reloadSource.resolve(edit(this.lastKnownPersisted));
      const relay = mutable.relay ?? { enabled: true };
      const next = MutableDaemonConfigSchema.parse({ ...this.current, relay });
      if (!approve(relay)) return false;
      return this.commit(edit, () => {
        // A client may have connected while the file was being written.
        if (!approve(relay)) return false;
        this.applyReplacement(next, { removedProviders: [] });
        return true;
      });
    });
  }

  private readPersisted(): Promise<PersistedConfig> {
    return loadPersistedConfigAsync(this.paseoHome, this.logger, { initializeIfMissing: false });
  }

  public startWatching(): void {
    if (this.stopConfigWatch || !this.reloadSource) return;
    const configPath = getDaemonConfigPath(this.paseoHome);
    let active = true;
    let pending: Promise<void> | undefined;
    let dirty = false;

    const schedule = () => {
      dirty = true;
      if (pending) return;
      pending = this.enqueue(async () => {
        if (!active) return;
        dirty = false;
        try {
          const candidate = await this.readPersisted();
          // Reading migrates old entries, so compare with what the daemon saved in that form.
          const known = PersistedConfigSchema.parse(this.lastKnownPersisted);
          if (active && !isEqualValue(candidate, known)) {
            const { appliedPaths, overrideControlledPaths } = await this.reloadPersisted(candidate);
            for (const path of appliedPaths) this.watchedAppliedPaths.add(path);
            for (const path of overrideControlledPaths)
              this.watchedOverrideControlledPaths.add(path);
          }
        } catch (error) {
          this.logger?.warn?.(
            { err: error },
            "Daemon config reload failed; keeping the active config",
          );
        }
      }).finally(() => {
        pending = undefined;
        if (active && dirty) schedule();
      });
    };
    const onChange = (current: Stats, previous: Stats) => {
      // Ignore metadata-only changes, including the permission fix made by the reader.
      if (
        current.mtimeMs !== previous.mtimeMs ||
        current.size !== previous.size ||
        current.ino !== previous.ino ||
        current.nlink !== previous.nlink
      ) {
        schedule();
      }
    };
    // Poll the path so an editor can replace the underlying file with an atomic rename.
    watchFile(configPath, { interval: 500, persistent: false }, onChange);
    this.stopConfigWatch = async () => {
      active = false;
      unwatchFile(configPath, onChange);
      await pending;
    };
    schedule();
  }

  public async stopWatching(): Promise<void> {
    await this.stopConfigWatch?.();
    this.stopConfigWatch = undefined;
  }

  public reload(): Promise<DaemonConfigReloadResult> {
    return this.enqueue(async () => {
      const result = await this.reloadPersisted();
      // Config commands write to disk before asking for a reload. Report edits
      // the watcher already handled so those commands still explain the outcome.
      const appliedPaths = [
        ...new Set([...this.watchedAppliedPaths, ...result.appliedPaths]),
      ].sort();
      const overrideControlledPaths = [
        ...new Set([...this.watchedOverrideControlledPaths, ...result.overrideControlledPaths]),
      ].sort();
      this.watchedAppliedPaths.clear();
      this.watchedOverrideControlledPaths.clear();
      return { ...result, appliedPaths, overrideControlledPaths };
    });
  }

  private async reloadPersisted(candidate?: PersistedConfig): Promise<DaemonConfigReloadResult> {
    if (!this.reloadSource) {
      throw new Error("Daemon config reload is unavailable for this daemon instance");
    }

    const persisted = candidate ?? (await this.readPersisted());
    const resolved = this.reloadSource.resolve(persisted);
    // Plugin source changes require the plugin lifecycle operation or a daemon
    // restart. The global switch is independently reloadable.
    const desired = MutableDaemonConfigSchema.parse({
      ...foldConfigProfiles({
        config: resolved.mutable,
        providers: resolved.mutable.providers,
        source: "stored",
      }),
      plugins: this.current.plugins,
      worktrees: this.readWorktrees(persisted.worktrees?.root),
      ...this.readSpeech(persisted),
      workspaceSandbox: this.readWorkspaceSandbox(persisted),
      agentIsolation: this.readAgentIsolation(persisted),
    });
    assertPluginsDisableAllowed(desired);
    const changedSinceLastApply = diffPaths(this.lastKnownPersisted, persisted);
    const overrideControlledPaths = compactOwnedPaths(
      changedSinceLastApply.filter((path) =>
        resolved.overrideControlledPaths.some((owner) => pathBelongsTo(path, owner)),
      ),
      resolved.overrideControlledPaths,
    );
    const appliedPaths: string[] = RELOADABLE_PATHS.filter((persistedPath) => {
      if (resolved.overrideControlledPaths.some((owner) => pathBelongsTo(persistedPath, owner))) {
        return false;
      }
      if (
        (ALIASED_TOOL_RELOAD_PATHS.has(persistedPath) ||
          INHERITED_RELAY_PATHS.has(persistedPath)) &&
        !changedSinceLastApply.some((path) => pathBelongsTo(path, persistedPath))
      ) {
        return false;
      }
      const mutablePath = PERSISTED_TO_MUTABLE_PATH.get(persistedPath);
      return (
        mutablePath !== undefined &&
        !isEqualValue(
          getValueAtPath(this.current, mutablePath),
          getValueAtPath(desired, mutablePath),
        )
      );
    });
    const listenChange = await this.listeners?.apply(resolved.listen ?? persisted.daemon?.listen);
    if (listenChange?.applied) appliedPaths.push("daemon.listen");
    if (this.reloadPassword(persisted, resolved.overrideControlledPaths)) {
      appliedPaths.push("daemon.auth.password");
    }
    const sandboxReload = await this.reloadWorkspaceSandbox(
      persisted,
      changedSinceLastApply,
      resolved.overrideControlledPaths,
    );
    if (sandboxReload) {
      desired.workspaceSandbox = sandboxReload.config;
      appliedPaths.push(...sandboxReload.appliedPaths);
    }
    const isolationReload = await this.reloadAgentIsolation(
      persisted,
      changedSinceLastApply,
      resolved.overrideControlledPaths,
    );
    if (isolationReload) {
      desired.agentIsolation = isolationReload.config;
      appliedPaths.push(...isolationReload.appliedPaths);
    }
    const restartRequiredPaths = compactOwnedPaths(
      diffPaths(this.startupPersisted, persisted).filter((path) => {
        if (path === "daemon.listen" && listenChange) return false;
        if (this.passwordOwner && pathBelongsTo(path, "daemon.auth.password")) return false;
        if (this.workspaceSandboxOwner && pathBelongsTo(path, "daemon.workspaceSandbox"))
          return false;
        if (this.agentIsolationOwner && pathBelongsTo(path, "daemon.agentIsolation")) return false;
        if (path === "$schema" || path === "version") return false;
        if (RELOADABLE_PATHS.some((owner) => pathBelongsTo(path, owner))) return false;
        if (this.speechOwner && SPEECH_PERSISTED_PATHS.some((owner) => pathBelongsTo(path, owner)))
          return false;
        return !resolved.overrideControlledPaths.some((owner) => pathBelongsTo(path, owner));
      }),
      [],
    );

    if (listenChange?.restartRequired) {
      restartRequiredPaths.push("daemon.listen");
      restartRequiredPaths.sort();
    }

    const removedProviders = Object.keys(this.current.providers).filter(
      (provider) => !(provider in desired.providers),
    );
    const speechChanged = this.speechPersistedChanged(this.lastKnownPersisted, persisted);
    this.applyReplacement(desired, { removedProviders });
    this.lastKnownPersisted = persisted;
    if (speechChanged && this.speechOwner) {
      this.speechOwner.apply(persisted);
      appliedPaths.push(
        ...SPEECH_PERSISTED_PATHS.filter((owner) =>
          changedSinceLastApply.some((path) => pathBelongsTo(path, owner)),
        ),
      );
    }

    return {
      appliedPaths: [...appliedPaths].sort(),
      restartRequiredPaths,
      overrideControlledPaths,
    };
  }

  /** False when the password did not change or a launch override controls it. */
  private reloadPassword(
    persisted: PersistedConfig,
    overrideControlledPaths: readonly string[],
  ): boolean {
    const overrideControlled = overrideControlledPaths.some((owner) =>
      pathBelongsTo("daemon.auth.password", owner),
    );
    if (!this.passwordOwner || overrideControlled) return false;
    return this.passwordOwner.reloadFromPersisted(persisted.daemon?.auth?.password).changed;
  }

  /** Null when the workspace sandbox settings did not change. */
  private async reloadWorkspaceSandbox(
    persisted: PersistedConfig,
    changedPaths: readonly string[],
    overrideControlledPaths: readonly string[],
  ): Promise<{
    config: MutableDaemonConfig["workspaceSandbox"];
    appliedPaths: string[];
  } | null> {
    const changed = changedPaths.filter((path) => pathBelongsTo(path, "daemon.workspaceSandbox"));
    if (!this.workspaceSandboxOwner || changed.length === 0) return null;
    const result = await this.workspaceSandboxOwner.reloadFromPersisted(
      persisted.daemon?.workspaceSandbox,
    );
    if (!result.changed) return null;
    return {
      config: this.workspaceSandboxOwner.getWireConfig(),
      appliedPaths: changed.filter(
        (path) => !overrideControlledPaths.some((owner) => pathBelongsTo(path, owner)),
      ),
    };
  }

  /** Null when the agent isolation settings did not change. */
  private async reloadAgentIsolation(
    persisted: PersistedConfig,
    changedPaths: readonly string[],
    overrideControlledPaths: readonly string[],
  ): Promise<{
    config: MutableDaemonConfig["agentIsolation"];
    appliedPaths: string[];
  } | null> {
    const changed = changedPaths.filter((path) => pathBelongsTo(path, "daemon.agentIsolation"));
    if (!this.agentIsolationOwner || changed.length === 0) return null;
    const result = await this.agentIsolationOwner.reloadFromPersisted(
      persisted.daemon?.agentIsolation,
    );
    if (!result.changed) return null;
    return {
      config: this.agentIsolationOwner.getWireConfig(),
      appliedPaths: changed.filter(
        (path) => !overrideControlledPaths.some((owner) => pathBelongsTo(path, owner)),
      ),
    };
  }

  private applyReplacement(
    next: MutableDaemonConfig,
    changeDetails: DaemonConfigChangeDetails,
  ): void {
    const changedFieldPaths = Array.from(this.fieldChangeHandlers.keys()).filter((path) => {
      return !isEqualValue(getValueAtPath(this.current, path), getValueAtPath(next, path));
    });
    if (isEqualValue(this.current, next) && changeDetails.removedProviders.length === 0) return;

    const previous = this.current;
    const appliedFieldChanges: AppliedFieldChange[] = [];
    const applyRollbacks: ConfigApplyRollback[] = [];
    this.current = next;
    try {
      for (const path of changedFieldPaths) {
        const handlers = this.fieldChangeHandlers.get(path);
        if (!handlers) {
          continue;
        }
        const value = getValueAtPath(next, path);
        const previousValue = getValueAtPath(previous, path);
        for (const handler of handlers) {
          appliedFieldChanges.push({ handler, previousValue });
          handler(value);
        }
      }
      for (const listener of this.applyListeners) {
        applyRollbacks.push(listener(next, previous, changeDetails));
      }
    } catch (error) {
      this.current = previous;
      const rollbackErrors: unknown[] = [];
      for (const rollback of applyRollbacks.toReversed()) {
        try {
          rollback();
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      for (const change of appliedFieldChanges.toReversed()) {
        try {
          change.handler(change.previousValue);
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (rollbackErrors.length > 0) {
        const rollbackFailure = new Error(
          "Daemon config apply failed and one or more live owners could not roll back",
          { cause: error },
        );
        Object.assign(rollbackFailure, { rollbackErrors });
        throw rollbackFailure;
      }
      throw error;
    }

    for (const listener of this.changeListeners) {
      try {
        listener(next, changeDetails);
      } catch (error) {
        this.logger?.info({ error }, "Daemon config change notification failed");
      }
    }
  }

  public onFieldChange(path: string, handler: FieldChangeHandler): () => void {
    const handlers = this.fieldChangeHandlers.get(path) ?? new Set<FieldChangeHandler>();
    handlers.add(handler);
    this.fieldChangeHandlers.set(path, handlers);

    return () => {
      const currentHandlers = this.fieldChangeHandlers.get(path);
      if (!currentHandlers) {
        return;
      }
      currentHandlers.delete(handler);
      if (currentHandlers.size === 0) {
        this.fieldChangeHandlers.delete(path);
      }
    };
  }

  public onChange(listener: ConfigListener): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  public onApply(listener: ConfigApplyListener): () => void {
    // A live owner must either throw before changing its state or return a
    // rollback that restores the previous config. Notifications belong in
    // onChange so they run only after every live owner commits.
    this.applyListeners.add(listener);
    return () => {
      this.applyListeners.delete(listener);
    };
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutations.then(operation);
    this.mutations = result.catch(() => {});
    return result;
  }

  /** MCP Server settings stay out of the mutable config: its own RPCs own them. */
  public readMcpServer(): DaemonMcpServerConfig {
    return this.lastKnownPersisted.daemon?.mcpServer ?? {};
  }

  /**
   * Reads, changes, and saves the MCP Server settings as one queued step, so overlapping changes
   * each apply to the result of the one before. A `change` that throws saves nothing.
   */
  public updateMcpServer(
    change: (current: DaemonMcpServerConfig) => DaemonMcpServerConfig,
  ): Promise<void> {
    return this.enqueue(async () => {
      const persisted = await this.readPersisted();
      const config = change(persisted.daemon?.mcpServer ?? {});
      const withMcpServer = (source: PersistedConfig): PersistedConfig => ({
        ...source,
        daemon: { ...source.daemon, mcpServer: config },
      });
      await savePersistedConfigAsync(this.paseoHome, withMcpServer(persisted), this.logger);
      this.lastKnownPersisted = withMcpServer(this.lastKnownPersisted);
    });
  }

  public readServicePorts(): Promise<NonNullable<PersistedConfig["worktrees"]>["servicePorts"]> {
    return this.enqueue(async () => {
      try {
        return (await this.readPersisted()).worktrees?.servicePorts;
      } catch {
        return this.lastKnownPersisted.worktrees?.servicePorts;
      }
    });
  }

  /** The config.json edit that saves a client's patch. */
  private persistedPatch(
    patch: Omit<SupportedMutableConfigPatch, "removeProviders">,
    removeProviders: readonly string[],
  ): PersistedConfigEdit {
    return (source) =>
      mergeMutablePatchIntoPersistedConfig({
        persisted: source,
        patch,
        removeProviders,
        persistRelayEnabled: this.relayLocks.enabled === undefined,
        pluginsBeforePatch: this.current.plugins ?? {},
        mergeSpeech: this.speechOwner
          ? (persistedSource, speechPatch) => this.speechOwner!.merge(persistedSource, speechPatch)
          : undefined,
      });
  }

  /**
   * Saves `edit` to config.json, then applies it. The file goes back to what it was when `apply`
   * throws or returns false. Edits someone made to the file by hand stay pending until a reload.
   */
  private async commit(edit: PersistedConfigEdit, apply: () => boolean): Promise<boolean> {
    const persisted = await this.readPersisted();
    const nextPersisted = edit(persisted);
    const knownNext = edit(this.lastKnownPersisted);
    await savePersistedConfigAsync(this.paseoHome, nextPersisted, this.logger);
    let applied = false;
    try {
      applied = apply();
    } finally {
      if (!applied) await savePersistedConfigAsync(this.paseoHome, persisted, this.logger);
    }
    if (applied) this.lastKnownPersisted = knownNext;
    return applied;
  }
}

function applyAuthPasswordHashToPersisted(
  persisted: PersistedConfig,
  hash: string | null,
): PersistedConfig {
  const nextDaemon: NonNullable<PersistedConfig["daemon"]> = { ...persisted.daemon };
  if (hash !== null) {
    nextDaemon.auth = { ...nextDaemon.auth, password: hash };
  } else if (nextDaemon.auth) {
    const { password: _removed, ...restAuth } = nextDaemon.auth;
    if (Object.keys(restAuth).length > 0) {
      nextDaemon.auth = restAuth;
    } else {
      delete nextDaemon.auth;
    }
  }
  const { daemon: _prevDaemon, ...restPersisted } = persisted;
  return Object.keys(nextDaemon).length > 0
    ? { ...restPersisted, daemon: nextDaemon }
    : restPersisted;
}

function mergeMutablePatchIntoPersistedConfig(params: {
  persisted: PersistedConfig;
  patch: Omit<SupportedMutableConfigPatch, "removeProviders">;
  removeProviders: readonly string[];
  persistRelayEnabled: boolean;
  pluginsBeforePatch: PluginSources;
  mergeSpeech?: (persisted: PersistedConfig, patch: SpeechSettingsPatch) => PersistedConfig;
}): PersistedConfig {
  const {
    persisted,
    patch,
    removeProviders,
    persistRelayEnabled,
    pluginsBeforePatch,
    mergeSpeech,
  } = params;
  const daemon = mergeMutableDaemonPatch(persisted.daemon, patch, persistRelayEnabled);
  const agents = mergeMutableAgentPatch(persisted.agents, patch, removeProviders);
  const withSpeech = patch.features
    ? (mergeSpeech ?? mergeSpeechSettingsPatch)(persisted, patch.features)
    : persisted;
  return {
    ...withSpeech,
    ...(patch.worktrees !== undefined
      ? { worktrees: { ...persisted.worktrees, root: patch.worktrees.root ?? undefined } }
      : {}),
    ...(patch.pluginsEnabled !== undefined ? { pluginsEnabled: patch.pluginsEnabled } : {}),
    ...(patch.plugins !== undefined
      ? {
          plugins: applyChangedPluginEntries({
            persisted: persisted.plugins,
            before: pluginsBeforePatch,
            after: patch.plugins,
          }),
        }
      : {}),
    ...(daemon ? { daemon } : { daemon: undefined }),
    ...(agents ? { agents } : { agents: undefined }),
  } as PersistedConfig;
}

type PluginSources = NonNullable<MutableDaemonConfig["plugins"]>;

function enabledRequiredPluginIds(plugins: MutableDaemonConfig["plugins"]): string[] {
  return Object.entries(plugins ?? {})
    .filter(([, source]) => source.enabled !== false && source.required === true)
    .map(([pluginId]) => pluginId)
    .sort((left, right) => left.localeCompare(right));
}

function assertPluginsDisableAllowed(
  config: Pick<MutableDaemonConfig, "pluginsEnabled" | "plugins">,
): void {
  if (config.pluginsEnabled === true) return;
  const requiredIds = enabledRequiredPluginIds(config.plugins);
  if (requiredIds.length === 0) return;
  throw new Error(
    `Cannot disable plugins while required plugins are enabled: ${requiredIds.join(", ")}. Clear their required flag or disable them first.`,
  );
}

// The daemon never reloads plugin entries from config.json, so its copy can be stale. Writing only
// the entries this patch changed keeps entries other writers put on disk until the next restart.
function applyChangedPluginEntries(params: {
  persisted: PersistedConfig["plugins"];
  before: PluginSources;
  after: PluginSources;
}): PluginSources {
  const { persisted, before, after } = params;
  const next: PluginSources = { ...persisted };
  for (const [pluginId, source] of Object.entries(after)) {
    if (!isEqualValue(before[pluginId], source)) next[pluginId] = source;
  }
  for (const pluginId of Object.keys(before)) {
    if (!(pluginId in after)) delete next[pluginId];
  }
  return next;
}

function mergeMutableAgentPatch(
  persistedAgents: PersistedConfig["agents"],
  patch: Omit<SupportedMutableConfigPatch, "removeProviders">,
  removeProviders: readonly string[],
): PersistedConfig["agents"] {
  if (
    patch.providers === undefined &&
    patch.metadataGeneration === undefined &&
    patch.skills === undefined &&
    !hasRestartRecoveryPatch(patch) &&
    patch.idleRuntimeCleanup === undefined &&
    patch.agentShell === undefined &&
    removeProviders.length === 0
  ) {
    return persistedAgents;
  }

  const next = { ...persistedAgents } as Record<string, unknown>;
  const persistedProviderOverrides = omitProvidersFromOverrides(
    persistedAgents?.providers as Record<string, ProviderOverride> | undefined,
    removeProviders,
  );
  const providerOverrides = applyMutableProviderConfigToOverrides(
    persistedProviderOverrides,
    patch.providers,
  );
  if (providerOverrides) next["providers"] = providerOverrides;
  else delete next["providers"];

  const nextMetadataGeneration = mergeMetadataGenerationPatch(
    persistedAgents?.metadataGeneration,
    patch.metadataGeneration,
    removeProviders,
  );
  if (nextMetadataGeneration) next["metadataGeneration"] = nextMetadataGeneration;
  else delete next["metadataGeneration"];

  if (patch.skills?.selection !== undefined) {
    next["skills"] = { selection: patch.skills.selection };
  }

  Object.assign(next, restartRecoveryPatch(patch));
  if (patch.idleRuntimeCleanup !== undefined) {
    next["idleRuntimeCleanup"] = patch.idleRuntimeCleanup;
  }
  if (patch.agentShell !== undefined) {
    const normalized = normalizeAgentShell(patch.agentShell);
    if (normalized) next["shell"] = normalized;
    else delete next["shell"];
  }

  return Object.keys(next).length > 0 ? (next as PersistedConfig["agents"]) : undefined;
}

/** "none", null and blank text remove a saved value. */
function mergeWorkspaceSandboxDaemonPatch(
  next: NonNullable<PersistedConfig["daemon"]>,
  patch: SupportedMutableConfigPatch["workspaceSandbox"],
): void {
  if (patch === undefined) return;
  const merged: NonNullable<typeof next.workspaceSandbox> = { ...next.workspaceSandbox };
  if (patch.mode !== undefined) {
    if (patch.mode === "none") delete merged.mode;
    else merged.mode = patch.mode;
  }
  for (const key of ["memory", "swap", "cpu"] as const) {
    if (patch[key] === undefined) continue;
    const value = patch[key]?.trim();
    if (!value || value === "none") delete merged[key];
    else merged[key] = value;
  }
  if (patch.tasks !== undefined) {
    if (patch.tasks === null) delete merged.tasks;
    else merged.tasks = patch.tasks;
  }
  if (Object.keys(merged).length > 0) next.workspaceSandbox = merged;
  else delete next.workspaceSandbox;
}

function mergeAgentIsolationDaemonPatch(
  next: NonNullable<PersistedConfig["daemon"]>,
  patch: SupportedMutableConfigPatch["agentIsolation"],
): void {
  if (patch === undefined) return;
  const merged: NonNullable<typeof next.agentIsolation> = { ...next.agentIsolation };
  if (patch.mode !== undefined) {
    if (patch.mode === "off") delete merged.mode;
    else merged.mode = patch.mode;
  }
  if (patch.egressAudit !== undefined) {
    if (!patch.egressAudit) delete merged.egressAudit;
    else merged.egressAudit = true;
  }
  if (patch.allowFallback !== undefined) {
    if (!patch.allowFallback) delete merged.allowFallback;
    else merged.allowFallback = true;
  }
  for (const key of [
    "extraAllowedPaths",
    "extraAllowedEnv",
    "allowedDomains",
    "blockedDomains",
  ] as const) {
    if (patch[key] === undefined) continue;
    const cleaned = patch[key].map((entry) => entry.trim()).filter((entry) => entry.length > 0);
    if (cleaned.length === 0) delete merged[key];
    else merged[key] = cleaned;
  }
  if (Object.keys(merged).length > 0) next.agentIsolation = merged;
  else delete next.agentIsolation;
}

function mergeMutableDaemonPatch(
  persistedDaemon: PersistedConfig["daemon"],
  patch: Omit<SupportedMutableConfigPatch, "removeProviders">,
  persistRelayEnabled: boolean,
): PersistedConfig["daemon"] {
  const next = { ...persistedDaemon } as NonNullable<PersistedConfig["daemon"]>;
  if (persistRelayEnabled && patch.relay?.enabled !== undefined) {
    next.relay = { ...next.relay, enabled: patch.relay.enabled };
  }
  if (patch.relay?.requireProtectedSecurity !== undefined) {
    next.relay = { ...next.relay, requireProtectedSecurity: patch.relay.requireProtectedSecurity };
  }
  mergeToolsDaemonPatch(next, patch);
  if (patch.usage) next.usage = patch.usage;
  if (patch.git) {
    next.git = { ...next.git, ...patch.git };
  }
  if (patch.autoArchiveAfterMerge !== undefined) {
    next.autoArchiveAfterMerge = patch.autoArchiveAfterMerge;
  }
  if (patch.enableTerminalAgentHooks !== undefined) {
    next.enableTerminalAgentHooks = patch.enableTerminalAgentHooks;
  }
  if (patch.appendSystemPrompt !== undefined) next.appendSystemPrompt = patch.appendSystemPrompt;
  if (patch.defaultSystemPrompt !== undefined) next.defaultSystemPrompt = patch.defaultSystemPrompt;
  if (patch.terminalProfiles !== undefined) next.terminalProfiles = patch.terminalProfiles;
  if (patch.agentProfiles !== undefined) next.agentProfiles = patch.agentProfiles;
  mergeWorkspaceSandboxDaemonPatch(next, patch.workspaceSandbox);
  mergeAgentIsolationDaemonPatch(next, patch.agentIsolation);
  return Object.keys(next).length > 0 ? next : undefined;
}

function mergeMetadataGenerationPatch(
  persisted: NonNullable<PersistedConfig["agents"]>["metadataGeneration"],
  patch: SupportedMutableConfigPatch["metadataGeneration"],
  removeProviders: readonly string[],
): NonNullable<PersistedConfig["agents"]>["metadataGeneration"] {
  if (patch === undefined && removeProviders.length === 0) {
    return persisted;
  }

  const next: NonNullable<NonNullable<PersistedConfig["agents"]>["metadataGeneration"]> = {
    ...persisted,
  };
  if (patch?.providers !== undefined) {
    next.providers = patch.providers;
  } else if (removeProviders.length > 0 && persisted?.providers) {
    const removed = new Set(removeProviders);
    next.providers = persisted.providers.filter((entry) => !removed.has(entry.provider));
  }

  if (patch?.instructions !== undefined) {
    const trimmed = patch.instructions.trim();
    if (trimmed.length > 0) {
      next.instructions = trimmed;
    } else {
      delete next.instructions;
    }
  }

  return Object.keys(next).length > 0 ? next : undefined;
}

function hasRestartRecoveryPatch(patch: SupportedMutableConfigPatch) {
  return patch.resumeOnStartup !== undefined || patch.resumePrompt !== undefined;
}
function restartRecoveryPatch(patch: SupportedMutableConfigPatch) {
  return {
    ...(patch.resumeOnStartup !== undefined
      ? { resumeOnStartup: normalizeResumeOnStartup(patch.resumeOnStartup) }
      : {}),
    ...(patch.resumePrompt !== undefined ? { resumePrompt: patch.resumePrompt } : {}),
  };
}

function mergeWorkspaceSandboxPatch(
  current: MutableDaemonConfig["workspaceSandbox"],
  patch: NonNullable<SupportedMutableConfigPatch["workspaceSandbox"]>,
): NonNullable<MutableDaemonConfig["workspaceSandbox"]> {
  const currentWs = current ?? { mode: "none" as const };
  return {
    ...currentWs,
    ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
    ...(patch.memory !== undefined ? { memory: patch.memory } : {}),
    ...(patch.swap !== undefined ? { swap: patch.swap } : {}),
    ...(patch.cpu !== undefined ? { cpu: patch.cpu } : {}),
    ...(patch.tasks !== undefined ? { tasks: patch.tasks } : {}),
  };
}

function mergeAgentIsolationPatch(
  current: MutableDaemonConfig["agentIsolation"],
  patch: NonNullable<SupportedMutableConfigPatch["agentIsolation"]>,
): NonNullable<MutableDaemonConfig["agentIsolation"]> {
  const currentIso = current ?? { mode: "off" as const };
  return {
    ...currentIso,
    ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
    ...(patch.egressAudit !== undefined ? { egressAudit: patch.egressAudit } : {}),
    ...(patch.allowFallback !== undefined ? { allowFallback: patch.allowFallback } : {}),
    ...(patch.extraAllowedPaths !== undefined
      ? { extraAllowedPaths: patch.extraAllowedPaths }
      : {}),
    ...(patch.extraAllowedEnv !== undefined ? { extraAllowedEnv: patch.extraAllowedEnv } : {}),
    ...(patch.allowedDomains !== undefined ? { allowedDomains: patch.allowedDomains } : {}),
    ...(patch.blockedDomains !== undefined ? { blockedDomains: patch.blockedDomains } : {}),
  };
}

function mergePatchedProviderOverrides(
  currentProviders: MutableDaemonConfig["providers"] | undefined,
  providersPatch: NonNullable<SupportedMutableConfigPatch["providers"]>,
): Record<string, ProviderOverride> {
  const mergedProviders =
    applyMutableProviderConfigToOverrides(currentProviders, providersPatch) ?? {};
  // The wire patch is partial, so completeness rules apply to the merged entries. They are the
  // same rules config.json is loaded with.
  const patchedProviders: Record<string, ProviderOverride> = {};
  for (const providerId of Object.keys(providersPatch)) {
    const merged = mergedProviders[providerId];
    if (merged) patchedProviders[providerId] = merged;
  }
  const validation = ProviderOverridesSchema.safeParse(patchedProviders);
  if (!validation.success) {
    throw new Error(validation.error.issues[0]?.message ?? "Invalid provider configuration.");
  }
  return mergedProviders;
}
