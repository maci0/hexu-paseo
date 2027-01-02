import { execFile } from "node:child_process";
import { access, chmod, lstat, mkdir, readlink, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { LaunchWrap } from "../../../utils/launch-wrap.js";

const execFileAsync = promisify(execFile);

export const BWRAP_SANDBOX_HOSTNAME = "hexu-sandbox";

const SYSTEM_RO_MOUNTS = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/lib32"] as const;

const SELECTIVE_ETC_MOUNTS = [
  "/etc/resolv.conf",
  "/etc/hosts",
  "/etc/nsswitch.conf",
  "/etc/ssl",
  "/etc/ca-certificates",
  "/etc/pki",
  "/etc/localtime",
  "/etc/timezone",
  "/etc/passwd",
  "/etc/group",
  "/etc/alternatives",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/profile",
  "/etc/bash.bashrc",
  "/etc/gitconfig",
  "/etc/shells",
  "/etc/mime.types",
] as const;

const FORBIDDEN_TOOLCHAIN_ROOTS = new Set([
  "/",
  "/home",
  "/root",
  "/etc",
  "/var",
  "/sys",
  "/proc",
  "/tmp",
  "/dev",
  "/run",
]);

const SENSITIVE_HOME_SUBDIRS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".config",
  ".mozilla",
  ".pki",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
] as const;

export interface LinuxBwrapProbeResult {
  available: boolean;
  binaryPath: string | null;
  diagnostic: string;
  installHint: string | null;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function resolveTrueCommand(): Promise<{ bin: string; args: string[] }> {
  if (await pathExists("/bin/true")) return { bin: "/bin/true", args: [] };
  if (await pathExists("/usr/bin/true")) return { bin: "/usr/bin/true", args: [] };
  return { bin: "/bin/sh", args: ["-c", "true"] };
}

export async function probeLinuxBwrap(options?: {
  platform?: NodeJS.Platform;
  bwrapBinary?: string;
  timeoutMs?: number;
}): Promise<LinuxBwrapProbeResult> {
  const platform = options?.platform ?? process.platform;
  if (platform !== "linux") {
    return {
      available: false,
      binaryPath: null,
      diagnostic: "Bubblewrap (bwrap) is only available on Linux.",
      installHint: null,
    };
  }

  const binary = options?.bwrapBinary ?? "bwrap";
  const timeout = options?.timeoutMs ?? 4_000;

  try {
    await execFileAsync(binary, ["--version"], { timeout });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return {
        available: false,
        binaryPath: null,
        diagnostic: "Bubblewrap (bwrap) is not installed on this Linux host.",
        installHint:
          "Install bubblewrap (Debian/Ubuntu: sudo apt install bubblewrap, Fedora: sudo dnf install bubblewrap, Arch: sudo pacman -S bubblewrap).",
      };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      available: false,
      binaryPath: null,
      diagnostic: `Unable to execute bwrap: ${detail}`,
      installHint: "Verify bwrap is executable and on PATH.",
    };
  }

  const trueCmd = await resolveTrueCommand();
  try {
    await execFileAsync(
      binary,
      [
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--unshare-pid",
        "--unshare-uts",
        "--hostname",
        BWRAP_SANDBOX_HOSTNAME,
        "--die-with-parent",
        "--",
        trueCmd.bin,
        ...trueCmd.args,
      ],
      { timeout },
    );
    return {
      available: true,
      binaryPath: binary,
      diagnostic: "Linux bwrap available (unprivileged PID, UTS, and mount namespaces verified).",
      installHint: null,
    };
  } catch (error) {
    const stderr =
      typeof (error as { stderr?: unknown } | null)?.stderr === "string"
        ? (error as { stderr: string }).stderr.trim()
        : "";
    const detail = stderr || (error instanceof Error ? error.message : String(error));
    return {
      available: false,
      binaryPath: binary,
      diagnostic: `bwrap is installed but cannot create unprivileged namespaces: ${detail}`,
      installHint:
        "Ensure unprivileged user namespaces are permitted (on Ubuntu 24.04+, check AppArmor bwrap profile or kernel.apparmor_restrict_unprivileged_userns).",
    };
  }
}

