import { cpus } from "node:os";
import type { LaunchWrap } from "../../utils/launch-wrap.js";
import {
  resolveWorkspaceSandboxConfig,
  type ActiveWorkspaceSandboxBackend,
  type ResolvedWorkspaceSandboxConfig,
  type WorkspaceSandboxMode,
  type WorkspaceSandboxPersistedConfig,
} from "./config.js";
import { shadowWrap, workspaceShadows } from "./directory-shadows.js";
import { WorkspaceSandboxLedger } from "./ledger.js";
import {
  discoverLinuxCgroupWorkspaceRoot,
  LinuxCgroupBackend,
  type LinuxWorkspaceCgroupStats,
} from "./linux-cgroup.js";
import { LinuxSystemdBackend, probeLinuxSystemd } from "./linux-systemd.js";
import { PosixProcessGroupBackend } from "./posix-process-group.js";
import { probeWindowsJobSupport, WindowsJobBackend } from "./windows-job.js";

export {
  WorkspaceSandboxModeSchema,
  WorkspaceSandboxPersistedConfigSchema,
  resolveWorkspaceSandboxConfig,
  workspaceSandboxTag,
  daemonHomeTag,
  parseMemoryBytes,
  parseSwapBytes,
  parseCpuCores,
  isValidWorkspaceMemory,
  isValidWorkspaceSwap,
  isValidWorkspaceCpu,
  isValidWorkspaceTasks,
  WORKSPACE_SANDBOX_MODES,
  MIN_WORKSPACE_MEMORY_BYTES,
  MIN_WORKSPACE_CPU_CORES,
  MIN_WORKSPACE_TASKS,
  type WorkspaceSandboxMode,
  type WorkspaceSandboxPersistedConfig,
  type WorkspaceSandboxLimits,
  type ResolvedWorkspaceSandboxConfig,
  type ActiveWorkspaceSandboxBackend,
} from "./config.js";
export {
  WORKSPACE_CGROUP_ROOT_ENV,
  DAEMON_CGROUP_ROOT_ENV,
  CGROUP_FS_ROOT,
  isSafeWorkspaceCgroupPath,
  discoverLinuxCgroupWorkspaceRoot,
  type LinuxWorkspaceCgroupStats,
} from "./linux-cgroup.js";
export { WORKSPACE_SANDBOX_ID_ENV, WORKSPACE_SANDBOX_HOME_ENV } from "./posix-process-group.js";
export { WINDOWS_JOB_NAME_ENV } from "./windows-job.js";

interface LoggerLike {
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  debug?(...args: unknown[]): void;
}

type SandboxBackend =
  | LinuxCgroupBackend
  | LinuxSystemdBackend
  | WindowsJobBackend
  | PosixProcessGroupBackend;

/**
 * Composes an outer containment wrap with an optional inner plugin wrap so containment runs
 * first and execs the plugin wrapper, preserving plugin hooks without conflict.
 */
export function composeLaunchWraps(
  outer: LaunchWrap | undefined,
  inner: LaunchWrap | undefined,
): LaunchWrap | undefined {
  if (!outer) return inner;
  if (!inner) return outer;
  return [outer[0], ...outer.slice(1), inner[0], ...inner.slice(1)];
}

export interface PrepareWorkspaceLaunchInput {
  wrap?: LaunchWrap;
  env?: Record<string, string>;
  /** True for teardown commands that intentionally run during archive after initial orphan kill. */
  allowWhileArchiving?: boolean;
}

export interface PreparedWorkspaceLaunch {
  wrap?: LaunchWrap;
  env: Record<string, string>;
  backend: ActiveWorkspaceSandboxBackend | "none";
}

export interface WorkspaceSandboxStatus {
  requestedMode: WorkspaceSandboxMode;
  activeBackend: ActiveWorkspaceSandboxBackend | "none";
  enforcesResourceLimits: boolean;
  cgroupRoot: string | null;
  activeWorkspaces: string[];
}

export interface WorkspaceSandboxManagerOptions {
  paseoHome: string;
  config: ResolvedWorkspaceSandboxConfig;
  env?: NodeJS.ProcessEnv;
  logger?: LoggerLike;
  platform?: NodeJS.Platform;
}

