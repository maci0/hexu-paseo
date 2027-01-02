import { createRealpathAwarePathMatcher } from "../utils/path.js";
import { timingSafeEqual } from "node:crypto";
import { createConnection } from "node:net";
import { DaemonEventBus, createDaemonEventBridge } from "./events/index.js";
import { cleanupPendingWorktreeCreations } from "../utils/worktree.js";
import { unarchiveWorkspaceAgents } from "./workspace-archive-service.js";
import {
  DEFAULT_RESOLVE_INTERRUPTED_PROMPT,
  createRestartRecovery,
  createResumeDispatch,
} from "./agent/restart-recovery/index.js";
import { unarchiveAgentState } from "./agent/agent-prompt.js";
import { createChangeRequestWatches } from "./agent/change-request-watches/index.js";
import { createIdleRuntimeCleanup } from "./agent/idle-runtime-cleanup/index.js";
import {
  agentSubscriptionsSchema,
  createAgentSubscriptions,
  createSqliteAgentSubscriptionStore,
  createSubscriptionObservation,
} from "./agent/agent-subscriptions/index.js";
import {
  agentMessageQueueSchema,
  createSqliteAgentMessageQueueStore,
  type AgentMessageDelivery,
  type AgentMessageQueueStore,
} from "./agent/agent-messages/index.js";
import type { AgentQueueBackend } from "./session/agent-queue-source.js";
import {
  connectWorkspaceGitToRuntimeStore,
  createWorkspaceRuntimeStore,
} from "./workspace-runtime-store/index.js";
import type { PluginRegistries } from "@getpaseo/protocol/plugin-registry";
import { normalizeResumeOnStartup } from "@getpaseo/protocol/messages";
import {
  authenticateAndResolve,
  runAccessAdmission,
  sanitizeAccessHeaders,
} from "./plugins/access-policy.js";
import { resolvePluginActorAccount } from "./plugins/access-audit.js";
import { describeHookWorkspace } from "./plugins/lifecycle/index.js";
import type { DaemonCaller } from "./authorization/index.js";
import express from "express";
import { createServer as createHTTPServer, type IncomingMessage, type ServerResponse } from "http";
import { constants } from "fs";
import { mkdir, open, readFile, rm, stat } from "fs/promises";
import {
  getCachedHostMachineKind,
  primeHostMachineKind,
  type HostMachineKind,
} from "./host-machine-kind.js";
import { getHostName } from "./host-name.js";
import { applyWindowsNoDefaultCurrentDirectoryInExePath } from "./paseo-env.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveHostSecretRef, resolveLoopbackHttpGrant } from "./plugins/wasm-loopback-http.js";
import type { Logger } from "pino";
import { z } from "zod";

import {
  createDaemonListeners,
  parseListenString,
  formatListenTarget,
  splitListen,
  type ListenTarget,
  type TailscaleNetwork,
} from "./listeners.js";
export { parseListenString, formatListenTarget, type ListenTarget } from "./listeners.js";
import {
  createLoopbackAgentEndpoint,
  createTerminalActivityJsonParser,
  isLoopbackRemoteAddress,
  type LoopbackAgentEndpoint,
} from "./loopback-agent-endpoint.js";

function resolveBoundListenTarget(
  listenTarget: ListenTarget,
  httpServer: ReturnType<typeof createHTTPServer>,
): ListenTarget {
  if (listenTarget.type !== "tcp") {
    return listenTarget;
  }

  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("HTTP server did not expose a TCP address after listening");
  }

  return {
    type: "tcp",
    host: listenTarget.host,
    port: address.port,
  };
}

export async function fanOutReconciledWorkspaceUpdates(input: {
  sessions: Iterable<{
    syncWorkspaceGitObserversForExternalWorkspaceIds(workspaceIds: Iterable<string>): Promise<void>;
    emitWorkspaceUpdatesForExternalWorkspaceIds(workspaceIds: Iterable<string>): Promise<void>;
  }>;
  workspaceIds: readonly string[];
  logger: Pick<Logger, "warn">;
}): Promise<void> {
  await Promise.all(
    Array.from(input.sessions, async (session) => {
      try {
        await session.syncWorkspaceGitObserversForExternalWorkspaceIds(input.workspaceIds);
      } catch (error) {
        input.logger.warn(
          { err: error },
          "Failed to sync workspace Git observers after reconciliation",
        );
      }
      try {
        await session.emitWorkspaceUpdatesForExternalWorkspaceIds(input.workspaceIds);
      } catch (error) {
        input.logger.warn({ err: error }, "Failed to emit workspace updates after reconciliation");
      }
    }),
  );
}

import { VoiceAssistantWebSocketServer, isDaemonOriginAllowed } from "./websocket-server.js";
import { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";
import { createWorkspaceLabelService } from "./workspace-labels/index.js";
import { createChangeRequestRouter } from "../services/change-request-router.js";
import { createForgeService } from "../services/forge-registry.js";
import { createForgeResolver } from "../services/forge-resolver.js";
import { createGitHubService } from "../services/github-service.js";
import { createPaseoWorktree as createRegisteredPaseoWorktree } from "./paseo-worktree-service.js";
import { createWorkspaceProvisioningService } from "./session/workspace-provisioning/workspace-provisioning-service.js";
import { createPaseoWorktreeWorkflow } from "./worktree-session.js";
import { DownloadTokenStore } from "./file-download/token-store.js";
import { formatAttachmentContentDisposition } from "./file-download/content-disposition.js";
import type { OpenAiSpeechProviderConfig } from "./speech/providers/openai/config.js";
import type { LocalSpeechProviderConfig } from "./speech/providers/local/config.js";
import type { RequestedSpeechProviders } from "./speech/speech-types.js";
import { createSpeechService, type SpeechService } from "./speech/speech-runtime.js";
import { createSpeechSettingsOwner } from "./speech/speech-settings.js";
import { ensureUnarchivedAgentLoaded } from "./agent/agent-loading.js";
import { AgentProcessStore } from "./agent/agent-process/agent-process-store.js";
import { AgentManager } from "./agent/agent-manager.js";
import {
  discoverAvailableAgentShells,
  findDefaultAgentShell,
  hasExplicitProviderShell,
  normalizeAgentShell,
  resolveInheritedAgentShell,
} from "./agent/agent-shell.js";
import { AgentProjector } from "./agent/agent-projections.js";
import {
  createStoredAgentTimeline,
  timelineSchema,
  type AgentTimeline,
} from "./agent/timeline/index.js";
import { openDaemonDatabase, type DaemonDatabase } from "./database/index.js";
import { creationStoreSchema } from "./creation/index.js";
import { messageReceiptsSchema } from "./message-receipts/index.js";
import { AgentStorage, agentStorageSchema } from "./agent/agent-storage.js";
import { AccessService, accessSchema } from "./access/index.js";
import { mcpServerSchema, PaseoMcpServer } from "./mcp-server/index.js";
import { OWNER_PERMISSIONS } from "./authorization/index.js";
import type { PaseoToolHostDependencies } from "./agent/tools/paseo-tools.js";
import type { PaseoToolRuntimeContext } from "./agent/tools/types.js";
import { providerInstancesSchema } from "./agent/provider-instances/index.js";
import { createAgentProviderRuntime } from "./agent/provider-runtime.js";
import { PROVIDER_BACKGROUND_REFRESH_INTERVAL_MS } from "./agent/provider-refresh-schedule.js";
import { bootstrapWorkspaceRegistries } from "./workspace-registry-bootstrap.js";
import { SqliteWorkspaceRegistry, workspaceRegistrySchema } from "./sqlite-workspace-registry.js";
import { WorkspaceReconciliationService } from "./workspace-reconciliation-service.js";
import {
  FileBackedProjectRegistry,
  type WorkspaceArchiveContext,
  type WorkspaceRegistry,
} from "./workspace-registry.js";
import { CheckoutDiffManager } from "./checkout-diff-manager.js";
import { ScheduleService } from "./schedule/service.js";
import { DaemonConfigStore, type MutableDaemonConfig } from "./daemon-config-store.js";
import {
  resolveDaemonToolsFromConfigOptions,
  resolveDaemonToolsFromMutableConfig,
  type ResolvedDaemonToolsConfig,
} from "./tools-config.js";
import { createOrchestrationSkills } from "./orchestration-skills/index.js";
import {
  resolveRelayLaunchSources,
  resolveReloadableConfig,
  resolveListenAddress,
  type ListenOverrideSource,
  type ResolvedDaemonSettings,
  type CliConfigOverrides,
} from "./config.js";
import { isPaseoToolPolicyEnabled, resolvePaseoToolPolicy } from "./agent/paseo-tool-policy.js";
import { BrowserToolsBroker } from "./browser-tools/broker.js";
import { DaemonConfigBrowserToolsPolicy } from "./browser-tools/policy.js";
import { WorkspaceGitServiceImpl } from "./workspace-git-service.js";
import { findWorkspaceIdForPath } from "./resolve-workspace-id-for-path.js";
import {
  archivePersistedWorkspaceRecord,
  killTerminalsForWorkspace,
  type ActiveWorkspaceRef,
  type ArchiveDependencies,
} from "./workspace-archive-service.js";
import { WorkspaceArchiveOperations } from "./workspace-archive-operations.js";
import {
  createWorkspaceArchive,
  formatArchiveWarningsSummary,
  type WorkspaceArchive,
  type WorkspaceArchiveFactory,
} from "./workspace-archive/index.js";
import { setupAutoArchiveOnMerge } from "./auto-archive-on-merge/index.js";
import { wrapSessionMessage, type SessionOutboundMessage } from "./messages.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import {
  startWorkerTerminalManager,
  type DaemonTerminalManager,
} from "../terminal/worker-terminal-manager.js";
import { withTerminalCreateHook } from "../terminal/terminal-create-hook.js";
import { applyTerminalAgentHookSetting } from "../terminal/agent-hooks/terminal-agent-hook-setting.js";
import { daemonKeyFingerprint, loadOrCreateDaemonKeyPair } from "./daemon-keypair.js";
import { startLanPairing, type LanSessionRuntime } from "./lan-discovery/index.js";
import { createRelayControl } from "./relay-control.js";
import { createRelayRuntime } from "./relay-runtime.js";
import { resolveRelayLocks, resolveRelayRuntimeConfig } from "./relay-settings.js";
import { admitSecuredRelaySocket } from "./websocket/secure-relay-ingress.js";
import type { PushNotifications } from "./push/index.js";
import { getOrCreateServerId } from "./server-id.js";
import { resolveDaemonVersion } from "./daemon-version.js";
import type { AgentClient, AgentProvider, AgentTimelineItem } from "./agent/agent-sdk-types.js";
import type {
  AgentProfile,
  AgentSkillSelection,
  FirstAgentContext,
  PluginSource,
  TerminalProfile,
} from "@getpaseo/protocol/messages";
import type {
  AgentProviderRuntimeSettingsMap,
  ProviderOverride,
} from "./agent/provider-launch-config.js";
import { type PersistedConfig } from "./persisted-config.js";
import { releaseWorkspaceServicePortPlan } from "./workspace-service-port-registry.js";
import { FileObserver } from "./file-explorer/observer.js";
import { ProjectConfigStore } from "../utils/paseo-config-file.js";
import { ScriptHealthMonitor } from "./script-health-monitor.js";
import { createScriptStatusEmitter } from "./script-status-projection.js";
import { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import { createWorkspaceScriptsService } from "./session/workspace-scripts/workspace-scripts-service.js";
import {
  assertWorkspaceAutomationAllowedForWorkspace,
  isCheckoutUntrusted,
} from "./workspace-automation-gate.js";
import { spawnWorkspaceScript } from "./worktree-bootstrap.js";
import {
  createManagedProcessRegistry,
  createSystemManagedProcessTable,
  type ManagedProcessRegistry,
} from "./managed-processes/managed-processes.js";
import { terminateWithTreeKill } from "../utils/tree-kill.js";
import { withTimeout } from "../utils/promise-timeout.js";
import { isHostnameAllowed, type HostnamesConfig } from "./hostnames.js";
import {
  createRequireBearerMiddleware,
  passwordSourceKeyForHttpRequest,
  resolveAgentMcpCaller,
  type DaemonAuthConfig,
  type ResolvedDaemonAuthConfig,
} from "./auth.js";
import { AgentMcpTokenRegistry } from "./agent/mcp-token-registry.js";
import { resolveDaemonPasswordStore } from "./auth/daemon-password-store.js";
import {
  isOwnerSocket,
  isUnixOwnerEndpoint,
  removeStaleUnixSocket,
  startOwnerListener,
  type OwnerListener,
} from "./owner-ipc.js";
import { createWebUiMiddleware } from "./web-ui.js";
import { WorkspaceAutoName } from "./workspace-auto-name.js";
import { createGitMutationService } from "./session/git-mutation/git-mutation-service.js";
import { registeredWorkspaceIdsOnCheckout } from "./workspace-directory.js";
import { configureGitProcessPolicy } from "../utils/run-git-command.js";
import { resolveGitProcessPolicy } from "../utils/git-process-scheduler.js";
import { acquireDaemonProcessLauncher } from "../utils/spawn.js";
import { resolveFirstAgentPromptTitle } from "./agent/create-agent-title.js";
import {
  createAgentCommand,
  type CreateAgentCommandDependencies,
} from "./agent/create-agent/create.js";
import { archiveAgentCommand, cancelAgentRunCommand } from "./agent/lifecycle-command.js";
import { CreateAgentLifecycleDispatch } from "./agent/create-agent-lifecycle-dispatch.js";
import {
  HubRelationshipController,
  type HubRelationshipClock,
  type HubRelationshipRetryPolicy,
} from "./hub/relationship-controller.js";
import {
  DirectHubRelationshipRemote,
  type HubRelationshipRemote,
} from "./hub/relationship-remote.js";
import { DaemonExecutions } from "./hub/daemon-executions.js";
import { PluginService } from "./plugins/index.js";
import { createPluginWorkspaceArchiveCheck } from "./plugins/workspace-archive-check.js";
import {
  closeWorkspaceServiceTunnels,
  parseServiceTunnelExposureId,
  TunnelManager,
} from "./tunnels/index.js";
import { BuiltinPluginLoader } from "./plugins/builtin/index.js";
import { ManagedPluginSources } from "./plugins/managed-source.js";
import { ProjectIconStore } from "../utils/project-custom-icon.js";
import {
  resolveWorkspaceSandboxConfig,
  WorkspaceSandboxManager,
  type ResolvedWorkspaceSandboxConfig,
} from "./workspace-sandbox/index.js";
import {
  AgentIsolationManager,
  resolveAgentIsolationConfig,
  type ResolvedAgentIsolationConfig,
} from "./agent/isolation/index.js";

const MCP_DEBUG_BATCH_LIMIT = 10;
const MCP_DEBUG_SECRET = "[redacted]";
const DOWNLOAD_OPEN_FLAGS =
  process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;

const TerminalActivityReportSchema = z.object({
  terminalId: z.string().min(1),
  token: z.string().min(1),
  state: z.enum(["running", "idle", "needs-input"]),
});

const TERMINAL_ACTIVITY_STATE_MAP = {
  running: "working",
  idle: "idle",
  "needs-input": "attention",
} as const;

export function createTerminalActivityRouteHandler(
  terminalManager: TerminalManager,
): express.RequestHandler {
  return async (req, res) => {
    if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    const parsed = TerminalActivityReportSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid terminal activity report" });
      return;
    }

    const validation = terminalManager.validateTerminalActivityToken(
      parsed.data.terminalId,
      parsed.data.token,
    );
    if (validation !== "valid") {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    try {
      const updated = await terminalManager.setTerminalActivity(
        parsed.data.terminalId,
        TERMINAL_ACTIVITY_STATE_MAP[parsed.data.state],
      );
      if (!updated) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      res.status(204).end();
    } catch {
      res.status(500).json({ error: "Failed to update terminal activity" });
    }
  };
}

function describeMcpRequest(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { shape: value === null ? "null" : typeof value };
  }
  const request = value as Record<string, unknown>;
  return {
    shape: "request",
    ...(typeof request.jsonrpc === "string" ? { jsonrpc: request.jsonrpc } : {}),
    ...(typeof request.method === "string" ? { method: request.method } : {}),
    hasId: "id" in request,
    hasParams: "params" in request,
  };
}

function describeMcpDebugPayload(value: unknown): Record<string, unknown> {
  if (!Array.isArray(value)) return describeMcpRequest(value);
  const sampled = value.slice(0, MCP_DEBUG_BATCH_LIMIT).map(describeMcpRequest);
  return {
    shape: "batch",
    count: value.length,
    sampled,
    ...(sampled.length < value.length ? { skipped: value.length - sampled.length } : {}),
  };
}

export type PaseoOpenAIConfig = OpenAiSpeechProviderConfig;
export type PaseoLocalSpeechConfig = LocalSpeechProviderConfig;

export interface PaseoSpeechSttLanguages {
  dictation: string | undefined;
  voice: string;
}

export interface PaseoSpeechConfig {
  providers: RequestedSpeechProviders;
  // Where local models live, whether or not a feature currently uses the local provider.
  localModelsDir: string;
  sttLanguages?: PaseoSpeechSttLanguages;
  local?: PaseoLocalSpeechConfig;
}

export type DaemonLifecycleIntent =
  | {
      type: "shutdown";
      clientId: string;
      requestId: string;
      reason: string;
      keepTerminals: boolean;
      keepAgents: boolean;
    }
  | {
      type: "restart";
      clientId: string;
      requestId: string;
      reason: string;
      keepTerminals: boolean;
      keepAgents: boolean;
    }
  | {
      type: "fatal";
      reason: string;
      keepTerminals: false;
      keepAgents: false;
    };

