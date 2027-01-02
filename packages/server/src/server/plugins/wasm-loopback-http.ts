import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import type { LoopbackHttpGrant } from "@getpaseo/protocol/plugin-config";
import { z } from "zod";
import type { DaemonCaller } from "../authorization/index.js";
import { isLoopbackRemoteAddress } from "../loopback-agent-endpoint.js";

const MAX_BODY_BYTES = 256 * 1024;
const MAX_TURNS_PER_REQUEST = 16;
const RATE_WINDOW_MS = 60_000;

const DEFAULT_MAX_CONCURRENCY = 4;
const HARD_MAX_CONCURRENCY = 32;
const DEFAULT_MAX_REQUESTS_PER_MINUTE = 60;
const HARD_MAX_REQUESTS_PER_MINUTE = 600;
const DEFAULT_MAX_TOKENS_PER_MINUTE = 200_000;
const HARD_MAX_TOKENS_PER_MINUTE = 10_000_000;

const ENV_KEY_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Sensitive host environment variables that must never be bound as loopback HTTP auth secrets,
 * even if referenced via `authSecretRef: "env:..."` in host config.
 */
const FORBIDDEN_HOST_SECRET_ENV_NAMES: ReadonlySet<string> = new Set([
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SESSION_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "PASEO_AUTH_PASSWORD",
  "HEXU_HANDOVER_TOKEN",
  "DATABASE_URL",
  "NPM_TOKEN",
]);

/** Headers stripped before forwarding request metadata into WASM guest memory. */
const REDACTED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "x-hexu-handover-token",
]);

const methodNameSchema = z
  .string()
  .max(96)
  .regex(/^[a-z][a-zA-Z0-9_.-]*$/)
  .refine((name) => !name.startsWith("hexu."));

const envKeySchema = z
  .string()
  .min(1)
  .max(64)
  .regex(ENV_KEY_PATTERN);

export const loopbackHttpCapabilitySchema = z.strictObject({
  configMethod: methodNameSchema,
  requestMethod: methodNameSchema,
  continueMethod: methodNameSchema,
});

export type LoopbackHttpCapability = z.infer<typeof loopbackHttpCapabilitySchema>;

/**
 * Note on `envKeys` backwards compatibility (e.g. `maci0/hexu-plugin-loopback-llm`):
 * Existing WASM plugins may still include `envKeys` in `http.config`. The host accepts the
 * field for schema compatibility but NEVER reads `process.env` for guest-supplied `envKeys`
 * and NEVER passes raw host environment secrets into WASM linear memory. Bearer token
 * verification happens strictly on the host side against the host-configured `authSecretRef`,
 * and authenticated requests are delivered to `http.request` with `{ authenticated: true,
 * headers: <redacted>, env: {} }`.
 */
export const loopbackHttpConfigSchema = z.strictObject({
  enabled: z.boolean(),
  port: z.number().int().min(1).max(65535),
  envKeys: z.array(envKeySchema).max(4).default([]),
});

export type LoopbackHttpConfig = z.infer<typeof loopbackHttpConfigSchema>;

const headerRecordSchema = z.record(
  z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9-]+$/),
  z.string().max(1024),
);

export const loopbackHttpStepSchema = z.strictObject({
  head: z
    .strictObject({
      status: z.number().int().min(100).max(599),
      headers: headerRecordSchema.default({}),
    })
    .optional(),
  chunks: z.array(z.string().max(262_144)).max(32).default([]),
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("done") }),
    z.strictObject({ kind: z.literal("continue") }),
    z.strictObject({
      kind: z.literal("provider_turn"),
      provider: z.string().min(1).max(128),
      model: z.string().min(1).max(256).optional(),
      prompt: z.string().max(262_144),
      systemPrompt: z.string().max(65_536).optional(),
      stream: z.boolean().default(false),
      params: z.record(z.string(), z.unknown()).optional(),
    }),
  ]),
});

export type LoopbackHttpStep = z.infer<typeof loopbackHttpStepSchema>;

export interface ResolvedLoopbackHttpGrant {
  readonly pluginId: string;
  readonly enabled: boolean;
  readonly requireAuth: boolean;
  readonly authSecretRef?: string;
  readonly allowedProviders?: readonly string[];
  readonly allowedModels?: readonly string[];
  readonly allowTools: boolean;
  readonly allowedPorts?: readonly number[];
  readonly maxConcurrency: number;
  readonly maxRequestsPerMinute: number;
  readonly maxTokensPerMinute: number;
}