export class WorkspaceSandboxUnavailableError extends Error {
  constructor(
    public readonly requestedMode: WorkspaceSandboxMode,
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceSandboxUnavailableError";
  }
}

export class WorkspaceSandboxManager {
  private readonly paseoHome: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly logger: LoggerLike | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly shadows: ReturnType<typeof workspaceShadows>;
  private readonly ledger: WorkspaceSandboxLedger;
  private config: ResolvedWorkspaceSandboxConfig;
  private backend: SandboxBackend | null = null;
  private readonly workspaceLocks = new Map<string, Promise<void>>();
  private readonly archivingWorkspaces = new Set<string>();
  private warnedNoResourceLimits = false;

  // Lazy teardown helpers so a daemon can tear down pre-restart resources even if mode changed.
  private fallbackCgroupCleaner: LinuxCgroupBackend | null = null;
  private fallbackSystemdCleaner: LinuxSystemdBackend | null = null;
  private fallbackWindowsCleaner: WindowsJobBackend | null = null;
  private readonly posixCleaner: PosixProcessGroupBackend;

  constructor(options: WorkspaceSandboxManagerOptions) {
    this.paseoHome = options.paseoHome;
    this.env = options.env ?? process.env;
    this.logger = options.logger;
    this.platform = options.platform ?? process.platform;
    this.shadows = workspaceShadows(this.env, this.platform);
    this.config = options.config;
    this.ledger = new WorkspaceSandboxLedger(options.paseoHome);
    this.posixCleaner = new PosixProcessGroupBackend(options.paseoHome);
  }

  get enabled(): boolean {
    return this.backend !== null || this.shadows.size > 0;
  }

  hasShadows(workspaceId: string): boolean {
    return this.shadows.has(workspaceId);
  }

  get activeBackend(): ActiveWorkspaceSandboxBackend | "none" {
    return this.backend?.kind ?? "none";
  }

  get currentConfig(): ResolvedWorkspaceSandboxConfig {
    return this.config;
  }

  async initialize(): Promise<void> {
    this.backend = await this.resolveBackend(this.config.mode);
    this.warnIfLimitsUnsupported();
    await this.ledger.load();
  }

  getStatus(): WorkspaceSandboxStatus {
    return {
      requestedMode: this.config.mode,
      activeBackend: this.activeBackend,
      enforcesResourceLimits: this.backend !== null && this.backend.kind !== "process-group",
      cgroupRoot: this.backend instanceof LinuxCgroupBackend ? this.backend.root : null,
      activeWorkspaces: this.ledger.listWorkspaceIds(),
    };
  }

  getWireConfig(): {
    mode: WorkspaceSandboxMode;
    activeBackend: ActiveWorkspaceSandboxBackend | "none";
    enforcesResourceLimits: boolean;
    memory: string | null;
    swap: string | null;
    cpu: string | null;
    tasks: number | null;
  } {
    return {
      mode: this.config.mode,
      activeBackend: this.activeBackend,
      enforcesResourceLimits: this.backend !== null && this.backend.kind !== "process-group",
      memory: this.config.raw.memory ?? null,
      swap: this.config.raw.swap ?? null,
      cpu: this.config.raw.cpu ?? null,
      tasks: this.config.raw.tasks ?? null,
    };
  }

