import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { LaunchWrap } from "../../../utils/launch-wrap.js";
import { composeLaunchWraps } from "../../workspace-sandbox/index.js";
import {
  agentIsolationTag,
  resolveAgentIsolationConfig,
  type AgentIsolationBackend,
  type AgentIsolationMode,
  type AgentIsolationPersistedConfig,
  type EgressPolicy,
  type ResolvedAgentIsolationConfig,
} from "./config.js";
import {
  AgentEgressProxy,
  type AgentEgressDomainRecord,
  type EgressAuditEvent,
} from "./egress-proxy.js";
import {
  buildIsolationEnvAllowlist,
  encodeEnvAllowlistMarker,
  ISOLATION_ENV_ALLOWLIST_MARKER,
  scrubIsolatedEnv,
} from "./env.js";
import { buildBwrapLaunchWrap, ensureEmptyMachineIdFile, probeLinuxBwrap } from "./linux-bwrap.js";
import { prepareMacosSeatbeltWrap, probeMacosSeatbelt } from "./macos-seatbelt.js";
import { prepareWindowsIsolatedProfile, probeWindowsIsolation } from "./windows-env.js";

export {
  AGENT_ISOLATION_MODES,
  AGENT_ISOLATION_BACKENDS,
  AgentIsolationModeSchema,
  AgentIsolationPersistedConfigSchema,
  resolveAgentIsolationConfig,
  normalizeDomainPattern,
  matchesDomainPattern,
  evaluateEgressDomain,
  agentIsolationTag,
  isValidIsolationEnvEntry,
  isValidIsolationPathEntry,
  isValidDomainPattern,
  type AgentIsolationMode,
  type AgentIsolationBackend,
  type AgentIsolationPersistedConfig,
  type ResolvedAgentIsolationConfig,
  type EgressPolicy,
  type EgressDecision,
  type EgressDecisionReason,
  type EgressEvaluation,
} from "./config.js";
export {
  ISOLATION_ENV_ALLOWLIST_MARKER,
  buildIsolationEnvAllowlist,
  matchesEnvAllowlistKey,
  scrubIsolatedEnv,
  encodeEnvAllowlistMarker,
} from "./env.js";
export {
  AgentEgressProxy,
  type EgressAuditEvent,
  type AgentEgressDomainRecord,
  type EgressAuditSnapshot,
} from "./egress-proxy.js";
export {
  BWRAP_SANDBOX_HOSTNAME,
  probeLinuxBwrap,
  buildBwrapLaunchWrap,
  ensureEmptyMachineIdFile,
  type LinuxBwrapProbeResult,
  type BwrapLaunchPlan,
} from "./linux-bwrap.js";
export {
  probeMacosSeatbelt,
  generateSeatbeltProfile,
  prepareMacosSeatbeltWrap,
  type MacosSeatbeltProbeResult,
} from "./macos-seatbelt.js";
export {
  probeWindowsIsolation,
  prepareWindowsIsolatedProfile,
  type WindowsIsolationProbeResult,
} from "./windows-env.js";

export const AGENT_ISOLATION_METADATA_KEY = "hexu.isolation";

interface LoggerLike {
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  debug?(...args: unknown[]): void;
}

export interface AgentIsolationCapabilities {
  platform: NodeJS.Platform;
  available: boolean;
  backend: AgentIsolationBackend;
  diagnostic: string;
  installHint: string | null;
}

export interface AgentIsolationLaunchSummary {
  isolated: boolean;
  mode: AgentIsolationMode;
  backend: AgentIsolationBackend;
  fallback: boolean;
  egressAuditEnabled: boolean;
  workspacePath: string;
  isolatedHome: string;
  exposedRoMounts: string[];
  exposedRwMounts: string[];
  allowedEnvKeys: string[];
  startedAt: string;
}

export interface AgentIsolationRuntimeStatus extends AgentIsolationLaunchSummary {
  agentId: string;
  egressDomains: AgentEgressDomainRecord[];
  recentEgressEvents: EgressAuditEvent[];
  totalEgressAllowed: number;
  totalEgressBlocked: number;
  totalBytesSent: number;
  totalBytesReceived: number;
}

export interface AgentIsolationDaemonStatus {
  mode: AgentIsolationMode;
  egressAudit: boolean;
  allowFallback: boolean;
  capabilities: AgentIsolationCapabilities;
  isolatedAgentCount: number;
  isolatedAgentIds: string[];
}

