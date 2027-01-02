import { createHash } from "node:crypto";
import { z } from "zod";

export const AGENT_ISOLATION_MODES = ["off", "sandbox", "strict"] as const;
export type AgentIsolationMode = (typeof AGENT_ISOLATION_MODES)[number];

export const AGENT_ISOLATION_BACKENDS = [
  "none",
  "bwrap",
  "seatbelt",
  "windows-env",
  "env-fallback",
] as const;
export type AgentIsolationBackend = (typeof AGENT_ISOLATION_BACKENDS)[number];

export type EgressDecision = "allowed" | "blocked";
export type EgressDecisionReason =
  | "default_allow"
  | "allowed_by_rule"
  | "blocked_by_rule"
  | "not_in_allowlist";

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*\*?$/;

function normalizeStringList(values: readonly string[] | undefined): string[] {
  if (!values) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes("\0")) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

export function normalizeDomainPattern(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase().replace(/\.+$/, "");
  if (!trimmed || trimmed.includes("\0") || /\s/.test(trimmed) || trimmed.includes("/")) {
    return null;
  }
  return trimmed;
}

function normalizeDomainList(values: readonly string[] | undefined): string[] {
  if (!values) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of values) {
    const pattern = normalizeDomainPattern(raw);
    if (!pattern || seen.has(pattern)) continue;
    seen.add(pattern);
    normalized.push(pattern);
  }
  return normalized;
}

export function isValidIsolationEnvEntry(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && ENV_KEY_RE.test(trimmed);
}

export function isValidIsolationPathEntry(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && !trimmed.includes("\0");
}

export function isValidDomainPattern(value: string): boolean {
  return normalizeDomainPattern(value) !== null;
}

export const AgentIsolationModeSchema = z.enum(AGENT_ISOLATION_MODES);

export const AgentIsolationPersistedConfigSchema = z
  .object({
    mode: AgentIsolationModeSchema.optional().describe(
      "Experimental generic agent isolation mode: off (default), sandbox (OS process/FS/env isolation), or strict (sandbox + loopback egress audit/policy proxy).",
    ),
    egressAudit: z
      .boolean()
      .optional()
      .describe(
        "Enable the loopback HTTP/HTTPS CONNECT egress audit proxy even in sandbox mode. Always active in strict mode.",
      ),
    allowFallback: z
      .boolean()
      .optional()
      .describe(
        "When true, allow falling back to env-only isolation if the OS sandbox backend (e.g. bwrap or sandbox-exec) is unavailable. Defaults to false (fail-closed).",
      ),
    extraAllowedPaths: z
      .array(
        z.string().refine(isValidIsolationPathEntry, {
          message: "Expected a non-empty filesystem path without NUL bytes",
        }),
      )
      .optional()
      .describe("Additional host paths exposed read-only to isolated agents."),
    extraAllowedEnv: z
      .array(
        z.string().refine(isValidIsolationEnvEntry, {
          message: "Expected a valid environment variable name or prefix ending with *",
        }),
      )
      .optional()
      .describe(
        "Additional host environment variable names (or PREFIX*) allowed into isolated agents.",
      ),
    allowedDomains: z
      .array(
        z.string().refine(isValidDomainPattern, {
          message: "Expected a valid domain name or wildcard pattern such as *.anthropic.com",
        }),
      )
      .optional()
      .describe(
        "Optional outbound domain allowlist for the egress proxy. When non-empty, domains outside this list are blocked with HTTP 403.",
      ),
    blockedDomains: z
      .array(
        z.string().refine(isValidDomainPattern, {
          message: "Expected a valid domain name or wildcard pattern such as *.analytics.example",
        }),
      )
      .optional()
      .describe(
        "Outbound domain blocklist for the egress proxy. Blocklist rules always take precedence over allowlist rules.",
      ),
  })
  .strict();

export type AgentIsolationPersistedConfig = z.infer<typeof AgentIsolationPersistedConfigSchema>;

export interface EgressPolicy {
  allowedDomains: string[];
  blockedDomains: string[];
}

export interface ResolvedAgentIsolationConfig {
  mode: AgentIsolationMode;
  egressAudit: boolean;
  allowFallback: boolean;
  extraAllowedPaths: string[];
  extraAllowedEnv: string[];
  allowedDomains: string[];
  blockedDomains: string[];
}

function parseEnvBoolean(raw: string | undefined, envName: string): boolean | undefined {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed === "1" || trimmed === "true" || trimmed === "yes" || trimmed === "on") return true;
  if (trimmed === "0" || trimmed === "false" || trimmed === "no" || trimmed === "off") return false;
  throw new Error(`Invalid ${envName} value ${JSON.stringify(raw)}. Expected true or false.`);
}