  /**
   * Prepares launch wrapping and environment markers for a process owned by `workspaceId`.
   * Serialized per workspace to avoid races with concurrent spawns or workspace archive.
   */
  async prepareLaunch(
    workspaceId: string | null | undefined,
    input: PrepareWorkspaceLaunchInput = {},
  ): Promise<PreparedWorkspaceLaunch> {
    const baseEnv = input.env ? { ...input.env } : {};
    if (!workspaceId || (!this.backend && !this.hasShadows(workspaceId))) {
      return { wrap: input.wrap, env: baseEnv, backend: "none" };
    }

    return this.withWorkspaceLock(workspaceId, async () => {
      if (this.archivingWorkspaces.has(workspaceId) && !input.allowWhileArchiving) {
        throw new Error(`Workspace ${workspaceId} is being archived`);
      }
      const rules = this.shadows.get(workspaceId);
      const wrap = rules
        ? composeLaunchWraps(await shadowWrap(rules, this.env), input.wrap)
        : input.wrap;
      const backend = this.backend;
      if (!backend) {
        return { wrap, env: baseEnv, backend: "none" };
      }

      if (backend instanceof LinuxCgroupBackend) {
        const prepared = await backend.ensureWorkspace(workspaceId, this.config.limits);
        await this.ledger.record(workspaceId, "cgroupPaths", prepared.path);
        return {
          wrap: composeLaunchWraps(prepared.wrap, wrap),
          env: baseEnv,
          backend: backend.kind,
        };
      }

      if (backend instanceof LinuxSystemdBackend) {
        const prepared = await backend.ensureWorkspace(workspaceId, this.config.limits);
        await this.ledger.record(workspaceId, "systemdSlices", prepared.slice);
        return {
          wrap: composeLaunchWraps(prepared.wrap, wrap),
          env: baseEnv,
          backend: backend.kind,
        };
      }

      if (backend instanceof WindowsJobBackend) {
        const prepared = await backend.ensureWorkspace(
          workspaceId,
          this.config.limits,
          cpus().length,
        );
        await this.ledger.record(workspaceId, "windowsJobNames", prepared.jobName);
        return {
          wrap: composeLaunchWraps(prepared.wrap, wrap),
          env: { ...baseEnv, ...prepared.env },
          backend: backend.kind,
        };
      }

      const prepared = await backend.ensureWorkspace(workspaceId);
      await this.ledger.record(workspaceId, "pidFiles", prepared.pidFile);
      return {
        wrap: composeLaunchWraps(prepared.wrap, wrap),
        env: { ...baseEnv, ...prepared.env },
        backend: backend.kind,
      };
    });
  }

  /**
   * Tears down all containment resources (current and pre-restart ledger entries) for `workspaceId`,
   * terminating any remaining orphans including double-forked / `setsid()` descendants.
   */
  async teardownWorkspace(workspaceId: string): Promise<void> {
    this.archivingWorkspaces.add(workspaceId);
    try {
      await this.withWorkspaceLock(workspaceId, async () => {
        await this.ledger.load();
        const entry = this.ledger.get(workspaceId);
        const cgroupPaths = new Set(entry?.cgroupPaths ?? []);
        const systemdSlices = new Set(entry?.systemdSlices ?? []);
        const windowsJobNames = new Set(entry?.windowsJobNames ?? []);
        const pidFiles = new Set(entry?.pidFiles ?? []);

        if (this.backend instanceof LinuxCgroupBackend) {
          cgroupPaths.add(this.backend.workspaceDir(workspaceId));
        } else if (this.backend instanceof LinuxSystemdBackend) {
          systemdSlices.add(this.backend.sliceName(workspaceId));
        } else if (this.backend instanceof WindowsJobBackend) {
          windowsJobNames.add(this.backend.jobName(workspaceId));
        } else if (this.backend instanceof PosixProcessGroupBackend) {
          pidFiles.add(this.backend.pidFilePath(workspaceId));
        }

        await this.teardownGroups(cgroupPaths, systemdSlices, windowsJobNames);

        if (pidFiles.size > 0 || this.backend instanceof PosixProcessGroupBackend) {
          if (this.platform !== "win32") {
            await this.posixCleaner.teardownWorkspace(workspaceId, [...pidFiles]);
          }
        }

        await this.ledger.remove(workspaceId);
      });
    } finally {
      this.archivingWorkspaces.delete(workspaceId);
    }
  }

