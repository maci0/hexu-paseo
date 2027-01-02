import { mkdir } from "node:fs/promises";
import path from "node:path";

export interface WindowsIsolationProbeResult {
  available: boolean;
  diagnostic: string;
  installHint: string | null;
}

export function probeWindowsIsolation(options?: {
  platform?: NodeJS.Platform;
}): WindowsIsolationProbeResult {
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") {
    return {
      available: false,
      diagnostic: "Windows environment and profile isolation only applies on Windows.",
      installHint: null,
    };
  }
  return {
    available: true,
    diagnostic:
      "Windows env allowlist and isolated USERPROFILE/APPDATA active (OS-level FS/PID namespace sandboxing is not enforced on Windows).",
    installHint:
      "For full filesystem and process namespace isolation on Windows, run agents inside a MicroVM or Linux WSL2 host with bwrap.",
  };
}

export async function prepareWindowsIsolatedProfile(
  isolatedHome: string,
): Promise<Record<string, string>> {
  const appData = path.join(isolatedHome, "AppData", "Roaming");
  const localAppData = path.join(isolatedHome, "AppData", "Local");
  const tempDir = path.join(isolatedHome, "Temp");

  await Promise.all([
    mkdir(isolatedHome, { recursive: true }),
    mkdir(appData, { recursive: true }),
    mkdir(localAppData, { recursive: true }),
    mkdir(tempDir, { recursive: true }),
  ]);

  return {
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    TEMP: tempDir,
    TMP: tempDir,
  };
}