export interface AgentIsolationWireConfig {
  mode: AgentIsolationMode;
  egressAudit: boolean;
  allowFallback: boolean;
  extraAllowedPaths: string[];
  extraAllowedEnv: string[];
  allowedDomains: string[];
  blockedDomains: string[];
  activeBackend: AgentIsolationBackend;
  available: boolean;
  diagnostic: string;
  installHint: string | null;
}

export interface PrepareAgentIsolationLaunchInput {
  agentId: string;
  provider: string;
  cwd: string;
  wrap?: LaunchWrap;
  env?: Record<string, string>;
}

export interface PreparedAgentIsolationLaunch {
  wrap?: LaunchWrap;
  env: Record<string, string>;
  isolated: boolean;
  summary: AgentIsolationLaunchSummary | null;
}

export class AgentIsolationUnavailableError extends Error {
  constructor(
    public readonly requestedMode: AgentIsolationMode,
    public readonly diagnostic: string,
    public readonly installHint: string | null,
  ) {
    super(
      installHint
        ? `Agent isolation (${requestedMode}) refused to launch because OS sandboxing is unavailable: ${diagnostic} ${installHint}`
        : `Agent isolation (${requestedMode}) refused to launch because OS sandboxing is unavailable: ${diagnostic}`,
    );
    this.name = "AgentIsolationUnavailableError";
  }
}

interface ActiveAgentIsolationRecord {
  agentId: string;
  summary: AgentIsolationLaunchSummary;
  egressProxy: AgentEgressProxy | null;
}

export interface AgentIsolationManagerOptions {
  paseoHome: string;
  config: ResolvedAgentIsolationConfig;
  env?: NodeJS.ProcessEnv;
  logger?: LoggerLike;
  platform?: NodeJS.Platform;
  bwrapBinary?: string;
  probeCapabilities?: () => Promise<AgentIsolationCapabilities>;
}

function collectExtraProviderReadWritePaths(
  paseoHome: string,
  env: Readonly<Record<string, string>> | undefined,
): string[] {
  if (!env) return [];
  const normHome = path.resolve(paseoHome);
  const paths: string[] = [];
  const candidateKeys = [
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_SECURESTORAGE_CONFIG_DIR",
    "CODEX_HOME",
    "OPENCODE_DB",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "ANTIGRAVITY_HOME",
    "VIBE_HOME",
    "KIMI_CODE_HOME",
  ];
  for (const key of candidateKeys) {
    const val = env[key]?.trim();
    if (!val || !path.isAbsolute(val)) continue;
    const resolved = path.resolve(val);
    if (resolved === normHome || resolved.startsWith(`${normHome}${path.sep}`)) {
      paths.push(resolved);
    }
  }
  return paths;
}

export class AgentIsolationManager {
  private readonly paseoHome: string;
  private readonly isolationRoot: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly logger: LoggerLike | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly bwrapBinary: string | undefined;
  private readonly customProbe: (() => Promise<AgentIsolationCapabilities>) | undefined;
  private config: ResolvedAgentIsolationConfig;
  private capabilities: AgentIsolationCapabilities;
  private emptyMachineIdFile: string | null = null;
  private readonly activeAgents = new Map<string, ActiveAgentIsolationRecord>();

  constructor(options: AgentIsolationManagerOptions) {
    this.paseoHome = options.paseoHome;
    this.isolationRoot = path.join(options.paseoHome, "agent-isolation");
    this.env = options.env ?? process.env;
    this.logger = options.logger;
    this.platform = options.platform ?? process.platform;
    this.bwrapBinary = options.bwrapBinary;
    this.customProbe = options.probeCapabilities;
    this.config = options.config;
    this.capabilities = {
      platform: this.platform,
      available: false,
      backend: "none",
      diagnostic: "Host isolation capability check has not run yet.",
      installHint: null,
    };
  }

  get currentConfig(): ResolvedAgentIsolationConfig {
    return this.config;
  }

  get enabled(): boolean {
    return this.config.mode !== "off";
  }

  async initialize(): Promise<void> {
    this.capabilities = await this.probeHostCapabilities();
  }

