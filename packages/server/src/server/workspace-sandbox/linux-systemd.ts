import { execFile } from "node:child_process";
import { access, constants as fsConstants } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { LaunchWrap } from "../../utils/launch-wrap.js";
import { daemonHomeTag, workspaceSandboxTag, type WorkspaceSandboxLimits } from "./config.js";

const execFileAsync = promisify(execFile);

const SAFE_SLICE_RE = /^paseo-[a-f0-9]{8}-ws_[a-zA-Z0-9_]+\.slice$/;

export async function findExecutableOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const pathEnv = env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Keep searching.
    }
  }
  return null;
}

export interface SystemdProbeResult {
  systemdRunPath: string;
  systemctlPath: string;
  useUserBus: boolean;
  version: number;
}

export async function probeLinuxSystemd(): Promise<SystemdProbeResult | null> {
  if (process.platform !== "linux") return null;
  try {
    await access("/run/systemd/system");
    const [systemdRunPath, systemctlPath] = await Promise.all([
      findExecutableOnPath("systemd-run"),
      findExecutableOnPath("systemctl"),
    ]);
    if (!systemdRunPath || !systemctlPath) return null;
    const { stdout } = await execFileAsync(systemdRunPath, ["--version"], { timeout: 5_000 });
    const version = Number(/^systemd (\d+)/.exec(stdout)?.[1] ?? 0);
    const useUserBus = process.getuid?.() !== 0;
    const userFlags = useUserBus ? ["--user"] : [];
    await execFileAsync(
      systemdRunPath,
      [...userFlags, "--scope", "--quiet", "--collect", "--", "/bin/true"],
      { timeout: 5_000 },
    );
    return { systemdRunPath, systemctlPath, useUserBus, version };
  } catch {
    return null;
  }
}

export function isSafeWorkspaceSliceName(sliceName: string): boolean {
  return SAFE_SLICE_RE.test(sliceName);
}

export class LinuxSystemdBackend {
  readonly kind = "systemd" as const;
  private readonly homeTag: string;

  constructor(
    paseoHome: string,
    private readonly probe: SystemdProbeResult,
  ) {
    this.homeTag = daemonHomeTag(paseoHome);
  }

  sliceName(workspaceId: string): string {
    return `paseo-${this.homeTag}-${workspaceSandboxTag(workspaceId)}.slice`;
  }

  async ensureWorkspace(
    workspaceId: string,
    limits: WorkspaceSandboxLimits,
  ): Promise<{ slice: string; wrap: LaunchWrap }> {
    const slice = this.sliceName(workspaceId);
    await this.applyLimitsToSlice(slice, limits);
    const userFlags = this.probe.useUserBus ? ["--user"] : [];
    const oomArgs = this.probe.version >= 253 ? ["-p", "OOMPolicy=continue"] : [];
    const wrap: LaunchWrap = [
      this.probe.systemdRunPath,
      ...userFlags,
      "--scope",
      "--quiet",
      "--collect",
      `--slice=${slice}`,
      ...oomArgs,
      "--",
    ];
    return { slice, wrap };
  }

  async applyLimitsToSlice(slice: string, limits: WorkspaceSandboxLimits): Promise<void> {
    if (!isSafeWorkspaceSliceName(slice)) return;
    const userFlags = this.probe.useUserBus ? ["--user"] : [];
    const properties: string[] = [
      `MemoryMax=${limits.memoryBytes !== undefined ? String(limits.memoryBytes) : "infinity"}`,
      `MemorySwapMax=${limits.swapBytes !== undefined ? String(limits.swapBytes) : "infinity"}`,
      `CPUQuota=${limits.cpuCores !== undefined ? `${Math.max(1, Math.round(limits.cpuCores * 100))}%` : ""}`,
      `TasksMax=${limits.tasks !== undefined ? String(limits.tasks) : "infinity"}`,
    ];
    await execFileAsync(
      this.probe.systemctlPath,
      [...userFlags, "set-property", "--runtime", slice, ...properties],
      { timeout: 5_000 },
    );
  }

  async teardownSlice(slice: string): Promise<void> {
    if (!isSafeWorkspaceSliceName(slice)) return;
    const userFlags = this.probe.useUserBus ? ["--user"] : [];
    try {
      await execFileAsync(this.probe.systemctlPath, [...userFlags, "stop", slice], {
        timeout: 10_000,
      });
    } catch {
      // Slice already stopped or gone.
    }
  }
}