export interface WasmProviderModel {
  id: string;
  label?: string;
}

export interface WasmProviderCatalogEntry {
  provider: string;
  models: WasmProviderModel[];
}

export interface WasmProviderTurnRequest {
  provider: string;
  model?: string;
  prompt: string;
  systemPrompt?: string;
  stream: boolean;
  params?: Record<string, unknown>;
}

export interface WasmProviderTurnContext {
  readonly pluginId: string;
  readonly grant: ResolvedLoopbackHttpGrant;
  readonly caller: DaemonCaller;
}

export type WasmProviderTurnEvent =
  | { event: "delta"; text: string }
  | {
      event: "complete";
      text?: string;
      finishReason?: string;
      usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
    }
  | { event: "error"; status?: number; code?: string; message: string };

export interface WasmLoopbackHttpBridge {
  /**
   * Resolves the explicit host-side capability grant for a plugin ID.
   * Must fail closed (return null/undefined) for any plugin without an explicit host grant.
   */
  resolveGrant?: (pluginId: string) => ResolvedLoopbackHttpGrant | null | undefined;
  /**
   * Resolves the expected Bearer token strictly on the host side from the host-configured grant.
   * The returned secret is verified via constant-time comparison on the host and NEVER sent to WASM.
   */
  resolveBearerToken?: (
    grant: ResolvedLoopbackHttpGrant,
  ) => Promise<string | null | undefined> | string | null | undefined;
  listProviders?: (signal?: AbortSignal) => Promise<WasmProviderCatalogEntry[]>;
  runProviderTurn?: (
    request: WasmProviderTurnRequest,
    onEvent: (event: WasmProviderTurnEvent) => Promise<void>,
    signal: AbortSignal | undefined,
    context: WasmProviderTurnContext,
  ) => Promise<void>;
}