  async probeHostCapabilities(): Promise<AgentIsolationCapabilities> {
    if (this.customProbe) {
      return this.customProbe();
    }
    if (this.platform === "linux") {
      const result = await probeLinuxBwrap({
        platform: this.platform,
        bwrapBinary: this.bwrapBinary,
      });
      return {
        platform: this.platform,
        available: result.available,
        backend: result.available ? "bwrap" : "none",
        diagnostic: result.diagnostic,
        installHint: result.installHint,
      };
    }
    if (this.platform === "darwin") {
      const result = await probeMacosSeatbelt({ platform: this.platform });
      return {
        platform: this.platform,
        available: result.available,
        backend: result.available ? "seatbelt" : "none",
        diagnostic: result.diagnostic,
        installHint: result.installHint,
      };
    }
    if (this.platform === "win32") {
      const result = probeWindowsIsolation({ platform: this.platform });
      return {
        platform: this.platform,
        available: result.available,
        backend: result.available ? "windows-env" : "none",
        diagnostic: result.diagnostic,
        installHint: result.installHint,
      };
    }
    return {
      platform: this.platform,
      available: false,
      backend: "none",
      diagnostic: `OS-level agent isolation is not supported on platform ${this.platform}.`,
      installHint: null,
    };
  }

  getCapabilities(): AgentIsolationCapabilities {
    return { ...this.capabilities };
  }

  getEgressPolicy(): EgressPolicy {
    return {
      allowedDomains: [...this.config.allowedDomains],
      blockedDomains: [...this.config.blockedDomains],
    };
  }

  getWireConfig(): {
    mode: AgentIsolationMode;
    egressAudit: boolean;
    allowFallback: boolean;
    extraAllowedPaths: string[];
    extraAllowedEnv: string[];
    allowedDomains: string[];
    blockedDomains: string[];
    activeBackend: AgentIsolationBackend;
    available: boolean;
    diagnostic: string;
    installHint: string | null;
  } {
    return {
      mode: this.config.mode,
      egressAudit: this.config.egressAudit,
      allowFallback: this.config.allowFallback,
      extraAllowedPaths: [...this.config.extraAllowedPaths],
      extraAllowedEnv: [...this.config.extraAllowedEnv],
      allowedDomains: [...this.config.allowedDomains],
      blockedDomains: [...this.config.blockedDomains],
      activeBackend: this.capabilities.backend,
      available: this.capabilities.available,
      diagnostic: this.capabilities.diagnostic,
      installHint: this.capabilities.installHint,
    };
  }

  getStatus(): AgentIsolationDaemonStatus {
    const isolatedAgentIds = Array.from(this.activeAgents.keys());
    return {
      mode: this.config.mode,
      egressAudit: this.config.egressAudit,
      allowFallback: this.config.allowFallback,
      capabilities: this.getCapabilities(),
      isolatedAgentCount: isolatedAgentIds.length,
      isolatedAgentIds,
    };
  }

  getAgentIsolationStatus(agentId: string): AgentIsolationRuntimeStatus | null {
    const active = this.activeAgents.get(agentId);
    if (!active) return null;
    const egress = active.egressProxy?.getSnapshot();
    return {
      agentId,
      ...active.summary,
      egressDomains: egress?.domains ?? [],
      recentEgressEvents: egress?.recentEvents ?? [],
      totalEgressAllowed: egress?.totalAllowed ?? 0,
      totalEgressBlocked: egress?.totalBlocked ?? 0,
      totalBytesSent: egress?.totalBytesSent ?? 0,
      totalBytesReceived: egress?.totalBytesReceived ?? 0,
    };
  }

  async reloadFromPersisted(
    persisted: AgentIsolationPersistedConfig | undefined,
  ): Promise<{ changed: boolean }> {
    const { config: nextConfig } = resolveAgentIsolationConfig({
      persisted,
      env: this.env,
    });
    const changed = JSON.stringify(this.config) !== JSON.stringify(nextConfig);
    this.config = nextConfig;
    if (nextConfig.mode !== "off" && !this.capabilities.available) {
      this.capabilities = await this.probeHostCapabilities();
    }
    return { changed };
  }

  private async verifyBackendAvailability(agentId: string): Promise<boolean> {
    if (!this.capabilities.available) {
      this.capabilities = await this.probeHostCapabilities();
    }
    if (this.capabilities.available) return false;
    if (!this.config.allowFallback) {
      throw new AgentIsolationUnavailableError(
        this.config.mode,
        this.capabilities.diagnostic,
        this.capabilities.installHint,
      );
    }
    this.logger?.warn?.(
      {
        agentId,
        mode: this.config.mode,
        diagnostic: this.capabilities.diagnostic,
      },
      "Agent isolation falling back to env-only isolation because allowFallback is enabled",
    );
    return true;
  }

