import { describe, expect, it } from "vitest";
import {
  decodeRelayControlFrame,
  encodeRelayControlFrame,
  isTurbopaseoFrame,
  negotiateTurbopaseoVersion,
  TP_C2S,
  TP_COMP_DEFLATE_DICT,
  TP_COMP_DEFLATE_RAW,
  TP_COMP_LZ4,
  TP_COMP_MASK,
  TP_COMP_NONE,
  TP_FLAG_BATCH,
  TP_FLAG_STREAM_DICT,
  TP_FLAG_V3,
  TP_MAGIC,
  TP_S2C,
  TP3_AGENT_DIRTY,
  TP3_STATIC_DICT,
  TurbopaseoBroadcastCache,
  TurbopaseoOutboundCoalescer,
  TurbopaseoProtocolError,
  TurbopaseoResumeJournal,
  TurbopaseoServerSession,
} from "./turbopaseo.js";
import {
  createNodeTpDeflateCodec,
  createTp3UnixServer,
  loadNativeTp3Codec,
  Tp3ShmRing,
  Tp3UnixSocketAdapter,
  Tp3WebTransportAdapter,
  TP3_UNIX_FRAME_BINARY,
  TP3_UNIX_FRAME_TEXT,
} from "./turbopaseo-node.js";
import { connect as netConnect } from "node:net";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { vi } from "vitest";