export interface BwrapLaunchWrapOptions {
  bwrapBinary?: string;
  workspaceDir: string;
  isolatedHome: string;
  emptyMachineIdFile: string;
  extraAllowedPaths?: readonly string[];
  extraReadWritePaths?: readonly string[];
  env?: Readonly<Record<string, string>>;
  clearEnv?: boolean;
  hostHome?: string;
  hostPath?: string;
  execPath?: string;
}

async function safeRealpath(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    return path.resolve(target);
  }
}

function isSubpathOrSame(candidate: string, parent: string): boolean {
  const normCandidate = path.posix.resolve(candidate);
  const normParent = path.posix.resolve(parent);
  return normCandidate === normParent || normCandidate.startsWith(`${normParent}/`);
}

async function isSafeToolchainDir(dir: string, realHome: string | null): Promise<boolean> {
  const norm = path.posix.resolve(dir);
  if (FORBIDDEN_TOOLCHAIN_ROOTS.has(norm)) return false;
  if (SYSTEM_RO_MOUNTS.some((root) => isSubpathOrSame(norm, root))) return false;
  if (realHome) {
    const normHome = path.posix.resolve(realHome);
    if (norm === normHome) return false;
    if (
      SENSITIVE_HOME_SUBDIRS.some((sensitive) =>
        isSubpathOrSame(norm, path.posix.join(normHome, sensitive)),
      )
    ) {
      return false;
    }
  }
  return pathExists(norm);
}

async function collectToolchainRoMounts(options: {
  hostHome?: string;
  hostPath?: string;
  execPath?: string;
  workspaceDir: string;
  isolatedHome: string;
}): Promise<string[]> {
  const realHome = options.hostHome ?? os.homedir();
  const candidates = new Set<string>();

  const execPath = options.execPath ?? process.execPath;
  if (execPath) {
    const binDir = path.dirname(await safeRealpath(execPath));
    candidates.add(binDir);
    if (path.basename(binDir) === "bin") {
      candidates.add(path.dirname(binDir));
    }
  }

  const hostPath = options.hostPath ?? process.env.PATH ?? "";
  for (const segment of hostPath.split(path.delimiter)) {
    const trimmed = segment.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) continue;
    candidates.add(trimmed);
    candidates.add(await safeRealpath(trimmed));
  }

  const mounts: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (isSubpathOrSame(candidate, options.workspaceDir)) continue;
    if (isSubpathOrSame(candidate, options.isolatedHome)) continue;
    if (!(await isSafeToolchainDir(candidate, realHome))) continue;
    const norm = path.posix.resolve(candidate);
    if (seen.has(norm)) continue;
    seen.add(norm);
    mounts.push(norm);
  }
  return mounts;
}

export async function ensureEmptyMachineIdFile(isolationRootDir: string): Promise<string> {
  await mkdir(isolationRootDir, { recursive: true, mode: 0o700 });
  const filePath = path.join(isolationRootDir, "empty-machine-id");
  await writeFile(filePath, "", { mode: 0o444 });
  await chmod(filePath, 0o444).catch(() => {});
  return filePath;
}

export interface BwrapLaunchPlan {
  wrap: LaunchWrap;
  exposedRoMounts: string[];
  exposedRwMounts: string[];
}

async function appendSystemAndEtcMounts(
  args: string[],
  exposedRoMounts: string[],
  emptyMachineIdFile: string,
): Promise<void> {
  for (const sysPath of SYSTEM_RO_MOUNTS) {
    try {
      const stat = await lstat(sysPath);
      if (stat.isSymbolicLink()) {
        args.push("--symlink", await readlink(sysPath), sysPath);
      } else if (stat.isDirectory()) {
        args.push("--ro-bind", sysPath, sysPath);
        exposedRoMounts.push(sysPath);
      }
    } catch {
      // Path does not exist on this host.
    }
  }

  args.push("--tmpfs", "/etc");
  for (const etcPath of SELECTIVE_ETC_MOUNTS) {
    if (await pathExists(etcPath)) {
      args.push("--ro-bind", etcPath, etcPath);
    }
  }

  args.push("--ro-bind", emptyMachineIdFile, "/etc/machine-id");
  args.push("--dir", "/var/lib/dbus");
  args.push("--ro-bind", emptyMachineIdFile, "/var/lib/dbus/machine-id");
  args.push("--tmpfs", "/sys");
  args.push("--tmpfs", "/sys/class/dmi");
  args.push("--tmpfs", "/sys/devices/virtual/dmi");
}