type CallGuest = (method: string, input: unknown, signal?: AbortSignal) => Promise<unknown>;
type LogFn = (level: number, message: string) => void;

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isInteger(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

/**
 * Resolves a plugin's host-side loopbackHttp grant from daemon config.
 * Fail-closed: returns null unless explicitly enabled.
 */
export function resolveLoopbackHttpGrant(
  pluginId: string,
  raw: boolean | LoopbackHttpGrant | undefined,
): ResolvedLoopbackHttpGrant | null {
  if (raw === undefined || raw === false) return null;
  if (raw === true) {
    return Object.freeze({
      pluginId,
      enabled: true,
      requireAuth: true,
      allowTools: false,
      maxConcurrency: DEFAULT_MAX_CONCURRENCY,
      maxRequestsPerMinute: DEFAULT_MAX_REQUESTS_PER_MINUTE,
      maxTokensPerMinute: DEFAULT_MAX_TOKENS_PER_MINUTE,
    });
  }
  if (!raw.enabled) return null;
  return Object.freeze({
    pluginId,
    enabled: true,
    requireAuth: raw.requireAuth !== false,
    ...(raw.authSecretRef ? { authSecretRef: raw.authSecretRef } : {}),
    ...(raw.allowedProviders ? { allowedProviders: Object.freeze([...raw.allowedProviders]) } : {}),
    ...(raw.allowedModels ? { allowedModels: Object.freeze([...raw.allowedModels]) } : {}),
    allowTools: raw.allowTools === true,
    ...(raw.allowedPorts ? { allowedPorts: Object.freeze([...raw.allowedPorts]) } : {}),
    maxConcurrency: clampInt(
      raw.maxConcurrency,
      DEFAULT_MAX_CONCURRENCY,
      1,
      HARD_MAX_CONCURRENCY,
    ),
    maxRequestsPerMinute: clampInt(
      raw.maxRequestsPerMinute,
      DEFAULT_MAX_REQUESTS_PER_MINUTE,
      1,
      HARD_MAX_REQUESTS_PER_MINUTE,
    ),
    maxTokensPerMinute: clampInt(
      raw.maxTokensPerMinute,
      DEFAULT_MAX_TOKENS_PER_MINUTE,
      1,
      HARD_MAX_TOKENS_PER_MINUTE,
    ),
  });
}

/**
 * Resolves a host-configured secret reference (currently `env:<VAR_NAME>`) strictly on the host.
 * Rejects arbitrary cloud/daemon secret names and never exposes the value to WASM guests.
 */
export function resolveHostSecretRef(
  secretRef: string | undefined,
  envSource: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  if (!secretRef) return null;
  if (!secretRef.startsWith("env:")) return null;
  const varName = secretRef.slice("env:".length);
  if (!ENV_KEY_PATTERN.test(varName)) return null;
  if (FORBIDDEN_HOST_SECRET_ENV_NAMES.has(varName)) return null;
  const value = envSource[varName];
  if (typeof value !== "string" || value.length === 0) return null;
  return value;
}

/**
 * Builds an explicit least-privilege caller identity for ephemeral provider turns initiated
 * through a WASM plugin's loopback HTTP listener. Grants ZERO daemon permissions (no
 * `daemon.manage`, no `workspace.write`, no `access.manage`).
 */
export function createLoopbackHttpCaller(
  pluginId: string,
  grant: ResolvedLoopbackHttpGrant,
): DaemonCaller {
  return Object.freeze({
    account: Object.freeze({
      id: `plugin:loopback-http:${pluginId}`,
      service: true,
      label: `WASM Loopback HTTP (${pluginId})`,
      permissions: Object.freeze([] as DaemonPermission[]),
      metadata: Object.freeze({
        pluginId,
        capability: "loopback_http",
        allowTools: grant.allowTools,
        ...(grant.allowedProviders ? { allowedProviders: [...grant.allowedProviders] } : {}),
        ...(grant.allowedModels ? { allowedModels: [...grant.allowedModels] } : {}),
      }),
    }),
    origin: Object.freeze({}),
  });
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function verifyBearerHeader(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const provided = match[1]!;
  // Hash both sides to fixed 32-byte digests before timingSafeEqual so neither
  // token bytes nor token length leak through timing or RangeError.
  return timingSafeEqual(sha256(provided), sha256(expectedToken));
}

function isAllowedLoopbackHostHeader(hostHeader: string | undefined, expectedPort: number): boolean {
  if (!hostHeader) return true;
  const trimmed = hostHeader.trim().toLowerCase();
  const validWithPort = new Set([
    `127.0.0.1:${expectedPort}`,
    `localhost:${expectedPort}`,
    `[::1]:${expectedPort}`,
  ]);
  if (validWithPort.has(trimmed)) return true;
  return trimmed === "127.0.0.1" || trimmed === "localhost" || trimmed === "[::1]";
}

function isProviderAllowed(provider: string, grant: ResolvedLoopbackHttpGrant): boolean {
  if (!grant.allowedProviders) return true;
  return grant.allowedProviders.includes(provider);
}

function isModelAllowed(
  provider: string,
  model: string | undefined,
  grant: ResolvedLoopbackHttpGrant,
): boolean {
  if (!grant.allowedModels) return true;
  if (!model) return false;
  return (
    grant.allowedModels.includes(model) || grant.allowedModels.includes(`${provider}/${model}`)
  );
}

function filterProvidersForGrant(
  providers: readonly WasmProviderCatalogEntry[],
  grant: ResolvedLoopbackHttpGrant,
): WasmProviderCatalogEntry[] {
  const out: WasmProviderCatalogEntry[] = [];
  for (const entry of providers) {
    if (!isProviderAllowed(entry.provider, grant)) continue;
    const models = grant.allowedModels
      ? entry.models.filter((m) => isModelAllowed(entry.provider, m.id, grant))
      : entry.models;
    if (grant.allowedModels && models.length === 0) continue;
    out.push({ provider: entry.provider, models });
  }
  return out;
}

function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / 4));
}

function extractErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = Reflect.get(error, "status") ?? Reflect.get(error, "statusCode");
  if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 0 && candidate <= 599) {
    return candidate;
  }
  return undefined;
}

function extractErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = Reflect.get(error, "code");
  return typeof code === "string" && code.length > 0 ? code.slice(0, 64) : undefined;
}

async function readBoundedBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function redactAndNormalizeHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (REDACTED_REQUEST_HEADERS.has(lower)) continue;
    out[lower] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

