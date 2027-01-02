import { describe, expect, test } from "vitest";
import {
  computeNextProbeDelayMs,
  PROBE_INACTIVE_WHILE_ONLINE_INITIAL_MS,
  PROBE_MAX_BACKOFF_MS,
  PROBE_STEADY_MS,
} from "./probe-schedule";

describe("computeNextProbeDelayMs", () => {
  test("returns null (0 Hz idle) when stopped, autoProbe disabled, empty, or all routes refused", () => {
    const base = {
      started: true,
      autoProbeEnabled: true,
      connectionIds: ["c1", "c2"],
      refusedConnectionIds: new Set<string>(),
      isOnline: false,
      activeConnectionId: null,
      connectionFirstSeenAt: new Map([
        ["c1", 0],
        ["c2", 0],
      ]),
      connectionLastProbedAt: new Map([
        ["c1", 0],
        ["c2", 0],
      ]),
      inactiveOnlineIntervalMs: PROBE_INACTIVE_WHILE_ONLINE_INITIAL_MS,
      now: 1_000,
    };

    expect(computeNextProbeDelayMs({ ...base, started: false })).toBeNull();
    expect(computeNextProbeDelayMs({ ...base, autoProbeEnabled: false })).toBeNull();
    expect(computeNextProbeDelayMs({ ...base, connectionIds: [] })).toBeNull();
    expect(
      computeNextProbeDelayMs({ ...base, refusedConnectionIds: new Set(["c1", "c2"]) }),
    ).toBeNull();
  });

  test("schedules exact 10 s online and 30 s offline deadlines (-80% to -93.3% vs 2 s polling)", () => {
    // Online steady state: wakes every 10 s (6 wakeups / 60 s = 0.100 Hz) vs 30 wakeups at 2 s (-80%).
    let now = 0;
    const firstSeen = new Map([
      ["active", 0],
      ["backup", 0],
    ]);
    const lastProbed = new Map([
      ["active", 0],
      ["backup", 0],
    ]);
    let onlineWakeups = 0;
    while (now < 60_000) {
      const delay = computeNextProbeDelayMs({
        started: true,
        autoProbeEnabled: true,
        connectionIds: ["active", "backup"],
        refusedConnectionIds: new Set(),
        isOnline: true,
        activeConnectionId: "active",
        connectionFirstSeenAt: firstSeen,
        connectionLastProbedAt: lastProbed,
        inactiveOnlineIntervalMs: PROBE_INACTIVE_WHILE_ONLINE_INITIAL_MS,
        now,
      });
      expect(delay).toBe(PROBE_STEADY_MS);
      now += delay!;
      if (now <= 60_000) {
        onlineWakeups += 1;
        lastProbed.set("active", now);
      }
    }
    expect(onlineWakeups).toBe(6);

    // Offline past 60 s: wakes every 30 s (4 wakeups / 120 s = 0.033 Hz) vs 60 wakeups at 2 s (-93.3%).
    let offlineNow = 65_000;
    const offlineFirstSeen = new Map([["c1", 0]]);
    const offlineLastProbed = new Map([["c1", 65_000]]);
    let offlineWakeups = 0;
    while (offlineNow < 185_000) {
      const delay = computeNextProbeDelayMs({
        started: true,
        autoProbeEnabled: true,
        connectionIds: ["c1"],
        refusedConnectionIds: new Set(),
        isOnline: false,
        activeConnectionId: null,
        connectionFirstSeenAt: offlineFirstSeen,
        connectionLastProbedAt: offlineLastProbed,
        inactiveOnlineIntervalMs: PROBE_INACTIVE_WHILE_ONLINE_INITIAL_MS,
        now: offlineNow,
      });
      expect(delay).toBe(PROBE_MAX_BACKOFF_MS);
      offlineNow += delay!;
      if (offlineNow <= 185_000) {
        offlineWakeups += 1;
        offlineLastProbed.set("c1", offlineNow);
      }
    }
    expect(offlineWakeups).toBe(4);
  });

  test("returns 1 ms immediately for unprobed connections", () => {
    expect(
      computeNextProbeDelayMs({
        started: true,
        autoProbeEnabled: true,
        connectionIds: ["c1"],
        refusedConnectionIds: new Set(),
        isOnline: false,
        activeConnectionId: null,
        connectionFirstSeenAt: new Map([["c1", 10_000]]),
        connectionLastProbedAt: new Map(),
        inactiveOnlineIntervalMs: PROBE_INACTIVE_WHILE_ONLINE_INITIAL_MS,
        now: 10_000,
      }),
    ).toBe(1);
  });
});
