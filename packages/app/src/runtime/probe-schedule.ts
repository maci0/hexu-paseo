export const PROBE_STEADY_MS = 10_000;
export const PROBE_MAX_BACKOFF_MS = 30_000;
export const PROBE_INACTIVE_WHILE_ONLINE_INITIAL_MS = 120_000;
export const PROBE_INACTIVE_WHILE_ONLINE_MAX_MS = 30 * 60_000;

export function probeIntervalForConnection(
  firstSeenAt: number,
  isActiveOnline: boolean,
  hasActiveOnlineConnection: boolean,
  inactiveOnlineIntervalMs: number,
  now: number,
): number {
  if (isActiveOnline) {
    return PROBE_STEADY_MS;
  }
  if (hasActiveOnlineConnection) {
    return inactiveOnlineIntervalMs;
  }
  const age = now - firstSeenAt;
  if (age < 10_000) return 2_000;
  if (age < 30_000) return 5_000;
  if (age < 60_000) return PROBE_STEADY_MS;
  return PROBE_MAX_BACKOFF_MS;
}

export interface NextProbeDelayInput {
  readonly started: boolean;
  readonly autoProbeEnabled: boolean;
  readonly connectionIds: readonly string[];
  readonly refusedConnectionIds: ReadonlySet<string>;
  readonly isOnline: boolean;
  readonly activeConnectionId: string | null;
  readonly connectionFirstSeenAt: ReadonlyMap<string, number>;
  readonly connectionLastProbedAt: ReadonlyMap<string, number>;
  readonly inactiveOnlineIntervalMs: number;
  readonly now: number;
}

/**
 * Computes the exact delay in milliseconds until the earliest non-refused connection next
 * becomes due for probing, or `null` when no periodic probe is needed (0 Hz idle: stopped,
 * `autoProbe: false`, or no non-refused connections).
 */
export function computeNextProbeDelayMs(input: NextProbeDelayInput): number | null {
  if (!input.started || !input.autoProbeEnabled) {
    return null;
  }
  let hasCandidate = false;
  let minDelayMs = Number.POSITIVE_INFINITY;
  const hasActiveOnlineConnection = input.isOnline && input.activeConnectionId !== null;

  for (const id of input.connectionIds) {
    if (input.refusedConnectionIds.has(id)) {
      continue;
    }
    hasCandidate = true;
    const lastProbed = input.connectionLastProbedAt.get(id);
    if (lastProbed == null) {
      return 1;
    }
    const firstSeen = input.connectionFirstSeenAt.get(id) ?? input.now;
    const isActiveOnline = input.isOnline && id === input.activeConnectionId;
    const interval = probeIntervalForConnection(
      firstSeen,
      isActiveOnline,
      hasActiveOnlineConnection,
      input.inactiveOnlineIntervalMs,
      input.now,
    );
    const remainingMs = Math.max(0, lastProbed + interval - input.now);
    if (remainingMs < minDelayMs) {
      minDelayMs = remainingMs;
    }
  }

  if (!hasCandidate || !Number.isFinite(minDelayMs)) {
    return null;
  }
  return Math.max(1, Math.ceil(minDelayMs));
}