export class WasmLoopbackHttpController {
  private server: HttpServer | null = null;
  private activePort: number | null = null;
  private activeConfig: LoopbackHttpConfig = { enabled: false, port: 0, envKeys: [] };
  private readonly activeControllers = new Set<AbortController>();
  private readonly requestTimestampsMs: number[] = [];
  private readonly tokenUsageLog: Array<{ atMs: number; tokens: number }> = [];
  private reservedTokens = 0;
  private readonly caller: DaemonCaller;
  private warnedGuestEnvKeys = false;
  private closed = false;
  private reconcileQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly capability: LoopbackHttpCapability,
    private readonly grant: ResolvedLoopbackHttpGrant,
    private readonly callGuest: CallGuest,
    private readonly bridge: WasmLoopbackHttpBridge,
    private readonly log: LogFn,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    if (!grant.enabled) {
      throw new Error(`Loopback HTTP grant is disabled for plugin "${grant.pluginId}"`);
    }
    this.caller = createLoopbackHttpCaller(grant.pluginId, grant);
  }

  get boundPort(): number | null {
    return this.activePort;
  }

  reconcile(): Promise<void> {
    if (this.closed) return Promise.resolve();
    const next = this.reconcileQueue.then(() => this.reconcileNow());
    this.reconcileQueue = next.catch(() => undefined);
    return next;
  }

  private async reconcileNow(): Promise<void> {
    if (this.closed) return;
    const raw = await this.callGuest(this.capability.configMethod, {});
    const config = loopbackHttpConfigSchema.parse(raw);
    this.activeConfig = config;

    if (config.envKeys.length > 0 && !this.warnedGuestEnvKeys) {
      this.warnedGuestEnvKeys = true;
      this.log(
        2,
        `WASM plugin "${this.grant.pluginId}" declared envKeys in http.config; ignoring guest envKeys because host-side Bearer auth is enforced and host env secrets are never exposed to WASM.`,
      );
    }

    if (!config.enabled) {
      await this.stopServer();
      return;
    }

    if (this.grant.allowedPorts && !this.grant.allowedPorts.includes(config.port)) {
      await this.stopServer();
      throw new Error(
        `WASM plugin "${this.grant.pluginId}" requested port ${config.port}, which is not in allowedPorts`,
      );
    }

    if (this.server && this.activePort === config.port) {
      return;
    }

    await this.stopServer();
    if (this.closed) return;

    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((error: unknown) => {
        this.log(
          3,
          `WASM loopback HTTP error: ${error instanceof Error ? error.message : String(error)}`,
        );
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
        }
        if (!res.writableEnded) {
          res.end('{"error":"Internal plugin HTTP error"}');
        }
      });
    });

    const boundPort = await new Promise<number>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("Loopback HTTP listener did not expose a TCP port"));
          return;
        }
        resolve(address.port);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(config.port, "127.0.0.1");
    });

    if (this.closed) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      return;
    }

    this.server = server;
    this.activePort = boundPort;
  }

  private async stopServer(): Promise<void> {
    for (const controller of this.activeControllers) {
      controller.abort(new Error("Loopback HTTP listener stopped"));
    }
    this.activeControllers.clear();

    const server = this.server;
    this.server = null;
    this.activePort = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.reconcileQueue.catch(() => undefined);
    await this.stopServer();
  }

  private pruneRateWindows(now: number): void {
    const cutoff = now - RATE_WINDOW_MS;
    while (this.requestTimestampsMs.length > 0 && this.requestTimestampsMs[0]! <= cutoff) {
      this.requestTimestampsMs.shift();
    }
    while (this.tokenUsageLog.length > 0 && this.tokenUsageLog[0]!.atMs <= cutoff) {
      this.tokenUsageLog.shift();
    }
  }

  private currentWindowTokens(now: number): number {
    this.pruneRateWindows(now);
    let total = 0;
    for (const entry of this.tokenUsageLog) {
      total += entry.tokens;
    }
    return total;
  }

  private recordTokens(now: number, tokens: number): void {
    if (tokens <= 0) return;
    this.pruneRateWindows(now);
    this.tokenUsageLog.push({ atMs: now, tokens });
  }

  private applyStep(res: ServerResponse, step: LoopbackHttpStep): void {
    if (step.head && !res.headersSent) {
      res.writeHead(step.head.status, step.head.headers);
    }
    for (const chunk of step.chunks) {
      if (!res.writableEnded) {
        res.write(chunk);
      }
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end('{"error":"Forbidden"}');
      return;
    }

    const listenPort = this.activePort ?? this.activeConfig.port;
    const rawHostHeader = typeof req.headers.host === "string" ? req.headers.host : undefined;
    if (!isAllowedLoopbackHostHeader(rawHostHeader, listenPort)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end('{"error":"Invalid Host header"}');
      return;
    }

    if (this.activeControllers.size >= this.grant.maxConcurrency) {
      res.writeHead(429, { "content-type": "application/json" });
      res.end('{"error":"Loopback HTTP concurrency limit exceeded"}');
      return;
    }
    const controller = new AbortController();
    this.activeControllers.add(controller);
    const requestId = randomUUID();
    let finished = false;

    const onClose = () => {
      if (!finished && !controller.signal.aborted) {
        controller.abort(new Error("Client disconnected"));
      }
    };
    res.on("close", onClose);

    try {
      // Host-side Bearer authentication (fail-closed by default).
      // Raw secrets are resolved and compared strictly on the host and never enter WASM memory.
      let authenticated = false;
      if (this.grant.requireAuth) {
        const expectedToken = this.bridge.resolveBearerToken
          ? await this.bridge.resolveBearerToken(this.grant)
          : resolveHostSecretRef(this.grant.authSecretRef);
        if (typeof expectedToken !== "string" || expectedToken.length === 0) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end('{"error":"Loopback HTTP authentication secret is not configured on host"}');
          return;
        }
        const authHeader =
          typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
        if (!verifyBearerHeader(authHeader, expectedToken)) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end('{"error":"Unauthorized"}');
          return;
        }
        authenticated = true;
      }

      if (controller.signal.aborted) return;
      const now = this.nowMs();
      this.pruneRateWindows(now);
      if (this.requestTimestampsMs.length >= this.grant.maxRequestsPerMinute) {
        res.writeHead(429, { "content-type": "application/json" });
        res.end('{"error":"Loopback HTTP request rate limit exceeded"}');
        return;
      }
      this.requestTimestampsMs.push(now);

      const body = await readBoundedBody(req);
      if (body === null) {
        res.writeHead(413, { "content-type": "application/json" });
        res.end('{"error":"Request body too large"}');
        return;
      }

      const allProviders = this.bridge.listProviders
        ? await this.bridge.listProviders(controller.signal).catch(() => [])
        : [];
      const providers = filterProvidersForGrant(allProviders, this.grant);

      // Zero raw host env secrets and redacted auth headers across the WASM boundary.
      const initialRaw = await this.callGuest(
        this.capability.requestMethod,
        {
          requestId,
          authenticated,
          method: (req.method ?? "GET").toUpperCase(),
          path: req.url ?? "/",
          listenPort,
          headers: redactAndNormalizeHeaders(req),
          body,
          env: {},
          providers,
        },
        controller.signal,
      );
      let step = loopbackHttpStepSchema.parse(initialRaw);
      this.applyStep(res, step);

      let turns = 0;
      while (step.action.kind === "provider_turn") {
        if (++turns > MAX_TURNS_PER_REQUEST) {
          if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
          if (!res.writableEnded) res.end('{"error":"Exceeded maximum provider turns"}');
          finished = true;
          return;
        }

        const turnReq = step.action;
        if (
          !isProviderAllowed(turnReq.provider, this.grant) ||
          !isModelAllowed(turnReq.provider, turnReq.model, this.grant)
        ) {
          const deniedStep = loopbackHttpStepSchema.parse(
            await this.callGuest(
              this.capability.continueMethod,
              {
                requestId,
                event: "error",
                status: 403,
                code: "permission_denied",
                message: `Plugin "${this.grant.pluginId}" is not granted access to provider "${turnReq.provider}"${turnReq.model ? ` / model "${turnReq.model}"` : ""}`,
              },
              controller.signal,
            ),
          );
          this.applyStep(res, deniedStep);
          step = deniedStep;
          continue;
        }

        const turnNow = this.nowMs();
        const estimatedInputTokens =
          estimateTokens(turnReq.prompt) + estimateTokens(turnReq.systemPrompt ?? "");
        const remainingOutputTokens =
          this.grant.maxTokensPerMinute -
          this.currentWindowTokens(turnNow) -
          this.reservedTokens -
          estimatedInputTokens;
        const requestedMax = turnReq.params?.max_tokens;
        const maxOutputTokens = Math.min(
          remainingOutputTokens,
          typeof requestedMax === "number" && Number.isSafeInteger(requestedMax) && requestedMax > 0
            ? requestedMax
            : 4096,
        );
        if (maxOutputTokens < 1) {
          const budgetStep = loopbackHttpStepSchema.parse(
            await this.callGuest(
              this.capability.continueMethod,
              {
                requestId,
                event: "error",
                status: 429,
                code: "token_budget_exceeded",
                message: "Loopback HTTP per-minute token budget exceeded",
              },
              controller.signal,
            ),
          );
          this.applyStep(res, budgetStep);
          step = budgetStep;
          continue;
        }

        if (!this.bridge.runProviderTurn) {
          const errStep = loopbackHttpStepSchema.parse(
            await this.callGuest(
              this.capability.continueMethod,
              {
                requestId,
                event: "error",
                status: 503,
                code: "provider_unavailable",
                message: "Host provider bridge is unavailable",
              },
              controller.signal,
            ),
          );
          this.applyStep(res, errStep);
          step = errStep;
          continue;
        }

        let nextStep: LoopbackHttpStep | null = null;
        let sawTerminalEvent = false;
        let outputBytes = 0;
        let reportedTotal: number | undefined;
        const reservation = estimatedInputTokens + maxOutputTokens;
        this.reservedTokens += reservation;
        const turnAbort = new AbortController();
        const abortTurn = () => turnAbort.abort(controller.signal.reason);
        controller.signal.addEventListener("abort", abortTurn, { once: true });

        try {
          await this.bridge.runProviderTurn(
            {
              provider: turnReq.provider,
              ...(turnReq.model !== undefined ? { model: turnReq.model } : {}),
              prompt: turnReq.prompt,
              ...(turnReq.systemPrompt !== undefined ? { systemPrompt: turnReq.systemPrompt } : {}),
              stream: turnReq.stream,
              params: { ...turnReq.params, max_tokens: maxOutputTokens },
            },
            async (turnEvent) => {
              if (turnEvent.event === "delta") {
                outputBytes += Buffer.byteLength(turnEvent.text, "utf8");
              } else if (turnEvent.event === "complete") {
                const { totalTokens, promptTokens, completionTokens } = turnEvent.usage ?? {};
                reportedTotal =
                  totalTokens ??
                  (completionTokens === undefined
                    ? undefined
                    : (promptTokens ?? estimatedInputTokens) + completionTokens);
                outputBytes = Math.max(
                  outputBytes,
                  Buffer.byteLength(turnEvent.text ?? "", "utf8"),
                );
              }
              if (
                Math.ceil(outputBytes / 4) > maxOutputTokens ||
                (reportedTotal !== undefined && reportedTotal > reservation)
              ) {
                turnAbort.abort();
                throw Object.assign(new Error("Loopback HTTP output token limit exceeded"), {
                  status: 429,
                  code: "token_budget_exceeded",
                });
              }
              sawTerminalEvent ||= turnEvent.event !== "delta";
              const replyRaw = await this.callGuest(
                this.capability.continueMethod,
                { requestId, ...turnEvent },
                controller.signal,
              );
              const parsed = loopbackHttpStepSchema.parse(replyRaw);
              this.applyStep(res, parsed);
              if (parsed.action.kind !== "continue") {
                nextStep = parsed;
                turnAbort.abort();
              }
            },
            turnAbort.signal,
            {
              pluginId: this.grant.pluginId,
              grant: this.grant,
              caller: this.caller,
            },
          );
        } catch (error) {
          if (!sawTerminalEvent && !nextStep && !controller.signal.aborted) {
            const replyRaw = await this.callGuest(
              this.capability.continueMethod,
              {
                requestId,
                event: "error",
                status: extractErrorStatus(error),
                code: extractErrorCode(error),
                message: error instanceof Error ? error.message : String(error),
              },
              controller.signal,
            );
            const parsed = loopbackHttpStepSchema.parse(replyRaw);
            this.applyStep(res, parsed);
            nextStep = parsed;
          }
        } finally {
          this.reservedTokens -= reservation;
          this.recordTokens(
            this.nowMs(),
            reportedTotal ?? estimatedInputTokens + Math.ceil(outputBytes / 4),
          );
          controller.signal.removeEventListener("abort", abortTurn);
        }

        if (controller.signal.aborted) {
          break;
        }

        if (!nextStep) {
          const replyRaw = await this.callGuest(
            this.capability.continueMethod,
            { requestId, event: "complete" },
            controller.signal,
          );
          const parsed = loopbackHttpStepSchema.parse(replyRaw);
          this.applyStep(res, parsed);
          nextStep = parsed;
        }

        step = nextStep;
      }

      if (controller.signal.aborted && !finished) {
        await this.callGuest(this.capability.continueMethod, {
          requestId,
          event: "abort",
        }).catch(() => undefined);
      }

      finished = true;
      if (!res.writableEnded) {
        res.end();
      }
    } finally {
      res.off("close", onClose);
      this.activeControllers.delete(controller);
    }
  }
}
