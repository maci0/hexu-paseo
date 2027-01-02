import { readFile, symlink, writeFile } from "node:fs/promises";
import { createTempDir } from "../../test-utils/temp-dir.js";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { readPluginManifest, type PluginManifest } from "./manifest.js";
import { PluginSettingsStore } from "./settings/index.js";
import { DaemonEventBus } from "../events/bus.js";
import type { WasmReply } from "./wasm-server-process.js";
import { WasmServerHost } from "./wasm-server-host.js";

let dir: string;
const manifest: PluginManifest = { id: "probe", wasm: { abi: 1, server: "guest.wasm" } };
let host: WasmServerHost | undefined;
beforeEach(async () => {
  dir = await createTempDir("wasm-test-");
});
afterEach(async () => {
  await host?.close();
  host = undefined;
});

async function load(bytes: Uint8Array) {
  await writeFile(path.join(dir, "guest.wasm"), bytes);
  host = await WasmServerHost.load(dir, manifest, dir);
  return host!;
}

// A tiny core module assembled in memory. No compiler or prebuilt test
// binaries are needed for the failure cases. Bytes below use WASM opcodes.
function leb(n: number): number[] {
  return n < 64 ? [n] : [(n % 128) | 128, ...leb(Math.floor(n / 128))];
}
const vector = (bytes: number[]) => [...leb(bytes.length), ...bytes];
const name = (text: string) => vector([...Buffer.from(text)]);
const i32 = (n: number) => [0x41, ...leb(n)];
const i64 = (n: number) => [0x42, ...leb(n)];
const section = (id: number, ...bytes: number[]) => [id, ...vector(bytes)];
const body = (...code: number[]) => vector([0, ...code, 0x0b]);
const trap = [0x00];
const spin = [0x03, 0x40, 0x0c, 0, 0x0b, 0x00];
const greeting = '{"output":{"methods":["read","fail"]}}';
const good = '{"output":{"value":42}}';

function binary(
  options: {
    memory?: number[];
    input?: number;
    discovery?: string | Uint8Array;
    badCall?: number[];
    badLoad?: number[];
    imported?: string;
    start?: boolean;
    shutdown?: number[];
  } = {},
) {
  const data = Buffer.from(options.discovery ?? greeting);
  const imported = options.imported ? 1 : 0;
  const answer = (ptr: number, len: number) => i64(ptr * 2 ** 32 + len);
  // Dispatch on the first method character in {"method":"..."}.
  const first = [...i32(16384 + 11), 0x2d, 0, 0];
  const evalBody = body(
    ...first,
    ...i32(104),
    0x46,
    0x04,
    0x40, // h: hexu.manifest
    ...(options.badLoad ?? answer(0, data.length)),
    0x0f,
    0x0b,
    ...first,
    ...i32(102),
    0x46,
    0x04,
    0x40, // f: fail
    ...(options.badCall ?? trap),
    0x0f,
    0x0b,
    ...answer(data.length, good.length),
  );
  return Uint8Array.from([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...section(
      1,
      5,
      0x60,
      0,
      1,
      0x7f,
      0x60,
      1,
      0x7f,
      1,
      0x7e,
      0x60,
      0,
      0,
      0x60,
      3,
      0x7f,
      0x7f,
      0x7f,
      0,
      0x60,
      4,
      0x7f,
      0x7f,
      0x7f,
      0x7f,
      1,
      0x7f,
    ),
    ...(options.imported
      ? section(
          2,
          1,
          ...name("env"),
          ...name(options.imported),
          0,
          options.imported === "hexu_host_kv_set" ? 4 : 3,
        )
      : []),
    ...section(3, 3, 0, 1, 2),
    ...section(5, 1, ...(options.memory ?? [1, 1, 2])),
    ...section(
      7,
      4,
      ...name("memory"),
      2,
      0,
      ...name("hexu_input_v1"),
      0,
      imported,
      ...name("hexu_eval_v1"),
      0,
      imported + 1,
      ...name("hexu_server_shutdown"),
      0,
      imported + 2,
    ),
    ...(options.start ? section(8, imported + 2) : []),
    ...section(
      10,
      3,
      ...body(...i32(options.input ?? 16384)),
      ...evalBody,
      ...body(...(options.shutdown ?? [])),
    ),
    ...section(11, 1, 0, ...i32(0), 0x0b, ...vector([...data, ...Buffer.from(good)])),
  ]);
}

