import { constants as fsConstants } from "node:fs";
import { access, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { LaunchWrap } from "../../../utils/launch-wrap.js";

const SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";

const SENSITIVE_MACOS_HOME_SUBPATHS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".config/gcloud",
  "Library/Keychains",
  "Library/Application Support/Google/Chrome",
  "Library/Application Support/Firefox",
  "Library/Application Support/BraveSoftware",
  "Library/Application Support/Arc",
  "Library/Safari",
] as const;

const MACOS_TOOLCHAIN_RO_PATHS = [
  "/usr",
  "/bin",
  "/sbin",
  "/System",
  "/Library",
  "/opt/homebrew",
  "/usr/local",
  "/Applications",
  "/private/etc",
  "/private/var/db",
  "/dev",
] as const;

export interface MacosSeatbeltProbeResult {
  available: boolean;
  binaryPath: string | null;
  diagnostic: string;
  installHint: string | null;
}

export async function probeMacosSeatbelt(options?: {
  platform?: NodeJS.Platform;
  sandboxExecPath?: string;
}): Promise<MacosSeatbeltProbeResult> {
  const platform = options?.platform ?? process.platform;
  if (platform !== "darwin") {
    return {
      available: false,
      binaryPath: null,
      diagnostic: "macOS Seatbelt (sandbox-exec) is only available on macOS.",
      installHint: null,
    };
  }
  const binary = options?.sandboxExecPath ?? SANDBOX_EXEC_PATH;
  try {
    await access(binary, fsConstants.X_OK);
    return {
      available: true,
      binaryPath: binary,
      diagnostic: "macOS Seatbelt (sandbox-exec) available.",
      installHint: null,
    };
  } catch {
    return {
      available: false,
      binaryPath: null,
      diagnostic: `macOS Seatbelt binary not found or not executable at ${binary}.`,
      installHint: "Verify macOS Command Line Tools and /usr/bin/sandbox-exec are available.",
    };
  }
}

function escapeSbplString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export interface SeatbeltProfileOptions {
  workspaceDir: string;
  isolatedHome: string;
  isolatedTmp: string;
  hostHome?: string;
  extraAllowedPaths?: readonly string[];
  extraReadWritePaths?: readonly string[];
}

/**
 * Generates an Apple Seatbelt (SBPL) profile.
 * In Seatbelt, the last matching rule takes precedence, so we deny the host home directory and
 * sensitive credential/browser subpaths first, then selectively allow system toolchains,
 * extra read-only paths, the isolated home, temporary directories, and the active workspace.
 */
export function generateSeatbeltProfile(options: SeatbeltProfileOptions): string {
  const hostHome = path.posix.resolve(options.hostHome ?? os.homedir());
  const workspaceDir = path.posix.resolve(options.workspaceDir);
  const isolatedHome = path.posix.resolve(options.isolatedHome);
  const isolatedTmp = path.posix.resolve(options.isolatedTmp);

  const lines: string[] = [
    "(version 1)",
    "(allow default)",
    "",
    "; Deny reads and writes across the real host home directory by default.",
    `(deny file-read* file-write* (subpath "${escapeSbplString(hostHome)}"))`,
    "",
    "; Explicitly deny personal credentials, keys, and browser profiles.",
  ];

  for (const rel of SENSITIVE_MACOS_HOME_SUBPATHS) {
    const full = path.posix.join(hostHome, rel);
    lines.push(`(deny file-read* file-write* (subpath "${escapeSbplString(full)}"))`);
  }

  lines.push("", "; Allow read-only access to system toolchains.");
  for (const sysPath of MACOS_TOOLCHAIN_RO_PATHS) {
    lines.push(`(allow file-read* (subpath "${escapeSbplString(sysPath)}"))`);
  }

  const extraRo = options.extraAllowedPaths ?? [];
  if (extraRo.length > 0) {
    lines.push("", "; User-configured read-only paths.");
    for (const rawPath of extraRo) {
      lines.push(`(allow file-read* (subpath "${escapeSbplString(path.posix.resolve(rawPath))}"))`);
    }
  }

  lines.push(
    "",
    "; Allow read-write access to isolated home, private tmp, and the active workspace.",
    `(allow file-read* file-write* (subpath "${escapeSbplString(isolatedHome)}"))`,
    `(allow file-read* file-write* (subpath "${escapeSbplString(isolatedTmp)}"))`,
    `(allow file-read* file-write* (subpath "${escapeSbplString(workspaceDir)}"))`,
    '(allow file-read* file-write* (subpath "/private/tmp"))',
    '(allow file-read* file-write* (subpath "/private/var/folders"))',
  );

  const extraRw = options.extraReadWritePaths ?? [];
  if (extraRw.length > 0) {
    lines.push("", "; Managed provider runtime paths.");
    for (const rawPath of extraRw) {
      lines.push(
        `(allow file-read* file-write* (subpath "${escapeSbplString(path.posix.resolve(rawPath))}"))`,
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}

export async function prepareMacosSeatbeltWrap(options: {
  profilesDir: string;
  agentTag: string;
  workspaceDir: string;
  isolatedHome: string;
  isolatedTmp: string;
  hostHome?: string;
  extraAllowedPaths?: readonly string[];
  extraReadWritePaths?: readonly string[];
  sandboxExecPath?: string;
}): Promise<{
  wrap: LaunchWrap;
  profilePath: string;
  exposedRoMounts: string[];
  exposedRwMounts: string[];
}> {
  await mkdir(options.profilesDir, { recursive: true, mode: 0o700 });
  const profilePath = path.join(options.profilesDir, `${options.agentTag}.sb`);
  const content = generateSeatbeltProfile(options);
  await writeFile(profilePath, content, { mode: 0o600 });

  const exposedRoMounts = [
    ...MACOS_TOOLCHAIN_RO_PATHS,
    ...(options.extraAllowedPaths ?? []).map((p) => path.resolve(p)),
  ];
  const exposedRwMounts = [
    path.resolve(options.isolatedHome),
    path.resolve(options.isolatedTmp),
    path.resolve(options.workspaceDir),
    ...(options.extraReadWritePaths ?? []).map((p) => path.resolve(p)),
  ];

  return {
    wrap: [options.sandboxExecPath ?? SANDBOX_EXEC_PATH, "-f", profilePath, "--"],
    profilePath,
    exposedRoMounts,
    exposedRwMounts,
  };
}