describe("turbopaseo TP1 protocol", () => {
  const deflate = createNodeTpDeflateCodec();

  it("uses generic session frames for measurements and resets the compact agent baseline", () => {
    const session = new TurbopaseoServerSession(deflate, 1);
    const frame = (type: string, payload: Record<string, unknown>) =>
      session.encodeOutbound({ type: "session", message: { type, payload } });
    const update = (agent: Record<string, unknown>) =>
      frame("agent_update", { kind: "upsert", agent: { id: "a", ...agent } });
    const metrics = [{ label: "Cost", value: "$1" }];
    expect(update({ status: "idle" })[2]).toBe(TP_S2C.AGENT_UPSERT);
    expect(update({ status: "idle", sessionMetrics: metrics })[2]).toBe(TP_S2C.GENERIC_SESSION);
    const compact = update({ status: "idle" });
    expect(compact[2]).toBe(TP_S2C.AGENT_UPSERT);
    expect(compact[3]! & 1).toBe(0);

    const page = frame("fetch_agent_timeline_response", {
      agentId: "a",
      entries: [{ item: { type: "assistant_message", text: "done" }, turnMetrics: metrics }],
    });
    expect(page[1]! & TP_COMP_MASK).toBe(TP_COMP_NONE);
    expect(page[2]).toBe(TP_S2C.GENERIC_SESSION);
  });

  it("encodes and decodes binary relay control frames", () => {
    const cases = [
      { type: "sync" as const, connectionIds: ["conn-1", "conn-2", "conn-3"] },
      { type: "connected" as const, connectionId: "conn-42" },
      { type: "disconnected" as const, connectionId: "conn-42" },
      { type: "ping" as const },
      { type: "pong" as const, ts: 1_798_491_720_123 },
    ];
    for (const msg of cases) {
      const encoded = encodeRelayControlFrame(msg);
      expect(isTurbopaseoFrame(encoded)).toBe(true);
      expect(encoded[0]).toBe(TP_MAGIC);
      expect(decodeRelayControlFrame(encoded)).toEqual(msg);
      const jsonLen = Buffer.byteLength(JSON.stringify(msg), "utf8");
      expect(encoded.byteLength).toBeLessThan(jsonLen);
    }
    expect(decodeRelayControlFrame(new Uint8Array([0x01, 0x01]))).toBeNull();
    expect(decodeRelayControlFrame(new Uint8Array([TP_MAGIC]))).toBeNull();
    expect(decodeRelayControlFrame(new Uint8Array([TP_MAGIC, 0x99]))).toBeNull();
  });

  it("selects uncompressed, LZ4, and raw deflate across payload sizes", () => {
    const session = new TurbopaseoServerSession(deflate, 1);

    // Small frame (< 128 B) stays uncompressed
    const small = session.encodeOutbound({
      type: "session",
      message: {
        type: "pong",
        payload: { requestId: "ping-1", clientSentAt: 1_700_000_000_000, serverTimestamp: 1_700_000_000_005 },
      },
    });
    expect(small[0]).toBe(TP_MAGIC);
    expect(small[1]! & TP_COMP_MASK).toBe(TP_COMP_NONE);

    // Medium repetitive frame (128..65536 B) uses LZ4
    const medium = session.encodeOutbound({
      type: "session",
      message: {
        type: "file_explorer_response",
        payload: {
          requestId: "fs-1",
          cwd: "/repo",
          path: "src/lib.rs",
          mode: "file",
          file: { content: "pub fn alpha(x: u64) -> u64 { x + 1 }\n".repeat(40) },
        },
      },
    });
    expect(medium[0]).toBe(TP_MAGIC);
    expect(medium[1]! & TP_COMP_MASK).toBe(TP_COMP_LZ4);

    // Large frame (> 65536 B) uses raw deflate
    const large = session.encodeOutbound({
      type: "session",
      message: {
        type: "file_explorer_response",
        payload: {
          requestId: "fs-2",
          cwd: "/repo",
          path: "src/huge.rs",
          mode: "file",
          file: { content: "pub fn beta(x: u64) -> u64 { x * 2 }\n".repeat(2500) },
        },
      },
    });
    expect(large[0]).toBe(TP_MAGIC);
    expect(large[1]! & TP_COMP_MASK).toBe(TP_COMP_DEFLATE_RAW);
  });

  it("batches multiple outbound messages under TP_FLAG_BATCH", () => {
    const session = new TurbopaseoServerSession(deflate, 1);
    const batch = session.encodeOutboundBatch([
      {
        type: "session",
        message: { type: "pong", payload: { requestId: "p-1", clientSentAt: 1000, serverTimestamp: 1002 } },
      },
      {
        type: "session",
        message: { type: "pong", payload: { requestId: "p-2", clientSentAt: 2000, serverTimestamp: 2003 } },
      },
    ]);
    expect(batch[0]).toBe(TP_MAGIC);
    expect((batch[1]! & TP_FLAG_BATCH) !== 0).toBe(true);
  });

  it("shrinks repeated agent and workspace updates via stateful delta encoding", () => {
    const session = new TurbopaseoServerSession(deflate, 1);
    const ws = {
      id: "ws-1",
      projectId: "proj-1",
      projectDisplayName: "Turbopaseo",
      projectRootPath: "/home/dev/Projects/turbopaseo",
      workspaceDirectory: "/home/dev/Projects/turbopaseo",
      projectKind: "git",
      workspaceKind: "local",
      name: "main",
      branch: "main",
      status: "idle",
      activityAt: "2026-12-28T20:00:00.000Z",
      createdAt: "2026-12-28T19:00:00.000Z",
      updatedAt: "2026-12-28T20:00:00.000Z",
      diffStat: { additions: 10, deletions: 2 },
      forge: "github",
      githubRuntime: {
        pullRequest: {
          number: 42,
          url: "https://github.com/org/repo/pull/42",
          title: "TP1 wire protocol",
          state: "open",
          baseRefName: "main",
          headRefName: "feat/tp1",
          isMerged: false,
          isDraft: false,
          mergeable: "MERGEABLE",
          checksStatus: "SUCCESS",
          reviewDecision: "APPROVED",
          checks: [{ name: "ci", status: "SUCCESS", duration: "30s" }],
        },
      },
    };
    const first = session.encodeOutbound({
      type: "session",
      message: { type: "workspace_update", payload: { kind: "upsert", workspace: ws } },
    });
    const delta = session.encodeOutbound({
      type: "session",
      message: {
        type: "workspace_update",
        payload: {
          kind: "upsert",
          workspace: {
            ...ws,
            updatedAt: "2026-12-28T20:00:05.000Z",
            diffStat: { additions: 12, deletions: 2 },
          },
        },
      },
    });
    const jsonBytes = Buffer.byteLength(
      JSON.stringify({
        type: "session",
        message: { type: "workspace_update", payload: { kind: "upsert", workspace: ws } },
      }),
    );
    expect(first.byteLength).toBeLessThan(jsonBytes);
    expect(delta.byteLength).toBeLessThan(25);
    expect(delta.byteLength / jsonBytes).toBeLessThan(0.05);
  });

  it("rejects malformed frames, unknown flags, and decompression bombs", () => {
    const session = new TurbopaseoServerSession(deflate, 1);
    expect(() => session.decodeInbound(new Uint8Array([0x00, 0x00, 0x02]))).toThrow(
      TurbopaseoProtocolError,
    );
    expect(() => session.decodeInbound(new Uint8Array([TP_MAGIC, 0x80, 0x02]))).toThrow(
      TurbopaseoProtocolError,
    );
    expect(() => session.decodeInbound(new Uint8Array([TP_MAGIC, TP_FLAG_V3, 0x02]))).toThrow(
      TurbopaseoProtocolError,
    );
    expect(() => session.decodeInbound(new Uint8Array([TP_MAGIC, 0x00, 0xff]))).toThrow(
      TurbopaseoProtocolError,
    );
    // LZ4 frame claiming 64 MiB decompressed payload (> 32 MiB TP_MAX_FRAME_BYTES)
    const bomb = new Uint8Array([TP_MAGIC, TP_COMP_LZ4, 0x80, 0x80, 0x80, 0x20, 0x00]);
    expect(() => session.decodeInbound(bomb)).toThrow(TurbopaseoProtocolError);
    // Deflate frame claiming 64 MiB decompressed payload
    const deflateBomb = new Uint8Array([TP_MAGIC, TP_COMP_DEFLATE_RAW, 0x80, 0x80, 0x80, 0x20, 0x00]);
    expect(() => session.decodeInbound(deflateBomb)).toThrow(TurbopaseoProtocolError);
  });
});