  private async ensureEgressProxy(
    agentId: string,
    enabled: boolean,
  ): Promise<{ proxy: AgentEgressProxy | null; proxyEnv: Record<string, string> }> {
    const existing = this.activeAgents.get(agentId)?.egressProxy ?? null;
    if (!enabled) return { proxy: existing, proxyEnv: {} };
    const proxy =
      existing ??
      new AgentEgressProxy({
        getPolicy: () => this.getEgressPolicy(),
      });
    const proxyUrl = proxy.proxyUrl ?? (await proxy.start());
    return {
      proxy,
      proxyEnv: {
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        ALL_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        https_proxy: proxyUrl,
        all_proxy: proxyUrl,
        NO_PROXY: "localhost,127.0.0.1,::1",
        no_proxy: "localhost,127.0.0.1,::1",
      },
    };
  }

  private async preparePlatformIsolation(params: {
    tag: string;
    cwd: string;
    isolatedHome: string;
    isolatedTmp: string;
    usingFallback: boolean;
    extraProviderRwPaths: string[];
  }): Promise<{
    isolationWrap: LaunchWrap | undefined;
    backend: AgentIsolationBackend;
    exposedRoMounts: string[];
    exposedRwMounts: string[];
    isolatedProfileEnv: Record<string, string>;
  }> {
    const { tag, cwd, isolatedHome, isolatedTmp, usingFallback, extraProviderRwPaths } = params;
    if (this.platform === "win32") {
      return {
        isolationWrap: undefined,
        backend: "windows-env",
        exposedRoMounts: [],
        exposedRwMounts: [path.resolve(isolatedHome), path.resolve(cwd)],
        isolatedProfileEnv: await prepareWindowsIsolatedProfile(isolatedHome),
      };
    }

    const tmpValue = this.platform === "linux" && !usingFallback ? "/tmp" : isolatedTmp;
    const isolatedProfileEnv: Record<string, string> = {
      HOME: isolatedHome,
      TMPDIR: tmpValue,
      TEMP: tmpValue,
      TMP: tmpValue,
      XDG_CONFIG_HOME: path.join(isolatedHome, ".config"),
      XDG_DATA_HOME: path.join(isolatedHome, ".local", "share"),
      XDG_CACHE_HOME: path.join(isolatedHome, ".cache"),
      XDG_STATE_HOME: path.join(isolatedHome, ".local", "state"),
    };

    if (!usingFallback && this.platform === "linux") {
      if (!this.emptyMachineIdFile) {
        this.emptyMachineIdFile = await ensureEmptyMachineIdFile(this.isolationRoot);
      }
      const plan = await buildBwrapLaunchWrap({
        bwrapBinary: this.bwrapBinary,
        workspaceDir: cwd,
        isolatedHome,
        emptyMachineIdFile: this.emptyMachineIdFile,
        extraAllowedPaths: this.config.extraAllowedPaths,
        extraReadWritePaths: extraProviderRwPaths,
        hostPath: this.env.PATH,
      });
      return {
        isolationWrap: plan.wrap,
        backend: "bwrap",
        exposedRoMounts: plan.exposedRoMounts,
        exposedRwMounts: plan.exposedRwMounts,
        isolatedProfileEnv,
      };
    }

    if (!usingFallback && this.platform === "darwin") {
      const seatbelt = await prepareMacosSeatbeltWrap({
        profilesDir: path.join(this.isolationRoot, "profiles"),
        agentTag: tag,
        workspaceDir: cwd,
        isolatedHome,
        isolatedTmp,
        extraAllowedPaths: this.config.extraAllowedPaths,
        extraReadWritePaths: extraProviderRwPaths,
      });
      return {
        isolationWrap: seatbelt.wrap,
        backend: "seatbelt",
        exposedRoMounts: seatbelt.exposedRoMounts,
        exposedRwMounts: seatbelt.exposedRwMounts,
        isolatedProfileEnv,
      };
    }

    return {
      isolationWrap: undefined,
      backend: usingFallback ? "env-fallback" : this.capabilities.backend,
      exposedRoMounts: [],
      exposedRwMounts: [path.resolve(isolatedHome), path.resolve(cwd)],
      isolatedProfileEnv,
    };
  }