export interface PaseoDaemonConfig {
  listen: string;
  paseoHome: string;
  daemonVersion?: string;
  desktopManaged?: boolean;
  worktreesRoot?: string;
  corsAllowedOrigins: string[];
  allowedHosts?: HostnamesConfig;
  hostnames?: HostnamesConfig;
  trustedProxies?: true | string[];
  tools?: ResolvedDaemonToolsConfig;
  mcpEnabled?: boolean;
  mcpInjectIntoAgents?: boolean;
  usageEnabled?: boolean;
  browserToolsEnabled?: boolean;
  git?: {
    maxProcessesPerSecond: number;
    maxProcessConcurrency: number;
    useUgit?: boolean;
  };
  autoArchiveAfterMerge?: boolean;
  enableTerminalAgentHooks?: boolean;
  appendSystemPrompt?: string;
  defaultSystemPrompt?: boolean;
  terminalProfiles?: TerminalProfile[];
  agentProfiles?: AgentProfile[];
  skillSelection?: AgentSkillSelection;
  pluginsEnabled?: boolean;
  plugins?: Record<string, PluginSource>;
  pluginRegistries?: PluginRegistries;
  pluginRegistryUrl?: string;
  mcpDebug: boolean;
  isDev?: boolean;
  agentClients: Partial<Record<AgentProvider, AgentClient>>;
  agentStoragePath: string;
  relayEnabled?: boolean;
  relayRequireProtectedSecurity?: boolean;
  relayEndpoint?: string;
  relayPublicEndpoint?: string;
  relayUseTls?: boolean;
  relayPublicUseTls?: boolean;
  deprecatedConfigWarnings?: string[];
  webUi?: {
    enabled: boolean;
    distDir: string | null;
  };
  appBaseUrl?: string;
  auth?: DaemonAuthConfig;
  openai?: PaseoOpenAIConfig;
  speech?: PaseoSpeechConfig;
  voiceLlmProvider?: AgentProvider | null;
  voiceLlmProviderExplicit?: boolean;
  voiceLlmModel?: string | null;
  workspaceSandbox?: ResolvedWorkspaceSandboxConfig;
  agentIsolation?: ResolvedAgentIsolationConfig;
  /** Config files resolve this to true by default. A config built in code opts in. */
  lanPairingEnabled?: boolean;
  dictationFinalTimeoutMs?: number;
  downloadTokenTtlMs?: number;
  agentProviderSettings?: AgentProviderRuntimeSettingsMap;
  idleRuntimeCleanup?: boolean;
  resumeOnStartup?: import("@getpaseo/protocol/messages").ResumeOnStartupValue;
  resumePrompt?: string;
  agentShell?: string | null;
  providerCatalogRefreshTimeoutMs?: number;
  metadataGeneration?: {
    providers?: Array<{
      provider: string;
      model?: string;
      thinkingOptionId?: string;
    }>;
    instructions?: string;
  };
  providerOverrides?: Record<string, ProviderOverride>;
  log?: PersistedConfig["log"];
  onLifecycleIntent?: (intent: DaemonLifecycleIntent) => void;
  pushNotifications?: PushNotifications;
  managedProcesses?: ManagedProcessRegistry;
  /** Boot in warm-standby mode (defer ownership/sockets/schedules until activate() is called). */
  warmStandby?: boolean;
  /** Ephemeral loopback secret authenticating /api/internal/warm-* control requests. */
  handoverToken?: string;
  /** Optional local Unix socket path or host:port to receive a single-shot warm-readiness event. */
  warmReadyEndpoint?: string;
  /** Invoked once a warm-standby daemon completes activation and owns local endpoints. */
  onWarmActivated?: () => Promise<void> | void;
  /** Invoked when a live daemon quiesces for warm handover so supervisor keeps terminals/agents. */
  onWarmQuiesced?: () => void;
  configReload?: {
    env: NodeJS.ProcessEnv;
    cli?: CliConfigOverrides;
    overrideControlledPaths: string[];
    listenOverrideSource?: ListenOverrideSource;
    relayEnabledFallback: boolean;
    startupPersisted: PersistedConfig;
  };
}

export interface PaseoDaemon {
  config: PaseoDaemonConfig;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  workspaceRegistry: WorkspaceRegistry;
  terminalManager: TerminalManager;
  tunnelManager: TunnelManager;
  scriptRuntimeStore: WorkspaceScriptRuntimeStore;
  browserToolsBroker: BrowserToolsBroker;
  start(): Promise<void>;
  /**
   * Stops the daemon. Terminals keep running for the next daemon only with keepTerminals, and
   * active hosted agents keep running for takeover only with keepAgents.
   */
  stop(options?: { keepTerminals?: boolean; keepAgents?: boolean }): Promise<void>;
  getListenTarget(): ListenTarget | null;
  getOwnerEndpoint(): string | undefined;
  getServerId(): string;
  isStandby(): boolean;
  getWarmStatus(): {
    ready: boolean;
    standby: boolean;
    activated: boolean;
    quiesced: boolean;
    fatal: boolean;
    error?: string;
    pid: number;
    handoverEpoch?: number;
    candidateId?: string;
    quiescedHandoverEpoch?: number;
    quiescedCandidateId?: string;
    plugins: ReturnType<PluginService["getWarmReadiness"]>;
  };
  activate(options?: {
    handoverEpoch?: number;
    candidateId?: string;
    predecessorCasVersion?: number;
  }): Promise<{
    activated: boolean;
    pid: number;
    listen: string | null;
    serverId: string;
    ownerEndpoint?: string;
    handoverEpoch?: number;
    candidateId?: string;
    predecessorCasVersion?: number;
    casVersion?: number;
  }>;
  quiesceForHandover(options?: {
    handoverEpoch?: number;
    candidateId?: string;
    predecessorCasVersion?: number;
  }): Promise<{
    quiesced: boolean;
    pid: number;
    handoverEpoch?: number;
    candidateId?: string;
    predecessorCasVersion?: number;
  }>;
}

export interface PaseoDaemonDependencies {
  authenticationOptions?: ConstructorParameters<
    typeof import("./authentication/index.js").AuthenticationService
  >[0];
  builtinPlugins?: BuiltinPluginLoader;
  lazyTerminalWorker?: boolean;
  speechService?: SpeechService;
  /** Where workspace reconciliation reads checkouts. Defaults to the daemon's Git service. */
  reconciliationCheckouts?: Pick<WorkspaceGitServiceImpl, "getCheckout">;
  getTailscaleNetwork?: () => TailscaleNetwork;
  hubRelationshipRemote?: HubRelationshipRemote;
  hubRelationshipClock?: HubRelationshipClock;
  hubRelationshipRetryPolicy?: HubRelationshipRetryPolicy;
  createHubDaemonId?: () => string;
  startOwnerListener?: typeof startOwnerListener;
  serverFeatureOverrides?: {
    daemonStatusRpc?: boolean;
    relayConfig?: boolean;
  };
}

function resolveBuiltinPluginLoader(dependencies: PaseoDaemonDependencies): BuiltinPluginLoader {
  return dependencies.builtinPlugins ?? new BuiltinPluginLoader();
}

function createBootstrapManagedProcessRegistry(
  config: Pick<PaseoDaemonConfig, "paseoHome" | "managedProcesses">,
  logger: Logger,
): ManagedProcessRegistry {
  if (config.managedProcesses) {
    return config.managedProcesses;
  }

  return createManagedProcessRegistry({
    paseoHome: config.paseoHome,
    processTable: createSystemManagedProcessTable(),
    terminateProcess: terminateWithTreeKill,
    logger,
  });
}

async function reconcileManagedProcessLedger(
  managedProcesses: ManagedProcessRegistry,
  inUse: ReadonlySet<number>,
  logger: Logger,
): Promise<void> {
  const reapResult = await managedProcesses.reapStale(inUse);
  if (reapResult.checked > 0 || reapResult.errors.length > 0) {
    logger.info(reapResult, "Managed helper process ledger reconciled");
  }
}

function mountWebUi(app: express.Application, config: PaseoDaemonConfig, logger: Logger): void {
  app.use(
    createWebUiMiddleware({
      enabled: config.webUi?.enabled ?? false,
      distDir: config.webUi?.distDir ?? null,
      label: getHostName(),
      logger,
    }),
  );
}

function isMcpServerRoutePath(requestPath: string): boolean {
  if (
    requestPath === "/mcp" ||
    requestPath.startsWith("/mcp/") ||
    requestPath.startsWith("/oauth/") ||
    requestPath === "/oauth" ||
    requestPath.startsWith("/.well-known/") ||
    requestPath === "/.well-known"
  ) {
    return true;
  }
  if (requestPath.length >= 4) {
    const c1 = requestPath.charCodeAt(1);
    if (c1 === 77 || c1 === 109 || c1 === 79 || c1 === 111 || c1 === 46) {
      const lower = requestPath.toLowerCase();
      return (
        lower === "/mcp" ||
        lower.startsWith("/mcp/") ||
        lower.startsWith("/oauth/") ||
        lower === "/oauth" ||
        lower.startsWith("/.well-known/") ||
        lower === "/.well-known"
      );
    }
  }
  return false;
}

function resolveExpressTrustProxySetting(config: PaseoDaemonConfig): true | string[] {
  return config.trustedProxies ?? ["loopback"];
}

function createInitialRelayConfig(config: ResolvedDaemonSettings): MutableDaemonConfig["relay"] {
  return {
    ...resolveRelayRuntimeConfig({
      enabled: config.relayEnabled,
      endpoint: config.relayEndpoint,
      publicEndpoint: config.relayPublicEndpoint,
      useTls: config.relayUseTls,
      publicUseTls: config.relayPublicUseTls,
    }),
    requireProtectedSecurity: config.relayRequireProtectedSecurity ?? true,
  };
}

function createInitialMetadataGenerationConfig(
  config: ResolvedDaemonSettings,
): MutableDaemonConfig["metadataGeneration"] {
  const instructions = config.metadataGeneration?.instructions?.trim();
  return {
    providers: config.metadataGeneration?.providers ?? [],
    ...(instructions ? { instructions } : {}),
  };
}

function resolveReloadEnv(config: PaseoDaemonConfig): NodeJS.ProcessEnv {
  return config.configReload?.env ?? process.env;
}

function isListenOverridden(config: PaseoDaemonConfig): boolean {
  return config.configReload?.overrideControlledPaths.includes("daemon.listen") === true;
}

interface AgentShellHostMetadata {
  defaultAgentShell: string | null;
  availableAgentShells: string[];
}

function createInitialMutableDaemonConfig(
  config: ResolvedDaemonSettings,
  shellMetadata?: AgentShellHostMetadata,
): MutableDaemonConfig {
  const providers = config.providerOverrides ?? {};
  const tools = resolveDaemonToolsFromConfigOptions({
    tools: config.tools,
    mcpEnabled: config.mcpEnabled,
    mcpInjectIntoAgents: config.mcpInjectIntoAgents,
    browserToolsEnabled: config.browserToolsEnabled,
  });

  const initialConfig: MutableDaemonConfig = {
    relay: createInitialRelayConfig(config),
    tools: {
      enabled: tools.enabled,
      groups: { ...tools.groups },
    },
    // COMPAT(legacyToolsConfig): added in v0.18.2, keep legacy fields synced for older clients.
    mcp: {
      enabled: config.mcpEnabled ?? true,
      injectIntoAgents: tools.enabled,
    },
    ...(config.hostnames !== undefined ? { hostnames: config.hostnames } : {}),
    cors: { allowedOrigins: config.corsAllowedOrigins },
    trustedProxies: config.trustedProxies ?? ["loopback"],
    git: config.git ?? resolveGitProcessPolicy({ env: process.env }),
    app: { baseUrl: config.appBaseUrl ?? "https://app.paseo.sh" },
    ...(config.providerCatalogRefreshTimeoutMs !== undefined
      ? { catalogRefreshTimeoutMs: config.providerCatalogRefreshTimeoutMs }
      : {}),
    usage: { enabled: config.usageEnabled !== false },
    // COMPAT(legacyToolsConfig): added in v0.18.2, keep legacy field synced for older clients.
    browserTools: { enabled: tools.groups.browser },
    providers,
    metadataGeneration: createInitialMetadataGenerationConfig(config),
    autoArchiveAfterMerge: config.autoArchiveAfterMerge ?? false,
    enableTerminalAgentHooks: config.enableTerminalAgentHooks ?? false,
    idleRuntimeCleanup: config.idleRuntimeCleanup !== false,
    resumeOnStartup: normalizeResumeOnStartup(config.resumeOnStartup, "prompt"),
    resumePrompt: config.resumePrompt ?? "Resume working.",
    agentShell: normalizeAgentShell(config.agentShell),
    ...(shellMetadata
      ? {
          defaultAgentShell: shellMetadata.defaultAgentShell,
          availableAgentShells: shellMetadata.availableAgentShells,
        }
      : {}),
    appendSystemPrompt: config.appendSystemPrompt ?? "",
    defaultSystemPrompt: config.defaultSystemPrompt ?? false,
    pluginsEnabled: config.pluginsEnabled ?? false,
    plugins: config.plugins ?? {},
    skills: { selection: config.skillSelection },
  };

  if (config.terminalProfiles !== undefined) {
    initialConfig.terminalProfiles = config.terminalProfiles;
  }

  if (config.agentProfiles !== undefined) {
    initialConfig.agentProfiles = config.agentProfiles;
  }

  return initialConfig;
}

export async function createPaseoDaemon(
  config: PaseoDaemonConfig,
  rootLogger: Logger,
  dependencies: PaseoDaemonDependencies = {},
): Promise<PaseoDaemon> {
  applyWindowsNoDefaultCurrentDirectoryInExePath(process.env);
  const logger = rootLogger.child({ module: "bootstrap" });
  // Start the tiny Linux process-launcher helper before loading SQLite, registries,
  // or workspaces while daemon RSS is small so the one-time helper fork() stays cheap.
  const releaseProcessLauncher = await acquireDaemonProcessLauncher({
    socketBaseDir: path.join(config.paseoHome, "run"),
    logger: rootLogger.child({ module: "process-launcher" }),
  });
  let database: DaemonDatabase | null = null;
  let timeline: AgentTimeline | null = null;
  const createdTerminalManager: { current: Pick<DaemonTerminalManager, "detach"> | null } = {
    current: null,
  };
  try {
    // Start hardware detection at the beginning of bootstrap so it overlaps with disk/registry init
    // and does not hold up the listener when probes are slow.
    const hostMachineKindReady = primeHostMachineKind();
    configureGitProcessPolicy(config.git ?? resolveGitProcessPolicy({ env: process.env }));
    for (const warning of config.deprecatedConfigWarnings ?? []) {
      logger.warn(warning);
    }
    const isWarmStandbyBoot = config.warmStandby === true || process.env.HEXU_WARM_STANDBY === "1";
    if (!isWarmStandbyBoot) {
      const obsoleteTimelineDirectory = path.join(config.paseoHome, "agent-timelines");
      await rm(obsoleteTimelineDirectory, { recursive: true, force: true }).catch((error) => {
        logger.warn(
          { err: error, path: obsoleteTimelineDirectory },
          "Failed to remove obsolete agent timeline data",
        );
      });
    }
    await mkdir(config.paseoHome, { recursive: true });
    database = openDaemonDatabase({
      path: path.join(config.paseoHome, "paseo.db"),
      modules: [
        timelineSchema,
        agentMessageQueueSchema,
        agentSubscriptionsSchema,
        mcpServerSchema,
        accessSchema,
        workspaceRegistrySchema,
        creationStoreSchema,
        messageReceiptsSchema,
        agentStorageSchema,
        providerInstancesSchema,
      ],
      logger: rootLogger.child({ module: "database" }),
    });
    timeline = createStoredAgentTimeline(database);
    const agentMessageQueueStore = createSqliteAgentMessageQueueStore(database);
    return await assemblePaseoDaemon({
      config,
      logger,
      dependencies,
      hostMachineKindReady,
      database,
      timeline,
      agentMessageQueueStore,
      releaseProcessLauncher,
      onTerminalManagerCreated: (manager) => {
        createdTerminalManager.current = manager;
      },
    });
  } catch (error) {
    try {
      await createdTerminalManager.current?.detach().catch(() => undefined);
      if (timeline) {
        await timeline.close();
      }
      database?.close();
    } finally {
      await releaseProcessLauncher().catch(() => undefined);
    }
    throw error;
  }
}

/** What `createPaseoDaemon` opens before assembling the daemon around it. */
interface PaseoDaemonAssembly {
  config: PaseoDaemonConfig;
  logger: Logger;
  dependencies: PaseoDaemonDependencies;
  hostMachineKindReady: Promise<HostMachineKind | null>;
  database: DaemonDatabase;
  timeline: AgentTimeline;
  agentMessageQueueStore: AgentMessageQueueStore;
  releaseProcessLauncher: () => Promise<void>;
  onTerminalManagerCreated: (manager: Pick<DaemonTerminalManager, "detach">) => void;
}

function describeAgentShells(
  availableAgentShells: string[],
  defaultAgentShell: string | null,
): AgentShellHostMetadata {
  return {
    defaultAgentShell: defaultAgentShell ?? resolveInheritedAgentShell(),
    availableAgentShells,
  };
}

function resolveSpeechService(
  config: PaseoDaemonConfig,
  dependencies: PaseoDaemonDependencies,
  logger: Logger,
): SpeechService {
  return (
    dependencies.speechService ??
    createSpeechService({
      logger,
      openaiConfig: config.openai,
      speechConfig: config.speech,
    })
  );
}

/** An explicit config value wins over the launch environment; an empty variable counts as unset. */
function resolveWarmBootSettings(config: PaseoDaemonConfig): {
  warmStandby: boolean;
  handoverToken: string | undefined;
  warmReadyEndpoint: string | undefined;
} {
  return {
    warmStandby: config.warmStandby === true || process.env.HEXU_WARM_STANDBY === "1",
    handoverToken: config.handoverToken ?? (process.env.HEXU_HANDOVER_TOKEN || undefined),
    warmReadyEndpoint:
      config.warmReadyEndpoint ?? (process.env.HEXU_WARM_READY_ENDPOINT || undefined),
  };
}

function resolveStartupWorkspaceSandboxConfig(config: PaseoDaemonConfig) {
  return (
    config.workspaceSandbox ??
    resolveWorkspaceSandboxConfig({
      persisted: config.configReload?.startupPersisted?.daemon?.workspaceSandbox,
      env: resolveReloadEnv(config),
    }).config
  );
}

function resolveStartupAgentIsolationConfig(config: PaseoDaemonConfig) {
  return (
    config.agentIsolation ??
    resolveAgentIsolationConfig({
      persisted: config.configReload?.startupPersisted?.daemon?.agentIsolation,
      env: resolveReloadEnv(config),
    }).config
  );
}

function logSandboxing(
  logger: Logger,
  input: {
    agentIsolation: AgentIsolationManager;
    agentIsolationConfig: ReturnType<typeof resolveStartupAgentIsolationConfig>;
    workspaceSandbox: WorkspaceSandboxManager;
    workspaceSandboxConfig: ReturnType<typeof resolveStartupWorkspaceSandboxConfig>;
  },
): void {
  if (input.agentIsolation.enabled) {
    logger.info(
      {
        mode: input.agentIsolationConfig.mode,
        egressAudit: input.agentIsolationConfig.egressAudit,
        capabilities: input.agentIsolation.getCapabilities(),
      },
      "Experimental agent isolation initialized",
    );
  }
  if (input.workspaceSandbox.enabled) {
    logger.info(
      {
        mode: input.workspaceSandboxConfig.mode,
        activeBackend: input.workspaceSandbox.activeBackend,
        cgroupRoot: input.workspaceSandbox.getStatus().cgroupRoot,
      },
      "Workspace sandbox initialized",
    );
  }
}

