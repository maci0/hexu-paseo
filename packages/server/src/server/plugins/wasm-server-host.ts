import { fork, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { writeFileAtomic } from "../atomic-file.js";
import { agentToolMetadataSchema, type AgentToolMetadata } from "./agent-tools.js";
import type { PluginManifest } from "./manifest.js";
import { isNativeBuild } from "./native-sidecar.js";
import { spawnWasmHelper } from "./wasm-native.js";
import { stringMap, registerMap } from "./wasm-settings.js";
import type { PluginSettingsStore } from "./settings/index.js";
import type { WasmReply, WasmRequest } from "./wasm-server-process.js";

const method = z
  .string()
  .max(96)
  .regex(/^[a-z][a-zA-Z0-9_.-]*$/)
  .refine((name) => !name.startsWith("hexu."));
const field = z
  .string()
  .max(64)
  .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/)
  .refine((name) => !Object.hasOwn(Object.prototype, name));
// Keep guest-supplied regular expressions, references and recursive types out
// of the daemon's JSON Schema converter and the tool catalog.
const schema = z
  .strictObject({
    type: z.literal("object"),
    properties: z
      .record(
        field,
        z.strictObject({
          type: z.enum(["string", "integer", "number", "boolean"]),
          description: z.string().max(256).optional(),
          minimum: z.number().optional(),
          maximum: z.number().optional(),
          maxLength: z.int().nonnegative().optional(),
        }),
      )
      .default({}),
    required: z.array(field).optional(),
    additionalProperties: z.literal(false).default(false),
  })
  .refine((s) => s.required?.every((key) => Object.hasOwn(s.properties, key)) ?? true);
const discovery = z.strictObject({
  stringMap: stringMap.optional(),
  methods: z.array(method).max(32).default([]),
  tools: z
    .array(
      agentToolMetadataSchema.pick({ name: true }).extend({
        method,
        description: z.string().trim().min(1).max(256),
        inputSchema: schema,
      }),
    )
    .max(32)
    .default([]),
});
function parseReply(reply: WasmReply) {
  const value = JSON.parse(reply.response!);
  if (!value || typeof value !== "object" || Object.keys(value).length !== 1) {
    throw new Error("Invalid WASM response");
  }
  if (Object.hasOwn(value, "error"))
    return { error: z.string().min(1).max(1024).parse(value.error) };
  if (!Object.hasOwn(value, "output")) throw new Error("Missing WASM output");
  // Bound recursion before passing guest values into schema or transport code.
  function validate(item: unknown, depth: number): void {
    if (depth > 32 || (typeof item === "number" && !Number.isFinite(item))) {
      throw new Error("Invalid WASM output");
    }
    if (item && typeof item === "object") {
      for (const nested of Object.values(item)) validate(nested, depth + 1);
    }
  }
  validate(value.output, 0);
  return { output: value.output as unknown };
}

async function readBounded(file: string, max: number) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > max) throw new Error("Invalid or oversized WASM file");
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const { bytesRead } = await handle.read(bytes.subarray(offset));
      if (!bytesRead) throw new Error("Incomplete WASM file");
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

type Log = (level: number, message: string) => void;

// One serial lane per installation. Each child sees only its module and a
// bounded snapshot. A killed child can be replaced without rereading code.
export class WasmServerHost {
  readonly tools: AgentToolMetadata[] = [];
  readonly methods = new Map<string, z.infer<typeof schema> | undefined>();
  private readonly toolMethods = new Map<string, string>();
  private readonly validators = new Map<string, z.ZodType>();
  private child?: ChildProcess;
  private native?: ReturnType<typeof spawnWasmHelper>;
  settings?: ReturnType<typeof registerMap>;
  private state = "[]";
  private stopped = false;
  private tail: Promise<void> = Promise.resolve();
  private queued = 0;

  private constructor(
    private readonly binary: string,
    private readonly statePath: string | undefined,
    private readonly log: Log,
  ) {}

  static async load(
    directory: string,
    manifest: PluginManifest,
    dataDir?: string,
    log: Log = () => {},
    settings?: PluginSettingsStore,
  ) {
    const entry = manifest.wasm?.server;
    if (!entry) return undefined;
    const root = await realpath(directory);
    const file = await realpath(path.join(root, entry));
    const relative = path.relative(root, file);
    if (relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
      throw new Error("WASM entry outside plugin directory");
    }
    const bytes = await readBounded(file, 512 * 1024);
    const statePath = dataDir && path.join(dataDir, "wasm-kv.json");
    const host = new WasmServerHost(bytes.toString("base64"), statePath, log);
    try {
      if (statePath) {
        const saved = await readBounded(statePath, 65_536).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (saved) {
          host.state = saved.toString("utf8");
          z.array(z.tuple([z.string(), z.string()]))
            .max(64)
            .parse(JSON.parse(host.state));
        }
      }
      const reply = await host.exchange('{"method":"hexu.manifest"}');
      host.register(manifest, reply, settings);
      return host;
    } catch (error) {
      host.kill();
      throw error;
    }
  }

