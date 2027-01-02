import type { ProcessEnvRecord } from "../../paseo-env.js";

/**
 * Internal marker key consumed and stripped by `@getpaseo/plugin/server`'s `spawnProcess`
 * (and `execCommand`) right before spawning so that unrelated host environment variables
 * and other providers' credentials never reach an isolated child process.
 */
export const ISOLATION_ENV_ALLOWLIST_MARKER = "__PASEO_ISOLATION_ENV_ALLOWLIST";

const BASE_POSIX_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "TERM",
  "COLORTERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "SHELL",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "ELECTRON_RUN_AS_NODE",
  "BUN_BE_BUN",
  "NO_COLOR",
  "FORCE_COLOR",
  "CI",
] as const;

const BASE_WINDOWS_ENV_ALLOWLIST = [
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "PATHEXT",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "OS",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES",
  "SYSTEMDRIVE",
  "HOMEDRIVE",
  "HOMEPATH",
  "NoDefaultCurrentDirectoryInExePath",
] as const;

const PASEO_AGENT_ENV_ALLOWLIST = [
  "PASEO_AGENT_ID",
  "PASEO_AGENT_CWD",
  "PASEO_WORKSPACE_ID",
  "PASEO_MCP_*",
] as const;

const EGRESS_PROXY_ENV_ALLOWLIST = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
] as const;

const PROVIDER_ENV_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  claude: [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_CUSTOM_HEADERS",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_SECURESTORAGE_CONFIG_DIR",
    "CLAUDE_AGENT_SDK_VERSION",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    "DISABLE_TELEMETRY",
    "DISABLE_ERROR_REPORTING",
  ],
  codex: [
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_ORG_ID",
    "OPENAI_PROJECT_ID",
    "CODEX_HOME",
    "CODEX_API_KEY",
    "CODEX_ACCESS_TOKEN",
    "CODEX_MODEL",
  ],
  opencode: [
    "OPENCODE_PASSWORD",
    "OPENCODE_CONFIG_CONTENT",
    "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_DB",
    "OPENCODE_MODEL",
    "OPENCODE_*",
  ],
  antigravity: [
    "ANTIGRAVITY_HOME",
    "ANTIGRAVITY_*",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_APPLICATION_CREDENTIALS",
  ],
  "antigravity-provider": [
    "ANTIGRAVITY_HOME",
    "ANTIGRAVITY_*",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_APPLICATION_CREDENTIALS",
  ],
  grok: ["XAI_API_KEY", "GROK_API_KEY", "XAI_BASE_URL", "GROK_*"],
  xai: ["XAI_API_KEY", "GROK_API_KEY", "XAI_BASE_URL"],
  pi: ["PI_COMMAND", "PI_CODING_AGENT_DIR", "PI_HOME", "PI_*"],
  omp: ["OMP_HOME", "OMP_CONFIG_DIR", "OMP_*"],
  copilot: ["GITHUB_TOKEN", "GH_TOKEN", "COPILOT_TOKEN", "COPILOT_*"],
  cursor: ["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN", "CURSOR_*"],
  kimi: ["KIMI_API_KEY", "KIMI_TOKEN", "KIMI_CODE_HOME", "MOONSHOT_API_KEY"],
  kiro: ["KIRO_API_KEY", "KIRO_HOME", "KIRO_*"],
  trae: ["TRAE_API_KEY", "TRAE_HOME", "TRAE_*"],
  goose: ["GOOSE_PROVIDER", "GOOSE_MODEL", "GOOSE_HOME", "GOOSE_*"],
  "goose-provider": ["GOOSE_PROVIDER", "GOOSE_MODEL", "GOOSE_HOME", "GOOSE_*"],
  "mistral-vibe": ["MISTRAL_API_KEY", "VIBE_HOME", "VIBE_*"],
  "mistral-vibe-provider": ["MISTRAL_API_KEY", "VIBE_HOME", "VIBE_*"],
  hermes: ["HERMES_*"],
  "hermes-provider": ["HERMES_*"],
  muse: ["MUSE_*"],
  "muse-provider": ["MUSE_*"],
  microagent: ["MICROAGENT_*"],
  "microagent-provider": ["MICROAGENT_*"],
  fx: ["FX_*"],
  "fx-provider": ["FX_*"],
};

export interface BuildIsolationEnvAllowlistOptions {
  provider: string;
  extraAllowedEnv?: readonly string[];
  explicitLaunchEnvKeys?: readonly string[];
  egressAuditEnabled?: boolean;
  platform?: NodeJS.Platform;
}

export function normalizeProviderKey(provider: string): string {
  const lower = provider.trim().toLowerCase();
  const slashIdx = lower.indexOf("/");
  if (slashIdx >= 0) {
    return lower.slice(slashIdx + 1);
  }
  const colonIdx = lower.indexOf(":");
  if (colonIdx >= 0) {
    return lower.slice(0, colonIdx);
  }
  return lower;
}

export function buildIsolationEnvAllowlist(options: BuildIsolationEnvAllowlistOptions): string[] {
  const platform = options.platform ?? process.platform;
  const allow = new Set<string>(BASE_POSIX_ENV_ALLOWLIST);
  if (platform === "win32") {
    for (const key of BASE_WINDOWS_ENV_ALLOWLIST) {
      allow.add(key);
    }
  }
  for (const key of PASEO_AGENT_ENV_ALLOWLIST) {
    allow.add(key);
  }
  if (options.egressAuditEnabled) {
    for (const key of EGRESS_PROXY_ENV_ALLOWLIST) {
      allow.add(key);
    }
  } else {
    // Always preserve loopback NO_PROXY even when egress proxy is off.
    allow.add("NO_PROXY");
    allow.add("no_proxy");
  }

  const normalizedProvider = normalizeProviderKey(options.provider);
  const providerEntries =
    PROVIDER_ENV_ALLOWLIST[options.provider.trim().toLowerCase()] ??
    PROVIDER_ENV_ALLOWLIST[normalizedProvider] ??
    [];
  for (const entry of providerEntries) {
    allow.add(entry);
  }

  for (const key of options.explicitLaunchEnvKeys ?? []) {
    const trimmed = key.trim();
    if (trimmed && trimmed !== ISOLATION_ENV_ALLOWLIST_MARKER) {
      allow.add(trimmed);
    }
  }
  for (const key of options.extraAllowedEnv ?? []) {
    const trimmed = key.trim();
    if (trimmed && trimmed !== ISOLATION_ENV_ALLOWLIST_MARKER) {
      allow.add(trimmed);
    }
  }

  return Array.from(allow).sort();
}

export function matchesEnvAllowlistKey(
  key: string,
  allowlist: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  const caseInsensitive = platform === "win32";
  const candidate = caseInsensitive ? key.toUpperCase() : key;
  for (const rawPattern of allowlist) {
    const pattern = caseInsensitive ? rawPattern.toUpperCase() : rawPattern;
    if (pattern.endsWith("*")) {
      const prefix = pattern.slice(0, -1);
      if (prefix.length > 0 && candidate.startsWith(prefix)) {
        return true;
      }
    } else if (candidate === pattern) {
      return true;
    }
  }
  return false;
}

export function scrubIsolatedEnv(
  sourceEnv: ProcessEnvRecord,
  allowlist: readonly string[],
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined || key === ISOLATION_ENV_ALLOWLIST_MARKER) continue;
    if (matchesEnvAllowlistKey(key, allowlist, platform)) {
      result[key] = value;
    }
  }
  return result;
}

export function encodeEnvAllowlistMarker(allowlist: readonly string[]): string {
  return JSON.stringify(allowlist);
}