function settledValueOrThrow<T>(result: PromiseSettledResult<T>): T {
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

function resolveFixedAllowedOrigins(listenTarget: ListenTarget): string[] {
  // Packaged desktop renderers use the custom paseo:// protocol scheme.
  const origins = ["paseo://app"];
  // For TCP, add localhost variants
  if (listenTarget.type === "tcp") {
    origins.push(
      `http://${listenTarget.host}:${listenTarget.port}`,
      `http://localhost:${listenTarget.port}`,
      `http://127.0.0.1:${listenTarget.port}`,
    );
  }
  return origins;
}

/** The header wins over the body field. Null and empty values count as absent. */
function readHandoverField(req: express.Request, header: string, bodyField: string): unknown {
  let value: unknown = req.header(header);
  if (value === undefined && req.body && typeof req.body === "object") {
    value = (req.body as Record<string, unknown>)[bodyField];
  }
  return value === null || value === "" ? undefined : value;
}

function subscribeAuthenticationSources(
  pluginRuntime: PluginService,
  onChange: (sourceId: string) => void,
): () => void {
  return pluginRuntime.authentication?.subscribe(onChange) ?? (() => {});
}

function summarizeTurnItem(item: AgentTimelineItem): string | null {
  if (item.type === "user_message" || item.type === "assistant_message") {
    return typeof item.text === "string" && item.text.trim().length > 0 ? item.text : null;
  }
  if (item.type === "tool_call" && typeof item.name === "string") return `Tool: ${item.name}`;
  return null;
}

function summarizeRecentTurns(rows: readonly { item: AgentTimelineItem }[]): {
  lastTurnSummary: string | null;
  hadActiveGoal: boolean;
} {
  let lastTurnSummary: string | null = null;
  let hadActiveGoal = false;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const item = rows[i]?.item;
    if (!item) continue;
    lastTurnSummary ||= summarizeTurnItem(item);
    if (item.type === "assistant_message" || item.type === "user_message") {
      const text = typeof item.text === "string" ? item.text : "";
      if (
        text.includes("/goal ") &&
        !text.includes("/goal clear") &&
        !text.includes("/goal pause")
      ) {
        hadActiveGoal = true;
      }
    }
  }
  return { lastTurnSummary, hadActiveGoal };
}

function formatRecordCount(count: number): string {
  return `${count} record${count === 1 ? "" : "s"}`;
}