  private register(manifest: PluginManifest, reply: WasmReply, store?: PluginSettingsStore) {
    const result = parseReply(reply);
    if ("error" in result) {
      // A shared UI module may expose only the RPCs listed in managerActions.
      if (manifest.wasm?.ui !== manifest.wasm?.server || !manifest.managerActions)
        throw new Error(result.error);
      const actions = z
        .record(z.string(), z.object({ rpc: z.boolean().optional(), input: z.unknown() }))
        .parse(manifest.managerActions);
      for (const [name, action] of Object.entries(actions)) {
        if (action.rpc) this.methods.set(method.parse(name), schema.parse(action.input));
      }
    } else {
      const { methods, tools, stringMap: map } = discovery.parse(result.output);
      for (const name of methods) {
        if (this.methods.has(name)) throw new Error("Duplicate WASM method");
        this.methods.set(name, undefined);
      }
      for (const { method: name, ...tool } of tools) {
        if (this.toolMethods.has(tool.name) || this.methods.get(name)) {
          throw new Error("Duplicate WASM tool or method");
        }
        this.toolMethods.set(tool.name, name);
        this.tools.push(tool);
        this.methods.set(name, tool.inputSchema);
      }
      if (map && store) {
        this.settings = registerMap(store, map);
        for (const name of this.settings.handlers.keys()) {
          if (this.methods.has(name)) throw new Error("Duplicate WASM settings method");
          this.methods.set(name, undefined);
        }
      }
    }
    if (!this.methods.size) throw new Error("Empty WASM manifest");
    for (const [name, shape] of this.methods) {
      if (shape) this.validators.set(name, z.fromJSONSchema(shape));
    }
  }

  async tool(name: string, input: unknown, signal?: AbortSignal) {
    const target = this.toolMethods.get(name);
    if (!target) throw new Error("Unknown WASM tool");
    const output = await this.call(target, input, signal);
    return { text: JSON.stringify(output) };
  }

  async call(name: string, input: unknown, signal?: AbortSignal) {
    if (!this.methods.has(name)) throw new Error("Unknown WASM method");
    if (this.stopped || this.queued >= 32) throw new Error("WASM plugin stopped or busy");
    const request = JSON.stringify({ method: name, input: input ?? {} });
    if (Buffer.byteLength(request) > 16_384) throw new Error("WASM request too large");
    this.validators.get(name)?.parse(input ?? {});
    this.queued++;
    const task = this.tail.then(async () => {
      if (this.stopped) throw new Error("WASM plugin stopped");
      signal?.throwIfAborted();
      const handler = this.settings?.handlers.get(name);
      if (handler) return handler(input ?? {});
      const reply = await this.exchange(request, signal);
      const result = parseReply(reply);
      if ("error" in result) throw new Error(result.error);
      signal?.throwIfAborted();
      if (reply.state && this.statePath && reply.state !== this.state) {
        await writeFileAtomic(this.statePath, reply.state, {
          open: (file) => open(file, "wx", 0o600),
        });
        this.state = reply.state;
      }
      return result.output;
    });
    this.tail = task.then(
      () => undefined,
      () => undefined,
    );
    return task.finally(() => {
      this.queued--;
    });
  }

  async close() {
    this.stopped = true;
    if (this.queued) this.kill();
    await this.tail;
    if (this.child) {
      try {
        await this.exchange(null);
      } catch (error) {
        this.log(3, String(error));
      } finally {
        this.kill();
      }
    }
  }

  private kill() {
    const child = this.child;
    this.child = undefined;
    child?.kill("SIGKILL");
  }

  private async exchange(request: string | null, signal?: AbortSignal): Promise<WasmReply> {
    const fresh = !this.child;
    if (!this.child) {
      let child: ChildProcess;
      if (isNativeBuild()) {
        this.native = spawnWasmHelper(path.dirname(process.execPath));
        child = this.native.child;
      } else {
        const source = import.meta.url.endsWith(".ts");
        const url = new URL(
          source ? "./wasm-server-process.ts" : "./wasm-server-process.js",
          import.meta.url,
        );
        child = fork(fileURLToPath(url), [], {
          execArgv: source && !process.versions.bun ? ["--experimental-strip-types"] : [],
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          windowsHide: true,
          env: {},
        });
      }
      // Keep a listener even between calls. A late IPC error must never be an
      // unhandled EventEmitter error in the daemon.
      child.on("error", () => {
        if (this.child === child) this.kill();
      });
      child.on("exit", () => {
        if (this.child === child) this.child = undefined;
      });
      this.child = child;
    }
    const child = this.child;
    const message: WasmRequest = {
      request,
      state: this.state,
      module: fresh ? this.binary : undefined,
    };
    try {
      const reply = await new Promise<WasmReply>((resolve, reject) => {
        const timeout = setTimeout(
          () => fail(new Error("WASM execution timed out")),
          fresh ? 3000 : 1000,
        );
        function cleanup() {
          clearTimeout(timeout);
          child.off("message", finish);
          child.off("error", fail);
          child.off("exit", exited);
          signal?.removeEventListener("abort", abort);
        }
        function abort() {
          fail(signal!.reason);
        }
        function exited() {
          fail(new Error("WASM process exited"));
        }
        function fail(error: Error) {
          cleanup();
          reject(error);
        }
        function finish(value: WasmReply) {
          cleanup();
          resolve(value);
        }
        child.once("message", finish);
        child.once("error", fail);
        child.once("exit", exited);
        signal?.addEventListener("abort", abort, { once: true });
        try {
          if (this.native) this.native.send(message, fail);
          else
            child.send(message, (error) => {
              if (error) fail(error);
            });
        } catch (error) {
          cleanup();
          reject(error);
        }
      });
      if (reply.error !== undefined) throw new Error("WASM: " + reply.error);
      for (const [level, text] of reply.logs ?? []) this.log(level, text);
      return reply;
    } catch (error) {
      this.kill();
      throw error;
    }
  }
}