  /**
   * Reloads persisted `daemon.workspaceSandbox` config live. Updates limits on active workspace
   * cgroups/slices/jobs and switches backend if the mode changed.
   */
  async reloadFromPersisted(
    persisted: WorkspaceSandboxPersistedConfig | undefined,
  ): Promise<{ changed: boolean }> {
    const { config: next } = resolveWorkspaceSandboxConfig({
      persisted,
      env: this.env,
    });
    const changed = JSON.stringify(this.config.raw) !== JSON.stringify(next.raw);
    if (!changed) return { changed: false };

    const nextBackend = await this.resolveBackend(next.mode);
    this.config = next;
    this.backend = nextBackend;
    this.warnedNoResourceLimits = false;
    this.warnIfLimitsUnsupported();

    // Update limits on already-active workspaces live.
    await this.ledger.load();
    for (const workspaceId of this.ledger.listWorkspaceIds()) {
      const entry = this.ledger.get(workspaceId);
      if (!entry) continue;
      if (nextBackend instanceof LinuxCgroupBackend) {
        for (const wsDir of entry.cgroupPaths) {
          await nextBackend.applyLimitsToDir(wsDir, next.limits).catch(() => {});
        }
      } else if (nextBackend instanceof LinuxSystemdBackend) {
        for (const slice of entry.systemdSlices) {
          await nextBackend.applyLimitsToSlice(slice, next.limits).catch(() => {});
        }
      } else if (nextBackend instanceof WindowsJobBackend) {
        for (const jobName of entry.windowsJobNames) {
          await nextBackend.applyLimitsToJob(jobName, next.limits, cpus().length).catch(() => {});
        }
      }
    }

    this.logger?.info?.(
      { mode: next.mode, activeBackend: this.activeBackend, limits: next.raw },
      "Reloaded workspace sandbox configuration",
    );
    return { changed: true };
  }

  async readWorkspaceStats(workspaceId: string): Promise<LinuxWorkspaceCgroupStats | null> {
    if (!(this.backend instanceof LinuxCgroupBackend)) return null;
    return this.backend.readStats(this.backend.workspaceDir(workspaceId));
  }

  private async resolveBackend(mode: WorkspaceSandboxMode): Promise<SandboxBackend | null> {
    if (mode === "none") return null;

    if (mode === "cgroup") {
      if (this.platform !== "linux") {
        throw new WorkspaceSandboxUnavailableError(
          mode,
          "workspace-sandbox=cgroup requires Linux cgroup v2",
        );
      }
      const root = await discoverLinuxCgroupWorkspaceRoot({
        paseoHome: this.paseoHome,
        env: this.env,
      });
      if (!root) {
        throw new WorkspaceSandboxUnavailableError(
          mode,
          "workspace-sandbox=cgroup requires a delegated cgroup v2 subtree (start the daemon with tp, or enable Delegate=yes)",
        );
      }
      return new LinuxCgroupBackend(root);
    }

    if (mode === "systemd") {
      if (this.platform !== "linux") {
        throw new WorkspaceSandboxUnavailableError(
          mode,
          "workspace-sandbox=systemd requires Linux with systemd",
        );
      }
      const probe = await probeLinuxSystemd();
      if (!probe) {
        throw new WorkspaceSandboxUnavailableError(
          mode,
          "workspace-sandbox=systemd requires a working systemd user or system bus",
        );
      }
      return new LinuxSystemdBackend(this.paseoHome, probe);
    }

    if (mode === "job") {
      if (this.platform !== "win32") {
        throw new WorkspaceSandboxUnavailableError(
          mode,
          "workspace-sandbox=job requires Windows Job Objects",
        );
      }
      const probe = await probeWindowsJobSupport();
      if (!probe) {
        throw new WorkspaceSandboxUnavailableError(
          mode,
          "workspace-sandbox=job could not locate Windows PowerShell for Job Object management",
        );
      }
      return new WindowsJobBackend(this.paseoHome, probe.powershellPath);
    }

    if (mode === "process-group") {
      if (this.platform === "win32") {
        throw new WorkspaceSandboxUnavailableError(
          mode,
          "workspace-sandbox=process-group requires POSIX (Linux or macOS); use job or auto on Windows",
        );
      }
      return new PosixProcessGroupBackend(this.paseoHome);
    }

    return this.resolveAutoBackend();
  }