test.each([
  { wasm: { abi: 2, server: "other.wasm" } },
  { wasm: { abi: 1 } },
  { wasm: { abi: 1, server: "../other.wasm" } },
  { wasm: { abi: 1, ui: "/ui.wasm" } },
  { wasm: { abi: 1, server: "plugin.js" } },
  { ...manifest, build: [["never-run"]] },
])("rejects invalid manifests %j", async (fields) => {
  await writeFile(path.join(dir, "paseo-plugin.json"), JSON.stringify({ id: "probe", ...fields }));
  await expect(readPluginManifest(dir)).rejects.toThrow();
});

test("leaves UI-only packages to the client", async () => {
  await expect(
    WasmServerHost.load(dir, { id: "ui", wasm: { abi: 1, ui: "ui.wasm" } }),
  ).resolves.toBeUndefined();
});

test("a dual-role file can declare RPCs in managerActions", async () => {
  await writeFile(
    path.join(dir, "guest.wasm"),
    binary({ discovery: '{"error":"Unknown method"}' }),
  );
  host = await WasmServerHost.load(dir, {
    ...manifest,
    wasm: { abi: 1, ui: "guest.wasm", server: "guest.wasm" },
    managerActions: {
      read: { rpc: true, input: { type: "object", properties: {} } },
      hidden: { rpc: false, input: { type: "object" } },
    },
  });
  expect(await host!.call("read", {})).toEqual({ value: 42 });
  await expect(host!.call("hidden", {})).rejects.toThrow("Unknown");
});

test.skipIf(process.platform === "win32")("rejects an escaping symlink", async () => {
  await symlink(import.meta.filename, path.join(dir, "guest.wasm"));
  await expect(WasmServerHost.load(dir, manifest)).rejects.toThrow("outside plugin");
});

test("loads and writes a 60 KiB settings map and passes it to a guest", async () => {
  const aliases = Object.fromEntries(
    Array.from({ length: 6 }, (_, i) => ["prompt" + i, "é".repeat(5 * 1024)]),
  );
  const discovery = JSON.stringify({
    output: { methods: ["read"], stringMap: { id: "aliases", watch: "alias.watch" } },
  });
  await writeFile(path.join(dir, "guest.wasm"), binary({ discovery, memory: [1, 2, ...leb(256)] }));
  host = await WasmServerHost.load(
    dir,
    manifest,
    dir,
    undefined,
    new PluginSettingsStore(dir, () => {}),
  );
  const initial = await host!.call("settings.aliases.read", {});
  const write = await host!.call("settings.aliases.write", {
    revision: (initial as { revision: string }).revision,
    values: { aliases },
  });
  expect(write).toMatchObject({ status: "saved" });
  expect(await host!.call("settings.aliases.read", {})).toMatchObject({ values: { aliases } });
  expect(await host!.call("read", { aliases })).toEqual({ value: 42 });

  const revision = (write as { revision: string }).revision;
  const limit = 512 * 1024;
  const full = "x".repeat(limit - Buffer.byteLength('{"a":""}'));
  for (const invalid of [
    { a: full + "x" },
    Object.fromEntries(Array.from({ length: 257 }, (_, i) => ["a" + i, "x"])),
  ]) {
    expect(
      await host!.call("settings.aliases.write", { revision, values: { aliases: invalid } }),
    ).toMatchObject({ status: "invalid", error: expect.stringContaining("512 KiB") });
  }
  expect(
    await host!.call("settings.aliases.write", { revision, values: { aliases: { a: full } } }),
  ).toMatchObject({ status: "saved" });
});

test("rejects malformed and oversized files", async () => {
  await expect(load(Uint8Array.of(0, 1, 2))).rejects.toThrow(/WASM/);
  await expect(load(new Uint8Array(512 * 1024 + 1))).rejects.toThrow("oversized");
});

test.each([
  [binary({ memory: [0, 1] }), /bounded/],
  [binary({ memory: [1, 1, ...leb(257)] }), /bounded/],
  [binary({ start: true }), /start function/],
  [binary({ imported: "other" }), /Forbidden/],
  [binary({ imported: "hexu_host_now_ms" }), /signature/],
  [binary({ input: 65535 }), /out of bounds/],
  [binary({ badLoad: trap }), /WASM/],
  [binary({ badLoad: i64(0) }), /length/],
  [binary({ badLoad: i64(512 * 1024 + 1) }), /length/],
  [binary({ badLoad: i64(65535 * 2 ** 32 + 2) }), /out of bounds/],
  [binary({ discovery: "{" }), /JSON/],
  [binary({ discovery: Uint8Array.of(255) }), /UTF-8|utf-8/],
  [binary({ discovery: '{"output":{},"error":"ambiguous"}' }), /response/],
  [binary({ discovery: '{"output":' + "[".repeat(40) + "]".repeat(40) + "}" }), /output/],
  [binary({ discovery: '{"output":{"methods":["hexu.actions.tool"]}}' }), /Invalid/],
  [binary({ discovery: '{"output":{"methods":["read","read"]}}' }), /Duplicate/],
  [
    binary({
      discovery:
        '{"output":{"tools":[{"name":"x","method":"x","description":"X","inputSchema":{"type":"object","properties":{"x":{"type":"string","pattern":"x"}}}}]}}',
    }),
    /pattern/,
  ],
] as const)("rejects invalid guest %#", async (bytes, error) => {
  await expect(load(bytes)).rejects.toThrow(error);
});