  async prepareLaunch(
    input: PrepareAgentIsolationLaunchInput,
  ): Promise<PreparedAgentIsolationLaunch> {
    const baseEnv = input.env ? { ...input.env } : {};
    if (this.config.mode === "off") {
      return {
        wrap: input.wrap,
        env: baseEnv,
        isolated: false,
        summary: null,
      };
    }

    const usingFallback = await this.verifyBackendAvailability(input.agentId);
    const tag = agentIsolationTag(input.agentId);
    const isolatedHome = path.join(this.isolationRoot, "homes", tag);
    const isolatedTmp = path.join(this.isolationRoot, "tmp", tag);

    await Promise.all([
      mkdir(isolatedHome, { recursive: true, mode: 0o700 }),
      mkdir(path.join(isolatedHome, ".config"), { recursive: true, mode: 0o700 }),
      mkdir(path.join(isolatedHome, ".local", "share"), { recursive: true, mode: 0o700 }),
      mkdir(path.join(isolatedHome, ".cache"), { recursive: true, mode: 0o700 }),
      mkdir(path.join(isolatedHome, ".local", "state"), { recursive: true, mode: 0o700 }),
      mkdir(isolatedTmp, { recursive: true, mode: 0o700 }),
    ]);

    const egressAuditEnabled = this.config.mode === "strict" || this.config.egressAudit;
    const { proxy: egressProxy, proxyEnv } = await this.ensureEgressProxy(
      input.agentId,
      egressAuditEnabled,
    );

    const allowedEnvKeys = buildIsolationEnvAllowlist({
      provider: input.provider,
      extraAllowedEnv: this.config.extraAllowedEnv,
      explicitLaunchEnvKeys: Object.keys(baseEnv),
      egressAuditEnabled,
      platform: this.platform,
    });

    const extraProviderRwPaths = collectExtraProviderReadWritePaths(this.paseoHome, baseEnv);
    const platformPrep = await this.preparePlatformIsolation({
      tag,
      cwd: input.cwd,
      isolatedHome,
      isolatedTmp,
      usingFallback,
      extraProviderRwPaths,
    });

    const nextEnv: Record<string, string> = {
      ...baseEnv,
      ...platformPrep.isolatedProfileEnv,
      ...proxyEnv,
      [ISOLATION_ENV_ALLOWLIST_MARKER]: encodeEnvAllowlistMarker(allowedEnvKeys),
    };

    const summary: AgentIsolationLaunchSummary = {
      isolated: true,
      mode: this.config.mode,
      backend: platformPrep.backend,
      fallback: usingFallback,
      egressAuditEnabled,
      workspacePath: path.resolve(input.cwd),
      isolatedHome: path.resolve(isolatedHome),
      exposedRoMounts: platformPrep.exposedRoMounts,
      exposedRwMounts: platformPrep.exposedRwMounts,
      allowedEnvKeys,
      startedAt: new Date().toISOString(),
    };

    this.activeAgents.set(input.agentId, {
      agentId: input.agentId,
      summary,
      egressProxy,
    });

    return {
      wrap: composeLaunchWraps(platformPrep.isolationWrap, input.wrap),
      env: nextEnv,
      isolated: true,
      summary,
    };
  }

  async releaseAgent(agentId: string): Promise<void> {
    const active = this.activeAgents.get(agentId);
    if (!active) return;
    this.activeAgents.delete(agentId);
    if (active.egressProxy) {
      await active.egressProxy.close().catch(() => {});
    }
  }

  async shutdown(): Promise<void> {
    const proxies = Array.from(this.activeAgents.values())
      .map((entry) => entry.egressProxy)
      .filter((proxy): proxy is AgentEgressProxy => proxy !== null);
    this.activeAgents.clear();
    await Promise.all(proxies.map((proxy) => proxy.close().catch(() => {})));
  }
}

/**
 * Helper for standalone callers and tests to apply isolation wrapping and strict env scrubbing
 * directly to a command invocation.
 */
export function applyIsolationToSpawnEnv(
  sourceEnv: NodeJS.ProcessEnv,
  launchEnv: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const rawMarker = launchEnv[ISOLATION_ENV_ALLOWLIST_MARKER];
  const merged = { ...sourceEnv, ...launchEnv };
  if (!rawMarker) {
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(merged)) {
      if (value !== undefined) clean[key] = value;
    }
    return clean;
  }
  let allowlist: string[] = [];
  try {
    const parsed = JSON.parse(rawMarker);
    if (Array.isArray(parsed)) {
      allowlist = parsed.filter((item): item is string => typeof item === "string");
    }
  } catch {
    allowlist = [];
  }
  return scrubIsolatedEnv(merged, allowlist, platform);
}