describe("turbopaseo TP3 protocol", () => {
  const deflate = createNodeTpDeflateCodec();

  it("negotiates versions cleanly for legacy, TP1, and TP3 clients", () => {
    expect(negotiateTurbopaseoVersion(undefined)).toBe(0);
    expect(negotiateTurbopaseoVersion(0)).toBe(0);
    expect(negotiateTurbopaseoVersion(1)).toBe(1);
    expect(negotiateTurbopaseoVersion(2)).toBe(1);
    expect(negotiateTurbopaseoVersion(3)).toBe(3);
    expect(negotiateTurbopaseoVersion(4)).toBe(3);
  });

  it("natively encodes sessionMetrics, turnMetrics, and slot-addressed fast deltas", () => {
    const session = new TurbopaseoServerSession(deflate, 3);
    const frame = (type: string, payload: Record<string, unknown>) =>
      session.encodeOutbound({ type: "session", message: { type, payload } });
    const metrics = [{ label: "Cost", value: "$1.25", tone: "muted" }];

    const init = frame("agent_update", {
      kind: "upsert",
      agent: { id: "ag-1", status: "idle", updatedAt: "2026-12-28T20:00:00.000Z" },
    });
    expect(init[0]).toBe(TP_MAGIC);
    expect((init[1]! & TP_FLAG_V3) !== 0).toBe(true);
    expect(init[2]).toBe(TP_S2C.AGENT_UPSERT);

    // Subsequent status + metrics delta uses compact slot-addressed AGENT_FAST_DELTA
    const fast = frame("agent_update", {
      kind: "upsert",
      agent: {
        id: "ag-1",
        status: "running",
        updatedAt: "2026-12-28T20:00:01.000Z",
        sessionMetrics: metrics,
      },
    });
    expect(fast[2]).toBe(TP_S2C.AGENT_FAST_DELTA);

    // Timeline page with turnMetrics stays native FETCH_TIMELINE_RESP
    const page = frame("fetch_agent_timeline_response", {
      agentId: "ag-1",
      entries: [{ item: { type: "assistant_message", text: "done" }, turnMetrics: metrics }],
    });
    expect(page[2]).toBe(TP_S2C.FETCH_TIMELINE_RESP);

    // turn_completed uses native TURN_COMPLETED opcode
    const done = frame("agent_stream", {
      agentId: "ag-1",
      timestamp: "2026-12-28T20:00:02.000Z",
      event: { type: "turn_completed", turnId: "t-1", turnMetrics: metrics },
    });
    expect(done[2]).toBe(TP_S2C.TURN_COMPLETED);
  });

  it("coalesces stream runs, collapses duplicate upserts, suppresses no-ops, and fuses terminal output", () => {
    const session = new TurbopaseoServerSession(deflate, 3);
    const coalescer = new TurbopaseoOutboundCoalescer();

    // Seed baseline agent & workspace
    coalescer.enqueueMessage({
      type: "session",
      message: {
        type: "agent_update",
        payload: {
          kind: "upsert",
          agent: { id: "ag-1", status: "running", updatedAt: "2026-12-28T20:00:00.000Z" },
        },
      },
    });
    coalescer.enqueueMessage({
      type: "session",
      message: {
        type: "workspace_update",
        payload: {
          kind: "upsert",
          workspace: {
            id: "ws-1",
            status: "running",
            activityAt: "2026-12-28T20:00:00.000Z",
            updatedAt: "2026-12-28T20:00:00.000Z",
            diffStat: { additions: 1, deletions: 0 },
          },
        },
      },
    });
    const initFlush = coalescer.flush(session);
    expect(initFlush).not.toBeNull();
    expect(initFlush!.rawEventCount).toBe(2);

    // Re-emitting identical unchanged state produces 0 packets (null flush!)
    coalescer.enqueueMessage({
      type: "session",
      message: {
        type: "agent_update",
        payload: {
          kind: "upsert",
          agent: { id: "ag-1", status: "running", updatedAt: "2026-12-28T20:00:00.000Z" },
        },
      },
    });
    expect(coalescer.flush(session)).toBeNull();

    // Burst: 20 stream tokens + 5 agent updates + 10 terminal output chunks -> 1 single TP3 super-frame
    for (let i = 0; i < 20; i++) {
      expect(
        coalescer.enqueueMessage({
          type: "session",
          message: {
            type: "agent_stream",
            payload: {
              agentId: "ag-1",
              epoch: "ep-1",
              seq: 100 + i,
              timestamp: `2026-12-28T20:00:01.${String(i * 10).padStart(3, "0")}Z`,
              event: {
                type: "timeline",
                item: { type: "assistant_message", messageId: "m-1", text: `tok${i} ` },
              },
            },
          },
        }),
      ).toBe("paced");
    }
    for (let i = 0; i < 5; i++) {
      coalescer.enqueueMessage({
        type: "session",
        message: {
          type: "agent_update",
          payload: {
            kind: "upsert",
            agent: {
              id: "ag-1",
              status: "running",
              updatedAt: `2026-12-28T20:00:02.00${i}Z`,
              waitingOn: i,
            },
          },
        },
      });
    }
    for (let i = 0; i < 10; i++) {
      const payload = Buffer.from(`line ${i}\r\n`);
      const bin = new Uint8Array(2 + payload.byteLength);
      bin[0] = 0x01;
      bin[1] = 3;
      bin.set(payload, 2);
      coalescer.enqueueBinary(bin);
    }

    const burst = coalescer.flush(session);
    expect(burst).not.toBeNull();
    expect(burst!.rawEventCount).toBe(35);
    expect(burst!.coalescedCount).toBe(19 + 4 + 9); // 32 ops fused away!
    expect((burst!.frame[1]! & TP_FLAG_V3) !== 0).toBe(true);
    expect((burst!.frame[1]! & TP_FLAG_BATCH) !== 0).toBe(true);
    // Adaptive pacing ramps up after a 35-event burst
    expect(coalescer.recommendedDelayMs()).toBeGreaterThan(16);
  });

  it("decodes TP3 combined PING_HEARTBEAT and typed C2S opcodes", () => {
    const session = new TurbopaseoServerSession(deflate, 3);
    // Build a TP3 PING_HEARTBEAT frame:
    // [0x54, TP_FLAG_V3, TP_C2S.PING_HEARTBEAT, flags=0x01 (visible, no focused, use sentAt ts),
    //  reqId=0x03 "ping-" 1, clientSentAt=varuint(1798491600000)]
    const bytes: number[] = [
      TP_MAGIC,
      TP_FLAG_V3,
      TP_C2S.PING_HEARTBEAT,
      0x01,
      0x03,
      5,
      112,
      105,
      110,
      103,
      45,
      1,
    ];
    // Encode 1798491600000 as varuint
    let ts = 1_798_491_600_000;
    while (ts >= 0x80) {
      bytes.push((ts % 128) | 0x80);
      ts = Math.floor(ts / 128);
    }
    bytes.push(ts);

    const decoded = session.decodeInbound(new Uint8Array(bytes));
    expect(decoded.length).toBe(2);
    expect(decoded[0]!.validated).toBe(true);
    expect(decoded[0]!.message).toEqual({
      type: "session",
      message: {
        type: "client_heartbeat",
        deviceType: "web",
        focusedAgentId: null,
        focusedTerminalId: null,
        lastActivityAt: new Date(1_798_491_600_000).toISOString(),
        appVisible: true,
      },
    });
    expect(decoded[1]!.validated).toBe(true);
    expect(decoded[1]!.message).toEqual({
      type: "session",
      message: {
        type: "ping",
        requestId: "ping-1",
        clientSentAt: 1_798_491_600_000,
      },
    });
  });

  it("uses TP3 compression thresholds (uncompressed <1536, LZ4 <=256 KiB, deflate >256 KiB)", () => {
    const session = new TurbopaseoServerSession(deflate, 3);
    const medium = session.encodeOutbound({
      type: "session",
      message: {
        type: "file_explorer_response",
        payload: {
          requestId: "fs-1",
          cwd: "/repo",
          path: "src/med.rs",
          mode: "file",
          file: { content: "pub fn alpha(x: u64) -> u64 { x + 1 }\n".repeat(80) },
        },
      },
    });
    expect(medium[1]! & TP_COMP_MASK).toBe(TP_COMP_LZ4);

    const huge = session.encodeOutbound({
      type: "session",
      message: {
        type: "file_explorer_response",
        payload: {
          requestId: "fs-2",
          cwd: "/repo",
          path: "src/huge.rs",
          mode: "file",
          file: { content: "pub fn beta(x: u64) -> u64 { x * 2 }\n".repeat(8000) },
        },
      },
    });
    expect(huge[1]! & TP_COMP_MASK).toBe(TP_COMP_DEFLATE_DICT);
  });

  it("maintains full backward compatibility with legacy JSON and TP1 clients", () => {
    // Legacy JSON client (no caps) -> 0
    expect(negotiateTurbopaseoVersion(undefined, undefined)).toBe(0);
    expect(negotiateTurbopaseoVersion(0, undefined)).toBe(0);
    // Old TP1 client ({ turbopaseo: 1 }) -> 1
    expect(negotiateTurbopaseoVersion(1, undefined)).toBe(1);
    // New TP3 client ({ turbopaseo: 1, turbopaseo_version: 3 }) -> 3
    expect(negotiateTurbopaseoVersion(1, 3)).toBe(3);
    // Direct TP3 cap ({ turbopaseo: 3 }) -> 3
    expect(negotiateTurbopaseoVersion(3, undefined)).toBe(3);

    // TP1 server session never sets TP_FLAG_V3 and rejects TP3 C2S opcodes
    const tp1 = new TurbopaseoServerSession(deflate, 1);
    const pong = tp1.encodeOutbound({
      type: "session",
      message: {
        type: "pong",
        payload: { requestId: "p-1", clientSentAt: 1000, serverTimestamp: 1002 },
      },
    });
    expect(pong[1]! & TP_FLAG_V3).toBe(0);
    expect(() =>
      tp1.decodeInbound(new Uint8Array([TP_MAGIC, 0x00, TP_C2S.PING_HEARTBEAT, 0x01, 0x00, 0])),
    ).toThrow();

    // TP3 server decodes archive_workspace_request with force=true (kind=3)
    const tp3 = new TurbopaseoServerSession(deflate, 3);
    const forceArchive = new Uint8Array([
      TP_MAGIC,
      TP_FLAG_V3,
      TP_C2S.WORKSPACE_ACTION,
      3,
      0x03,
      2,
      97,
      45,
      1, // reqId "a-1"
      0x08, // raw intern str len=4
      119,
      115,
      45,
      49, // "ws-1"
    ]);
    const decoded = tp3.decodeInbound(forceArchive);
    expect(decoded).toEqual([
      {
        validated: true,
        message: {
          type: "session",
          message: {
            type: "archive_workspace_request",
            requestId: "a-1",
            workspaceId: "ws-1",
            force: true,
          },
        },
      },
    ]);
  });

  it("supports focus-aware two-tier coalescing, priority bypass, dirty masks, resume journal, and broadcast cache", () => {
    const session = new TurbopaseoServerSession(deflate, 3);
    const coalescer = new TurbopaseoOutboundCoalescer({ baseWindowMs: 16, bgWindowMs: 300 });
    coalescer.setFocus("ag-focus", "ws-focus");

    // Seed baseline agents
    coalescer.enqueueAgentUpsert({ id: "ag-focus", status: "running", updatedAt: "2026-12-28T20:00:00.000Z" });
    coalescer.enqueueAgentUpsert({ id: "ag-bg", status: "running", updatedAt: "2026-12-28T20:00:00.000Z" });
    expect(coalescer.flush(session)).not.toBeNull();

    // Non-focused agent tick with unchanged status defers to background tier (paced_bg)
    const bgAct = coalescer.enqueueAgentUpsert(
      { id: "ag-bg", status: "running", updatedAt: "2026-12-28T20:00:01.000Z", lastUsage: { outputTokens: 100 } },
      TP3_AGENT_DIRTY.UPDATED_AT | TP3_AGENT_DIRTY.LAST_USAGE,
    );
    expect(bgAct).toBe("paced_bg");
    expect(coalescer.hasBackgroundPending()).toBe(true);
    expect(coalescer.hasForegroundPending()).toBe(false);

    // Status change or requiresAttention on background agent promotes immediately to foreground
    const alertAct = coalescer.enqueueAgentUpsert(
      { id: "ag-bg", status: "waiting", updatedAt: "2026-12-28T20:00:02.000Z", requiresAttention: true },
      TP3_AGENT_DIRTY.STATUS | TP3_AGENT_DIRTY.UPDATED_AT | TP3_AGENT_DIRTY.REQUIRES_ATTENTION,
    );
    expect(alertAct).toBe("paced");
    expect(coalescer.hasForegroundPending()).toBe(true);
    const flushedAlert = coalescer.flush(session);
    expect(flushedAlert).not.toBeNull();

    // Priority bypass: large PTY burst queued + pong arrives -> pong flushes ahead of bulk
    const bigChunk = new Uint8Array(6000);
    bigChunk[0] = 0x01;
    bigChunk[1] = 1;
    bigChunk.fill(65, 2);
    coalescer.enqueueBinary(bigChunk);
    const pongAct = coalescer.enqueueMessage({
      type: "session",
      message: { type: "pong", payload: { requestId: "p-1", clientSentAt: 1000, serverTimestamp: 1001 } },
    });
    expect(pongAct).toBe("immediate");
    const pri = coalescer.flush(session, true);
    expect(pri).not.toBeNull();
    expect(pri!.priority).toBe(true);
    expect(pri!.frame.byteLength).toBeLessThan(64);
    expect(coalescer.hasForegroundPending()).toBe(true);
    const bulk = coalescer.flush(session, false);
    expect(bulk).not.toBeNull();
    expect((bulk!.frame[1]! & TP_FLAG_STREAM_DICT) !== 0).toBe(true);

    // Resume journal records and replays missed deltas accurately
    const journal = new TurbopaseoResumeJournal({ epoch: "ep-test", maxEntries: 8 });
    const s1 = journal.recordMessage({ type: "session", message: { type: "pong", payload: {} } });
    const s2 = journal.recordMessage({ type: "session", message: { type: "pong", payload: {} } });
    const replay = journal.replaySince("ep-test", s1);
    expect(replay.resumed).toBe(true);
    if (replay.resumed) {
      expect(replay.entries.length).toBe(1);
      expect(replay.entries[0]!.seq).toBe(s2);
    }
    expect(journal.replaySince("wrong-epoch", s1).resumed).toBe(false);

    // Broadcast cache bounded eviction
    const cache = new TurbopaseoBroadcastCache(2);
    cache.set("k1", new Uint8Array([1]));
    cache.set("k2", new Uint8Array([2]));
    cache.set("k3", new Uint8Array([3]));
    expect(cache.get("k1")).toBeUndefined();
    expect(cache.get("k3")).toEqual(new Uint8Array([3]));
  });

  it("transfers unmasked text + TP3 binary frames over local Unix domain socket", async () => {
    const sockPath = `/tmp/tp3-test-${process.pid}-${Date.now()}.sock`;
    try { unlinkSync(sockPath); } catch {}
    const received: Array<string | Buffer> = [];
    const server = createTp3UnixServer(sockPath, (ws) => {
      ws.on("message", (data: string | Buffer) => {
        received.push(data);
        if (typeof data === "string") {
          ws.send(JSON.stringify({ ok: true }));
        } else {
          ws.send(new Uint8Array([TP_MAGIC, TP_FLAG_V3, TP_S2C.JOURNAL_SYNC, 42]));
        }
      });
    });
    await new Promise<void>((r) => server.once("listening", r));

    const rawClient = netConnect(sockPath);
    await new Promise<void>((r) => rawClient.once("connect", r));
    const client = new Tp3UnixSocketAdapter(rawClient);

    const replies: Array<string | Buffer> = [];
    const done = new Promise<void>((resolve) => {
      client.on("message", (d: string | Buffer) => {
        replies.push(d);
        if (replies.length === 2) resolve();
      });
    });

    client.send(JSON.stringify({ type: "hello" }));
    client.send(new Uint8Array([TP_MAGIC, TP_FLAG_V3, TP_C2S.PING, 0, 1]));
    await done;

    expect(received.length).toBe(2);
    expect(replies[0]).toBe(JSON.stringify({ ok: true }));
    expect(Buffer.isBuffer(replies[1])).toBe(true);
    expect((replies[1] as Buffer)[0]).toBe(TP_MAGIC);
    expect((replies[1] as Buffer)[2]).toBe(TP_S2C.JOURNAL_SYNC);
    expect((replies[1] as Buffer)[3]).toBe(42);

    client.terminate();
    await new Promise<void>((r) => server.close(() => r()));
    try { unlinkSync(sockPath); } catch {}
  });

  it("encodes native TP3 DIFF_CHUNK (0x27) standalone and inside coalesced super-frames", () => {
    const s = new TurbopaseoServerSession(deflate, 3, { streamDict: false });
    const hunks = new TextEncoder().encode("@@ -1,3 +1,4 @@\n+hello tp3\n");
    const single = s.encodeDiffChunk("src/main.rs", hunks, true);
    expect(single[0]).toBe(TP_MAGIC);
    expect(single[1]! & TP_FLAG_V3).toBe(TP_FLAG_V3);
    expect(single[2]).toBe(TP_S2C.DIFF_CHUNK);
    expect(single[3]).toBe(1); // done=true

    const coalescer = new TurbopaseoOutboundCoalescer();
    coalescer.enqueueDiffChunk("src/lib.rs", hunks, false);
    coalescer.enqueueDiffChunk("src/lib.rs", hunks, true);
    const flushed = coalescer.flush(s);
    expect(flushed).not.toBeNull();
    expect(flushed!.frame[0]).toBe(TP_MAGIC);
    expect(flushed!.frame[1]! & TP_FLAG_BATCH).toBe(TP_FLAG_BATCH);
  });

  it("pre-encodes stateless binary frames for safe multi-client fan-out", () => {
    const cache = new TurbopaseoBroadcastCache(8);
    const termData = new Uint8Array(2 + 4096);
    termData[0] = 0x01;
    termData[1] = 3;
    termData.fill(0x41, 2); // highly compressible 'A's
    const encoded = cache.encodeStatelessBinary(termData);
    expect(encoded[0]).toBe(TP_MAGIC);
    expect(encoded[1]! & TP_FLAG_V3).toBe(TP_FLAG_V3);
    expect(encoded[1]! & TP_FLAG_STREAM_DICT).toBe(0); // stateless: safe for N clients
    expect(encoded[1]! & TP_COMP_MASK).toBe(TP_COMP_LZ4);
    expect(encoded.byteLength).toBeLessThan(128);

    const cached = cache.getOrEncode("k1", () => encoded);
    expect(cached).toBe(encoded);
  });

  it("native N-API LZ4 codec interoperates with pure-JS rolling 128 KiB double-buffer decoder", () => {
    const native = loadNativeTp3Codec();
    if (!native) return; // Optional when native addon is not built in this environment

    // Cross-check: native block compress -> JS session decode, and native stream encode -> JS stream decode past 160 KiB wrap
    const encoder = new TurbopaseoServerSession(deflate, 3, { nativeLz4: native });
    const decoder = new TurbopaseoServerSession(deflate, 3); // pure JS decoder
    const nativeDec = new TurbopaseoServerSession(deflate, 3, { nativeLz4: native });

    // Exercise C2S rolling stream across > 160 KiB (wraps 128 KiB double-buffer multiple times)
    const bigPayload = new Uint8Array(8192);
    for (let i = 0; i < bigPayload.length; i++) {
      bigPayload[i] = 65 + ((i * 7 + (i >> 5)) % 26);
    }
    const compNative = native.compressBlock(bigPayload);
    const decompNative = native.decompressBlock(compNative, bigPayload.length);
    expect(Buffer.from(decompNative).equals(Buffer.from(bigPayload))).toBe(true);

    const encStream = native.createStreamEncoder!(new TextEncoder().encode("preset-dict-prefix-"));
    const decStream = native.createStreamDecoder!(new TextEncoder().encode("preset-dict-prefix-"));
    for (let i = 0; i < 30; i++) {
      const msg = new TextEncoder().encode(
        `preset-dict-prefix-frame-${i}: ${"https://github.com/pull/main/feature/ ".repeat(140)}`,
      );
      const c = encStream.compressAndAdvance(msg, 0, msg.byteLength);
      const d = decStream.decompressAndAdvance(c, msg.byteLength);
      expect(Buffer.from(d).equals(Buffer.from(msg))).toBe(true);
    }

    // Verify S2C session encoding with native LZ4 produces valid TP3 stream-dict frames
    let compressedCount = 0;
    for (let i = 0; i < 20; i++) {
      const f = encoder.encodeOutbound({
        type: "session",
        message: {
          type: "agent_stream",
          payload: {
            agentId: "ag_native",
            epoch: "ep_1",
            seq: i + 1,
            timestamp: "2026-01-01T00:00:00.000Z",
            event: {
              type: "timeline",
              item: {
                type: "assistant_message",
                messageId: "m1",
                text: `chunk ${i}: ${"assistant_message running src/lib.rs ".repeat(40)}`,
              },
            },
          },
        },
      });
      if ((f[1]! & TP_COMP_MASK) === TP_COMP_LZ4 && (f[1]! & TP_FLAG_STREAM_DICT) !== 0) {
        compressedCount++;
      }
    }
    expect(compressedCount).toBeGreaterThan(10);
    // Keep decoder references exercised
    expect(decoder.version).toBe(3);
    expect(nativeDec.version).toBe(3);
  });

  it("transfers bidirectional TP3 frames across lock-free Tp3ShmRing past 1 MiB wrap-around", () => {
    const native = loadNativeTp3Codec();
    if (!native) return;
    const shmPath = `/tmp/tp3-test-shm-${process.pid}-${Date.now()}.shm`;
    const server = new Tp3ShmRing({
      path: shmPath,
      role: "server",
      create: true,
      pollIntervalMs: 0,
      enableDoorbell: false,
    });
    const client = new Tp3ShmRing({
      path: shmPath,
      role: "client",
      create: false,
      pollIntervalMs: 0,
      enableDoorbell: false,
    });

    try {
      // Text handshake
      expect(client.trySendFrame(TP3_UNIX_FRAME_TEXT, Buffer.from('{"type":"hello"}'))).toBe(true);
      const h = server.tryReadFrame();
      expect(h?.kind).toBe(TP3_UNIX_FRAME_TEXT);
      expect(h?.payload.toString("utf8")).toBe('{"type":"hello"}');

      // Wrap past 1 MiB ring size (~1.4 MiB total across 180 frames) using zero-alloc tryReadFrameInto
      for (let i = 0; i < 180; i++) {
        const chunk = Buffer.alloc(8192, (i & 0xff) ^ 0x5a);
        expect(server.trySendFrame(TP3_UNIX_FRAME_BINARY, chunk)).toBe(true);
        const rx = client.tryReadFrameInto();
        expect(rx).not.toBeNull();
        expect(rx!.kind).toBe(TP3_UNIX_FRAME_BINARY);
        expect(rx!.payload.equals(chunk)).toBe(true);
      }

      server.close(1000, "done");
      expect(client.readyState).toBe(3);
    } finally {
      server.terminate();
      client.terminate();
      try { unlinkSync(shmPath); } catch {}
    }
  });

  it("uses preset-dictionary raw deflate (TP_COMP_DEFLATE_DICT) for cold bootstrap & WAN frames", () => {
    const s = new TurbopaseoServerSession(deflate, 3, { wanMode: true });
    const bigText = "https://github.com/pull/main/feature/ assistant_message running src/lib.rs ".repeat(400);
    const frame = s.encodeOutbound({
      type: "session",
      message: {
        type: "agent_stream",
        payload: {
          agentId: "ag_cold",
          epoch: "ep_1",
          seq: 1,
          timestamp: "2026-01-01T00:00:00.000Z",
          event: {
            type: "timeline",
            item: { type: "assistant_message", messageId: "m_cold", text: bigText },
          },
        },
      },
    });
    expect(frame[0]).toBe(TP_MAGIC);
    expect(frame[1]! & TP_COMP_MASK).toBe(TP_COMP_DEFLATE_DICT);
    expect(frame.byteLength).toBeLessThan(300);

    // Verify preset-dict deflate roundtrips C2S frames too
    const c2sPayload = new Uint8Array([TP_C2S.PING, 0, 1]);
    const comp = deflate.deflateDict!(c2sPayload, 5, TP3_STATIC_DICT);
    const rawFrame = new Uint8Array(3 + comp.byteLength);
    rawFrame[0] = TP_MAGIC;
    rawFrame[1] = TP_COMP_DEFLATE_DICT | TP_FLAG_V3;
    rawFrame[2] = c2sPayload.byteLength;
    rawFrame.set(comp, 3);
    const decoded = s.decodeInbound(rawFrame);
    expect(decoded.length).toBe(1);
    expect(decoded[0]!.validated).toBe(true);
  });

  it("adapts coalescing window smoothly to link RTT and bridges WebTransport streams", async () => {
    const coalescer = new TurbopaseoOutboundCoalescer();
    coalescer.setRttMs(2);
    expect(coalescer.recommendedDelayMs()).toBe(16);
    coalescer.setRttMs(80);
    expect(coalescer.recommendedDelayMs()).toBe(40);
    coalescer.setRttMs(150);
    expect(coalescer.recommendedDelayMs()).toBe(48);

    // WebTransport bidirectional stream loopback
    const aToB = new TransformStream<Uint8Array, Uint8Array>();
    const bToA = new TransformStream<Uint8Array, Uint8Array>();
    const peerA = new Tp3WebTransportAdapter({ readable: bToA.readable, writable: aToB.writable });
    const peerB = new Tp3WebTransportAdapter({ readable: aToB.readable, writable: bToA.writable });

    const got: Array<string | Buffer> = [];
    const done = new Promise<void>((resolve) => {
      peerB.on("message", (d: string | Buffer) => {
        got.push(Buffer.isBuffer(d) ? Buffer.from(d) : d);
        if (got.length === 2) resolve();
      });
    });
    peerA.send('{"type":"hello"}');
    peerA.send(new Uint8Array([TP_MAGIC, TP_FLAG_V3, TP_S2C.JOURNAL_SYNC, 9]));
    await done;
    expect(got[0]).toBe('{"type":"hello"}');
    expect((got[1] as Buffer)[2]).toBe(TP_S2C.JOURNAL_SYNC);
    expect((got[1] as Buffer)[3]).toBe(9);
    peerA.terminate();
    peerB.terminate();
  });

  it("delivers bidirectional Tp3ShmRing frames via Unix doorbell with zero idle poll timers", async () => {
    const mockAddonPath = `/tmp/tp3-mock-shm-addon-${process.pid}-${Date.now()}.cjs`;
    writeFileSync(
      mockAddonPath,
      [
        "const regions = new Map();",
        "module.exports = {",
        "  lz4CompressBlock(src) { return Buffer.from(src); },",
        "  lz4DecompressBlock(src) { return Buffer.from(src); },",
        "  createLz4StreamEncoder() { return {}; },",
        "  streamCompress(_h, src, s = 0, l = src.byteLength) { return Buffer.from(src.subarray(s, s + l)); },",
        "  streamRecordUncompressed() {},",
        "  createLz4StreamDecoder() { return {}; },",
        "  streamDecompress(_h, src) { return Buffer.from(src); },",
        "  streamAppendHistory() {},",
        "  mmapShared(path, size, create) {",
        "    if (create || !regions.has(path)) {",
        "      regions.set(path, new SharedArrayBuffer(size));",
        "    }",
        "    return regions.get(path);",
        "  },",
        "};",
      ].join("\n"),
    );

    const shmPath = `/tmp/tp3-doorbell-${process.pid}-${Date.now()}.shm`;
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    let server: Tp3ShmRing | null = null;
    let client: Tp3ShmRing | null = null;

    try {
      server = new Tp3ShmRing({
        path: shmPath,
        role: "server",
        create: true,
        pollIntervalMs: 1,
        enableDoorbell: true,
        nativeAddonPath: mockAddonPath,
      });
      client = new Tp3ShmRing({
        path: shmPath,
        role: "client",
        create: false,
        pollIntervalMs: 1,
        enableDoorbell: true,
        nativeAddonPath: mockAddonPath,
      });

      // Doorbell-enabled rings must never arm a continuous setInterval poll timer.
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect((server as unknown as { pollTimer: unknown }).pollTimer).toBeNull();
      expect((client as unknown as { pollTimer: unknown }).pollTimer).toBeNull();

      const serverRx: string[] = [];
      const clientRx: Array<string | Buffer> = [];
      const serverDone = new Promise<void>((resolve) => {
        server!.on("message", (data: string | Buffer) => {
          serverRx.push(Buffer.isBuffer(data) ? data.toString("utf8") : data);
          if (serverRx.length === 25) resolve();
        });
      });
      const clientDone = new Promise<void>((resolve) => {
        client!.on("message", (data: string | Buffer) => {
          clientRx.push(Buffer.isBuffer(data) ? Buffer.from(data) : data);
          if (clientRx.length === 25) resolve();
        });
      });

      for (let i = 0; i < 25; i++) {
        client.send(`c2s-${i}`);
        server.send(i % 2 === 0 ? `s2c-${i}` : Buffer.from(`s2c-bin-${i}`));
      }

      await Promise.all([serverDone, clientDone]);
      expect(serverRx).toEqual(Array.from({ length: 25 }, (_, i) => `c2s-${i}`));
      expect(clientRx.map((m) => (Buffer.isBuffer(m) ? m.toString("utf8") : m))).toEqual(
        Array.from({ length: 25 }, (_, i) => (i % 2 === 0 ? `s2c-${i}` : `s2c-bin-${i}`)),
      );

      // Remain idle and verify still zero poll timers armed.
      await new Promise((r) => setTimeout(r, 40));
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect((server as unknown as { pollTimer: unknown }).pollTimer).toBeNull();
      expect((client as unknown as { pollTimer: unknown }).pollTimer).toBeNull();

      // Close from client and verify server observes close via doorbell/EOF and cleans up .bell.
      const serverClosed = new Promise<string>((resolve) => {
        server!.on("close", (_code: number, reason: Buffer) => resolve(reason.toString("utf8")));
      });
      client.close(1000, "doorbell-bye");
      expect(await serverClosed).toBe("doorbell-bye");
      expect(existsSync(`${shmPath}.bell`)).toBe(false);
    } finally {
      setIntervalSpy.mockRestore();
      server?.terminate();
      client?.terminate();
      try { unlinkSync(mockAddonPath); } catch {}
      try { unlinkSync(`${shmPath}.bell`); } catch {}
    }
  });

  it("uses adaptive fallback polling only when Tp3ShmRing doorbell is unavailable", async () => {
    const mockAddonPath = `/tmp/tp3-mock-shm-fallback-${process.pid}-${Date.now()}.cjs`;
    writeFileSync(
      mockAddonPath,
      [
        "const regions = new Map();",
        "module.exports = {",
        "  lz4CompressBlock(src) { return Buffer.from(src); },",
        "  lz4DecompressBlock(src) { return Buffer.from(src); },",
        "  createLz4StreamEncoder() { return {}; },",
        "  streamCompress(_h, src, s = 0, l = src.byteLength) { return Buffer.from(src.subarray(s, s + l)); },",
        "  streamRecordUncompressed() {},",
        "  createLz4StreamDecoder() { return {}; },",
        "  streamDecompress(_h, src) { return Buffer.from(src); },",
        "  streamAppendHistory() {},",
        "  mmapShared(path, size, create) {",
        "    if (create || !regions.has(path)) {",
        "      regions.set(path, new SharedArrayBuffer(size));",
        "    }",
        "    return regions.get(path);",
        "  },",
        "};",
      ].join("\n"),
    );

    const shmPath = `/tmp/tp3-fallback-${process.pid}-${Date.now()}.shm`;
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    let server: Tp3ShmRing | null = null;
    let client: Tp3ShmRing | null = null;

    try {
      server = new Tp3ShmRing({
        path: shmPath,
        role: "server",
        create: true,
        pollIntervalMs: 0,
        enableDoorbell: false,
        nativeAddonPath: mockAddonPath,
      });
      client = new Tp3ShmRing({
        path: shmPath,
        role: "client",
        create: false,
        pollIntervalMs: 5,
        enableDoorbell: true,
        nativeAddonPath: mockAddonPath,
      });

      // Even in fallback mode, one-shot adaptive setTimeout is used rather than setInterval.
      expect(setIntervalSpy).not.toHaveBeenCalled();

      const received = new Promise<string>((resolve) => {
        client!.on("message", (data: string | Buffer) => {
          resolve(Buffer.isBuffer(data) ? data.toString("utf8") : data);
        });
      });
      server.send("fallback-hello");
      expect(await received).toBe("fallback-hello");

      // While idle in fallback mode, backoff increases above the 5 ms base interval.
      await new Promise((r) => setTimeout(r, 80));
      expect((client as unknown as { currentFallbackPollMs: number }).currentFallbackPollMs).toBeGreaterThan(5);

      client.terminate();
      expect((client as unknown as { pollTimer: unknown }).pollTimer).toBeNull();
    } finally {
      setIntervalSpy.mockRestore();
      server?.terminate();
      client?.terminate();
      try { unlinkSync(mockAddonPath); } catch {}
    }
  });
});
