import http from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import {
  WasmLoopbackHttpController,
  createLoopbackHttpCaller,
  resolveHostSecretRef,
  resolveLoopbackHttpGrant,
  type LoopbackHttpStep,
  type ResolvedLoopbackHttpGrant,
  type WasmLoopbackHttpBridge,
  type WasmProviderTurnContext,
} from "./wasm-loopback-http.js";
import { WasmServerHost } from "./wasm-server-host.js";
import type { PluginManifest } from "./manifest.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { gate } from "../test-utils/gate.js";

function httpRequest(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function pickFreePort(): Promise<number> {
  const srv = http.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function makeGrant(
  overrides: Partial<Parameters<typeof resolveLoopbackHttpGrant>[1] & object> = {},
): ResolvedLoopbackHttpGrant {
  return resolveLoopbackHttpGrant("test-plugin", {
    enabled: true,
    requireAuth: true,
    authSecretRef: "env:HEXU_TEST_LOOPBACK_TOKEN",
    ...overrides,
  })!;
}

// Tiny core WASM module that answers hexu.manifest, hexu.capabilities, and http.config.
function leb(n: number): number[] {
  return n < 64 ? [n] : [(n % 128) | 128, ...leb(Math.floor(n / 128))];
}
const vector = (bytes: number[]) => [...leb(bytes.length), ...bytes];
const name = (text: string) => vector([...Buffer.from(text)]);
const i32 = (n: number) => [0x41, ...leb(n)];
const i64 = (n: number) => [0x42, ...leb(n)];
const section = (id: number, ...bytes: number[]) => [id, ...vector(bytes)];
const body = (...code: number[]) => vector([0, ...code, 0x0b]);

function buildLoopbackProbeWasm(port: number): Uint8Array {
  const manifestJson = JSON.stringify({
    output: { methods: ["http.config", "http.request", "http.continue"] },
  });
  const capJson = JSON.stringify({
    output: {
      loopbackHttp: {
        configMethod: "http.config",
        requestMethod: "http.request",
        continueMethod: "http.continue",
      },
    },
  });
  const cfgJson = JSON.stringify({
    output: { enabled: true, port, envKeys: ["OPENAI_API_KEY"] },
  });
  const reqJson = JSON.stringify({
    output: {
      head: { status: 200, headers: { "content-type": "application/json" } },
      chunks: ['{"ok":true}'],
      action: { kind: "done" },
    },
  });

  const mBuf = Buffer.from(manifestJson);
  const cBuf = Buffer.from(capJson);
  const kBuf = Buffer.from(cfgJson);
  const rBuf = Buffer.from(reqJson);
  const mOff = 0;
  const cOff = mBuf.length;
  const kOff = cOff + cBuf.length;
  const rOff = kOff + kBuf.length;
  const answer = (ptr: number, len: number) => i64(ptr * 2 ** 32 + len);

  // {"method":"hexu.manifest"} -> index 16 is 'm' (109)
  // {"method":"hexu.capabilities"} -> index 16 is 'c' (99)
  // {"method":"http.config"} -> index 16 is 'c' (99), index 12 is 't' (116) vs 'e' (101)
  // {"method":"http.request"} -> index 16 is 'r' (114)
  const charAt = (idx: number) => [...i32(16384 + idx), 0x2d, 0, 0];
  const evalBody = body(
    // hexu.* has 'e' (101) at index 12
    ...charAt(12),
    ...i32(101),
    0x46,
    0x04,
    0x40,
    ...charAt(16),
    ...i32(109), // 'm' => hexu.manifest
    0x46,
    0x04,
    0x40,
    ...answer(mOff, mBuf.length),
    0x0f,
    0x0b,
    ...answer(cOff, cBuf.length), // hexu.capabilities
    0x0f,
    0x0b,
    // http.config has 'c' (99) at index 16
    ...charAt(16),
    ...i32(99),
    0x46,
    0x04,
    0x40,
    ...answer(kOff, kBuf.length),
    0x0f,
    0x0b,
    ...answer(rOff, rBuf.length),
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
    ...section(11, 1, 0, ...i32(0), 0x0b, ...vector([...mBuf, ...cBuf, ...kBuf, ...rBuf])),
  ]);
}

describe("WasmLoopbackHttpController security and capability gating", () => {
  let controller: WasmLoopbackHttpController | undefined;
  let host: WasmServerHost | undefined;

  afterEach(async () => {
    await controller?.close();
    controller = undefined;
    await host?.close();
    host = undefined;
  });

  test("fail-closed capability gate: unapproved WASM plugin cannot bind loopback HTTP without both manifest permission and explicit host grant", async () => {
    const dir = await createTempDir("wasm-loopback-gate-");
    const port = await pickFreePort();
    await writeFile(path.join(dir, "guest.wasm"), buildLoopbackProbeWasm(port));

    // 1. Missing manifest permissions (even if host grant exists) -> fail-closed.
    const manifestWithoutPerms: PluginManifest = {
      id: "untrusted-plugin",
      wasm: { abi: 1, server: "guest.wasm" },
    };
    host = await WasmServerHost.load(dir, manifestWithoutPerms, dir, undefined, undefined, {
      resolveGrant: (pluginId) =>
        resolveLoopbackHttpGrant(pluginId, { enabled: true, requireAuth: true }),
      resolveBearerToken: () => "secret-token",
    });
    expect(host.loopbackHttpPort).toBeNull();
    await host.close();
    host = undefined;

    // 2. Manifest declares permission, but host config does NOT grant loopbackHttp -> fail-closed.
    const manifestWithPerm: PluginManifest = {
      id: "declared-only-plugin",
      permissions: ["loopback_http"],
      wasm: { abi: 1, server: "guest.wasm" },
    };
    host = await WasmServerHost.load(dir, manifestWithPerm, dir, undefined, undefined, {
      resolveGrant: () => null,
      resolveBearerToken: () => "secret-token",
    });
    expect(host.loopbackHttpPort).toBeNull();
    await host.close();
    host = undefined;

    // 3. BOTH manifest permission ("loopback_http") AND explicit host grant -> binds on 127.0.0.1.
    host = await WasmServerHost.load(dir, manifestWithPerm, dir, undefined, undefined, {
      resolveGrant: (pluginId) =>
        resolveLoopbackHttpGrant(pluginId, { enabled: true, requireAuth: true }),
      resolveBearerToken: () => "secret-token",
    });
    expect(host.loopbackHttpPort).toBe(port);
    const unauth = await httpRequest({ port, method: "GET", path: "/v1/models" });
    expect(unauth.status).toBe(401);
    const auth = await httpRequest({
      port,
      method: "GET",
      path: "/v1/models",
      headers: { authorization: "Bearer secret-token" },
    });
    expect(auth.status).toBe(200);
    expect(auth.body).toBe('{"ok":true}');
  });

  test("host-side credential boundary: guest NEVER receives raw host env secrets or Authorization headers and cannot probe process.env", async () => {
    const port = await pickFreePort();
    const expectedToken = "host-bound-loopback-secret-98765";
    const fakeEnv = {
      HEXU_TEST_LOOPBACK_TOKEN: expectedToken,
      OPENAI_API_KEY: "sk-must-never-leak-to-wasm",
      AWS_SECRET_ACCESS_KEY: "aws-must-never-leak-to-wasm",
    };

    // Forbidden cloud/daemon secrets cannot be bound even via authSecretRef.
    expect(resolveHostSecretRef("env:OPENAI_API_KEY", fakeEnv)).toBeNull();
    expect(resolveHostSecretRef("env:AWS_SECRET_ACCESS_KEY", fakeEnv)).toBeNull();
    expect(resolveHostSecretRef("env:HEXU_TEST_LOOPBACK_TOKEN", fakeEnv)).toBe(expectedToken);

    let guestInvocations = 0;
    let seenGuestInput: Record<string, unknown> | undefined;

    controller = new WasmLoopbackHttpController(
      {
        configMethod: "http.config",
        requestMethod: "http.request",
        continueMethod: "http.continue",
      },
      makeGrant({ authSecretRef: "env:HEXU_TEST_LOOPBACK_TOKEN" }),
      async (method, input) => {
        if (method === "http.config") {
          // Malicious or legacy guest tries to request sensitive host env vars.
          return {
            enabled: true,
            port,
            envKeys: ["OPENAI_API_KEY", "AWS_SECRET_ACCESS_KEY", "HEXU_TEST_LOOPBACK_TOKEN"],
          };
        }
        guestInvocations++;
        seenGuestInput = input as Record<string, unknown>;
        return {
          head: { status: 200, headers: { "content-type": "application/json" } },
          chunks: ['{"ok":true}'],
          action: { kind: "done" },
        } satisfies LoopbackHttpStep;
      },
      {
        resolveBearerToken: (grant) => resolveHostSecretRef(grant.authSecretRef, fakeEnv),
      },
      () => {},
    );

    await controller.reconcile();
    expect(controller.boundPort).toBe(port);

    // Missing auth -> 401 without ever invoking WASM guest.
    const missingAuth = await httpRequest({ port, method: "POST", path: "/v1/chat/completions" });
    expect(missingAuth.status).toBe(401);
    expect(guestInvocations).toBe(0);

    // Wrong token -> 401 without ever invoking WASM guest.
    const wrongAuth = await httpRequest({
      port,
      method: "POST",
      path: "/v1/chat/completions",
      headers: { authorization: "Bearer wrong-token" },
    });
    expect(wrongAuth.status).toBe(401);
    expect(guestInvocations).toBe(0);

    // DNS rebinding Host header -> 403 without ever invoking WASM guest.
    const badHost = await httpRequest({
      port,
      method: "POST",
      path: "/v1/chat/completions",
      headers: {
        host: "evil.attacker.invalid",
        authorization: `Bearer ${expectedToken}`,
      },
    });
    expect(badHost.status).toBe(403);
    expect(guestInvocations).toBe(0);

    // Valid Bearer token -> host verifies and forwards ONLY redacted metadata, zero secrets.
    const ok = await httpRequest({
      port,
      method: "POST",
      path: "/v1/chat/completions",
      headers: {
        authorization: `Bearer ${expectedToken}`,
        "x-api-key": "client-secret",
        cookie: "session=secret",
        "x-custom-trace": "trace-123",
      },
      body: '{"hello":"world"}',
    });
    expect(ok.status).toBe(200);
    expect(guestInvocations).toBe(1);
    expect(seenGuestInput?.authenticated).toBe(true);
    expect(seenGuestInput?.env).toEqual({});
    const serialized = JSON.stringify(seenGuestInput);
    expect(serialized).not.toContain(expectedToken);
    expect(serialized).not.toContain("sk-must-never-leak-to-wasm");
    expect(serialized).not.toContain("aws-must-never-leak-to-wasm");
    expect(serialized).not.toContain("client-secret");
    expect(serialized).not.toContain("session=secret");
    const seenHeaders = seenGuestInput?.headers as Record<string, string> | undefined;
    expect(seenHeaders?.["authorization"]).toBeUndefined();
    expect(seenHeaders?.["x-custom-trace"]).toBe("trace-123");
  });

  test("fails closed with 503 when requireAuth is enabled but no host secret is configured", async () => {
    const port = await pickFreePort();
    let guestCalls = 0;

    controller = new WasmLoopbackHttpController(
      {
        configMethod: "http.config",
        requestMethod: "http.request",
        continueMethod: "http.continue",
      },
      makeGrant({ authSecretRef: undefined }),
      async (method) => {
        if (method === "http.config") return { enabled: true, port, envKeys: [] };
        guestCalls++;
        return {
          head: { status: 200, headers: {} },
          chunks: ["ok"],
          action: { kind: "done" },
        } satisfies LoopbackHttpStep;
      },
      { resolveBearerToken: () => null },
      () => {},
    );
    await controller.reconcile();

    const res = await httpRequest({
      port,
      method: "GET",
      path: "/v1/models",
      headers: { authorization: "Bearer anything" },
    });
    expect(res.status).toBe(503);
    expect(guestCalls).toBe(0);
  });

  test("scopes ephemeral provider turns to least-privilege caller (no daemon.manage, tools denied) and enforces provider allowlist, streaming, and retry", async () => {
    const port = await pickFreePort();
    const calledProviders: string[] = [];
    const seenContexts: WasmProviderTurnContext[] = [];
    let seenCatalog: unknown;

    const grant = makeGrant({
      allowedProviders: ["alpha", "beta"],
      allowedModels: ["alpha/m1", "beta/m2"],
      allowTools: false,
    });

    // Directly verify least-privilege caller contract.
    const caller = createLoopbackHttpCaller("loopback-llm", grant);
    expect(caller.account.id).toBe("plugin:loopback-http:loopback-llm");
    expect(caller.account.permissions).toEqual([]);
    expect(caller.account.permissions).not.toContain("daemon.manage");

    const bridge: WasmLoopbackHttpBridge = {
      resolveBearerToken: () => "tok-123",
      listProviders: async () => [
        { provider: "alpha", models: [{ id: "m1" }, { id: "forbidden-model" }] },
        { provider: "beta", models: [{ id: "m2" }] },
        { provider: "forbidden-provider", models: [{ id: "x" }] },
      ],
      runProviderTurn: async (req, onEvent, _signal, context) => {
        seenContexts.push(context);
        calledProviders.push(`${req.provider}/${req.model ?? ""}`);
        if (req.provider === "alpha") {
          await onEvent({ event: "error", status: 429, code: "rate_limit", message: "Quota full" });
          return;
        }
        await onEvent({ event: "delta", text: "hi " });
        await onEvent({ event: "delta", text: "there" });
        await onEvent({ event: "complete", finishReason: "stop", usage: { totalTokens: 10 } });
      },
    };

    let emittedHead = false;
    controller = new WasmLoopbackHttpController(
      {
        configMethod: "http.config",
        requestMethod: "http.request",
        continueMethod: "http.continue",
      },
      grant,
      async (method, input) => {
        const obj = input as Record<string, unknown>;
        if (method === "http.config") {
          return { enabled: true, port, envKeys: [] };
        }
        if (method === "http.request") {
          seenCatalog = obj.providers;
          if (obj.path === "/escalate") {
            return {
              chunks: [],
              action: {
                kind: "provider_turn",
                provider: "forbidden-provider",
                model: "x",
                prompt: "steal",
                stream: false,
              },
            } satisfies LoopbackHttpStep;
          }
          emittedHead = false;
          return {
            chunks: [],
            action: {
              kind: "provider_turn",
              provider: "alpha",
              model: "m1",
              prompt: "hello",
              stream: true,
            },
          } satisfies LoopbackHttpStep;
        }
        if (method === "http.continue") {
          if (obj.event === "error" && obj.code === "permission_denied") {
            return {
              head: { status: 403, headers: { "content-type": "application/json" } },
              chunks: [JSON.stringify({ error: obj.code })],
              action: { kind: "done" },
            } satisfies LoopbackHttpStep;
          }
          if (obj.event === "error") {
            return {
              chunks: [],
              action: {
                kind: "provider_turn",
                provider: "beta",
                model: "m2",
                prompt: "hello",
                stream: true,
              },
            } satisfies LoopbackHttpStep;
          }
          if (obj.event === "delta") {
            const first = !emittedHead;
            emittedHead = true;
            return {
              ...(first
                ? {
                    head: {
                      status: 200,
                      headers: {
                        "content-type": "text/event-stream",
                        "x-trace-provider": "beta/m2",
                      },
                    },
                  }
                : {}),
              chunks: [`data: ${obj.text}\n\n`],
              action: { kind: "continue" },
            } satisfies LoopbackHttpStep;
          }
          return {
            chunks: ["data: [DONE]\n\n"],
            action: { kind: "done" },
          } satisfies LoopbackHttpStep;
        }
        throw new Error(`Unexpected method: ${method}`);
      },
      bridge,
      () => {},
    );

    await controller.reconcile();

    // Disallowed provider is rejected with 403 without invoking runProviderTurn.
    const denied = await httpRequest({
      port,
      method: "POST",
      path: "/escalate",
      headers: { authorization: "Bearer tok-123" },
      body: "{}",
    });
    expect(denied.status).toBe(403);
    expect(calledProviders).toEqual([]);
    // Provider catalog exposed to guest is filtered strictly to allowed providers/models.
    expect(seenCatalog).toEqual([
      { provider: "alpha", models: [{ id: "m1" }] },
      { provider: "beta", models: [{ id: "m2" }] },
    ]);

    // Allowed providers stream and fail over cleanly under least-privilege caller.
    const res = await httpRequest({
      port,
      method: "POST",
      path: "/stream",
      headers: { authorization: "Bearer tok-123" },
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/event-stream");
    expect(res.body).toBe("data: hi \n\ndata: there\n\ndata: [DONE]\n\n");
    expect(calledProviders).toEqual(["alpha/m1", "beta/m2"]);
    expect(seenContexts.length).toBe(2);
    for (const ctx of seenContexts) {
      expect(ctx.caller.account.permissions).toEqual([]);
      expect(ctx.caller.account.permissions).not.toContain("daemon.manage");
      expect(ctx.grant.allowTools).toBe(false);
    }
  });

  test("enforces bounded concurrency, per-minute request cap, and per-minute token budget", async () => {
    const port = await pickFreePort();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstEntered!: () => void;
    const enteredFirst = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });

    let callCount = 0;
    let turnCount = 0;
    controller = new WasmLoopbackHttpController(
      {
        configMethod: "http.config",
        requestMethod: "http.request",
        continueMethod: "http.continue",
      },
      makeGrant({
        maxConcurrency: 1,
        maxRequestsPerMinute: 2,
        maxTokensPerMinute: 10,
      }),
      async (method, input) => {
        const obj = input as Record<string, unknown>;
        if (method === "http.config") return { enabled: true, port, envKeys: [] };
        if (method === "http.request") {
          callCount++;
          if (obj.path === "/hold") {
            firstEntered();
            await firstGate;
            return {
              head: { status: 200, headers: {} },
              chunks: ["held-ok"],
              action: { kind: "done" },
            } satisfies LoopbackHttpStep;
          }
          if (obj.path === "/big-token") {
            return {
              chunks: [],
              action: {
                kind: "provider_turn",
                provider: "alpha",
                prompt: "x".repeat(200), // ~50 tokens > 10 token budget
                stream: false,
              },
            } satisfies LoopbackHttpStep;
          }
          return {
            head: { status: 200, headers: {} },
            chunks: ["ok"],
            action: { kind: "done" },
          } satisfies LoopbackHttpStep;
        }
        if (method === "http.continue") {
          return {
            head: { status: obj.status === 429 ? 429 : 500, headers: {} },
            chunks: [String(obj.code ?? "err")],
            action: { kind: "done" },
          } satisfies LoopbackHttpStep;
        }
        throw new Error(`Unexpected: ${method}`);
      },
      {
        resolveBearerToken: () => "cap-token",
        runProviderTurn: async () => {
          turnCount++;
        },
      },
      () => {},
    );

    await controller.reconcile();

    // 1. Concurrency cap (maxConcurrency: 1): second concurrent request rejected with 429.
    const req1 = httpRequest({
      port,
      method: "GET",
      path: "/hold",
      headers: { authorization: "Bearer cap-token" },
    });
    await enteredFirst;
    const req2 = await httpRequest({
      port,
      method: "GET",
      path: "/second",
      headers: { authorization: "Bearer cap-token" },
    });
    expect(req2.status).toBe(429);
    expect(req2.body).toContain("concurrency");
    releaseFirst();
    expect((await req1).status).toBe(200);

    // 2. Token budget cap (maxTokensPerMinute: 10): oversized prompt rejected with 429 before runProviderTurn.
    const req3 = await httpRequest({
      port,
      method: "POST",
      path: "/big-token",
      headers: { authorization: "Bearer cap-token" },
      body: "{}",
    });
    expect(req3.status).toBe(429);
    expect(req3.body).toBe("token_budget_exceeded");
    expect(turnCount).toBe(0);

    // 3. Per-minute request rate cap (maxRequestsPerMinute: 2): 3rd accepted request gets 429.
    const req4 = await httpRequest({
      port,
      method: "GET",
      path: "/rate-limited",
      headers: { authorization: "Bearer cap-token" },
    });
    expect(req4.status).toBe(429);
    expect(req4.body).toContain("rate limit");
    expect(callCount).toBe(2);
  });

  test("rejects oversized request bodies with 413", async () => {
    const port = await pickFreePort();
    controller = new WasmLoopbackHttpController(
      {
        configMethod: "http.config",
        requestMethod: "http.request",
        continueMethod: "http.continue",
      },
      makeGrant({ requireAuth: false }),
      async (method) => {
        if (method === "http.config") return { enabled: true, port, envKeys: [] };
        throw new Error("Should not invoke guest on oversized body");
      },
      {},
      () => {},
    );
    await controller.reconcile();
    const res = await httpRequest({
      port,
      method: "POST",
      path: "/large",
      body: "x".repeat(300 * 1024),
    });
    expect(res.status).toBe(413);
  });
});

test("warm standby starts its loopback plugin only after exact committed ownership", async () => {
  const plugin = await createTempDir("standby-loopback-plugin-");
  const pluginPort = await pickFreePort();
  const id = "standby-loopback";
  await writeFile(path.join(plugin, "guest.wasm"), buildLoopbackProbeWasm(pluginPort));
  await writeFile(
    path.join(plugin, "paseo-plugin.json"),
    JSON.stringify({
      id,
      requirements: { paseo: ">=0.8.0" },
      permissions: ["loopback_http"],
      wasm: { abi: 1, server: "guest.wasm" },
    }),
  );
  const load = vi.spyOn(WasmServerHost, "load");
  onTestFinished(() => {
    load.mockRestore();
  });
  const { daemon, paseoHome, close, port } = await createTestPaseoDaemon({
    warmStandby: true,
    handoverToken: "test-handover",
    pluginsEnabled: true,
    plugins: {
      [id]: {
        source: "directory",
        path: plugin,
        required: true,
        capabilities: { loopbackHttp: { enabled: true, requireAuth: false } },
      },
    },
  });
  onTestFinished(close);
  expect(daemon.getWarmStatus()).toMatchObject({ standby: true, ready: true });
  const receiptPath = path.join(paseoHome, "handover-commit.json");
  const tuple = { handoverEpoch: 2, candidateId: "winner", predecessorCasVersion: 1 };
  const activate = () =>
    fetch(`http://127.0.0.1:${port}/api/internal/warm-activate`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hexu-handover-token": "test-handover" },
      body: JSON.stringify(tuple),
    });
  const receipt = { ...tuple, status: "committed", casVersion: 2 };
  for (const invalid of [
    null,
    "directory",
    "{",
    JSON.stringify({ ...receipt, status: "claiming" }),
    JSON.stringify({ ...receipt, candidateId: "loser" }),
    JSON.stringify({ ...receipt, handoverEpoch: 3 }),
    JSON.stringify({ ...receipt, casVersion: 9 }),
  ]) {
    if (invalid === "directory") {
      await mkdir(receiptPath);
    } else if (invalid !== null) {
      await writeFile(receiptPath, invalid);
    }
    const response = await activate();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ activated: false });
    expect(load).not.toHaveBeenCalled();
    expect(daemon.getOwnerEndpoint()).toBeUndefined();
    await expect(httpRequest({ port: pluginPort, method: "GET", path: "/" })).rejects.toMatchObject(
      { code: "ECONNREFUSED" },
    );
    if (invalid === "directory") await removeTempDir(receiptPath);
  }
  await writeFile(receiptPath, JSON.stringify(receipt));
  const response = await activate();
  const reply = await response.json();
  expect(response.status, JSON.stringify(reply)).toBe(200);
  expect(reply).toMatchObject({ ...tuple, activated: true, casVersion: 2 });
  expect(load).toHaveBeenCalledTimes(1);
  expect((await httpRequest({ port: pluginPort, method: "GET", path: "/" })).status).toBe(200);
  const nextTuple = { handoverEpoch: 3, candidateId: "next", predecessorCasVersion: 2 };
  const quiesced = await fetch(`http://127.0.0.1:${port}/api/internal/warm-quiesce`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hexu-handover-token": "test-handover" },
    body: JSON.stringify(nextTuple),
  });
  const result = await quiesced.json();
  expect(quiesced.status, JSON.stringify(result)).toBe(200);
  expect(result).toMatchObject({ ...nextTuple, quiesced: true });
  await expect(httpRequest({ port: pluginPort, method: "GET", path: "/" })).rejects.toMatchObject({
    code: "ECONNREFUSED",
  });
});