async function assemblePaseoDaemon({
  config,
  logger,
  dependencies,
  hostMachineKindReady,
  database,
  timeline,
  agentMessageQueueStore,
  releaseProcessLauncher,
  onTerminalManagerCreated,
}: PaseoDaemonAssembly): Promise<PaseoDaemon> {
  const bootstrapStart = performance.now();
  const elapsed = () => `${(performance.now() - bootstrapStart).toFixed(0)}ms`;
  const daemonVersion = config.daemonVersion ?? resolveDaemonVersion(import.meta.url);
  const availableAgentShells = await discoverAvailableAgentShells();
  const defaultAgentShell = findDefaultAgentShell(availableAgentShells);
  const agentShellMetadata = describeAgentShells(availableAgentShells, defaultAgentShell);
  const initialMutableConfig = createInitialMutableDaemonConfig(config, agentShellMetadata);
  const speechService = resolveSpeechService(config, dependencies, logger);
  logger.info({ elapsed: elapsed() }, "Speech service created");
  const relayLocks = resolveRelayLocks(
    resolveRelayLaunchSources(resolveReloadEnv(config), config.configReload?.cli),
  );
  const daemonConfigStore = new DaemonConfigStore(config.paseoHome, initialMutableConfig, logger, {
    relayLocks,
    startupPersisted: config.configReload?.startupPersisted,
    speech: createSpeechSettingsOwner({
      paseoHome: config.paseoHome,
      env: resolveReloadEnv(config),
      speechService,
    }),
    reloadSource: {
      resolve: (persisted) => {
        const reloaded = resolveReloadableConfig(persisted, {
          env: resolveReloadEnv(config),
          cli: config.configReload?.cli,
          relayEnabledFallback: config.configReload?.relayEnabledFallback,
        });
        return {
          mutable: createInitialMutableDaemonConfig(reloaded, agentShellMetadata),
          listen: config.configReload
            ? resolveListenAddress(resolveReloadEnv(config), config.configReload.cli, persisted)
            : persisted.daemon?.listen,
          overrideControlledPaths: reloaded.overrideControlledPaths,
        };
      },
    },
  });
  const orchestrationSkills = createOrchestrationSkills(daemonConfigStore);
  const browserToolsPolicy = new DaemonConfigBrowserToolsPolicy(daemonConfigStore);
  const browserToolsBroker = new BrowserToolsBroker({});
  const eventBus = new DaemonEventBus();
  const eventBridge = createDaemonEventBridge(eventBus);
  const tunnelManager = new TunnelManager({ logger });
  const { warmStandby, handoverToken, warmReadyEndpoint } = resolveWarmBootSettings(config);
  if (!warmStandby) {
    void orchestrationSkills.autoUpdate().catch((error) => {
      logger.error({ err: error }, "Failed to maintain orchestration skills at startup");
    });
  }
  delete process.env.HEXU_WARM_STANDBY;
  delete process.env.HEXU_HANDOVER_TOKEN;
  delete process.env.HEXU_WARM_READY_ENDPOINT;

  const pluginRuntime: PluginService = new PluginService(logger, daemonConfigStore, daemonVersion, {
    ...(warmStandby ? { startupGraceMs: 0 } : {}),
    tunnelManager,
    authenticationOptions: dependencies.authenticationOptions,
    usageAgents: {
      hasAgent: (id) => agentManager.getAgent(id) !== null,
      hasStoredAgent: async (id) => (await agentStorage.get(id)) !== null,
      usageSession: (id) => agentManager.usageSession(id),
      usageProviders: () => providerSnapshotManager.listUsageProviders(),
      resolveLaunch: (provider) => providerSnapshotManager.resolveUsageLaunch(provider),
      isProviderActive: (provider, options) =>
        providerSnapshotManager.isProviderActiveForUsage(provider, options),
    },
    managedSources: new ManagedPluginSources(config.paseoHome, {
      registries: config.pluginRegistries,
      defaultUrl: config.pluginRegistryUrl,
    }),
    builtinPlugins: resolveBuiltinPluginLoader(dependencies),
    settingsDirectory: path.join(config.paseoHome, "plugin-settings"),
    dataDirectory: path.join(config.paseoHome, "plugin-data"),
    wasmLoopbackHttp: {
      resolveGrant: (pluginId) => {
        const entry = daemonConfigStore.get().plugins?.[pluginId];
        return resolveLoopbackHttpGrant(pluginId, entry?.capabilities?.loopbackHttp);
      },
      resolveBearerToken: (grant) => resolveHostSecretRef(grant.authSecretRef),
      listProviders: async () => {
        const entries = await providerSnapshotManager.listProviders({ wait: true });
        return entries
          .filter((entry) => entry.enabled)
          .map((entry) => ({
            provider: entry.provider,
            models: (entry.models ?? []).map(({ id, label }) => (label ? { id, label } : { id })),
          }));
      },
      runProviderTurn: async (turnRequest, onEvent, signal, context) => {
        // Run ephemeral loopback HTTP turns inside an empty isolated scratch directory
        // (never PASEO_HOME), under an explicit least-privilege service caller with zero
        // daemon permissions, and with provider/filesystem/shell tools denied unless explicitly granted.
        const sandboxCwd = path.join(tmpdir(), "hexu-loopback-http-sandbox");
        await mkdir(sandboxCwd, { recursive: true, mode: 0o700 });
        signal?.throwIfAborted();
        const agent = await agentManager.createAgent(
          {
            provider: turnRequest.provider,
            ...(turnRequest.model ? { model: turnRequest.model } : {}),
            ...(turnRequest.systemPrompt ? { systemPrompt: turnRequest.systemPrompt } : {}),
            cwd: sandboxCwd,
            internal: true,
            mcpServers: {},
            ...(context.grant.allowTools
              ? {}
              : {
                  toolPolicy: {
                    preapproved: [],
                    unmatched: "deny",
                    denyMessage: "Tool execution is disabled for loopback HTTP provider turns",
                  },
                }),
          },
          undefined,
          {
            persistSession: false,
            workspaceId: undefined,
            approveProjectResources: false,
            caller: context.caller,
          },
        );
        try {
          signal?.throwIfAborted();
          let emittedText = "";
          let usage:
            | { promptTokens?: number; completionTokens?: number; totalTokens?: number }
            | undefined;
          for await (const event of agentManager.streamAgent(agent.id, turnRequest.prompt)) {
            if (signal?.aborted) break;
            if (event.type === "timeline" && event.item.type === "assistant_message") {
              const full = event.item.text;
              const delta = full.startsWith(emittedText) ? full.slice(emittedText.length) : full;
              emittedText = full;
              if (delta.length > 0) {
                await onEvent({ event: "delta", text: delta });
              }
            } else if (event.type === "turn_completed") {
              if (event.usage) {
                const promptTokens = event.usage.inputTokens;
                const completionTokens = event.usage.outputTokens;
                usage = {
                  promptTokens,
                  completionTokens,
                  ...(promptTokens !== undefined && completionTokens !== undefined
                    ? { totalTokens: promptTokens + completionTokens }
                    : {}),
                };
              }
              await onEvent({
                event: "complete",
                text: emittedText,
                finishReason: "stop",
                ...(usage ? { usage } : {}),
              });
              return;
            } else if (event.type === "turn_failed") {
              await onEvent({ event: "error", message: event.error });
              return;
            } else if (event.type === "turn_canceled") {
              await onEvent({ event: "complete", text: emittedText, finishReason: "stop" });
              return;
            }
          }
          await onEvent({ event: "complete", text: emittedText, finishReason: "stop" });
        } finally {
          await agentManager.closeAgent(agent.id).catch(() => undefined);
          await agentManager.deleteAgentState(agent.id).catch(() => undefined);
        }
      },
    },
    onRequiredPluginFailure: ({ pluginId, reason }) => {
      const message = `Required plugin "${pluginId}" stopped unexpectedly (${reason}). Stopping daemon to fail closed. Fix the plugin, or clear the required flag with "paseo plugin unrequire ${pluginId} --offline" or in config.json.`;
      logger.fatal({ pluginId, reason }, message);
      if (config.onLifecycleIntent) {
        config.onLifecycleIntent({
          type: "fatal",
          reason: message,
          keepTerminals: false,
          keepAgents: false,
        });
        return;
      }
      void stop({ keepTerminals: false, keepAgents: false }).catch((stopError) => {
        logger.error({ err: stopError }, "Failed to stop daemon after required plugin failure");
      });
    },
  });
  pluginRuntime.bindEventBus(eventBus, (event) => eventBridge.onPluginLifecycle(event));

  const serverId = getOrCreateServerId(config.paseoHome, { logger });
  const workspaceSandboxConfig = resolveStartupWorkspaceSandboxConfig(config);
  const workspaceSandbox = new WorkspaceSandboxManager({
    paseoHome: config.paseoHome,
    config: workspaceSandboxConfig,
    env: resolveReloadEnv(config),
    logger: logger.child({ module: "workspace-sandbox" }),
  });
  await workspaceSandbox.initialize();
  daemonConfigStore.attachWorkspaceSandboxOwner(workspaceSandbox);
  const agentIsolationConfig = resolveStartupAgentIsolationConfig(config);
  const agentIsolation = new AgentIsolationManager({
    paseoHome: config.paseoHome,
    config: agentIsolationConfig,
    env: resolveReloadEnv(config),
    logger: logger.child({ module: "agent-isolation" }),
  });
  await agentIsolation.initialize();
  daemonConfigStore.attachAgentIsolationOwner(agentIsolation);
  logSandboxing(logger, {
    agentIsolation,
    agentIsolationConfig,
    workspaceSandbox,
    workspaceSandboxConfig,
  });
  let boundListenTarget: ListenTarget | null = null;
  let loopbackAgentEndpoint: LoopbackAgentEndpoint | null = null;
  let workspaceRegistry: SqliteWorkspaceRegistry | null = null;
  let terminalWorkerReady: Promise<void> = Promise.resolve();
  const terminalManagerPromise = startWorkerTerminalManager({
    paseoHome: config.paseoHome,
    paseoVersion: daemonVersion,
    logger,
    getTerminalActivityUrl: () => loopbackAgentEndpoint?.getTerminalActivityUrl() ?? null,
    eagerLaunch: dependencies.lazyTerminalWorker ? false : "background",
    onEagerLaunchPromise: (ready) => {
      terminalWorkerReady = ready;
    },
  }).then((manager) => {
    const hooked = withTerminalCreateHook(manager, pluginRuntime, workspaceSandbox);
    onTerminalManagerCreated(hooked);
    return hooked;
  });
  const [keyPairResult, terminalManagerResult] = await Promise.allSettled([
    loadOrCreateDaemonKeyPair(config.paseoHome, logger),
    terminalManagerPromise,
  ]);
  const daemonKeyPair = settledValueOrThrow(keyPairResult);
  const terminalManager = settledValueOrThrow(terminalManagerResult);
  const managedProcesses = createBootstrapManagedProcessRegistry(config, logger);
  const agentProcesses = new AgentProcessStore({ paseoHome: config.paseoHome, logger });
  const collectAndReconcileAgentProcesses = async () => {
    await agentProcesses.collect();
    // Reconcile the helper-process ledger in the background so it never blocks the
    // daemon from coming up; terminating a live leftover can take a few seconds.
    // Best-effort, so a failure is logged here rather than crashing startup.
    void reconcileManagedProcessLedger(
      managedProcesses,
      agentProcesses.interruptedServers(),
      logger,
    ).catch((error) => {
      logger.warn({ err: error }, "Failed to reconcile managed helper process ledger");
    });
  };
  if (!warmStandby) {
    await collectAndReconcileAgentProcesses();
  }
  const relaySecurityLogger = logger.child({ module: "relay-security" });
  const relayRuntime = createRelayRuntime({
    config: resolveRelayRuntimeConfig(daemonConfigStore.get().relay ?? {}),
    logger,
    attachSocket: (ws, metadata) =>
      admitSecuredRelaySocket(
        ws,
        {
          daemonKeyPair: daemonKeyPair.keyPair,
          logger: relaySecurityLogger,
          requireProtectedMode: () => relayControl.settings().requireProtectedSecurity,
        },
        async (secured) => {
          if (!wsServer) throw new Error("WebSocket server is not ready");
          await wsServer.attachExternalSocket(secured.socket, {
            ...metadata,
            transport: "relay",
            securityMode: secured.securityMode,
          });
        },
      ),
    clients: {
      count: () => wsServer?.countRelayClients() ?? 0,
      disconnect: () => wsServer?.disconnectRelayClients(),
    },
    serverId,
  });
  daemonConfigStore.onFieldChange("relay", (relay) => {
    relayRuntime.reconfigure(
      resolveRelayRuntimeConfig(relay as NonNullable<MutableDaemonConfig["relay"]>),
    );
  });
  const relayControl = createRelayControl({
    store: daemonConfigStore,
    runtime: relayRuntime,
    locks: relayLocks,
  });

  const downloadTokenTtlMs = config.downloadTokenTtlMs ?? 60000;

  const downloadTokenStore = new DownloadTokenStore({
    ttlMs: downloadTokenTtlMs,
  });

  // Per-agent capability tokens authenticating local agent processes to the
  // Agent MCP endpoint (/_internal/mcp/agents). Random 256-bit tokens, revoked on close,
  // archive, delete, or daemon shutdown.
  const agentMcpTokens = new AgentMcpTokenRegistry();

  const listenTarget = parseListenString(splitListen(config.listen)[0]);

  const app = express();
  app.set("trust proxy", resolveExpressTrustProxySetting(config));
  daemonConfigStore.onFieldChange("trustedProxies", (value) => {
    app.set("trust proxy", value ?? ["loopback"]);
  });
  applyTerminalAgentHookSetting({ store: daemonConfigStore, logger });

  const scriptRuntimeStore = new WorkspaceScriptRuntimeStore();
  const workspaceFileObserver = new FileObserver();
  const projectConfigStore = new ProjectConfigStore({
    fileObserver: workspaceFileObserver,
    logger: logger.child({ module: "project-config" }),
  });
  const workspaceSetupRuntime = new WorkspaceSetupRuntime();
  const workspaceArchiveOperations = new WorkspaceArchiveOperations();
  let configuredHostnames = config.hostnames ?? config.allowedHosts;
  let appBaseUrl = config.appBaseUrl ?? "https://app.paseo.sh";
  daemonConfigStore.onFieldChange("hostnames", (value) => {
    configuredHostnames = value as HostnamesConfig | undefined;
  });
  daemonConfigStore.onFieldChange("app.baseUrl", (value) => {
    appBaseUrl = typeof value === "string" ? value : "https://app.paseo.sh";
  });
  let wsServer: VoiceAssistantWebSocketServer | null = null;
  let lanServices: LanSessionRuntime | null = null;
  let scriptHealthMonitor!: ScriptHealthMonitor;
  const emitScriptStatus = createScriptStatusEmitter({
    sessions: () =>
      wsServer?.listSessions().map((session) => ({
        emit: (message) => session.emitServerMessage(message),
      })) ?? [],
    runtimeStore: scriptRuntimeStore,
    projectConfigStore,
    tunnelManager,
    resolveWorkspaceDirectory: async (workspaceId) =>
      (await workspaceRegistry?.get(workspaceId))?.cwd ?? null,
    resolveHealth: (workspaceId, scriptName) =>
      scriptHealthMonitor.getHealthForScript(workspaceId, scriptName),
    logger,
  });
  scriptHealthMonitor = new ScriptHealthMonitor({
    runtimeStore: scriptRuntimeStore,
    onChange: emitScriptStatus,
  });
  const unsubscribeServiceTunnelStatus = tunnelManager.subscribe((event) => {
    if (event.type !== "exposure.changed") return;
    const parsed = parseServiceTunnelExposureId(event.exposure.id);
    if (parsed) {
      void emitScriptStatus(parsed.workspaceId);
    }
  });

  // Host allowlist / DNS rebinding protection (vite-like semantics).
  // Validate the accepted connection so extra TCP listeners also enforce the allowlist.
  app.use((req, res, next) => {
    if (req.socket.localPort !== undefined) {
      const hostHeader = typeof req.headers.host === "string" ? req.headers.host : undefined;
      if (!isHostnameAllowed(hostHeader, configuredHostnames)) {
        res.status(403).json({ error: "Invalid Host header" });
        return;
      }
    }
    next();
  });

  // MCP Server routes (/mcp with its /mcp/agents alias, OAuth discovery, /oauth/*): mounted after
  // the Host allowlist (DNS-rebinding check) and before global CORS, Web UI, and daemon bearer
  // auth, so browser requests carrying Origin to /mcp are refused with 403 and the MCP Server uses
  // its own auth independent of daemon credentials. Prefix-gating skips the Express Router walk
  // (and its setImmediate fallthrough) for unrelated HTTP routes.
  let mcpServerRoutes: express.RequestHandler | null = null;
  app.use((req, res, next) => {
    if (!mcpServerRoutes || !isMcpServerRoutePath(req.path)) {
      next();
      return;
    }
    mcpServerRoutes(req, res, next);
  });

  // CORS - allow same-origin + configured origins
  const fixedAllowedOrigins = resolveFixedAllowedOrigins(listenTarget);
  const allowedOrigins = new Set([...config.corsAllowedOrigins, ...fixedAllowedOrigins]);
  daemonConfigStore.onFieldChange("cors.allowedOrigins", (value) => {
    allowedOrigins.clear();
    for (const origin of [...((value as string[] | undefined) ?? []), ...fixedAllowedOrigins]) {
      allowedOrigins.add(origin);
    }
  });

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && isDaemonOriginAllowed(origin, req.headers.host ?? null, allowedOrigins)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  // Health check endpoint (bearer-free; mounted after Host + CORS checks to skip downstream middleware).
  app.get("/api/health", (req, res) => {
    const json = `{"status":"ok","timestamp":"${new Date().toISOString()}"}`;
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Length", String(json.length));
    res.end(req.method === "HEAD" ? undefined : json);
  });

  const verifyHandoverRequest = (req: express.Request, res: express.Response): boolean => {
    if (!handoverToken) {
      res.status(404).json({ error: "Not found" });
      return false;
    }
    if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) {
      res.status(403).json({ error: "Forbidden" });
      return false;
    }
    const provided = req.header("x-hexu-handover-token") ?? "";
    const expectedBuf = Buffer.from(handoverToken, "utf8");
    const providedBuf = Buffer.from(provided, "utf8");
    if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
      res.status(401).json({ error: "Unauthorized" });
      return false;
    }
    return true;
  };

  let warmActivated = !warmStandby;
  let activeHandoverEpoch: number | null = null;
  let activeCandidateId: string | null = null;
  let activePredecessorCas: number | null = null;
  let quiescedHandoverEpoch: number | null = null;
  let quiescedCandidateId: string | null = null;
  let quiescedPredecessorCas: number | null = null;
  let warmActivationPromise: ReturnType<typeof activateLive> | null = null;
  let warmQuiesced = false;
  let warmQuiescePromise: Promise<{
    quiesced: boolean;
    pid: number;
    handoverEpoch?: number;
    candidateId?: string;
    predecessorCasVersion?: number;
  }> | null = null;
  let activateLiveFn: (() => Promise<void>) | null = null;
  let coldLiveStartup: Promise<void> | undefined;
  let resolveWsServerReady!: () => void;
  const wsServerReady = new Promise<void>((resolve) => {
    resolveWsServerReady = resolve;
  });

  const parseHandoverFence = (
    req: express.Request,
  ):
    | {
        ok: true;
        epoch: number | undefined;
        candidateId: string | undefined;
        predecessorCasVersion: number | undefined;
      }
    | { ok: false; error: string } => {
    const rawEpoch = readHandoverField(req, "x-hexu-handover-epoch", "handoverEpoch");
    let epoch: number | undefined;
    if (rawEpoch !== undefined) {
      const parsed = typeof rawEpoch === "number" ? rawEpoch : Number(rawEpoch);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        return { ok: false, error: "Invalid handoverEpoch: expected a positive integer" };
      }
      epoch = parsed;
    }

    const rawCandidate = readHandoverField(req, "x-hexu-handover-candidate", "candidateId");
    let candidateId: string | undefined;
    if (rawCandidate !== undefined) {
      if (
        typeof rawCandidate !== "string" ||
        rawCandidate.length > 128 ||
        !/^[a-zA-Z0-9._-]+$/.test(rawCandidate)
      ) {
        return { ok: false, error: "Invalid candidateId" };
      }
      candidateId = rawCandidate;
    }

    const rawPredCas = readHandoverField(
      req,
      "x-hexu-handover-predecessor-cas",
      "predecessorCasVersion",
    );
    let predecessorCasVersion: number | undefined;
    if (rawPredCas !== undefined) {
      const parsed = typeof rawPredCas === "number" ? rawPredCas : Number(rawPredCas);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        return {
          ok: false,
          error: "Invalid predecessorCasVersion: expected a non-negative integer",
        };
      }
      predecessorCasVersion = parsed;
    }

    return { ok: true, epoch, candidateId, predecessorCasVersion };
  };

  const getWarmStatus = () => {
    const plugins = pluginRuntime.getWarmReadiness();
    const ready =
      !stopping && activateLiveFn !== null && ((warmStandby && !warmActivated) || plugins.ready);
    return {
      ready,
      standby: !warmActivated,
      activated: warmActivated,
      quiesced: warmQuiesced,
      fatal: plugins.fatal,
      ...(plugins.error ? { error: plugins.error } : {}),
      pid: process.pid,
      ...(activeHandoverEpoch !== null ? { handoverEpoch: activeHandoverEpoch } : {}),
      ...(activeCandidateId !== null ? { candidateId: activeCandidateId } : {}),
      ...(quiescedHandoverEpoch !== null ? { quiescedHandoverEpoch } : {}),
      ...(quiescedCandidateId !== null ? { quiescedCandidateId } : {}),
      plugins,
    };
  };

  const waitForWarmStatus = async (timeoutMs: number, signal?: AbortSignal) => {
    const deadlineMs = Date.now() + timeoutMs;
    if (activateLiveFn === null && !stopping && !signal?.aborted) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        wsServerReady,
        new Promise<void>((resolve) => {
          const onAbort = () => resolve();
          signal?.addEventListener("abort", onAbort, { once: true });
          timer = setTimeout(
            () => {
              signal?.removeEventListener("abort", onAbort);
              resolve();
            },
            Math.max(0, deadlineMs - Date.now()),
          );
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    if ((!warmStandby || warmActivated) && !stopping && !signal?.aborted) {
      const remaining = Math.max(0, deadlineMs - Date.now());
      await pluginRuntime.waitForWarmReady({ timeoutMs: remaining, signal });
    }
    return getWarmStatus();
  };

  const notifyWarmReadyEndpoint = (
    endpoint: string,
    token: string,
    payload: Record<string, unknown>,
  ): Promise<void> =>
    new Promise((resolve) => {
      const connectOpts = (() => {
        if (process.platform === "win32" || !endpoint.startsWith("/")) {
          const colon = endpoint.lastIndexOf(":");
          const port = colon > 0 ? Number(endpoint.slice(colon + 1)) : Number.NaN;
          if (Number.isInteger(port) && port > 0 && port <= 65535) {
            const host = endpoint.slice(0, colon).replace(/^\[|\]$/g, "") || "127.0.0.1";
            return { host, port };
          }
        }
        return { path: endpoint };
      })();
      const socket = createConnection(connectOpts);
      const done = () => {
        socket.removeAllListeners();
        resolve();
      };
      socket.once("error", (err) => {
        logger.debug({ err, endpoint }, "Single-shot warm-readiness notification skipped");
        done();
      });
      socket.once("close", done);
      socket.once("connect", () => {
        const line = `${JSON.stringify({ token, ...payload })}\n`;
        socket.end(line);
      });
      socket.setTimeout(5000, () => {
        socket.destroy();
        done();
      });
    });

  const activationResponse = () => ({
    activated: true,
    pid: process.pid,
    listen: boundListenTarget ? formatListenTarget(boundListenTarget) : null,
    serverId,
    ...(ownerListener?.endpoint ? { ownerEndpoint: ownerListener.endpoint } : {}),
    ...(activeHandoverEpoch !== null ? { handoverEpoch: activeHandoverEpoch } : {}),
    ...(activeCandidateId !== null ? { candidateId: activeCandidateId } : {}),
    ...(activePredecessorCas !== null
      ? { predecessorCasVersion: activePredecessorCas, casVersion: activePredecessorCas + 1 }
      : {}),
  });

  interface HandoverTuple {
    handoverEpoch: number;
    candidateId: string;
    predecessorCasVersion: number;
  }

  async function activateLive(startLiveServices: () => Promise<void>) {
    await startLiveServices();
    await config.onWarmActivated?.();
    warmActivated = true;
    return activationResponse();
  }

  const requireCommittedOwnership = async (
    options?: Partial<HandoverTuple>,
  ): Promise<HandoverTuple> => {
    const { handoverEpoch, candidateId, predecessorCasVersion } = options ?? {};
    if (
      handoverEpoch === undefined ||
      !Number.isSafeInteger(handoverEpoch) ||
      handoverEpoch <= 0 ||
      !candidateId ||
      !/^[a-zA-Z0-9._-]{1,128}$/.test(candidateId) ||
      predecessorCasVersion === undefined ||
      !Number.isSafeInteger(predecessorCasVersion + 1) ||
      predecessorCasVersion < 0
    ) {
      throw Object.assign(new Error("Activation requires a complete handover ownership tuple"), {
        statusCode: 409,
      });
    }

    let receipt: Record<string, unknown> | null;
    try {
      receipt = JSON.parse(
        await readFile(path.join(config.paseoHome, "handover-commit.json"), "utf8"),
      );
    } catch (cause) {
      throw Object.assign(new Error("Cannot read durable handover ownership receipt", { cause }), {
        statusCode: 409,
      });
    }
    if (receipt?.status === "aborted") {
      throw Object.assign(new Error("Durable handover receipt was aborted"), { statusCode: 409 });
    }
    if (
      receipt?.status !== "committed" ||
      receipt.handoverEpoch !== handoverEpoch ||
      receipt.candidateId !== candidateId ||
      receipt.predecessorCasVersion !== predecessorCasVersion ||
      receipt.casVersion !== predecessorCasVersion + 1
    ) {
      throw Object.assign(new Error("Durable committed owner does not match activation tuple"), {
        statusCode: 409,
      });
    }
    return { handoverEpoch, candidateId, predecessorCasVersion };
  };

  const activate = async (options?: Partial<HandoverTuple>) => {
    if (!warmStandby) return activationResponse();

    const { handoverEpoch, candidateId, predecessorCasVersion } =
      await requireCommittedOwnership(options);
    if (
      activeCandidateId !== null &&
      (activeCandidateId !== candidateId ||
        activeHandoverEpoch !== handoverEpoch ||
        activePredecessorCas !== predecessorCasVersion)
    ) {
      throw Object.assign(new Error("Activation tuple conflicts with the running owner"), {
        statusCode: 409,
      });
    }
    if (!activateLiveFn || stopping || warmQuiescePromise) {
      throw new Error("Warm-standby daemon is unavailable for activation");
    }
    activeHandoverEpoch = handoverEpoch;
    activeCandidateId = candidateId;
    activePredecessorCas = predecessorCasVersion;
    warmActivationPromise ??= activateLive(activateLiveFn);
    return await warmActivationPromise;
  };

  app.get("/api/internal/warm-status", (req, res) => {
    if (!verifyHandoverRequest(req, res)) return;
    const status = getWarmStatus();
    res.status(status.fatal ? 503 : 200).json(status);
  });

  app.get("/api/internal/warm-ready", (req, res) => {
    if (!verifyHandoverRequest(req, res)) return;
    const rawTimeout = Number(req.query.timeoutMs);
    const timeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout >= 0 ? Math.min(rawTimeout, 600_000) : 60_000;
    const controller = new AbortController();
    req.once("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    void waitForWarmStatus(timeoutMs, controller.signal).then(
      (status) => {
        if (res.writableEnded) return;
        let code = 408;
        if (status.fatal) code = 503;
        else if (status.ready) code = 200;
        res.status(code).json(status);
        return;
      },
      (err: unknown) => {
        if (res.writableEnded) return;
        const message = err instanceof Error ? err.message : String(err);
        res.status(500).json({ ready: false, fatal: true, error: message });
      },
    );
  });

  app.post("/api/internal/warm-activate", express.json({ limit: "16kb" }), (req, res) => {
    if (!verifyHandoverRequest(req, res)) return;
    const parsedFence = parseHandoverFence(req);
    if (!parsedFence.ok) {
      res.status(400).json({ activated: false, error: parsedFence.error });
      return;
    }
    void activate({
      handoverEpoch: parsedFence.epoch,
      candidateId: parsedFence.candidateId,
      predecessorCasVersion: parsedFence.predecessorCasVersion,
    }).then(
      (result) => {
        res.status(200).json(result);
        return;
      },
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        const statusCode =
          typeof err === "object" && err !== null && "statusCode" in err
            ? Number((err as { statusCode?: unknown }).statusCode)
            : 500;
        logger.error({ err }, "Warm handover activation failed");
        res.status(statusCode === 409 ? 409 : 500).json({ activated: false, error: message });
      },
    );
  });

  app.post("/api/internal/warm-quiesce", express.json({ limit: "16kb" }), (req, res) => {
    if (!verifyHandoverRequest(req, res)) return;
    const parsedFence = parseHandoverFence(req);
    if (!parsedFence.ok) {
      res.status(400).json({ quiesced: false, untouched: true, error: parsedFence.error });
      return;
    }
    if (
      parsedFence.epoch !== undefined &&
      activeHandoverEpoch !== null &&
      parsedFence.epoch <= activeHandoverEpoch
    ) {
      res.status(409).json({
        quiesced: false,
        untouched: true,
        error: `Stale handoverEpoch ${parsedFence.epoch} (active epoch is ${activeHandoverEpoch})`,
        handoverEpoch: activeHandoverEpoch,
      });
      return;
    }
    void quiesceForHandover({
      handoverEpoch: parsedFence.epoch,
      candidateId: parsedFence.candidateId,
      predecessorCasVersion: parsedFence.predecessorCasVersion,
    }).then(
      (result) => {
        res.status(200).json(result);
        return;
      },
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        logger.error({ err }, "Warm handover quiesce failed");
        res.status(500).json({ quiesced: false, error: message });
      },
    );
  });

  const handleTerminalActivityRequest = createTerminalActivityRouteHandler(terminalManager);

  // Local, harmless, and token-gated; deliberately skips daemon auth.
  app.post(
    "/api/terminal-activity",
    createTerminalActivityJsonParser(),
    handleTerminalActivityRequest,
  );

  // Serve the bundled browser web UI when enabled. Mounted after host/CORS
  // handling, but before daemon bearer auth, so static app files load without
  // the daemon password while API/WebSocket calls remain protected.
  mountWebUi(app, config, logger);

  let ownerListener: OwnerListener | null = null;
  const passwordStore = resolveDaemonPasswordStore(config.auth, (hash) =>
    daemonConfigStore.persistAuthPasswordHash(hash),
  );
  daemonConfigStore.attachPasswordOwner(passwordStore);
  const accessService = new AccessService({
    database,
    paseoHome: config.paseoHome,
    serverId,
    daemonPublicKeyB64: daemonKeyPair.publicKeyB64,
    passwordStore,
    logger: logger.child({ module: "access" }),
  });
  const daemonAuth: ResolvedDaemonAuthConfig = {
    getPasswordHash: () => passwordStore.getPasswordHash(),
    verifyPassword: (token, options) => passwordStore.verify(token, options),
    managedByEnv: passwordStore.getStatus().managedByEnv,
    passwordStore,
    accessService,
    authorizeHttpWithPlugins: async ({ headers, remoteAddress, peer }) => {
      const sanitizedHeaders = sanitizeAccessHeaders(headers);
      const auth = await authenticateAndResolve({
        connection: {
          transport: "http",
          peer,
          ...(remoteAddress ? { remoteAddress } : {}),
          ...(typeof headers.host === "string" ? { host: headers.host } : {}),
          ...(typeof headers.origin === "string" ? { origin: headers.origin } : {}),
          ...(typeof headers["user-agent"] === "string"
            ? { userAgent: headers["user-agent"] }
            : {}),
          ...(sanitizedHeaders ? { headers: sanitizedHeaders } : {}),
        },
        authenticate: pluginRuntime.accessAuthenticators.authenticate,
        resolveIdentity: (identity) => accessService.resolvePluginAuthenticatedAccount(identity),
      });
      if (auth.kind === "abstain") return auth;
      if (auth.kind === "rejected") {
        return {
          kind: "rejected",
          status: auth.status,
          message: auth.message ?? auth.reason,
          ...(auth.action ? { action: auth.action } : {}),
        };
      }
      const accountId = auth.admission.accountId ?? auth.admission.principalId;
      return {
        kind: "admitted",
        accountId,
        permissions: auth.admission.permissions,
        ...(auth.admission.permissionCeiling !== undefined
          ? { permissionCeiling: auth.admission.permissionCeiling }
          : {}),
        ...(auth.admission.scope !== undefined ? { scope: auth.admission.scope } : {}),
        ...(auth.admission.expiresAt !== undefined ? { expiresAt: auth.admission.expiresAt } : {}),
        ...(auth.admission.sessionMetadata !== undefined
          ? { sessionMetadata: auth.admission.sessionMetadata }
          : {}),
      };
    },
    checkHttpAdmitWithPlugins: async ({
      accountId,
      authMethod,
      permissions,
      permissionCeiling,
      scope,
      expiresAt,
      sessionMetadata,
    }) => {
      const finalized = await runAccessAdmission({
        authMethod,
        transport: "http",
        originTransport: "direct",
        resumed: false,
        accountId,
        permissions: permissions ?? accessService.resolveAccount(accountId)?.permissions ?? [],
        permissionCeiling,
        scope,
        expiresAt,
        sessionMetadata,
        checkAccessAdmitBefore: (request, context) =>
          pluginRuntime.checkAccessAdmitBefore(request, context),
        resolveActorAccount: (id) => resolvePluginActorAccount(accessService, id),
        refresh: (params) => accessService.refreshAdmission(params),
      });
      if (!finalized || finalized.kind === "rejected") {
        return {
          allowed: false as const,
          message: finalized ? (finalized.message ?? finalized.reason) : "Access denied",
          ...(finalized?.action ? { action: finalized.action } : {}),
        };
      }
      return {
        allowed: true as const,
        ...(finalized.scope !== undefined ? { scope: finalized.scope } : {}),
      };
    },
  };
  app.use(
    createRequireBearerMiddleware(daemonAuth, (context) => {
      logger.warn(context, "Rejected HTTP request with invalid daemon password");
    }),
  );

  app.use(express.json());

  app.get("/api/status", (req, res) => {
    const machineKind = getCachedHostMachineKind();
    const passwordStatus = passwordStore.getStatus();
    const json = JSON.stringify({
      status: "server_info",
      serverId,
      hostname: getHostName(),
      version: daemonVersion,
      ...(machineKind ? { machineKind } : {}),
      listen: formatListenTarget(boundListenTarget ?? listenTarget),
      passwordConfigured: passwordStatus.configured,
      passwordManagedByEnv: passwordStatus.managedByEnv,
    });
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Length", String(Buffer.byteLength(json)));
    res.end(req.method === "HEAD" ? undefined : json);
  });

  const handleFileDownload = async (req: express.Request, res: express.Response): Promise<void> => {
    const token =
      typeof req.query.token === "string" && req.query.token.trim().length > 0
        ? req.query.token.trim()
        : null;

    if (!token) {
      res.status(400).json({ error: "Missing download token" });
      return;
    }

    const entry = downloadTokenStore.consumeToken(token);
    if (!entry) {
      res.status(403).json({ error: "Invalid or expired token" });
      return;
    }
    if (entry.isAllowed && !entry.isAllowed()) {
      res.status(403).json({ error: "File download is no longer within session scope" });
      return;
    }

    let fileHandle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      fileHandle = await open(entry.absolutePath, DOWNLOAD_OPEN_FLAGS);
      const fileStats = await fileHandle.stat();
      if (res.destroyed) {
        return;
      }
      if (!fileStats.isFile()) {
        res.status(404).json({ error: "File not found" });
        return;
      }

      res.setHeader("Content-Type", entry.mimeType);
      res.setHeader("Content-Disposition", formatAttachmentContentDisposition(entry.fileName));
      res.setHeader("Content-Length", fileStats.size.toString());

      const stream = fileHandle.createReadStream();
      fileHandle = null;
      res.once("close", () => stream.destroy());
      stream.on("error", (err) => {
        logger.error({ err }, "Failed to stream download");
        if (!res.headersSent) {
          res.status(500).json({ error: "Failed to read file" });
        } else {
          res.end();
        }
      });
      stream.pipe(res);
    } catch (err) {
      logger.error({ err }, "Failed to download file");
      if (!res.headersSent) {
        res.status(404).json({ error: "File not found" });
      }
    } finally {
      await fileHandle?.close().catch(() => undefined);
    }
  };

  app.get("/api/files/download", (req, res) => {
    void handleFileDownload(req, res);
  });

  const httpServer = createHTTPServer(app);
  const listeners = createDaemonListeners({
    http: httpServer,
    listen: config.listen,
    overridden: isListenOverridden(config),
    overrideSource: config.configReload?.listenOverrideSource,
    getMain: () => boundListenTarget,
    getTailscaleNetwork: dependencies.getTailscaleNetwork,
  });
  daemonConfigStore.attachListeners(listeners);

  const agentStorage = new AgentStorage(config.agentStoragePath, logger, { database });
  const projectRegistry = new FileBackedProjectRegistry(
    path.join(config.paseoHome, "projects", "projects.json"),
    logger,
  );
  const projectIconStore = new ProjectIconStore({
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
  });
  workspaceRegistry = new SqliteWorkspaceRegistry({
    database,
    paseoHome: config.paseoHome,
    logger,
  });
  const workspaceLabelService = createWorkspaceLabelService({
    paseoHome: config.paseoHome,
    workspaceRegistry,
  });
  const github = createGitHubService();
  const forgeResolver = createForgeResolver({
    createService: (forge) => (forge === "github" ? github : createForgeService(forge)),
  });
  const workspaceGitService = new WorkspaceGitServiceImpl({
    logger,
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    deps: {
      forgeResolver,
    },
  });
  const workspaceRuntimeStore = createWorkspaceRuntimeStore();
  connectWorkspaceGitToRuntimeStore(workspaceGitService, workspaceRuntimeStore);
  workspaceRegistry.subscribeToMutations(async (mutation) => {
    eventBridge.onWorkspaceMutation(mutation);
    if (mutation.kind === "remove" && mutation.workspace) {
      const cwd = path.resolve(mutation.workspace.cwd);
      const workspaceIds = await registeredWorkspaceIdsOnCheckout(workspaceRegistry, cwd);
      if (workspaceIds.length === 0) workspaceRuntimeStore.remove(cwd);
    }
    if (mutation.kind === "archive" && mutation.workspace) {
      pluginRuntime.emit(
        "workspace.archive.after",
        {
          workspace: describeHookWorkspace(mutation.workspace),
        },
        mutation.caller,
      );
    }
  });
  const workspaceProvisioning = createWorkspaceProvisioningService({
    getArchivingAt: (id) => workspaceArchiveOperations.getArchivingAt(id),
    paseoHome: config.paseoHome,
    unarchiveWorkspaceAgents: (request) =>
      unarchiveWorkspaceAgents({
        ...request,
        agentStorage,
        unarchiveAgent: (id) => unarchiveAgentState(agentStorage, agentManager, id),
        sessionLogger: logger,
      }),
    lifecycle: pluginRuntime,
    serverId,
    projectRegistry,
    workspaceRegistry,
    workspaceGitService,
    isDirectory: async (target) => (await stat(target).catch(() => null))?.isDirectory() ?? false,
    logger,
  });
  const agentProviderRuntime = await createAgentProviderRuntime({
    paseoHome: config.paseoHome,
    database,
    logger,
    snapshotManager: {
      refreshTimeoutMs: config.providerCatalogRefreshTimeoutMs,
      runtimeSettings: config.agentProviderSettings,
      providerOverrides: config.providerOverrides,
      workspaceGitService,
      managedProcesses,
      isDev: config.isDev === true,
      extraClients: config.agentClients,
      backgroundRefresh: { intervalMs: PROVIDER_BACKGROUND_REFRESH_INTERVAL_MS },
    },
  });
  const providerSnapshotManager = agentProviderRuntime.snapshotManager;
  daemonConfigStore.onFieldChange("catalogRefreshTimeoutMs", (value) => {
    providerSnapshotManager.setRefreshTimeoutMs(typeof value === "number" ? value : undefined);
  });
  daemonConfigStore.onFieldChange("git.maxProcessesPerSecond", () => {
    const git = daemonConfigStore.get().git;
    if (git) configureGitProcessPolicy(git);
  });
  daemonConfigStore.onFieldChange("git.maxProcessConcurrency", () => {
    const git = daemonConfigStore.get().git;
    if (git) configureGitProcessPolicy(git);
  });
  daemonConfigStore.onFieldChange("git.useUgit", () => {
    const git = daemonConfigStore.get().git;
    if (git) configureGitProcessPolicy(git);
  });
  const hasActiveVoiceTools = (agentId: string): boolean =>
    wsServer?.resolveVoiceCallerContext(agentId)?.enableVoiceTools === true;
  const initialAgentManagerState = providerSnapshotManager.getAgentManagerProviderState();
  const agentManager = new AgentManager({
    pluginLifecycle: pluginRuntime,
    pluginSessions: pluginRuntime,
    workspaceSandbox,
    agentIsolation,
    clients: initialAgentManagerState.clients,
    providerDefinitions: initialAgentManagerState.providerDefinitions,
    registry: agentStorage,
    timeline,
    appendSystemPrompt: config.appendSystemPrompt,
    defaultSystemPromptEnabled: config.defaultSystemPrompt,
    agentShell: normalizeAgentShell(config.agentShell),
    defaultAgentShell,
    hasExplicitProviderShell: (provider) =>
      hasExplicitProviderShell(provider, daemonConfigStore.get().providers),
    resolvePaseoToolsConfig: () => resolveDaemonToolsFromMutableConfig(daemonConfigStore.get()),
    onWorkspaceStateMayHaveChanged: ({ cwd }) => {
      workspaceGitService.onWorkspaceStateMayHaveChanged(cwd);
    },
    mcpTokenRegistry: agentMcpTokens,
    agentProcesses,
    hasActiveVoiceTools,
    resolvePaseoToolPolicy: (provider) =>
      resolvePaseoToolPolicy(provider, daemonConfigStore.get().providers),
    resolveWorkspaceProjectResourceApproval: async (workspaceId, cwd) => {
      const workspace = await workspaceRegistry.get(workspaceId);
      return (
        workspace !== null &&
        workspace.archivedAt === null &&
        workspace.untrustedSource === undefined &&
        createRealpathAwarePathMatcher(workspace.cwd)(cwd)
      );
    },
    logger,
  });
  const agentProjector = new AgentProjector({
    agentManager,
    providerSnapshotManager,
  });
  const runningAgentCwdById = new Map<string, string>();
  const unsubscribeRunningAgentInvalidation = agentManager.subscribe((event) => {
    eventBridge.onAgentEvent(event);
    if (event.type === "agent_removed") {
      const previousCwd = runningAgentCwdById.get(event.agentId);
      runningAgentCwdById.delete(event.agentId);
      if (previousCwd) {
        workspaceGitService.markUnwatchedStateStale(previousCwd);
      }
      return;
    }
    if (event.type !== "agent_state" || event.agent.internal) {
      return;
    }
    const previousCwd = runningAgentCwdById.get(event.agent.id);
    if (event.agent.lifecycle === "running") {
      runningAgentCwdById.set(event.agent.id, event.agent.cwd);
      return;
    }
    if (previousCwd) {
      runningAgentCwdById.delete(event.agent.id);
      workspaceGitService.markUnwatchedStateStale(previousCwd);
    }
  });
  const syncPluginProviders = () => {
    agentManager.updateProviderRegistry(
      providerSnapshotManager.replacePluginProviders(pluginRuntime.getProviderRegistrations()),
    );
  };
  const forgetWhatCredentialsProduced = (providers: readonly AgentProvider[]) => {
    for (const provider of providers) agentManager.invalidateProviderAvailability(provider);
    pluginRuntime.invalidateUsageForProviders(providers);
  };
  const unsubscribeInstanceSecrets = providerSnapshotManager.onInstanceSecretsChanged(
    forgetWhatCredentialsProduced,
  );
  const unsubscribeAuthenticationProviders = subscribeAuthenticationSources(
    pluginRuntime,
    (sourceId) => {
      forgetWhatCredentialsProduced(
        providerSnapshotManager.invalidateAuthenticationSource(sourceId),
      );
    },
  );
  const unsubscribePluginProviders =
    pluginRuntime.subscribeProviderRegistrations(syncPluginProviders);
  const unsubscribeObservedUsage = agentManager.onUsageObserved((agentId, observation) =>
    pluginRuntime.observeUsage(agentId, observation),
  );

  const restartRecovery = createRestartRecovery({
    storage: agentStorage,
    stateFile: path.join(config.paseoHome, "interrupted-sessions.json"),
    processes: {
      agentIds: () => agentProcesses.interruptedAgentIds(),
      takeOver: async (agentId) => {
        await ensureUnarchivedAgentLoaded(agentId, { agentManager, agentStorage, logger });
        return agentProcesses.wasTakenOver(agentId);
      },
      discard: (agentId) => agentProcesses.discard(agentId),
    },
    summarizeSession: async (record) => {
      if (!timeline) return null;
      try {
        const fetched = await timeline.fetch({ agentId: record.id }, { limit: 6 });
        return summarizeRecentTurns(fetched.rows);
      } catch {
        return null;
      }
    },
    onInterruptedChanged: (batch) => {
      wsServer?.publishInterruptedSessionsChanged(batch);
    },
    dispatch: createResumeDispatch({
      agentManager,
      agentStorage,
      agentMessages: () => wsServer?.agentMessages,
      logger,
    }),
    report: (agentId, err) => logger.error({ agentId, err }, "Agent restart recovery failed"),
    settings: () => {
      const cfg = daemonConfigStore.get();
      const configuredPrompt = cfg.resumePrompt ?? "Resume working.";
      return {
        mode: cfg.resumeOnStartup,
        prompt: configuredPrompt,
        resolvePrompt:
          configuredPrompt !== "Resume working."
            ? configuredPrompt
            : DEFAULT_RESOLVE_INTERRUPTED_PROMPT,
      };
    },
    eligible: async (record) =>
      !record.workspaceId || !(await workspaceRegistry?.get(record.workspaceId))?.archivedAt,
    isFrozen: async (record) => {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(record.id)) return false;
      const manifestPath = path.join(
        config.paseoHome,
        "plugin-data",
        "agent-freeze",
        "checkpoints",
        record.id,
        "manifest.json",
      );
      try {
        const raw = await readFile(manifestPath, "utf8");
        const parsed = JSON.parse(raw) as { agentId?: unknown; status?: unknown } | null;
        if (
          parsed?.agentId !== record.id ||
          !["frozen", "checkpointed", "preparing"].includes(String(parsed.status))
        ) {
          throw new Error("Unknown freeze checkpoint manifest");
        }
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw err;
      }
    },
  });
  agentManager.setPendingResumes(restartRecovery);
  const teardownArchivedWorkspaceRuntime = (workspaceId: string): void => {
    void closeWorkspaceServiceTunnels(tunnelManager, workspaceId);
    scriptRuntimeStore.removeForWorkspace(workspaceId);
    releaseWorkspaceServicePortPlan(workspaceId);
  };
  const workspaceReconciliation = new WorkspaceReconciliationService({
    serverId,
    paseoHome: config.paseoHome,
    projectRegistry,
    workspaceRegistry,
    logger,
    workspaceGitService: dependencies.reconciliationCheckouts ?? workspaceGitService,
    onProjectUpdate: (update) => wsServer?.publishProjectUpdate(update),
    onWorkspaceArchived: teardownArchivedWorkspaceRuntime,
    onWorkspacesChanged: async (workspaceIds) => {
      await fanOutReconciledWorkspaceUpdates({
        sessions: wsServer?.listSessions() ?? [],
        workspaceIds,
        logger,
      });
    },
  });
  // Its pass runs Git in project directories and writes the registries, so both teardown paths
  // wait for it before they close the database and hand those directories back.
  let reconciliationDisposal: Promise<void> | null = null;
  const stopWorkspaceReconciliation = () =>
    (reconciliationDisposal ??= withTimeout({
      promise: workspaceReconciliation.dispose(),
      timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
      label: "finish workspace reconciliation",
    }));
  const disposeWorkspaceReconciliation = () =>
    stopWorkspaceReconciliation().catch((error) =>
      logger.warn({ err: error }, "Workspace reconciliation did not finish before shutdown"),
    );

  // All storage migrations, restart-recovery queueing, workspace registry writes, and
  // worktree/Git reconciliation run here. In warm-standby mode this entire block stays
  // frozen until activation receives the fenced owner-swap commit after the old daemon flushes.
  const initializeLiveStorageAndRecovery = async (options: { reloadCaches: boolean }) => {
    await agentStorage.initialize();
    if (options.reloadCaches) {
      await Promise.all([
        agentStorage.reloadActiveFromDatabase(),
        workspaceRegistry?.reloadActiveFromDatabase() ?? Promise.resolve(),
        projectRegistry.reloadFromStorage(),
      ]);
      await collectAndReconcileAgentProcesses();
    }
    await agentManager.reconcileArchivedParentChildren();
    await restartRecovery.prepareStartup();
    const initialInterrupted = agentProcesses.interruptedAgentIds();
    if (initialInterrupted.length > 0) {
      eventBridge.onDaemonInterruptedChanged({ interruptedAgentIds: initialInterrupted });
    }
    logger.info({ elapsed: elapsed() }, "Agent storage initialized");
    await bootstrapWorkspaceRegistries({
      serverId,
      paseoHome: config.paseoHome,
      agentStorage,
      projectRegistry,
      workspaceRegistry,
      workspaceGitService,
      logger,
    });
    await cleanupPendingWorktreeCreations({
      paseoHome: config.paseoHome,
      isRegisteredWorktree: async (worktreePath) => {
        if (!workspaceRegistry) return false;
        const matches = createRealpathAwarePathMatcher(worktreePath);
        const workspaces = await workspaceRegistry.listAll();
        return workspaces.some(
          (workspace) =>
            matches(workspace.cwd) ||
            Boolean(workspace.worktreeRoot && matches(workspace.worktreeRoot)),
        );
      },
      logger,
    }).catch((error) => {
      logger.warn({ err: error }, "Failed to clean up pending worktree creations at startup");
    });
    await workspaceLabelService.initialize();
    logger.info({ elapsed: elapsed() }, "Workspace registries bootstrapped");
    await workspaceReconciliation.start();
    void workspaceReconciliation.reconcileNow().catch((error) => {
      logger.warn({ err: error }, "Initial workspace reconciliation failed");
    });
  };

  if (!warmStandby) {
    await initializeLiveStorageAndRecovery({ reloadCaches: false });
  } else {
    logger.info(
      { elapsed: elapsed() },
      "Warm-standby boot freezing storage writes, restart recovery, and workspace reconciliation until activation",
    );
  }
  const checkoutDiffManager = new CheckoutDiffManager({
    logger,
    paseoHome: config.paseoHome,
    workspaceGitService,
    workspaceRuntimeStore,
  });
  const archiveWorkspaceRecordExternal = async (
    workspaceId: string,
    context?: WorkspaceArchiveContext,
    archivedAt?: string,
  ) => {
    const existingWorkspace = await archivePersistedWorkspaceRecord({
      workspaceId,
      workspaceRegistry,
      context,
      archivedAt,
    });
    if (!existingWorkspace || existingWorkspace.archivedAt) return;
    teardownArchivedWorkspaceRuntime(workspaceId);
  };
  // external path→workspace adapter, not ownership: archive-by-path requests that
  // arrive with a worktree path and no workspaceId (old clients / CLI).
  const findWorkspaceIdForCwdExternal = async (cwd: string): Promise<string | null> => {
    // Explicit archive administration must prefer an archived exact match to an active ancestor.
    return findWorkspaceIdForPath(workspaceRegistry, cwd);
  };
  const ensureWorkspaceForCreateExternal = async (
    cwd: string,
    firstAgentContext?: FirstAgentContext,
    context?: { background?: boolean; callerWorkspaceId?: string },
  ): Promise<string> => {
    const workspace = await workspaceProvisioning.createWorkspaceForDirectory(
      cwd,
      resolveFirstAgentPromptTitle(firstAgentContext),
      undefined,
      context,
    );
    if (firstAgentContext) {
      workspaceAutoName.scheduleForDirectory({
        workspaceId: workspace.workspaceId,
        cwd: workspace.cwd,
        firstAgentContext,
      });
    }
    return workspace.workspaceId;
  };
  const listActiveWorkspacesExternal = async (): Promise<ActiveWorkspaceRef[]> => {
    const workspaces = await workspaceRegistry.listActive();
    return workspaces
      .filter((workspace) => !workspace.archivedAt)
      .map((workspace) => ({
        workspaceId: workspace.workspaceId,
        cwd: workspace.cwd,
        kind: workspace.kind,
        worktreeRoot: workspace.worktreeRoot,
        isPaseoOwnedWorktree: workspace.isPaseoOwnedWorktree,
        isPaseoOwnedDirectory: workspace.isPaseoOwnedDirectory,
        mainRepoRoot: workspace.mainRepoRoot,
        worktreeManagerPluginId: workspace.worktreeManagerPluginId,
        untrustedSource: workspace.untrustedSource,
      }));
  };
  const markWorkspaceArchiving = (workspaceIds: Iterable<string>, archivingAt: string) =>
    workspaceArchiveOperations.markArchiving(workspaceIds, archivingAt);
  const clearWorkspaceArchiving = (workspaceIds: Iterable<string>) =>
    workspaceArchiveOperations.clearArchiving(workspaceIds);
  const emitWorkspaceUpdatesExternal = async (workspaceIds: Iterable<string>) => {
    await wsServer?.publishWorkspaceUpdates(workspaceIds);
  };
  const ensureWorkspaceForCreateAndBroadcastExternal = async (
    cwd: string,
    firstAgentContext?: FirstAgentContext,
    context?: { background?: boolean; callerWorkspaceId?: string },
  ): Promise<string> => {
    const workspaceId = await ensureWorkspaceForCreateExternal(cwd, firstAgentContext, context);
    await emitWorkspaceUpdatesExternal([workspaceId]);
    return workspaceId;
  };
  const emitWorkspaceUpdateForCwdExternal = async (cwd: string) => {
    const workspaceIds = await registeredWorkspaceIdsOnCheckout(workspaceRegistry, cwd);
    await emitWorkspaceUpdatesExternal(workspaceIds);
  };
  const emitExternalSessionMessage = (message: SessionOutboundMessage) => {
    wsServer?.broadcast(wrapSessionMessage(message));
  };
  const workspaceAutoName = new WorkspaceAutoName({
    agentManager,
    workspaceRegistry,
    workspaceGitService,
    projectConfigStore,
    providerSnapshotManager,
    readDaemonConfig: () => ({ metadataGeneration: daemonConfigStore.get().metadataGeneration }),
    gitMutation: createGitMutationService({
      workspaceGitService,
      logger,
    }),
    emitWorkspaceUpdateForCwd: emitWorkspaceUpdateForCwdExternal,
    emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
      await emitWorkspaceUpdatesExternal([workspaceId]);
    },
    logger,
  });

  // Every daemon and session archive caller builds its WorkspaceArchive here, so plugin
  // `workspace.archive.before` checks apply to the app, CLI, MCP, schedules and auto-archive alike.
  const pluginWorkspaceArchiveCheck = createPluginWorkspaceArchiveCheck({
    plugins: pluginRuntime,
    getWorkspace: (workspaceIdToCheck) => workspaceRegistry.get(workspaceIdToCheck),
  });
  const workspaceArchiveFactory: WorkspaceArchiveFactory = (archiveDeps) =>
    createWorkspaceArchive(
      { ...archiveDeps, workspaceSandbox: archiveDeps.workspaceSandbox ?? workspaceSandbox },
      { extraChecks: [pluginWorkspaceArchiveCheck] },
    );
  const buildDaemonWorkspaceArchiveDependencies = (
    overrides: Partial<ArchiveDependencies> = {},
  ): ArchiveDependencies => ({
    lifecycle: pluginRuntime,
    workspaceSandbox,
    paseoHome: config.paseoHome,
    paseoWorktreesBaseRoot: config.worktreesRoot,
    worktreeManagers: pluginRuntime,
    workspaceArchiveOperations,
    github,
    workspaceGitService,
    projectConfigStore,
    agentManager,
    agentStorage,
    findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
    listActiveWorkspaces: listActiveWorkspacesExternal,
    getWorkspace: (workspaceIdToGet) => workspaceRegistry.get(workspaceIdToGet),
    archiveWorkspaceRecord: (workspaceIdToArchive, archivedAt, context) =>
      archiveWorkspaceRecordExternal(workspaceIdToArchive, context, archivedAt),
    emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
    markWorkspaceArchiving,
    clearWorkspaceArchiving,
    killTerminalsForWorkspace: (workspaceIdToKill) =>
      killTerminalsForWorkspace(
        { terminalManager, sessionLogger: overrides.sessionLogger ?? logger },
        workspaceIdToKill,
      ),
    stopWorkspaceSetup: (workspaceIdToStop) => workspaceSetupRuntime.stop(workspaceIdToStop),
    assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
      assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
    isCheckoutUntrusted: (checkoutPath) => isCheckoutUntrusted(workspaceRegistry, checkoutPath),
    sessionLogger: logger,
    ...overrides,
  });
  const createDaemonWorkspaceArchive = (
    overrides?: Partial<ArchiveDependencies>,
  ): WorkspaceArchive =>
    workspaceArchiveFactory(buildDaemonWorkspaceArchiveDependencies(overrides));

  setupAutoArchiveOnMerge({
    lifecycle: pluginRuntime,
    paseoHome: config.paseoHome,
    paseoWorktreesBaseRoot: config.worktreesRoot,
    worktreeManagers: pluginRuntime,
    workspaceArchiveOperations,
    daemonConfigStore,
    workspaceGitService,
    projectConfigStore,
    github,
    agentManager,
    agentStorage,
    terminalManager,
    logger,
    findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
    getWorkspace: (workspaceId) => workspaceRegistry.get(workspaceId),
    assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
      assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
    isCheckoutUntrusted: (checkoutPath) => isCheckoutUntrusted(workspaceRegistry, checkoutPath),
    listActiveWorkspaces: listActiveWorkspacesExternal,
    getAutoArchivedChangeRequestUrl: async (workspaceId) =>
      (await workspaceRegistry.get(workspaceId))?.autoArchivedChangeRequestUrl ?? null,
    archiveWorkspaceRecord: archiveWorkspaceRecordExternal,
    markWorkspaceArchiving,
    clearWorkspaceArchiving,
    emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
    createWorkspaceArchive: createDaemonWorkspaceArchive,
  });

  const createPaseoWorktreeForTools = async (
    input: Parameters<typeof createPaseoWorktreeWorkflow>[1],
  ) => {
    return createPaseoWorktreeWorkflow(
      {
        lifecycle: pluginRuntime,
        workspaceSandbox,
        paseoHome: config.paseoHome,
        worktreesRoot: config.worktreesRoot,
        createPaseoWorktree: async (workflowInput) => {
          return createRegisteredPaseoWorktree(workflowInput, {
            lifecycle: pluginRuntime,
            worktreeManagers: pluginRuntime,
            github,
            workspaceGitService,
            workspaceProvisioning,
          });
        },
        warmWorkspaceGitData: async (workspace) => {
          await Promise.all(
            wsServer
              ?.listSessions()
              .map((session) => session.warmWorkspaceGitDataForWorkspace(workspace)) ?? [],
          );
        },
        autoNameWorkspaceBranchForFirstAgent: (autoNameInput) =>
          workspaceAutoName.scheduleForWorktree(autoNameInput),
        emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
          await emitWorkspaceUpdatesExternal([workspaceId]);
        },
        cacheWorkspaceSetupSnapshot: () => {},
        startWorkspaceSetup: (workspaceId, operation) =>
          workspaceSetupRuntime.start(workspaceId, operation),
        assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
          assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
        emit: emitExternalSessionMessage,
        sessionLogger: logger,
        terminalManager,
        scriptRuntimeStore,
        projectConfigStore,
        getDaemonTcpPort: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
        getDaemonTcpHost: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.host : null),
        onScriptsChanged: null,
      },
      input,
    );
  };

  const createAgentCommandDependencies: CreateAgentCommandDependencies = {
    agentManager,
    agentStorage,
    logger,
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    terminalManager,
    providerSnapshotManager,
    createPaseoWorktree: createPaseoWorktreeForTools,
    ensureWorkspaceForCreate: ensureWorkspaceForCreateAndBroadcastExternal,
  };
  const createAgent = (input: Parameters<typeof createAgentCommand>[1]) =>
    createAgentCommand(createAgentCommandDependencies, input);
  const archiveWorkspaceByIdExternal = async (
    workspaceId: string,
    requestId: string,
    options?: { actorAgentId?: string },
  ) => {
    const result = await createDaemonWorkspaceArchive().archive({
      scope: { kind: "workspace", workspaceId },
      ...(options?.actorAgentId ? { actorAgentId: options.actorAgentId } : {}),
      requestId,
    });
    if (result.status === "blocked") {
      throw new Error(formatArchiveWarningsSummary(result.warnings));
    }
    return result;
  };
  const hubAgentLifecycle = new CreateAgentLifecycleDispatch({
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    agentManager,
    workspaceArchive: createDaemonWorkspaceArchive(),
    createPaseoWorktreeWorkflow: createPaseoWorktreeForTools,
    archiveAgentForClose: (agentId) =>
      archiveAgentCommand({ agentManager, agentStorage, logger }, agentId),
    emit: emitExternalSessionMessage,
    emitAgentRemove: async () => undefined,
    logger,
  });
  const hubRelationships = new HubRelationshipController({
    paseoHome: config.paseoHome,
    hostname: getHostName(),
    serverId,
    daemonKeyFingerprint: daemonKeyFingerprint(daemonKeyPair.publicKeyB64),
    logger,
    remote: dependencies.hubRelationshipRemote ?? new DirectHubRelationshipRemote(),
    clock: dependencies.hubRelationshipClock,
    retryPolicy: dependencies.hubRelationshipRetryPolicy,
    createDaemonId: dependencies.createHubDaemonId,
    attachSocket: async (socket, options) => {
      if (!wsServer) throw new Error("WebSocket server is not running");
      await wsServer.attachExternalSocket(
        socket,
        { transport: "hub", hubDaemonId: options.daemonId },
        {
          principalId: options.principalId,
          permissions: options.permissions,
          authMethod: "hub",
          hubExecutionAgents: options.agents,
        },
        options.sessionProtocol === "legacy"
          ? {
              type: "hello",
              clientId: `hub:${options.daemonId}`,
              clientType: "hub",
              protocolVersion: 1,
            }
          : undefined,
      );
    },
    updateAttachedPermissions: (principalId, permissions) => {
      if (!wsServer) throw new Error("WebSocket server is not running");
      wsServer.updatePrincipalPermissions(principalId, permissions);
    },
    createExecutionAgents: (daemonId) =>
      new DaemonExecutions({
        daemonId,
        agentManager,
        agentStorage,
        agentProjector,
        createAgent,
        interruptAgent: (agentId) =>
          cancelAgentRunCommand({ agentManager, agentStorage, logger }, agentId),
        archiveWorkspace: archiveWorkspaceByIdExternal,
        cleanupFailedCreate: (input) =>
          hubAgentLifecycle.cleanupCreatedWorktreeAfterFailedAgentCreate(input),
      }),
  });

  const createScheduleLocalWorkspaceExternal = async (input: {
    cwd: string;
    firstAgentContext: FirstAgentContext;
    caller?: DaemonCaller;
  }) => {
    const workspace = await workspaceProvisioning.createWorkspaceForDirectory(
      input.cwd,
      resolveFirstAgentPromptTitle(input.firstAgentContext),
      undefined,
      { inheritWorktreeProject: true, ...(input.caller ? { caller: input.caller } : {}) },
    );
    workspaceAutoName.scheduleForDirectory({
      workspaceId: workspace.workspaceId,
      cwd: workspace.cwd,
      firstAgentContext: input.firstAgentContext,
    });
    await emitWorkspaceUpdatesExternal([workspace.workspaceId]);
    return workspace;
  };
  const createSchedulePaseoWorktreeExternal = async (input: {
    cwd: string;
    firstAgentContext: FirstAgentContext;
    caller?: DaemonCaller;
  }) => {
    const result = await createPaseoWorktreeForTools({
      cwd: input.cwd,
      firstAgentContext: input.firstAgentContext,
      ...(input.caller ? { caller: input.caller } : {}),
    });
    await emitWorkspaceUpdatesExternal([result.workspace.workspaceId]);
    return result;
  };
  const archiveScheduleWorkspaceExternal = async (workspaceId: string) => {
    const result = await createDaemonWorkspaceArchive().archive({
      scope: { kind: "workspace", workspaceId },
      requestId: "schedule-run-finish",
    });
    if (result.status === "blocked") {
      logger.warn(
        { workspaceId, warnings: result.warnings },
        "Scheduled run workspace stayed active because archive checks returned warnings",
      );
    }
  };
  const scheduleService = new ScheduleService({
    paseoHome: config.paseoHome,
    logger,
    agentManager,
    agentStorage,
    createAgent,
    createDirectoryWorkspace: createScheduleLocalWorkspaceExternal,
    createPaseoWorktreeWorkspace: createSchedulePaseoWorktreeExternal,
    archiveWorkspace: archiveScheduleWorkspaceExternal,
    isAgentSurviving: async (agentId) => {
      await restartRecovery.waitForResume(agentId, new AbortController().signal);
      return agentProcesses.wasTakenOver(agentId) || Boolean(agentManager.getAgent(agentId));
    },
  });

  const changeRequestWatches = createChangeRequestWatches({
    router: createChangeRequestRouter({ forgeResolver }),
    backgroundWork: agentManager,
    paseoHome: config.paseoHome,
    logger,
    isActive: async (agentId) => {
      const record = await agentStorage.get(agentId);
      return record ? !record.archivedAt : Boolean(agentManager.getAgent(agentId));
    },
    messages: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.agentMessages;
    },
    receipts: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.messageReceipts;
    },
  });

  agentManager.setArchivedQueueBoundary({
    pendingIds: (agentId) => wsServer?.agentMessages.pendingMessageIds(agentId) ?? [],
    pendingSources: (agentId) => wsServer?.agentMessages.pendingMessageSources(agentId) ?? [],
    clearArchived: async (agentId, options) => {
      if (!wsServer) return { cleared: false, unclearedIds: [] };
      try {
        await wsServer.agentMessages.clearRecipient(agentId, "archived", options);
        return { cleared: true };
      } catch (err) {
        logger.warn({ err, agentId }, "Could not clear archived agent's queue");
        return {
          cleared: false,
          unclearedIds: wsServer.agentMessages.unclearedMessageIds(agentId),
        };
      }
    },
  });

  const agentSubscriptions = createAgentSubscriptions({
    store: createSqliteAgentSubscriptionStore(database),
    serverId,
    paseoHome: config.paseoHome,
    logger,
    messages: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.agentMessages;
    },
    callerIsActive: async (agentId) => {
      const record = await agentStorage.get(agentId);
      return record ? !record.archivedAt : Boolean(agentManager.getAgent(agentId));
    },
    ...createSubscriptionObservation({
      agentManager,
      agentStorage,
      agentProjector,
      waitForResume: restartRecovery.waitForResume,
      serverId,
      logger,
      holdPermissionNotices: () => pluginRuntime.hasHook("agent.permission.before"),
      messages: () => {
        if (!wsServer) throw new Error("Daemon is not accepting agent messages");
        return wsServer.agentMessages;
      },
      hosts: () => {
        if (!wsServer) throw new Error("Daemon is not accepting host operations");
        return wsServer.toolHosts(OWNER_PERMISSIONS);
      },
    }),
  });

  agentManager.setAwaitedAgents(agentSubscriptions);
  agentManager.setAgentDetachedCallback(async (agentId) => {
    await agentSubscriptions
      .onAgentDetached(agentId)
      .catch((err) =>
        logger.warn({ err, agentId }, "Could not remove parent-bound subscriptions on detach"),
      );
  });

  agentManager.setAgentArchivedCallback(async (agentId, context) => {
    eventBridge.onAgentArchived(agentId);
    wsServer?.agentQueue.evict({ agentId });
    wsServer?.evictAgentNotificationState(agentId);
    await agentSubscriptions
      .onAgentClosed({
        agentId,
        reason: "archived",
        actorAgentId: context?.actorAgentId,
        title: context?.title,
        wasActive: context?.wasActive ?? false,
        hasQueuedMessageFrom: context?.hasQueuedMessageFrom,
      })
      .catch((err) =>
        logger.warn({ err, agentId }, "Could not update agent subscriptions on archive"),
      );
    await changeRequestWatches
      .archive(agentId)
      .catch((err) =>
        logger.warn({ err, agentId }, "Could not remove archived agent's change request watches"),
      );
    try {
      await scheduleService.completeForAgent(agentId);
    } catch (error) {
      logger.warn({ err: error, agentId }, "Failed to complete schedules for archived agent");
    }
  });
  logger.info({ elapsed: elapsed() }, "Schedule service recovered");
  if (!warmStandby) {
    logger.info({ elapsed: elapsed() }, "Loading persisted agent registry");
    // Startup loads persisted agent history once before restoring the registry.
    const persistedRecordCount = await agentStorage.countAll();
    logger.info(
      { elapsed: elapsed() },
      `Agent registry loaded (${formatRecordCount(persistedRecordCount)}); agents will initialize on demand`,
    );
  } else {
    logger.info(
      { elapsed: elapsed() },
      "Warm-standby daemon deferring persisted agent registry load until activation",
    );
  }
  logger.info(
    "Voice mode configured for agent-scoped resume flow (no dedicated voice assistant provider)",
  );
  logger.info({ elapsed: elapsed() }, "Preparing voice and MCP runtime");

  /** A deleted agent's queue and subscriptions go with it, awaited before delete teardown releases its guard. */
  function connectAgentMessageLifecycle(
    agentMessages: AgentMessageDelivery,
    agentQueue: AgentQueueBackend,
    onAgentRemoved?: (agentId: string) => void,
  ): void {
    agentManager.setAgentRemovedCallback(async (agentId, context) => {
      await agentMessages
        .clearRecipient(
          agentId,
          "deleted",
          context?.title !== undefined ? { recipientTitle: context.title } : undefined,
        )
        .catch((err) => logger.warn({ err, agentId }, "Could not clear deleted agent's queue"));
      await agentSubscriptions
        .onAgentClosed({
          agentId,
          reason: "deleted",
          title: context?.title,
          wasActive: context?.wasActive ?? false,
          hasQueuedMessageFrom: context?.hasQueuedMessageFrom,
        })
        .catch((err) =>
          logger.warn({ err, agentId }, "Could not update agent subscriptions on delete"),
        );
      agentQueue.evict({ agentId });
      onAgentRemoved?.(agentId);
    });
    agentMessages.onWithdrawn(
      ({ recipientId, recipientTitle, id, reason, source, actorAgentId, alreadyAnnounced }) => {
        if (reason === "withdrawn" || alreadyAnnounced) return;
        return agentSubscriptions.onQueuedMessageDropped({
          recipientId,
          ...(recipientTitle !== undefined ? { title: recipientTitle } : {}),
          messageId: id,
          reason,
          source,
          actorAgentId,
        });
      },
    );
  }

  const idleRuntimeCleanup = createIdleRuntimeCleanup({
    enabled: daemonConfigStore.get().idleRuntimeCleanup !== false,
    runtimes: () => agentManager.getRuntimeCleanupCandidates(),
    isProtected: (agentId) =>
      agentSubscriptions.hasPendingForCaller(agentId) ||
      (wsServer?.agentMessages.hasPending(agentId) ?? false),
    logger,
  });

  const unsubscribeIdleRuntimeCleanup = connectIdleRuntimeCleanupConfig(
    daemonConfigStore,
    idleRuntimeCleanup,
  );

  const createAgentToolHostDependencies = (
    runtime: PaseoToolRuntimeContext,
  ): PaseoToolHostDependencies => ({
    changeRequestWatches,
    agentSubscriptions: () => agentSubscriptions,
    agentMessages: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.agentMessages;
    },
    serverId,
    hosts: () => {
      if (!wsServer) throw new Error("Daemon is not accepting host operations");
      return wsServer.toolHosts(OWNER_PERMISSIONS);
    },
    agentManager,
    agentStorage,
    terminalManager,
    getDaemonTcpPort: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
    scheduleService,
    providerSnapshotManager,
    daemonConfigStore,
    resolveTargetUsageReports: async (targets) => {
      if (daemonConfigStore.get().usage?.enabled === false) return targets.map(() => []);
      const scopes = targets.map((target) =>
        providerSnapshotManager.resolveTargetUsageScope(target).catch((err) => {
          logger.warn({ err, provider: target.provider }, "Failed to resolve target usage scope");
          return null;
        }),
      );
      return pluginRuntime.resolveTargetUsageReports(scopes, { maxWaitMs: 1500 });
    },
    github,
    workspaceGitService,
    projectConfigStore,
    worktreeManagers: pluginRuntime,
    workspaceArchiveOperations,
    createWorkspaceArchive: createDaemonWorkspaceArchive,
    assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
      assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
    isCheckoutUntrusted: (checkoutPath) => isCheckoutUntrusted(workspaceRegistry, checkoutPath),
    findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
    listActiveWorkspaces: listActiveWorkspacesExternal,
    archiveWorkspaceRecord: (workspaceId, archivedAt, context) =>
      archiveWorkspaceRecordExternal(workspaceId, context, archivedAt),
    lifecycle: pluginRuntime,
    emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
    workspaceRegistry,
    projectRegistry,
    workspaceRuntimeStore,
    getArchivingAt: (workspaceId) => workspaceArchiveOperations.getArchivingAt(workspaceId),
    createDirectoryWorkspace: async (cwd, title, projectId, context) => {
      const workspace = await workspaceProvisioning.createWorkspaceForDirectory(
        cwd,
        title,
        projectId,
        context,
      );
      await emitWorkspaceUpdatesExternal([workspace.workspaceId]);
      return workspace;
    },
    createManagedDirectoryWorkspace: async (input) => {
      const workspace = await workspaceProvisioning.createWorkspaceForManagedDirectory(input);
      await emitWorkspaceUpdatesExternal([workspace.workspaceId]);
      return workspace;
    },
    workspaceScripts: createWorkspaceScriptsService({
      scriptRuntimeStore,
      terminalManager,
      tunnelManager,
      projectConfigStore,
      workspaceRegistry,
      workspaceRuntimeStore,
      getDaemonTcpHost: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.host : null),
      resolveScriptHealth: (workspaceId, scriptName) =>
        scriptHealthMonitor.getHealthForScript(workspaceId, scriptName),
      logger,
      emit: (message) => wsServer?.broadcast(wrapSessionMessage(message)),
      publishStatusUpdate: (message) => wsServer?.publishScriptStatusUpdate(message),
      spawnWorkspaceScript,
      assertAutomationAllowed: (workspaceId) =>
        assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, workspaceId),
      getGlobalServicePorts: () => daemonConfigStore.readServicePorts(),
      lifecycle: pluginRuntime,
      workspaceSandbox,
    }),
    markWorkspaceArchiving,
    clearWorkspaceArchiving,
    ensureWorkspaceForCreate: createAgentCommandDependencies.ensureWorkspaceForCreate,
    createPaseoWorktree: createAgentCommandDependencies.createPaseoWorktree,
    toolsConfig: getCurrentToolsConfig(),
    browserToolsEnabled: browserToolsPolicy.isEnabled(),
    browserToolsBroker,
    paseoToolPolicy:
      runtime.paseoToolPolicy ??
      (runtime.callerAgentId ? agentManager.getPaseoToolPolicy(runtime.callerAgentId) : undefined),
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    callerAgentId: runtime.callerAgentId,
    enableVoiceTools: runtime.enableVoiceTools,
    voiceOnly: runtime.voiceOnly,
    resolveSpeakHandler: (agentId) => wsServer?.resolveVoiceSpeakHandler(agentId) ?? null,
    resolveCallerContext: (agentId) => wsServer?.resolveVoiceCallerContext(agentId) ?? null,
    logger,
  });
  let paseoToolsModulePromise: Promise<typeof import("./agent/tools/paseo-tools.js")> | null = null;
  let cachedPaseoToolsModule: typeof import("./agent/tools/paseo-tools.js") | null = null;
  const loadPaseoToolsModule = () => {
    if (!paseoToolsModulePromise) {
      paseoToolsModulePromise = import("./agent/tools/paseo-tools.js").then((mod) => {
        cachedPaseoToolsModule = mod;
        return mod;
      });
    }
    return paseoToolsModulePromise;
  };
  let agentMcpServerModulePromise: Promise<typeof import("./agent/mcp-server.js")> | null = null;
  const loadAgentMcpServerModule = () => {
    if (!agentMcpServerModulePromise) {
      agentMcpServerModulePromise = import("./agent/mcp-server.js");
    }
    return agentMcpServerModulePromise;
  };
  let mcpHttpModulesPromise: Promise<{
    createMcpHandler: typeof import("@modelcontextprotocol/server").createMcpHandler;
    toNodeHandler: typeof import("@modelcontextprotocol/node").toNodeHandler;
  }> | null = null;
  const loadMcpHttpModules = () => {
    if (!mcpHttpModulesPromise) {
      mcpHttpModulesPromise = Promise.all([
        import("@modelcontextprotocol/server"),
        import("@modelcontextprotocol/node"),
      ]).then(([serverMod, nodeMod]) => ({
        createMcpHandler: serverMod.createMcpHandler,
        toNodeHandler: nodeMod.toNodeHandler,
      }));
    }
    return mcpHttpModulesPromise;
  };

  const createAgentToolCatalog = async (runtime: PaseoToolRuntimeContext) => {
    const { createPaseoToolCatalog } = await loadPaseoToolsModule();
    return createPaseoToolCatalog(createAgentToolHostDependencies(runtime));
  };
  const getCurrentToolsConfig = () => resolveDaemonToolsFromMutableConfig(daemonConfigStore.get());
  const mcpServer = new PaseoMcpServer({
    database,
    config: {
      read: () => daemonConfigStore.readMcpServer(),
      update: (change) => daemonConfigStore.updateMcpServer(change),
    },
    getDaemonAddress: () =>
      boundListenTarget?.type === "tcp"
        ? { host: boundListenTarget.host, port: boundListenTarget.port }
        : null,
    tunnels: tunnelManager,
    createMcpServer: async (permissions) => {
      const [{ createPaseoMcpServer }, { createPaseoToolCatalog }] = await Promise.all([
        loadAgentMcpServerModule(),
        loadPaseoToolsModule(),
      ]);
      return createPaseoMcpServer(
        createPaseoToolCatalog({
          ...createAgentToolHostDependencies({}),
          toolsConfig: undefined,
          allowedPermissions: new Set(permissions),
          hosts: () => {
            if (!wsServer) throw new Error("Daemon is not accepting host operations");
            return wsServer.toolHosts(permissions);
          },
        }),
        { name: "paseo", version: daemonVersion },
      );
    },
    logger: logger.child({ module: "mcp-server" }),
  });
  mcpServerRoutes = mcpServer.routes;
  let mcpEnabled = config.mcpEnabled ?? true;
  let agentProviderToolsEnabled = false;
  const setAgentProviderToolsEnabled = (enabled: boolean) => {
    agentProviderToolsEnabled = enabled;
    if (!enabled) {
      agentProviderRuntime.setPaseoToolCatalogFactory(null);
      return;
    }
    if (cachedPaseoToolsModule) {
      const { createPaseoAgentToolManifest } = cachedPaseoToolsModule;
      agentProviderRuntime.setPaseoToolCatalogFactory(() =>
        createPaseoAgentToolManifest(createAgentToolHostDependencies({})),
      );
      return;
    }
    void (async () => {
      try {
        const { createPaseoAgentToolManifest } = await loadPaseoToolsModule();
        if (!agentProviderToolsEnabled) return;
        agentProviderRuntime.setPaseoToolCatalogFactory(() =>
          createPaseoAgentToolManifest(createAgentToolHostDependencies({})),
        );
      } catch (err) {
        logger.warn({ err }, "Failed to load Paseo tool manifest module");
      }
    })();
  };
  agentManager.setPaseoToolCatalogFactory(createAgentToolCatalog);
  const initialTools = getCurrentToolsConfig();
  const initialInject = mcpEnabled && initialTools.enabled;
  agentManager.setPaseoToolsEnabled(initialInject);
  setAgentProviderToolsEnabled(initialInject);

  {
    const agentMcpRoute = "/_internal/mcp/agents";

    // Stateless serving: createMcpHandler builds a fresh server per request and
    // serves both protocol eras — modern 2026-07-28 (per-request envelope) and
    // 2025-era clients through its stateless legacy fallback. No per-session
    // state is retained between requests, matching the previous
    // `sessionIdGenerator: undefined` transport.
    const createAgentMcpSession = async (
      callerAgentId?: string,
      options?: { voiceOnly?: boolean },
    ) => {
      if (callerAgentId && !options?.voiceOnly) {
        await agentManager.refreshPluginTools(callerAgentId);
      }
      const [{ createAgentMcpServer }, { createMcpHandler, toNodeHandler }] = await Promise.all([
        loadAgentMcpServerModule(),
        loadMcpHttpModules(),
      ]);
      const agentMcpServer = await createAgentMcpServer(
        createAgentToolHostDependencies({
          callerAgentId,
          paseoToolPolicy: callerAgentId
            ? agentManager.getPaseoToolPolicy(callerAgentId)
            : undefined,
          voiceOnly: options?.voiceOnly,
        }),
      );

      const handler = createMcpHandler(() => agentMcpServer, {
        legacy: "stateless",
        onerror: (err: Error) => {
          logger.error({ err }, "Agent MCP transport error");
        },
      });
      return { handler, toNodeHandler };
    };

    const parseQueryCallerAgentId = (raw: unknown): string | undefined => {
      if (typeof raw === "string") return raw;
      if (Array.isArray(raw)) {
        const strings = raw.filter((value): value is string => typeof value === "string");
        if (strings.length === 0) return undefined;
        return new Set(strings).size === 1 ? strings[0] : strings.join(",");
      }
      return undefined;
    };

    const runAgentMcpRequest = async (
      req: express.Request,
      res: express.Response,
    ): Promise<void> => {
      // Authenticate before inspecting endpoint enablement or voice state so
      // unauthenticated requests cannot probe daemon state or drop credentials
      // to become owner callers.
      const caller = await resolveAgentMcpCaller({
        authorizationHeader: req.header("authorization"),
        queryCallerAgentId: parseQueryCallerAgentId(req.query.callerAgentId),
        resolveAgentToken: (token) => agentMcpTokens.resolve(token),
        localIpc: isOwnerSocket(req.socket),
        sourceKey: passwordSourceKeyForHttpRequest(req),
        accessService,
      });
      if (caller.kind === "unauthorized") {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      if (caller.kind === "forbidden") {
        res.status(403).json({ error: caller.reason });
        return;
      }
      if (caller.kind === "throttled") {
        res.status(429).json({ error: "Too many authentication attempts" });
        return;
      }
      if (caller.kind === "agent" && !agentManager.isAgentMcpCallerActive(caller.agentId)) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }

      const callerAgentId = caller.kind === "agent" ? caller.agentId : caller.callerAgentId;
      const voiceActive = Boolean(callerAgentId && hasActiveVoiceTools(callerAgentId));
      const isActiveLoopbackVoiceRequest =
        voiceActive && isLoopbackRemoteAddress(req.socket.remoteAddress);
      if (!mcpEnabled && !isActiveLoopbackVoiceRequest) {
        res.status(404).json({ error: "Agent MCP endpoint disabled" });
        return;
      }
      if (config.mcpDebug) {
        logger.debug(
          {
            method: req.method,
            url: req.originalUrl,
            sessionId: req.header("mcp-session-id"),
            authorization: req.header("authorization") ? MCP_DEBUG_SECRET : undefined,
            body: describeMcpDebugPayload(req.body),
          },
          "Agent MCP request",
        );
      }
      try {
        // Stateless: GET (standalone SSE) and DELETE (session termination) have no
        // meaning without sessions. The MCP client tolerates 405 on the GET stream
        // and never issues a DELETE because it is never handed a session id.
        if (req.method !== "POST") {
          res.status(405).json({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Method not allowed",
            },
            id: null,
          });
          return;
        }
        const policy = callerAgentId ? agentManager.getPaseoToolPolicy(callerAgentId) : undefined;
        const generalPaseoToolsEnabled =
          mcpEnabled && agentManager.isPaseoToolsEnabled() && isPaseoToolPolicyEnabled(policy);
        const voiceOnly = voiceActive && !generalPaseoToolsEnabled;
        const { handler, toNodeHandler } = await createAgentMcpSession(callerAgentId, {
          voiceOnly,
        });
        try {
          // express.json() already consumed the stream, so hand the parsed body over.
          await toNodeHandler(handler)(
            req as unknown as IncomingMessage,
            res as unknown as ServerResponse,
            req.body,
          );
        } finally {
          await handler.close();
        }
      } catch (err) {
        logger.error({ err }, "Failed to handle Agent MCP request");
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: "Internal MCP server error",
            },
            id: null,
          });
        }
      }
    };

    const handleAgentMcpRequest: express.RequestHandler = (req, res) => {
      void runAgentMcpRequest(req, res);
    };

    app.post(agentMcpRoute, handleAgentMcpRequest);
    app.get(agentMcpRoute, handleAgentMcpRequest);
    app.delete(agentMcpRoute, handleAgentMcpRequest);
    logger.info({ route: agentMcpRoute, enabled: mcpEnabled }, "Agent MCP route mounted");

    loopbackAgentEndpoint = createLoopbackAgentEndpoint({
      handleAgentMcpRequest,
      handleTerminalActivityRequest,
    });
  }

  logger.info({ elapsed: elapsed() }, "Bootstrap complete, ready to start listening");

  let stopping = false;
  let scheduledStartup: Promise<void> | undefined;

  const stopLanServices = async () => {
    if (!lanServices) return;
    await lanServices.discovery.stop().catch(() => undefined);
    await lanServices.pairing.stop().catch(() => undefined);
    lanServices = null;
  };

  const start = async () => {
    let mainStarted = false;
    try {
      let machineKindTimeout: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        hostMachineKindReady,
        new Promise<void>((resolve) => {
          machineKindTimeout = setTimeout(resolve, 150);
          machineKindTimeout.unref();
        }),
      ]).finally(() => {
        if (machineKindTimeout) clearTimeout(machineKindTimeout);
      });
      const startOwner = dependencies.startOwnerListener ?? startOwnerListener;
      const ownerIsSoleListener =
        listenTarget.type === "socket" && isUnixOwnerEndpoint(config.paseoHome, listenTarget.path);
      const bindOwnerListener = async () => {
        if (ownerListener) return;
        try {
          ownerListener = await startOwner(config.paseoHome, httpServer);
        } catch (error) {
          if (ownerIsSoleListener) {
            throw error;
          }
          logger.warn(
            { err: error },
            "Failed to start local owner IPC listener; continuing without local owner IPC",
          );
          ownerListener = null;
        }
        if (!ownerListener && ownerIsSoleListener) {
          throw new Error(
            "Local owner IPC listener is unavailable and no network listener is configured",
          );
        }
      };
      if (!warmStandby) {
        await bindOwnerListener();
      }

      const sharedEndpoint =
        listenTarget.type === "socket" &&
        ownerListener !== null &&
        path.resolve(listenTarget.path) === path.resolve(ownerListener.endpoint);
      if (listenTarget.type === "socket" && !sharedEndpoint) {
        await removeStaleUnixSocket(listenTarget.path);
      }
      // Start main HTTP server
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          httpServer.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          httpServer.off("error", onError);
          mainStarted = true;
          const logAndResolve = async () => {
            boundListenTarget = resolveBoundListenTarget(listenTarget, httpServer);
            if (!loopbackAgentEndpoint) {
              throw new Error("Loopback agent endpoint was not initialized");
            }
            const startedAgentEndpoint = await loopbackAgentEndpoint.start(boundListenTarget);
            if (startedAgentEndpoint.dedicated) {
              logger.info(
                {
                  host: startedAgentEndpoint.target.host,
                  port: startedAgentEndpoint.target.port,
                  elapsed: elapsed(),
                },
                `Internal loopback agent endpoint listening on http://${startedAgentEndpoint.target.host}:${startedAgentEndpoint.target.port}`,
              );
            }
            const mcpBaseUrl = loopbackAgentEndpoint.getMcpBaseUrl();
            agentManager.setMcpBaseUrl(mcpBaseUrl);
            const syncAgentToolsState = () => {
              const currentTools = getCurrentToolsConfig();
              const inject = mcpEnabled && currentTools.enabled;
              agentManager.setPaseoToolsEnabled(inject);
              setAgentProviderToolsEnabled(inject);
            };
            syncAgentToolsState();
            daemonConfigStore.onFieldChange("mcp.enabled", (value) => {
              mcpEnabled = value !== false;
              syncAgentToolsState();
            });
            daemonConfigStore.onFieldChange("tools", () => {
              syncAgentToolsState();
            });
            // COMPAT(legacyToolsConfig): added in v0.18.2, keep older config watchers in sync.
            daemonConfigStore.onFieldChange("mcp.injectIntoAgents", () => {
              syncAgentToolsState();
            });
            daemonConfigStore.onFieldChange("browserTools.enabled", () => {
              syncAgentToolsState();
            });
            daemonConfigStore.onFieldChange("appendSystemPrompt", (value) => {
              agentManager.setAppendSystemPrompt(typeof value === "string" ? value : "");
            });
            daemonConfigStore.onFieldChange("defaultSystemPrompt", (value) => {
              agentManager.setDefaultSystemPromptEnabled(value === true);
            });
            daemonConfigStore.onFieldChange("agentShell", (value) => {
              agentManager.setAgentShell(typeof value === "string" ? value : null);
            });
            if (boundListenTarget.type === "tcp") {
              logger.info(
                {
                  host: boundListenTarget.host,
                  port: boundListenTarget.port,
                  authRequired: !!config.auth?.password,
                  elapsed: elapsed(),
                },
                `Server listening on http://${boundListenTarget.host}:${boundListenTarget.port}`,
              );
            } else {
              logger.info(
                {
                  path: boundListenTarget.path,
                  authRequired: !!config.auth?.password,
                  elapsed: elapsed(),
                },
                `Server listening on ${boundListenTarget.path}`,
              );
            }
            if (config.auth?.password) {
              logger.info("Daemon password authentication enabled");
            }

            wsServer = new VoiceAssistantWebSocketServer(
              httpServer,
              logger,
              serverId,
              agentManager,
              agentStorage,
              downloadTokenStore,
              config.paseoHome,
              daemonConfigStore,
              mcpBaseUrl,
              {
                getAllowedOrigins: () => allowedOrigins,
                getHostnames: () => configuredHostnames,
                daemonStatusRpc: dependencies.serverFeatureOverrides?.daemonStatusRpc,
                relayConfig: dependencies.serverFeatureOverrides?.relayConfig,
                startPaused: true,
                workspaceFileObserver,
                projectConfigStore,
                workspaceSandbox,
                eventBus,
                eventBridge,
                agentIsolation,
                database,
                restartRecovery,
              },
              workspaceAutoName,
              workspaceRuntimeStore,
              daemonAuth,
              speechService,
              terminalManager,
              {
                finalTimeoutMs: config.dictationFinalTimeoutMs,
              },
              daemonVersion,
              (intent) => {
                try {
                  config.onLifecycleIntent?.(intent);
                } catch (error) {
                  logger.error({ err: error, intent }, "Failed to handle daemon lifecycle intent");
                }
              },
              projectRegistry,
              workspaceRegistry,
              scheduleService,
              checkoutDiffManager,
              scriptRuntimeStore,
              undefined,
              () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
              () => (boundListenTarget?.type === "tcp" ? boundListenTarget.host : null),
              (workspaceId, scriptName) =>
                scriptHealthMonitor.getHealthForScript(workspaceId, scriptName),
              workspaceGitService,
              github,
              providerSnapshotManager,
              {
                listen: formatListenTarget(boundListenTarget ?? listenTarget),
                getListenStatus: listeners.refreshStatus,
                isTailscaleEndpoint: listeners.isTailscaleEndpoint,
                setTailscaleEnabled: (enabled, localEndpoint, confirmed) =>
                  daemonConfigStore.setTailscaleEnabled(enabled, localEndpoint, confirmed),
                worktreesRoot: config.worktreesRoot,
                get appBaseUrl() {
                  return appBaseUrl;
                },
                desktopManaged: config.desktopManaged === true,
                relay: relayControl,
              },
              browserToolsBroker,
              hubRelationships,
              workspaceSetupRuntime,
              pluginRuntime,
              orchestrationSkills,
              workspaceLabelService,
              workspaceArchiveOperations,
              config.pushNotifications,
              tunnelManager,
              agentMessageQueueStore,
              mcpServer,
              workspaceArchiveFactory,
              projectIconStore,
            );
            if (!warmStandby) {
              await wsServer.startLocalListeners();
              await wsServer.initializeReceiptStores();
            }
            pluginRuntime.bindPaseoSessionHost(wsServer);
            const startPlugins = async () => {
              const [result] = await Promise.allSettled([
                pluginRuntime.start(),
                terminalWorkerReady,
              ]);
              if (result.status === "rejected") throw result.reason;
            };
            if (!warmStandby) await startPlugins();
            // Scheduled runs recover after takeover so kept agents are preserved, then start.
            const startSchedules = async () => {
              await scheduleService.recover();
              await scheduleService.start();
              providerSnapshotManager.settlePluginProviders();
            };
            connectAgentMessageLifecycle(wsServer.agentMessages, wsServer.agentQueue, (agentId) =>
              wsServer?.evictAgentNotificationState(agentId),
            );
            // Queues are restored before anything can prompt an agent or observe it as finished.
            if (!warmStandby) {
              await wsServer.agentMessages.start({
                waitForResume: (agentId) =>
                  restartRecovery.waitForResume(agentId, new AbortController().signal),
              });
            }

            const startLiveServices = async () => {
              if (warmStandby) {
                // Reload caches strictly after the old daemon's final flush, then rebuild
                // restart-recovery pending sets and run deferred storage/workspace init.
                await initializeLiveStorageAndRecovery({ reloadCaches: true });
                void orchestrationSkills.autoUpdate().catch((error) => {
                  logger.error(
                    { err: error },
                    "Failed to maintain orchestration skills on warm activation",
                  );
                });
                await wsServer!.initializeReceiptStores();
                await wsServer!.agentMessages.start({
                  waitForResume: (agentId) =>
                    restartRecovery.waitForResume(agentId, new AbortController().signal),
                });
                await startPlugins();
                await bindOwnerListener();
                await wsServer?.startLocalListeners();
              }
              const pendingPluginStarts = pluginRuntime.pendingStarts;
              if (pendingPluginStarts) {
                scheduledStartup = (async () => {
                  await pendingPluginStarts;
                  if (stopping || warmQuiescePromise) return;
                  restartRecovery.resumePending();
                  await startSchedules();
                })();
                void scheduledStartup.catch((error) => {
                  logger.error({ err: error }, "Failed to start schedules after plugins");
                });
              } else {
                restartRecovery.resumePending();
                await startSchedules();
              }
              // Restore PR watches before subscriptions evaluate whether targets have settled.
              await changeRequestWatches.start();
              await agentSubscriptions.start();
              await mcpServer.start().catch((error) => {
                logger.error({ err: error }, "MCP Server failed to start");
              });
              await listeners.apply(config.listen);
              wsServer?.beginAcceptingConnections();
              relayRuntime.start();
              await hubRelationships.start();

              if (config.lanPairingEnabled) {
                lanServices = await startLanPairing({
                  env: process.env,
                  paseoHome: config.paseoHome,
                  serverId,
                  daemonKeyPair: daemonKeyPair.keyPair,
                  daemonPublicKeyB64: daemonKeyPair.publicKeyB64,
                  getLabel: () => getHostName(),
                  getMachineKind: () => getCachedHostMachineKind(),
                  version: daemonVersion,
                  accessService,
                  connectedHosts: wsServer!.getConnectedHosts(),
                  relayControl,
                  appBaseUrl,
                  attachLanSocket: async (ws, metadata) => {
                    await wsServer?.attachExternalSocket(ws, metadata);
                  },
                  logger,
                });
                if (lanServices) wsServer?.setLanRuntime(lanServices);
              }
              if (warmStandby) {
                speechService.start();
                scriptHealthMonitor.start();
                daemonConfigStore.startWatching();
              }
            };

            activateLiveFn = startLiveServices;
            resolveWsServerReady();
            if (!warmStandby) {
              coldLiveStartup = startLiveServices();
              await coldLiveStartup;
            } else {
              logger.info(
                { elapsed: elapsed() },
                "Warm-standby daemon initialized; awaiting handover activation",
              );
              if (warmReadyEndpoint && handoverToken) {
                void waitForWarmStatus(600_000)
                  .then((status) =>
                    notifyWarmReadyEndpoint(warmReadyEndpoint, handoverToken, status),
                  )
                  .catch((err) => {
                    logger.debug({ err }, "Warm-standby readiness notification failed");
                  });
              }
            }
          };

          logAndResolve().then(resolve, reject);
        };
        if (sharedEndpoint) {
          onListening();
          return;
        }
        httpServer.once("error", onError);
        httpServer.once("listening", onListening);

        if (listenTarget.type === "tcp") {
          httpServer.listen(listenTarget.port, listenTarget.host);
        } else {
          httpServer.listen(listenTarget.path);
        }
      });

      // Start speech service after listening so synchronous Sherpa native
      // model loading doesn't block the server from accepting connections.
      if (!warmStandby) {
        speechService.start();
        scriptHealthMonitor.start();
        daemonConfigStore.startWatching();
      }
    } catch (error) {
      stopping = true;
      resolveWsServerReady();
      // First, as in stop(): the resumes not yet started stay owed to the next start.
      restartRecovery.close();
      await disposeWorkspaceReconciliation();
      await scheduleService.stop().catch(() => undefined);
      await stopLanServices();
      agentMcpTokens.clear();
      await ownerListener?.close().catch(() => undefined);
      ownerListener = null;
      unsubscribeAuthenticationProviders();
      unsubscribeInstanceSecrets();
      unsubscribePluginProviders();
      unsubscribeServiceTunnelStatus();
      await mcpServer.stop().catch(() => undefined);
      await tunnelManager.closeAll().catch(() => undefined);
      unsubscribeObservedUsage();
      unsubscribeRunningAgentInvalidation();
      runningAgentCwdById.clear();
      await pluginRuntime.stopAllPlugins().catch(() => undefined);
      await terminalManager.detach().catch(() => undefined);
      await agentProviderRuntime.shutdown().catch(() => undefined);
      await listeners.stop();
      await loopbackAgentEndpoint?.stop().catch(() => undefined);
      if (mainStarted) {
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
      await wsServer?.agentMessages.close().catch(() => undefined);
      wsServer?.closeReceiptStores();
      projectConfigStore.dispose();
      workspaceFileObserver.dispose();
      try {
        await timeline.close();
        database.close();
      } finally {
        await releaseProcessLauncher().catch(() => undefined);
      }
      throw error;
    }
  };

  const quiesceForHandover = async (options?: {
    handoverEpoch?: number;
    candidateId?: string;
    predecessorCasVersion?: number;
  }): Promise<{
    quiesced: boolean;
    pid: number;
    handoverEpoch?: number;
    candidateId?: string;
    predecessorCasVersion?: number;
  }> => {
    const requestedEpoch = options?.handoverEpoch;
    const requestedCandidate = options?.candidateId;
    const requestedPredCas = options?.predecessorCasVersion;
    if (
      requestedEpoch !== undefined &&
      (!Number.isSafeInteger(requestedEpoch) || requestedEpoch <= 0)
    ) {
      throw new Error("Invalid handoverEpoch: expected a positive integer");
    }
    if (
      requestedPredCas !== undefined &&
      (!Number.isSafeInteger(requestedPredCas) || requestedPredCas < 0)
    ) {
      throw new Error("Invalid predecessorCasVersion: expected a non-negative integer");
    }
    if (warmQuiesced) {
      if (requestedEpoch !== undefined) {
        quiescedHandoverEpoch = requestedEpoch;
      }
      if (requestedCandidate !== undefined) {
        quiescedCandidateId = requestedCandidate;
      }
      if (requestedPredCas !== undefined) {
        quiescedPredecessorCas = requestedPredCas;
      }
      return {
        quiesced: true,
        pid: process.pid,
        ...(quiescedHandoverEpoch !== null ? { handoverEpoch: quiescedHandoverEpoch } : {}),
        ...(quiescedCandidateId !== null ? { candidateId: quiescedCandidateId } : {}),
        ...(quiescedPredecessorCas !== null
          ? { predecessorCasVersion: quiescedPredecessorCas }
          : {}),
      };
    }
    if (!warmActivated || !activateLiveFn) {
      throw new Error("Daemon has not started its live services");
    }
    warmQuiescePromise ??= (async () => {
      await coldLiveStartup;
      restartRecovery.close();
      scriptHealthMonitor.stop();
      const barriers = [
        ["configuration watcher", () => daemonConfigStore.stopWatching()],
        ["workspace reconciliation", stopWorkspaceReconciliation],
        [
          "client sessions",
          () =>
            wsServer?.broadcastHandoverAndPrepareShutdown({
              retryAfterMs: 0,
              reason: "warm_handover",
            }),
        ],
        ["MCP", () => mcpServer.stop()],
        ["hub relationships", () => hubRelationships.stop()],
        ["change request watches", () => changeRequestWatches.close()],
        ["agent subscriptions", () => agentSubscriptions.close()],
        ["relay", () => relayRuntime.stop()],
        ["extra listeners", () => listeners.stop()],
        ["internal agent listener", () => loopbackAgentEndpoint?.stop()],
        ["LAN discovery", () => lanServices?.discovery.stop()],
        ["LAN pairing", () => lanServices?.pairing.stop()],
        [
          "schedules",
          async () => {
            await scheduledStartup;
            await scheduleService.stop({ drain: true });
          },
        ],
      ] as const;
      const outcomes = await Promise.allSettled(barriers.map(async ([, stop]) => stop()));
      const failures = outcomes.flatMap((outcome, index) =>
        outcome.status === "rejected" ? [`${barriers[index]![0]}: ${String(outcome.reason)}`] : [],
      );
      if (failures.length > 0) throw new Error(failures.join("; "));
      lanServices = null;
      await wsServer?.agentMessages.close();
      agentManager.prepareForShutdown();
      await restartRecovery.captureRunningAgents();
      if (process.platform !== "win32") {
        const preservedAgentIds = agentProcesses.handoverEligibleAgentIds();
        if (preservedAgentIds.size > 0) {
          await agentManager.detachAgentsForHandover(preservedAgentIds);
          await agentStorage.flush();
          await agentProcesses.detachForHandover(preservedAgentIds);
        }
      }
      await closeAllAgents(logger, agentManager, { strict: true });
      await agentManager.flushForShutdown();
      await pluginRuntime.drainEvents();
      await pluginRuntime.stopAllPlugins();
      await agentStorage.flush();
      database.flush();
      await terminalManager.detach();
      await ownerListener?.close();
      ownerListener = null;
      if (requestedEpoch !== undefined) {
        quiescedHandoverEpoch = requestedEpoch;
      }
      if (requestedCandidate !== undefined) {
        quiescedCandidateId = requestedCandidate;
      }
      if (requestedPredCas !== undefined) {
        quiescedPredecessorCas = requestedPredCas;
      }
      config.onWarmQuiesced?.();
      warmQuiesced = true;
      return {
        quiesced: true,
        pid: process.pid,
        ...(quiescedHandoverEpoch !== null ? { handoverEpoch: quiescedHandoverEpoch } : {}),
        ...(quiescedCandidateId !== null ? { candidateId: quiescedCandidateId } : {}),
        ...(quiescedPredecessorCas !== null
          ? { predecessorCasVersion: quiescedPredecessorCas }
          : {}),
      };
    })();
    return await warmQuiescePromise;
  };

  const resolveKeptOnStop = (options?: { keepTerminals?: boolean; keepAgents?: boolean }) => {
    const ownedElsewhere = warmQuiesced || !warmActivated;
    return {
      keepTerminals: options?.keepTerminals === true || ownedElsewhere,
      keepAgents: (options?.keepAgents === true || ownedElsewhere) && process.platform !== "win32",
    };
  };

  /** Returns the failure instead of throwing it, so the rest of the shutdown finishes first. */
  const stopTerminals = async (keepTerminals: boolean): Promise<unknown> => {
    try {
      if (keepTerminals) {
        await terminalManager.detach();
        logger.info("Terminals left running for the next daemon");
      } else {
        await terminalManager.closeTerminals();
      }
      return null;
    } catch (error) {
      // The supervisor and `daemon stop` retry the cleanup from the record the reaper kept.
      logger.error({ err: error }, "Terminal shutdown failed");
      return error;
    }
  };

  /** Detaches the agents the next daemon takes over. Undefined when there are none. */
  const leaveAgentsRunning = async (): Promise<Set<number> | undefined> => {
    const preservedAgentIds = agentProcesses.handoverEligibleAgentIds();
    if (preservedAgentIds.size === 0) return undefined;
    const preservedServerPids = agentProcesses.preservedServerPids(preservedAgentIds);
    await agentManager.detachAgentsForHandover(preservedAgentIds);
    await agentStorage.flush().catch(() => undefined);
    await agentProcesses.detachForHandover(preservedAgentIds);
    logger.info(
      {
        preservedAgents: preservedAgentIds.size,
        preservedServers: preservedServerPids.size,
      },
      "Active agents left running for the next daemon",
    );
    return preservedServerPids;
  };

  const stop = async (options?: { keepTerminals?: boolean; keepAgents?: boolean }) => {
    stopping = true;
    try {
      await daemonConfigStore.stopWatching();
      // First, so nothing below starts another resume or releases messages waiting for one.
      restartRecovery.close();
      const { keepTerminals, keepAgents } = resolveKeptOnStop(options);
      agentMcpTokens.clear();
      // Stop tracking plugin provider registrations before anything tears plugins
      // down, so plugin shutdown cannot withdraw a provider from under an agent
      // that is still open. Plugins themselves are stopped once every session
      // they serve has been closed, further down.
      unsubscribeAuthenticationProviders();
      unsubscribeInstanceSecrets();
      unsubscribePluginProviders();
      unsubscribeObservedUsage();
      unsubscribeRunningAgentInvalidation();
      runningAgentCwdById.clear();
      unsubscribeServiceTunnelStatus();
      // Stop outside apps before agents close, so no tool call starts work mid-shutdown.
      await mcpServer
        .stop()
        .catch((error) => logger.warn({ err: error }, "Failed to stop MCP Server"));
      await hubRelationships.stop();
      // Starts no more Git work from here on; the pass under way is awaited below.
      void disposeWorkspaceReconciliation();
      scriptHealthMonitor.stop();
      unsubscribeIdleRuntimeCleanup();
      await idleRuntimeCleanup.close();
      // Freeze both ingress and registration before taking the agent closure snapshot.
      wsServer?.prepareForShutdown();
      await changeRequestWatches.close();
      await agentSubscriptions.close();
      // Queued messages stay saved. Only a dispatch already in flight is given time to commit.
      await withTimeout({
        promise: wsServer?.agentMessages.close() ?? Promise.resolve(),
        timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
        label: "finish agent message dispatches",
      }).catch((error) =>
        logger.warn({ err: error }, "Agent message dispatches did not finish before shutdown"),
      );
      agentManager.prepareForShutdown();
      if (warmActivated && !warmQuiesced) {
        await restartRecovery.captureRunningAgents();
      }
      const preservedServerPids =
        warmActivated && keepAgents ? await leaveAgentsRunning() : undefined;
      await closeAllAgents(logger, agentManager);
      await withTimeout({
        promise: pluginRuntime.drainEvents(),
        timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
        label: "drain plugin lifecycle events",
      }).catch((error) => logger.warn({ err: error }, "Plugin lifecycle events did not finish"));
      let shutdownFlushTimedOut = false;
      await withTimeout({
        promise: agentManager.flushForShutdown(),
        timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
        label: "flush agent shutdown tasks",
      }).catch((error) => {
        shutdownFlushTimedOut = true;
        logger.warn({ err: error }, "Agent shutdown tasks did not finish before provider shutdown");
      });
      if (warmActivated) {
        await agentStorage.flush().catch(() => undefined);
      }
      await agentProviderRuntime.shutdown(
        preservedServerPids && preservedServerPids.size > 0
          ? { keepServerPids: preservedServerPids }
          : undefined,
      );
      if (shutdownFlushTimedOut) {
        await withTimeout({
          promise: agentManager.flushForShutdown(),
          timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
          label: "flush agent shutdown tasks after provider shutdown",
        }).catch((error) =>
          logger.warn(
            { err: error },
            "Agent shutdown tasks did not finish after provider shutdown",
          ),
        );
        if (warmActivated) {
          await agentStorage.flush().catch(() => undefined);
        }
      }
      await withTimeout({
        promise: tunnelManager.closeAll(),
        timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
        label: "close active tunnels",
      }).catch((error) => logger.warn({ err: error }, "Failed to close active tunnels"));
      await pluginRuntime.stopAllPlugins();
      const terminalShutdownError = await stopTerminals(keepTerminals);
      await speechService.stop();
      await agentIsolation.shutdown().catch(() => undefined);
      await scheduleService.stop().catch(() => undefined);
      await stopLanServices();
      await relayRuntime.stop().catch(() => undefined);
      await listeners.stop();
      if (wsServer) {
        await wsServer.close();
      }
      forgeResolver.dispose();
      await loopbackAgentEndpoint?.stop();
      // Force-drop remaining sockets so httpServer.close() resolves promptly.
      // We've already closed wsServer (which sent ws-layer close frames) and
      // stopped every other service, so anything still attached is a TCP
      // socket whose higher-level shutdown hasn't fully released it (e.g.
      // upgraded WS sockets in the closing handshake, or HTTP keep-alive
      // sockets in CLOSE_WAIT). closeIdleConnections() does not catch
      // upgraded sockets, so we use closeAllConnections() here.
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
      await ownerListener?.close();
      ownerListener = null;
      if (terminalShutdownError) {
        throw terminalShutdownError;
      }
    } finally {
      await ownerListener?.close().catch(() => undefined);
      ownerListener = null;
      projectConfigStore.dispose();
      workspaceFileObserver.dispose();
      wsServer?.closeReceiptStores();
      await disposeWorkspaceReconciliation();
      // A failed shutdown step must not leave paseo.db open or leak the launcher lease.
      try {
        await timeline.close();
        database.close();
      } finally {
        await releaseProcessLauncher().catch(() => undefined);
      }
    }
  };

  return {
    config,
    agentManager,
    agentStorage,
    workspaceRegistry,
    terminalManager,
    tunnelManager,
    scriptRuntimeStore,
    browserToolsBroker,
    start,
    stop,
    getListenTarget: () => boundListenTarget,
    getOwnerEndpoint: () => ownerListener?.endpoint,
    getServerId: () => serverId,
    isStandby: () => !warmActivated,
    getWarmStatus,
    activate,
    quiesceForHandover,
  };
}