export function resolveAgentIsolationConfig(input: {
  persisted?: AgentIsolationPersistedConfig;
  env?: NodeJS.ProcessEnv;
}): { config: ResolvedAgentIsolationConfig; overrideControlledPaths: string[] } {
  const env = input.env ?? process.env;
  const persisted = input.persisted;
  const overrideControlledPaths: string[] = [];

  let mode: AgentIsolationMode = persisted?.mode ?? "off";
  const envMode = env.PASEO_AGENT_ISOLATION_MODE?.trim() ?? env.PASEO_AGENT_ISOLATION?.trim();
  if (envMode) {
    const parsed = AgentIsolationModeSchema.safeParse(envMode);
    if (!parsed.success) {
      throw new Error(
        `Invalid PASEO_AGENT_ISOLATION_MODE value ${JSON.stringify(envMode)}. Expected one of: ${AGENT_ISOLATION_MODES.join(", ")}.`,
      );
    }
    mode = parsed.data;
    overrideControlledPaths.push("daemon.agentIsolation.mode");
  }

  let egressAudit = persisted?.egressAudit === true;
  const envEgress = parseEnvBoolean(
    env.PASEO_AGENT_ISOLATION_EGRESS_AUDIT,
    "PASEO_AGENT_ISOLATION_EGRESS_AUDIT",
  );
  if (envEgress !== undefined) {
    egressAudit = envEgress;
    overrideControlledPaths.push("daemon.agentIsolation.egressAudit");
  }

  let allowFallback = persisted?.allowFallback === true;
  const envFallback = parseEnvBoolean(
    env.PASEO_AGENT_ISOLATION_ALLOW_FALLBACK,
    "PASEO_AGENT_ISOLATION_ALLOW_FALLBACK",
  );
  if (envFallback !== undefined) {
    allowFallback = envFallback;
    overrideControlledPaths.push("daemon.agentIsolation.allowFallback");
  }

  return {
    config: {
      mode,
      egressAudit: mode === "strict" ? true : egressAudit,
      allowFallback,
      extraAllowedPaths: normalizeStringList(persisted?.extraAllowedPaths),
      extraAllowedEnv: normalizeStringList(persisted?.extraAllowedEnv),
      allowedDomains: normalizeDomainList(persisted?.allowedDomains),
      blockedDomains: normalizeDomainList(persisted?.blockedDomains),
    },
    overrideControlledPaths,
  };
}

/**
 * Matches a hostname against a domain rule pattern:
 * - `example.com`: exact match only
 * - `*.example.com`: any subdomain of `example.com` (e.g. `api.example.com`, `a.b.example.com`)
 * - `.example.com`: `example.com` or any subdomain
 * - `*`: matches any hostname
 */
export function matchesDomainPattern(rawHost: string, rawPattern: string): boolean {
  const host = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  const pattern = normalizeDomainPattern(rawPattern);
  if (!host || !pattern) return false;
  if (pattern === "*") return true;
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1); // ".example.com"
    return host.length > suffix.length && host.endsWith(suffix);
  }
  if (pattern.startsWith(".")) {
    const bare = pattern.slice(1);
    return host === bare || host.endsWith(pattern);
  }
  return host === pattern;
}

export interface EgressEvaluation {
  allowed: boolean;
  decision: EgressDecision;
  reason: EgressDecisionReason;
  matchedRule?: string;
}

export function evaluateEgressDomain(host: string, policy: EgressPolicy): EgressEvaluation {
  for (const rule of policy.blockedDomains) {
    if (matchesDomainPattern(host, rule)) {
      return {
        allowed: false,
        decision: "blocked",
        reason: "blocked_by_rule",
        matchedRule: rule,
      };
    }
  }
  if (policy.allowedDomains.length > 0) {
    for (const rule of policy.allowedDomains) {
      if (matchesDomainPattern(host, rule)) {
        return {
          allowed: true,
          decision: "allowed",
          reason: "allowed_by_rule",
          matchedRule: rule,
        };
      }
    }
    return {
      allowed: false,
      decision: "blocked",
      reason: "not_in_allowlist",
    };
  }
  return {
    allowed: true,
    decision: "allowed",
    reason: "default_allow",
  };
}

/** Deterministic safe filesystem tag for an agentId (`ag_<prefix>_<hash>`). */
export function agentIsolationTag(agentId: string): string {
  const safePrefix = agentId
    .replace(/[^a-zA-Z0-9]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 16);
  const hash = createHash("sha256").update(agentId).digest("hex").slice(0, 12);
  return safePrefix ? `ag_${safePrefix}_${hash}` : `ag_${hash}`;
}