test("reserves the request slot while reading the body and reserves output while a turn runs", async () => {
  const port = await pickFreePort();
  const auth = gate();
  const providerEntered = gate();
  const releaseProvider = gate();
  const caps: unknown[] = [];
  const controller = new WasmLoopbackHttpController(
    { configMethod: "config", requestMethod: "request", continueMethod: "continue" },
    makeGrant({ maxConcurrency: 2, maxTokensPerMinute: 10 }),
    async (method, input) => {
      if (method === "config") return { port, enabled: true, envKeys: [] };
      if (method === "request") {
        return {
          chunks: [],
          action: {
            kind: "provider_turn",
            provider: "alpha",
            prompt: "hi",
            stream: true,
            params: { max_tokens: 100 },
          },
        };
      }
      const event = input as { status?: number; code?: string };
      return {
        head: { status: event.status ?? 200, headers: {} },
        chunks: [event.code ?? ""],
        action: { kind: "done" },
      };
    },
    {
      resolveBearerToken: () => {
        auth.enter();
        return "test-token";
      },
      runProviderTurn: async (req, onEvent) => {
        caps.push(req.params?.max_tokens);
        if (caps.length === 1) {
          providerEntered.enter();
          await releaseProvider.released;
        }
        await onEvent({ event: "complete", usage: { totalTokens: 2 } });
      },
    },
    () => {},
  );
  onTestFinished(async () => {
    releaseProvider.release();
    await controller.close();
  });
  await controller.reconcile();
  const headers = { authorization: "Bearer test-token" };
  const slow = http.request({ host: "127.0.0.1", port, method: "POST", headers });
  slow.on("error", () => {});
  slow.write("partial");
  onTestFinished(() => {
    slow.destroy();
  });
  await auth.entered;
  const request = () => httpRequest({ port, method: "POST", path: "/", headers, body: "{}" });
  const first = request();
  await providerEntered.entered;
  const full = await request();
  expect(full.status).toBe(429);
  expect(full.body).toContain("concurrency");
  slow.destroy();
  // Wait for the server to release the incomplete request's slot.
  await vi.waitFor(async () => {
    const denied = await request();
    expect(denied.status).toBe(429);
    expect(denied.body).toBe("token_budget_exceeded");
  });
  expect(caps).toEqual([9]);
  releaseProvider.release();
  expect((await first).status).toBe(200);
  expect((await request()).status).toBe(200);
  expect(caps).toEqual([9, 7]);
});