  private async resolveAutoBackend(): Promise<SandboxBackend | null> {
    if (this.platform === "linux") {
      const root = await discoverLinuxCgroupWorkspaceRoot({
        paseoHome: this.paseoHome,
        env: this.env,
      });
      if (root) return new LinuxCgroupBackend(root);

      const systemdProbe = await probeLinuxSystemd();
      if (systemdProbe) return new LinuxSystemdBackend(this.paseoHome, systemdProbe);

      this.logger?.warn?.(
        "Linux cgroup v2 delegation and systemd user session are unavailable; falling back to best-effort process-group workspace containment",
      );
      return new PosixProcessGroupBackend(this.paseoHome);
    }

    if (this.platform === "win32") {
      const winProbe = await probeWindowsJobSupport();
      if (winProbe) return new WindowsJobBackend(this.paseoHome, winProbe.powershellPath);
      this.logger?.warn?.(
        "Windows Job Object helper is unavailable; running without per-workspace containment",
      );
      return null;
    }

    // macOS (and other POSIX platforms): best-effort process-group & env-tagged containment.
    return new PosixProcessGroupBackend(this.paseoHome);
  }

  private warnIfLimitsUnsupported(): void {
    if (this.warnedNoResourceLimits) return;
    if (!(this.backend instanceof PosixProcessGroupBackend)) return;
    const { limits } = this.config;
    if (
      limits.memoryBytes !== undefined ||
      limits.swapBytes !== undefined ||
      limits.cpuCores !== undefined ||
      limits.tasks !== undefined
    ) {
      this.warnedNoResourceLimits = true;
      this.logger?.warn?.(
        { platform: this.platform, backend: this.backend.kind, limits: this.config.raw },
        "Workspace resource limits (memory/swap/cpu/tasks) cannot be enforced by the process-group backend; providing best-effort process tracking and teardown only",
      );
    }
  }

  private async teardownGroups(
    cgroupPaths: Set<string>,
    systemdSlices: Set<string>,
    windowsJobNames: Set<string>,
  ): Promise<void> {
    if (cgroupPaths.size > 0 && this.platform === "linux") {
      const cleaner =
        this.backend instanceof LinuxCgroupBackend
          ? this.backend
          : (this.fallbackCgroupCleaner ??= new LinuxCgroupBackend("/sys/fs/cgroup"));
      for (const wsDir of cgroupPaths) {
        await cleaner.teardownPath(wsDir);
      }
    }

    if (systemdSlices.size > 0 && this.platform === "linux") {
      const cleaner =
        this.backend instanceof LinuxSystemdBackend
          ? this.backend
          : await this.getFallbackSystemdCleaner();
      if (cleaner) {
        for (const slice of systemdSlices) {
          await cleaner.teardownSlice(slice);
        }
      }
    }

    if (windowsJobNames.size > 0 && this.platform === "win32") {
      const cleaner =
        this.backend instanceof WindowsJobBackend
          ? this.backend
          : await this.getFallbackWindowsCleaner();
      if (cleaner) {
        for (const jobName of windowsJobNames) {
          await cleaner.teardownJob(jobName);
        }
      }
    }
  }

  private async getFallbackSystemdCleaner(): Promise<LinuxSystemdBackend | null> {
    if (!this.fallbackSystemdCleaner) {
      const probe = await probeLinuxSystemd();
      if (probe) this.fallbackSystemdCleaner = new LinuxSystemdBackend(this.paseoHome, probe);
    }
    return this.fallbackSystemdCleaner;
  }

  private async getFallbackWindowsCleaner(): Promise<WindowsJobBackend | null> {
    if (!this.fallbackWindowsCleaner) {
      const probe = await probeWindowsJobSupport();
      if (probe) {
        this.fallbackWindowsCleaner = new WindowsJobBackend(this.paseoHome, probe.powershellPath);
      }
    }
    return this.fallbackWindowsCleaner;
  }

  private async withWorkspaceLock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.workspaceLocks.get(workspaceId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.workspaceLocks.set(workspaceId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.workspaceLocks.get(workspaceId) === tail) {
        this.workspaceLocks.delete(workspaceId);
      }
    }
  }
}
