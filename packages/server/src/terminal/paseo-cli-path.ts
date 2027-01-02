import { access } from "node:fs/promises";
import { join, dirname, resolve as resolvePath } from "node:path";

// Where the Paseo CLI lives, for the PATH entry every terminal gets. Kept apart from terminal.ts
// so the daemon can resolve it without loading node-pty.
// Launchers that ship the CLI (@getpaseo/cli, @getpaseo/desktop, Nix) pass PASEO_CLI;
// @getpaseo/server does not depend on @getpaseo/cli.

export function resolveExternalProcessPath(filePath: string): string {
  return filePath.replace(/\.asar(?=[/\\]|$)/, ".asar.unpacked");
}

export function configuredPaseoCli(): string | undefined {
  const cli = process.env.PASEO_CLI?.trim();
  return cli ? resolvePath(cli) : undefined;
}

export function nativeCliCandidates(): string[] {
  if (process.versions.v8 !== "0.0.0") return [];
  const ext = process.platform === "win32" ? ".exe" : "";
  return ["hexud", "paseo"].map((name) => join(dirname(process.execPath), name + ext));
}

export async function resolvePaseoCliExecutablePath(): Promise<string | null> {
  const configured = configuredPaseoCli();
  if (configured) return configured;
  for (const sibling of nativeCliCandidates()) {
    try {
      await access(sibling);
      return sibling;
    } catch {
      // Older releases only shipped the legacy executable.
    }
  }
  return null;
}

export async function resolvePaseoCliBinDir(): Promise<string | null> {
  const cli = await resolvePaseoCliExecutablePath();
  return cli ? dirname(cli) : null;
}
