import { fork, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  normalizeContributionId,
  type BridgeActionInput,
  type BridgeCommandMeta,
  type BridgeEffect,
  type BridgeMetadata,
  type BridgeRenderInput,
  type BridgeRenderResponse,
  type BridgeScreenMeta,
} from "./types.js";
import { sanitizeBridgePayload, sanitizeEffects } from "./sanitize.js";
import { UI_GUEST_ARG, type WasmUiReply, type WasmUiRequest } from "./wasm-ui-process.js";

const UI_RUNTIME_UNAVAILABLE =
  "UI WASM requires WebAssembly, which is unavailable in this server runtime";

const MAX_MODULE_BYTES = 512 * 1024;
const MAX_SESSIONS = 16;
const MAX_EFFECT_ROUNDS = 4;
const MAX_RPC_EFFECTS_PER_ROUND = 4;
const FRESH_TIMEOUT_MS = 3_000;
const WARM_TIMEOUT_MS = 1_000;

export type BridgeRpcInvoker = (
  method: string,
  input: unknown,
  signal?: AbortSignal,
) => Promise<unknown>;

export type IsAccessDeniedError = (error: unknown) => boolean;

async function readBounded(file: string, max: number): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > max) {
      throw new Error("Invalid or oversized UI WASM file");
    }
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const { bytesRead } = await handle.read(bytes.subarray(offset));
      if (!bytesRead) throw new Error("Incomplete UI WASM file");
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

class WasmUiSessionWorker {
  private child?: ChildProcess;
  private tail: Promise<void> = Promise.resolve();
  private stopped = false;
  hydrated = false;
  lastGen = 1;

  constructor(private readonly encodedModule: string) {}