test.each([
  [trap, /unreachable/],
  [[...i32(65535), 0x28, 2, 0, 0x1a, ...i64(1)], /bounds/],
  [[...i32(1), ...i32(65535), ...i32(2), 0x10, 0, ...i64(1)], /bounds/],
  [spin, /timed out/],
] as [number[], RegExp][])("recovers after a bad call %#", async (badCall, error) => {
  const guest = await load(binary({ badCall, imported: "hexu_host_log" }));
  await expect(guest.call("read", "€".repeat(175_000))).rejects.toThrow("too large");
  await expect(guest.call("fail", {})).rejects.toThrow(error);
  expect(await guest.call("read", {})).toEqual({ value: 42 });
});

test("commits no KV writes after an invalid response or a trap", async () => {
  const set = [...i32(0), ...i32(1), ...i32(1), ...i32(1), 0x10, 0, 0x1a];
  for (const failed of [trap, i64(1)]) {
    const guest = await load(
      binary({ imported: "hexu_host_kv_set", badCall: [...set, ...failed] }),
    );
    await expect(guest.call("fail", {})).rejects.toThrow();
    await expect(readFile(path.join(dir, "wasm-kv.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await guest.close();
  }
});

test("aborts execution and bounds shutdown", async () => {
  const guest = await load(binary({ badCall: spin, shutdown: spin }));
  const controller = new AbortController();
  const pending = guest.call("fail", {}, controller.signal);
  setTimeout(() => controller.abort(new Error("cancelled")), 50);
  await expect(pending).rejects.toThrow("cancelled");
  expect(await guest.call("read", {})).toEqual({ value: 42 });
  await guest.close();
  await expect(guest.call("read", {})).rejects.toThrow("stopped");
});

test("validates manifest events declarations and preserves managerSummary", async () => {
  await writeFile(
    path.join(dir, "paseo-plugin.json"),
    JSON.stringify({
      id: "probe",
      wasm: { abi: 1, server: "guest.wasm" },
      events: {
        publishes: ["custom.probe.*"],
        subscribes: [{ pattern: "agent.turn.*", maxBatch: 16 }],
      },
      managerSummary: { title: "Probe" },
    }),
  );
  const parsed = await readPluginManifest(dir);
  expect(parsed.events?.publishes).toEqual(["custom.probe.*"]);
  expect(parsed.events?.subscribes).toEqual([{ pattern: "agent.turn.*", maxBatch: 16 }]);
  expect(parsed.managerSummary).toEqual({ title: "Probe" });

  // Reserved namespace publish declaration is rejected fail-closed.
  await writeFile(
    path.join(dir, "paseo-plugin.json"),
    JSON.stringify({
      id: "probe",
      wasm: { abi: 1, server: "guest.wasm" },
      events: { publishes: ["agent.turn.*"] },
    }),
  );
  await expect(readPluginManifest(dir)).rejects.toThrow(/custom\.probe\.\*/);
});

test("dispatches event micro-batches through hexu_eval_v1 using the standard 1-key output envelope", async () => {
  const eventReply =
    '{"output":{"ackSeq":7,"emit":[{"topic":"custom.probe.seen","payload":{"count":1}}]}}';
  const manifestData = Buffer.from(greeting);
  const replyData = Buffer.from(eventReply);
  const answer = (ptr: number, len: number) => i64(ptr * 2 ** 32 + len);
  // Check byte at input+2: '{"method":...' has 'm' (109), '{"kind":"event"...' has 'k' (107).
  const keyChar = [...i32(16384 + 2), 0x2d, 0, 0];
  const evalBody = body(
    ...keyChar,
    ...i32(107),
    0x46,
    0x04,
    0x40, // k: kind=event
    ...answer(manifestData.length, replyData.length),
    0x0f,
    0x0b,
    ...answer(0, manifestData.length),
  );
  const wasmBytes = Uint8Array.from([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...section(1, 3, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7e, 0x60, 0, 0),
    ...section(3, 3, 0, 1, 2),
    ...section(5, 1, 1, 1, 2),
    ...section(
      7,
      4,
      ...name("memory"),
      2,
      0,
      ...name("hexu_input_v1"),
      0,
      0,
      ...name("hexu_eval_v1"),
      0,
      1,
      ...name("hexu_server_shutdown"),
      0,
      2,
    ),
    ...section(10, 3, ...body(...i32(16384)), ...evalBody, ...body()),
    ...section(11, 1, 0, ...i32(0), 0x0b, ...vector([...manifestData, ...replyData])),
  ]);

  const guest = await load(wasmBytes);
  const result = await guest.dispatchEvents("sub-1", [
    {
      seq: 7,
      eventId: "evt_7",
      topic: "agent.turn.finished",
      source: { kind: "daemon" },
      occurredAtMs: 1700000000000,
      schemaVersion: 1,
      redaction: "metadata_only",
      payload: { status: "idle" },
    },
  ]);

  expect(result.ackSeq).toBe(7);
  expect(result.emit).toEqual([{ topic: "custom.probe.seen", payload: { count: 1 } }]);

  // Rejects ackSeq exceeding batch max seq (7 > 5) fail-closed before committing KV state.
  await expect(
    guest.dispatchEvents("sub-1", [
      {
        seq: 5,
        eventId: "evt_5",
        topic: "agent.turn.finished",
        source: { kind: "daemon" },
        occurredAtMs: 1700000000000,
        schemaVersion: 1,
        redaction: "metadata_only",
        payload: { status: "idle" },
      },
    ]),
  ).rejects.toThrow(/must acknowledge an event in the batch/);

  // Explicit lag control delivery works via the same single serial lane.
  const lagResult = await guest.dispatchLagControl("sub-1", {
    kind: "lagged",
    reason: "slow_consumer",
    busEpoch: "epoch-1",
    dropped: 3,
    nextSeq: 8,
    resyncRequired: true,
    lagCounter: 1,
    resyncToken: "tok-1",
  });
  expect(lagResult.ackSeq).toBe(7);
});

test.each([
  ["missing ACK", { emit: [] }, undefined, /ackSeq/],
  ["zero progress", { ackSeq: 6 }, undefined, /ackSeq/],
  ["invalid topic", { ackSeq: 7, emit: [{ topic: "bad.*" }] }, undefined, /Invalid segment/],
  [
    "oversize emit",
    {
      ackSeq: 7,
      emit: [{ topic: "custom.probe.large", payload: Array(20).fill("é".repeat(900)) }],
    },
    undefined,
    /size|bytes/i,
  ],
  [
    "stale incarnation",
    { ackSeq: 7 },
    () => {
      throw new Error("incarnation changed");
    },
    /incarnation/,
  ],
  [
    "hop limit",
    { ackSeq: 7, emit: [{ topic: "custom.probe.deep" }] },
    () => {
      const bus = new DaemonEventBus({ maxCausalDepth: 1 });
      bus.registerPluginPolicy("probe", { publishes: ["custom.probe.>"] });
      bus.validatePublish({
        topic: "custom.probe.deep",
        source: { kind: "plugin", pluginId: "probe" },
        causalDepth: 2,
      });
    },
    /causal hop depth/i,
  ],
] as const)("leaves KV unchanged after %s", async (_label, output, validate, error) => {
  const statePath = path.join(dir, "wasm-kv.json");
  const originalState = '[["count","1"]]';
  await writeFile(statePath, originalState);
  const guest = await load(binary());
  const exchange = vi
    .spyOn(guest as unknown as { exchange: () => Promise<WasmReply> }, "exchange")
    .mockResolvedValue({
      response: JSON.stringify({ output }),
      state: '[["count","2"]]',
    });
  try {
    await expect(
      guest.dispatchEvents(
        "sub-1",
        [
          {
            seq: 7,
            eventId: "evt_7",
            topic: "agent.turn.finished",
            source: { kind: "daemon" },
            occurredAtMs: 0,
            schemaVersion: 1,
            redaction: "metadata_only",
            payload: {},
          },
        ],
        undefined,
        validate,
      ),
    ).rejects.toThrow(error);
    expect(await readFile(statePath, "utf8")).toBe(originalState);
  } finally {
    exchange.mockRestore();
  }
});