async function appendExtraBinds(
  args: string[],
  paths: readonly string[] | undefined,
  flag: "--ro-bind" | "--bind",
  exposed: string[],
): Promise<void> {
  const seen = new Set<string>(exposed);
  for (const rawPath of paths ?? []) {
    const resolved = await safeRealpath(rawPath);
    if (seen.has(resolved) || !(await pathExists(resolved))) continue;
    seen.add(resolved);
    args.push(flag, resolved, resolved);
    exposed.push(resolved);
  }
}

function appendBwrapEnv(
  args: string[],
  isolatedHome: string,
  options: Pick<BwrapLaunchWrapOptions, "clearEnv" | "env">,
): void {
  if (options.clearEnv && options.env) {
    args.push("--clearenv");
    for (const [key, value] of Object.entries(options.env)) {
      args.push("--setenv", key, value);
    }
    return;
  }
  args.push(
    "--setenv",
    "HOME",
    isolatedHome,
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--setenv",
    "TEMP",
    "/tmp",
    "--setenv",
    "TMP",
    "/tmp",
    "--setenv",
    "XDG_CONFIG_HOME",
    path.posix.join(isolatedHome, ".config"),
    "--setenv",
    "XDG_DATA_HOME",
    path.posix.join(isolatedHome, ".local", "share"),
    "--setenv",
    "XDG_CACHE_HOME",
    path.posix.join(isolatedHome, ".cache"),
    "--setenv",
    "XDG_STATE_HOME",
    path.posix.join(isolatedHome, ".local", "state"),
  );
}

export async function buildBwrapLaunchWrap(
  options: BwrapLaunchWrapOptions,
): Promise<BwrapLaunchPlan> {
  const bwrapBinary = options.bwrapBinary ?? "bwrap";
  const [workspaceDir, isolatedHome, emptyMachineIdFile] = await Promise.all([
    safeRealpath(options.workspaceDir),
    safeRealpath(options.isolatedHome),
    safeRealpath(options.emptyMachineIdFile),
  ]);

  const args: string[] = [
    "--unshare-pid",
    "--unshare-uts",
    "--hostname",
    BWRAP_SANDBOX_HOSTNAME,
    "--die-with-parent",
    "--new-session",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
  ];
  const exposedRoMounts: string[] = [];
  const exposedRwMounts: string[] = [];

  await appendSystemAndEtcMounts(args, exposedRoMounts, emptyMachineIdFile);

  const toolchainMounts = await collectToolchainRoMounts({
    hostHome: options.hostHome,
    hostPath: options.hostPath,
    execPath: options.execPath,
    workspaceDir,
    isolatedHome,
  });
  for (const mountPath of toolchainMounts) {
    args.push("--ro-bind", mountPath, mountPath);
    exposedRoMounts.push(mountPath);
  }
  await appendExtraBinds(args, options.extraAllowedPaths, "--ro-bind", exposedRoMounts);

  args.push("--bind", isolatedHome, isolatedHome);
  exposedRwMounts.push(isolatedHome);
  if (workspaceDir !== isolatedHome) {
    args.push("--bind", workspaceDir, workspaceDir);
    exposedRwMounts.push(workspaceDir);
  }
  await appendExtraBinds(args, options.extraReadWritePaths, "--bind", exposedRwMounts);

  args.push("--chdir", workspaceDir);
  appendBwrapEnv(args, isolatedHome, options);
  args.push("--");

  return {
    wrap: [bwrapBinary, ...args] as LaunchWrap,
    exposedRoMounts,
    exposedRwMounts,
  };
}