/**
 * Closing an agent asks its provider to close the session and waits for the
 * answer. A provider that never answers must not hold the daemon open, so a
 * close that outlives this deadline is abandoned; `agentProviderRuntime`
 * shutdown runs next and rejects the request that was still pending.
 */
const AGENT_CLOSE_TIMEOUT_MS = 5_000;

async function closeAllAgents(
  logger: Logger,
  agentManager: AgentManager,
  options?: { strict?: boolean },
): Promise<void> {
  const agents = agentManager.listAgents({ includeInternal: true });
  await Promise.all(
    agents.map(async (agent) => {
      try {
        await withTimeout({
          promise: agentManager.closeAgent(agent.id),
          timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
          label: `close agent ${agent.id}`,
        });
      } catch (err) {
        if (options?.strict) throw err;
        logger.error({ err, agentId: agent.id }, "Failed to close agent");
      }
    }),
  );
}

export function connectIdleRuntimeCleanupConfig(
  store: DaemonConfigStore,
  cleanup: Pick<ReturnType<typeof createIdleRuntimeCleanup>, "setEnabled">,
): () => void {
  cleanup.setEnabled(store.get().idleRuntimeCleanup !== false);
  return store.onFieldChange("idleRuntimeCleanup", (value) => cleanup.setEnabled(value !== false));
}