  async evalJson(payload: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (this.stopped) throw new Error("UI WASM session stopped");
    const requestText = JSON.stringify(payload);
    const task = this.tail.then(async () => {
      if (this.stopped) throw new Error("UI WASM session stopped");
      signal?.throwIfAborted();
      const reply = await this.exchange(requestText, signal);
      return JSON.parse(reply.response!) as unknown;
    });
    this.tail = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  kill(): void {
    const child = this.child;
    this.child = undefined;
    child?.kill("SIGKILL");
  }

  async close(): Promise<void> {
    this.stopped = true;
    this.kill();
    await this.tail;
  }

  private async exchange(request: string, signal?: AbortSignal): Promise<WasmUiReply> {
    const fresh = !this.child;
    if (!this.child) {
      const source = import.meta.url.endsWith(".ts");
      const url = new URL(
        source ? "./wasm-ui-process.ts" : "./wasm-ui-process.js",
        import.meta.url,
      );
      const child = fork(fileURLToPath(url), [UI_GUEST_ARG], {
        execArgv: source && !process.versions.bun ? ["--experimental-strip-types"] : [],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        windowsHide: true,
        env: {},
      });
      child.on("error", () => {
        if (this.child === child) this.kill();
      });
      child.on("exit", () => {
        if (this.child === child) this.child = undefined;
      });
      this.child = child;
    }
    const child = this.child;
    const message: WasmUiRequest = {
      request,
      module: fresh ? this.encodedModule : undefined,
    };
    try {
      const reply = await new Promise<WasmUiReply>((resolve, reject) => {
        const timeout = setTimeout(
          () => fail(new Error("UI WASM execution timed out")),
          fresh ? FRESH_TIMEOUT_MS : WARM_TIMEOUT_MS,
        );
        function cleanup() {
          clearTimeout(timeout);
          child.off("message", finish);
          child.off("error", fail);
          child.off("exit", exited);
          signal?.removeEventListener("abort", abort);
        }
        function abort() {
          fail(signal!.reason instanceof Error ? signal!.reason : new Error("Aborted"));
        }
        function exited() {
          fail(new Error("UI WASM process exited"));
        }
        function fail(error: Error) {
          cleanup();
          reject(error);
        }
        function finish(value: WasmUiReply) {
          cleanup();
          resolve(value);
        }
        child.once("message", finish);
        child.once("error", fail);
        child.once("exit", exited);
        signal?.addEventListener("abort", abort, { once: true });
        try {
          child.send(message, (error) => {
            if (error) fail(error);
          });
        } catch (error) {
          cleanup();
          reject(error);
        }
      });
      if (reply.error !== undefined) throw new Error("UI WASM: " + reply.error);
      if (typeof reply.response !== "string") throw new Error("Missing UI WASM response");
      return reply;
    } catch (error) {
      this.kill();
      throw error;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface RawRpcEffect {
  call?: number;
  method: string;
  input: unknown;
}

function extractRpcEffects(reply: unknown): RawRpcEffect[] {
  if (!isRecord(reply) || !Array.isArray(reply.effects)) return [];
  const out: RawRpcEffect[] = [];
  for (const item of reply.effects) {
    if (!isRecord(item) || item.kind !== "rpc" || typeof item.method !== "string") continue;
    const method = item.method.trim();
    if (!method || method.startsWith("hexu.")) {
      throw new Error(`UI WASM attempted forbidden RPC effect: ${method}`);
    }
    const call =
      typeof item.call === "number" && Number.isInteger(item.call) ? item.call : undefined;
    out.push({ call, method, input: item.input ?? {} });
    if (out.length >= MAX_RPC_EFFECTS_PER_ROUND) break;
  }
  return out;
}

function extractScreens(
  pluginId: string,
  pluginName: string,
  probeReply: unknown,
): BridgeScreenMeta[] {
  const screens: BridgeScreenMeta[] = [];
  const seenScreenIds = new Set<string>();
  const rawIdToNormalized = new Map<string, string>();

  if (isRecord(probeReply) && Array.isArray(probeReply.screens)) {
    for (const rawScreen of probeReply.screens.slice(0, 16)) {
      if (!isRecord(rawScreen)) continue;
      const rawId =
        typeof rawScreen.id === "string" && rawScreen.id.trim() ? rawScreen.id.trim() : pluginId;
      let id = normalizeContributionId(rawId, "screen");
      if (seenScreenIds.has(id)) {
        let suffix = 2;
        while (seenScreenIds.has(`${id}-${suffix}`)) suffix++;
        id = `${id}-${suffix}`;
      }
      seenScreenIds.add(id);
      rawIdToNormalized.set(rawId, id);
      const title =
        typeof rawScreen.title === "string" && rawScreen.title.trim()
          ? rawScreen.title.trim()
          : pluginName;
      const icon =
        typeof rawScreen.icon === "string" && rawScreen.icon.trim()
          ? rawScreen.icon.trim()
          : undefined;
      screens.push({
        id,
        rawId,
        title,
        ...(icon ? { icon } : {}),
        ...(typeof rawScreen.isSettings === "boolean" ? { isSettings: rawScreen.isSettings } : {}),
      });
    }
  }

  if (screens.length === 0) {
    const id = normalizeContributionId(pluginId, "screen");
    screens.push({ id, rawId: id, title: pluginName });
  }

  return screens;
}

function extractCommands(
  pluginName: string,
  probeReply: unknown,
  screenId: string,
): BridgeCommandMeta[] {
  const commands: BridgeCommandMeta[] = [];
  const seenCommands = new Set<string>();
  if (isRecord(probeReply) && Array.isArray(probeReply.commands)) {
    for (const rawCmd of probeReply.commands.slice(0, 16)) {
      if (!isRecord(rawCmd)) continue;
      const rawId = typeof rawCmd.id === "string" ? rawCmd.id.trim() : "";
      if (!rawId.startsWith("/")) continue;
      const name = normalizeContributionId(rawId.slice(1), "cmd");
      if (seenCommands.has(name)) continue;
      seenCommands.add(name);
      const title =
        typeof rawCmd.title === "string" && rawCmd.title.trim()
          ? rawCmd.title.trim()
          : `Open ${pluginName}`;
      const context = rawCmd.context === "agent" ? "agent" : "workspace";
      const argumentHint = typeof rawCmd.hint === "string" ? rawCmd.hint.trim() : "";
      commands.push({
        name,
        rawId,
        title,
        context,
        argumentHint,
        screenId,
      });
    }
  }

  return commands;
}

function extractMetadata(
  pluginId: string,
  pluginName: string,
  probeReply: unknown,
): BridgeMetadata {
  const screens = extractScreens(pluginId, pluginName, probeReply);
  const commands = extractCommands(pluginName, probeReply, screens[0]!.id);

  return {
    pluginId,
    pluginName,
    sourceKind: "wasm-ui",
    screens,
    commands,
  };
}

export class WasmUiHost {
  readonly metadata: BridgeMetadata;
  private readonly sessions = new Map<string, WasmUiSessionWorker>();
  private closed = false;

  private constructor(
    private readonly encodedModule: string | undefined,
    metadata: BridgeMetadata,
  ) {
    this.metadata = metadata;
  }

  static async load(input: {
    directory: string;
    uiRelativePath: string;
    pluginId: string;
    pluginName: string;
  }): Promise<WasmUiHost> {
    const root = await realpath(input.directory);
    const file = await realpath(path.join(root, input.uiRelativePath));
    const relative = path.relative(root, file);
    if (relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
      throw new Error("UI WASM entry outside plugin directory");
    }
    const bytes = await readBounded(file, MAX_MODULE_BYTES);
    // The native server's Wasmi helper supports server guests only.
    // Provide a fallback screen without starting a JS worker.
    if (typeof WebAssembly === "undefined") {
      return new WasmUiHost(
        undefined,
        extractMetadata(input.pluginId, input.pluginName, undefined),
      );
    }
    const encoded = bytes.toString("base64");

    // Run a single disposable discovery probe so we validate the WASM ABI
    // and discover screens/commands up front while keeping 0 idle workers.
    const probe = new WasmUiSessionWorker(encoded);
    let reply: unknown;
    try {
      reply = await probe.evalJson({ interactive: true });
      // Verify the initial tree passes sanitization & DoS limits.
      sanitizeBridgePayload(reply, input.pluginId, input.pluginName);
    } finally {
      await probe.close();
    }

    const metadata = extractMetadata(input.pluginId, input.pluginName, reply);
    return new WasmUiHost(encoded, metadata);
  }

  private getSession(sessionKey: string): WasmUiSessionWorker {
    if (this.closed) throw new Error("UI WASM host is closed");
    if (this.encodedModule === undefined || typeof WebAssembly === "undefined") {
      throw new Error(UI_RUNTIME_UNAVAILABLE);
    }
    const existing = this.sessions.get(sessionKey);
    if (existing) {
      // Touch LRU order.
      this.sessions.delete(sessionKey);
      this.sessions.set(sessionKey, existing);
      return existing;
    }
    // Evict oldest session opportunistically (zero background timers / 0.00 Hz idle).
    while (this.sessions.size >= MAX_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.sessions.get(oldestKey);
      this.sessions.delete(oldestKey);
      void oldest?.close();
    }
    const worker = new WasmUiSessionWorker(this.encodedModule);
    this.sessions.set(sessionKey, worker);
    return worker;
  }

  private resolveRawScreenId(requested?: string): string {
    if (!requested) return this.metadata.screens[0]!.rawId;
    const match = this.metadata.screens.find(
      (screen) => screen.id === requested || screen.rawId === requested,
    );
    return match?.rawId ?? requested;
  }

  private async evaluateWithEffects(
    worker: WasmUiSessionWorker,
    initialPayload: Record<string, unknown>,
    invokeRpc: BridgeRpcInvoker,
    isAccessDenied: IsAccessDeniedError,
    signal?: AbortSignal,
  ): Promise<{ reply: unknown; clientEffects: BridgeEffect[] }> {
    let reply = await worker.evalJson(initialPayload, signal);
    const clientEffects: BridgeEffect[] = [];
    const effectBudget = { nodes: 0, stringBytes: 0, redacted: false };

    for (let round = 0; round < MAX_EFFECT_ROUNDS; round++) {
      if (isRecord(reply)) {
        if (typeof reply.gen === "number" && Number.isInteger(reply.gen) && reply.gen >= 0) {
          worker.lastGen = reply.gen;
        }
        clientEffects.push(...sanitizeEffects(reply.effects, effectBudget));
      }
      const rpcEffects = extractRpcEffects(reply);
      if (rpcEffects.length === 0) break;

      const answers: Array<Record<string, unknown>> = [];
      for (const effect of rpcEffects) {
        signal?.throwIfAborted();
        try {
          const output = await invokeRpc(effect.method, effect.input, signal);
          answers.push({
            ...(effect.call !== undefined ? { call: effect.call } : {}),
            output,
          });
        } catch (error) {
          if (isAccessDenied(error)) {
            throw error;
          }
          answers.push({
            ...(effect.call !== undefined ? { call: effect.call } : {}),
            error: error instanceof Error ? error.message.slice(0, 256) : "RPC failed",
          });
        }
      }
      reply = await worker.evalJson({ interactive: true, answers }, signal);
    }

    worker.hydrated = true;
    return { reply, clientEffects };
  }

  async render(
    sessionKey: string,
    input: BridgeRenderInput,
    invokeRpc: BridgeRpcInvoker,
    isAccessDenied: IsAccessDeniedError,
    signal?: AbortSignal,
  ): Promise<BridgeRenderResponse> {
    const worker = this.getSession(sessionKey);
    const rawScreenId = this.resolveRawScreenId(input.screenId);
    const { reply, clientEffects } = await this.evaluateWithEffects(
      worker,
      { interactive: true, openScreen: rawScreenId },
      invokeRpc,
      isAccessDenied,
      signal,
    );
    return sanitizeBridgePayload(
      reply,
      this.metadata.screens[0]!.rawId,
      this.metadata.pluginName,
      rawScreenId,
      clientEffects,
    );
  }

  async action(
    sessionKey: string,
    input: BridgeActionInput,
    invokeRpc: BridgeRpcInvoker,
    isAccessDenied: IsAccessDeniedError,
    signal?: AbortSignal,
  ): Promise<BridgeRenderResponse> {
    const worker = this.getSession(sessionKey);
    const rawScreenId = this.resolveRawScreenId(input.screenId);

    // If this is a fresh worker (e.g. after LRU eviction or restart), hydrate initial state first.
    if (!worker.hydrated) {
      await this.evaluateWithEffects(
        worker,
        { interactive: true, openScreen: rawScreenId },
        invokeRpc,
        isAccessDenied,
        signal,
      );
    }

    // Sync any buffered form drafts into the WASM UI state before executing a press/action event.
    if (input.drafts) {
      for (const [draftId, draftValue] of Object.entries(input.drafts)) {
        signal?.throwIfAborted();
        await worker.evalJson(
          {
            interactive: true,
            event: {
              kind: "input",
              id: draftId,
              value: draftValue,
              gen: worker.lastGen,
            },
          },
          signal,
        );
      }
    }

    const eventPayload: Record<string, unknown> = {
      kind: input.event.kind,
      id:
        input.event.id ??
        input.event.actionId ??
        input.event.fieldId ??
        input.event.elementId ??
        "",
      gen: input.event.gen ?? worker.lastGen,
    };
    if (input.event.value !== undefined) eventPayload.value = input.event.value;
    if (input.event.stage !== undefined) eventPayload.stage = input.event.stage;
    if (input.event.confirmToken !== undefined)
      eventPayload.confirmToken = input.event.confirmToken;
    if (input.baseRevision !== undefined) eventPayload.baseRevision = input.baseRevision;
    if (input.clientMutationId !== undefined)
      eventPayload.clientMutationId = input.clientMutationId;

    const { reply, clientEffects } = await this.evaluateWithEffects(
      worker,
      { interactive: true, openScreen: rawScreenId, event: eventPayload },
      invokeRpc,
      isAccessDenied,
      signal,
    );

    return sanitizeBridgePayload(
      reply,
      this.metadata.screens[0]!.rawId,
      this.metadata.pluginName,
      rawScreenId,
      clientEffects,
    );
  }

  async close(): Promise<void> {
    this.closed = true;
    const workers = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(workers.map((worker) => worker.close()));
  }
}
