import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { randomBytes, randomInt } from "node:crypto";
import path from "node:path";
import type pino from "pino";
import { WebSocketServer, type WebSocket } from "ws";
import type { KeyPair } from "@getpaseo/relay/e2ee";
import type {
  LanDiscoveredPeer,
  LanPairingIncoming,
  LanPairingOutcome,
  LanPairingResult,
} from "@getpaseo/protocol/messages";
import type { AccessService } from "../access/index.js";
import { isValidEd25519PublicKeyB64 } from "../access/index.js";
import type { ConnectedHosts } from "../connected-hosts/index.js";
import { generateLocalPairingOffer } from "../pairing-offer.js";
import type { RelayControl } from "../relay-control.js";
import type { ExternalSocketMetadata } from "../websocket-server.js";
import {
  admitSecuredRelaySocket,
  type RelayIngressSocket,
} from "../websocket/secure-relay-ingress.js";
import type { EncryptedRelaySocket } from "../websocket/encrypted-relay-socket.js";
import {
  computeDiscoveryId,
  computeShortKeyFingerprint,
  DEFAULT_LAN_PAIRING_PORT,
  isAllowedLanAddress,
  normalizeRemoteAddress,
  pickReachableLanAddress,
  sanitizeLanLabel,
} from "./network.js";
import {
  completeSpake2ResponderExchange,
  computeSpake2InitiatorExchange,
  createSpake2ResponderState,
  decryptPairingPayload,
  encryptPairingPayload,
  normalizePin,
  timingSafeHexEqual,
  type EncryptedEnvelope,
  type Spake2Context,
  type Spake2InitiatorExchange,
  type Spake2ResponderState,
} from "./pake.js";
import type { LanDiscoveryService } from "./discovery.js";

const MAX_HTTP_BODY_BYTES = 4096;
const HTTP_REQUEST_TIMEOUT_MS = 10_000;
const PAIRING_TTL_MS = 120_000;
const MAX_PIN_ATTEMPTS = 3;
const MAX_ACTIVE_INCOMING_SESSIONS = 3;
const IP_INITIATE_WINDOW_MS = 5 * 60_000;
const IP_MAX_INITIATES_PER_WINDOW = 5;
const IP_LOCKOUT_FAILURES = 6;
const IP_LOCKOUT_DURATION_MS = 15 * 60_000;
const WRONG_PIN_DELAY_MS = 300;
const HOST_LINK_KEYPAIR_FILENAME = "host-link-keypair.json";

export class LanPairingError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface IncomingSession {
  pairingId: string;
  requesterDiscoveryId: string;
  requesterLabel: string;
  requesterAddress: string;
  requesterFingerprint: string;
  includeRelay: boolean;
  pin: string;
  saltB64: string;
  createdAtMs: number;
  expiresAtMs: number;
  attemptsRemaining: number;
  spake: Spake2ResponderState;
  context: Spake2Context;
  expiryTimer: ReturnType<typeof setTimeout>;
}

interface OutboundSession {
  pairingId: string;
  peer: LanDiscoveredPeer;
  saltB64: string;
  pBHex: string;
  expiresAtMs: number;
  includeRelay: boolean;
  relayAvailable: boolean;
  context: Spake2Context;
  expiryTimer: ReturnType<typeof setTimeout>;
}

interface IpRateState {
  initiateTimestamps: number[];
  failedAttempts: number;
  lockedUntilMs: number;
}

interface ExchangeRequestPayload {
  initiatorServerId: string;
  initiatorLabel: string;
  daemonDevicePublicKeyB64: string;
  clientDevicePublicKeyB64?: string;
  clientLabel?: string;
  includeRelay: boolean;
}

interface ExchangeResponsePayload {
  serverId: string;
  label: string;
  daemonPublicKeyB64: string;
  keyFingerprint: string;
  directUrl: string;
  relayUrl: string | null;
  relayError: string | null;
}

interface ExchangeResponseBody {
  confirmBHex?: string;
  encryptedResponse?: EncryptedEnvelope;
  error?: string;
  attemptsRemaining?: number;
}

function exchangeRefusal(response: {
  status: number;
  body: ExchangeResponseBody | null;
}): LanPairingError {
  const remaining = response.body?.attemptsRemaining;
  const suffix =
    typeof remaining === "number" && remaining > 0
      ? ` (${remaining} attempt${remaining === 1 ? "" : "s"} left)`
      : "";
  return new LanPairingError(
    response.status === 403 ? "wrong_pin" : "pairing_failed",
    `${response.body?.error ?? "Pairing verification failed."}${suffix}`,
  );
}

/** Decrypts the peer's answer after checking that it knew the PIN and is the announced daemon. */
function openExchangeResponse(
  session: OutboundSession,
  exchange: Spake2InitiatorExchange,
  body: ExchangeResponseBody,
): ExchangeResponsePayload {
  const { confirmBHex, encryptedResponse } = body;
  if (
    typeof confirmBHex !== "string" ||
    !timingSafeHexEqual(confirmBHex, exchange.confirmBHex) ||
    !encryptedResponse
  ) {
    throw new LanPairingError(
      "peer_verification_failed",
      "Peer failed cryptographic verification. Pairing aborted.",
    );
  }
  let decrypted: ExchangeResponsePayload;
  try {
    decrypted = decryptPairingPayload<ExchangeResponsePayload>(
      exchange.keyBtoA,
      exchange.prk,
      encryptedResponse,
    );
  } catch {
    throw new LanPairingError("decrypt_failed", "Could not decrypt peer pairing response.");
  }
  const { serverId, daemonPublicKeyB64 } = decrypted;
  if (
    computeDiscoveryId(serverId, daemonPublicKeyB64) !== session.peer.discoveryId ||
    computeShortKeyFingerprint(daemonPublicKeyB64) !== session.peer.keyFingerprint
  ) {
    throw new LanPairingError(
      "identity_mismatch",
      "Peer credentials did not match the announced identity. Pairing aborted.",
    );
  }
  return decrypted;
}

export type LanPairingObserverEvent =
  | { type: "incoming"; request: LanPairingIncoming }
  | { type: "resolved"; pairingId: string; outcome: LanPairingOutcome; peerLabel: string | null };

export interface LanPairingServiceOptions {
  paseoHome: string;
  serverId: string;
  daemonKeyPair: KeyPair;
  daemonPublicKeyB64: string;
  getLabel: () => string;
  accessService: AccessService;
  connectedHosts: ConnectedHosts;
  discovery: LanDiscoveryService;
  relayControl: RelayControl | null;
  appBaseUrl?: string;
  attachLanSocket: (ws: EncryptedRelaySocket, metadata: ExternalSocketMetadata) => Promise<void>;
  enabled?: boolean;
  preferredPort?: number;
  allowLoopback?: boolean;
  wrongPinDelayMs?: number;
  logger?: pino.Logger;
}

type ClientNodeModule = typeof import("@getpaseo/client/node");
let clientNodePromise: Promise<ClientNodeModule> | null = null;
function loadClientNode(): Promise<ClientNodeModule> {
  clientNodePromise ??= import("@getpaseo/client/node");
  return clientNodePromise;
}

function formatPinDisplay(pin: string): string {
  return pin.length === 6 ? `${pin.slice(0, 3)} ${pin.slice(3)}` : pin;
}

function buildEncryptedLanUrl(input: {
  address: string;
  port: number;
  serverId: string;
  daemonPublicKeyB64: string;
}): string {
  const host = input.address.includes(":") ? `[${input.address}]` : input.address;
  const params = new URLSearchParams({
    key: input.daemonPublicKeyB64,
    ssl: "false",
    security: "protected",
  });
  return `relay://${host}:${input.port}/${encodeURIComponent(input.serverId)}?${params.toString()}`;
}

export class LanPairingService {
  private readonly paseoHome: string;
  private readonly serverId: string;
  private readonly daemonKeyPair: KeyPair;
  private readonly daemonPublicKeyB64: string;
  private readonly discoveryId: string;
  private readonly keyFingerprint: string;
  private readonly getLabel: () => string;
  private readonly accessService: AccessService;
  private readonly connectedHosts: ConnectedHosts;
  private readonly discovery: LanDiscoveryService;
  private readonly relayControl: RelayControl | null;
  private readonly appBaseUrl?: string;
  private readonly attachLanSocket: LanPairingServiceOptions["attachLanSocket"];
  private readonly enabled: boolean;
  private readonly preferredPort: number;
  private readonly allowLoopback: boolean;
  private readonly wrongPinDelayMs: number;
  private readonly logger?: pino.Logger;

  private httpServer: HttpServer | null = null;
  private wss: WebSocketServer | null = null;
  private boundPort: number | null = null;
  private readonly incoming = new Map<string, IncomingSession>();
  private readonly outbound = new Map<string, OutboundSession>();
  private readonly rateByIp = new Map<string, IpRateState>();
  private readonly observers = new Set<(event: LanPairingObserverEvent) => void>();
  private stopped = false;

  constructor(options: LanPairingServiceOptions) {
    this.paseoHome = options.paseoHome;
    this.serverId = options.serverId;
    this.daemonKeyPair = options.daemonKeyPair;
    this.daemonPublicKeyB64 = options.daemonPublicKeyB64;
    this.discoveryId = computeDiscoveryId(options.serverId, options.daemonPublicKeyB64);
    this.keyFingerprint = computeShortKeyFingerprint(options.daemonPublicKeyB64);
    this.getLabel = options.getLabel;
    this.accessService = options.accessService;
    this.connectedHosts = options.connectedHosts;
    this.discovery = options.discovery;
    this.relayControl = options.relayControl;
    this.appBaseUrl = options.appBaseUrl;
    this.attachLanSocket = options.attachLanSocket;
    this.enabled = options.enabled ?? true;
    this.preferredPort = options.preferredPort ?? DEFAULT_LAN_PAIRING_PORT;
    this.allowLoopback = options.allowLoopback ?? true;
    this.wrongPinDelayMs = options.wrongPinDelayMs ?? WRONG_PIN_DELAY_MS;
    this.logger = options.logger?.child({ module: "lan-pairing" });
  }

  public getPairingPort(): number | null {
    return this.boundPort;
  }

  public getDiscoveryId(): string {
    return this.discoveryId;
  }

  public getKeyFingerprint(): string {
    return this.keyFingerprint;
  }

  public listPendingIncoming(): LanPairingIncoming[] {
    const now = Date.now();
    const result: LanPairingIncoming[] = [];
    for (const session of this.incoming.values()) {
      if (session.expiresAtMs <= now) continue;
      result.push(this.toIncomingDto(session));
    }
    return result;
  }

  public observe(listener: (event: LanPairingObserverEvent) => void): () => void {
    this.observers.add(listener);
    return () => this.observers.delete(listener);
  }

  public async start(): Promise<number | null> {
    if (!this.enabled || this.stopped || this.httpServer) return this.boundPort;

    const server = createHttpServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });

    server.on("upgrade", (req, socket, head) => {
      const remoteAddress = normalizeRemoteAddress(req.socket.remoteAddress);
      const urlPath = (req.url ?? "").split("?", 1)[0];
      if (
        urlPath !== "/ws" ||
        !isAllowedLanAddress(remoteAddress, { allowLoopback: this.allowLoopback })
      ) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.handleEncryptedLanSocket(ws, remoteAddress);
      });
    });

    const tryBind = (port: number) =>
      new Promise<number>((resolve, reject) => {
        const onError = (err: Error) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          const addr = server.address();
          if (!addr || typeof addr === "string") {
            reject(new Error("LAN pairing server did not expose a TCP port"));
            return;
          }
          resolve(addr.port);
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, "0.0.0.0");
      });

    try {
      this.boundPort = await tryBind(this.preferredPort).catch(() => tryBind(0));
    } catch (err) {
      this.logger?.warn({ err }, "lan_pairing_server_bind_failed");
      wss.close();
      return null;
    }

    this.httpServer = server;
    this.wss = wss;
    this.logger?.info({ port: this.boundPort }, "lan_pairing_server_listening");
    return this.boundPort;
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    for (const session of this.incoming.values()) {
      clearTimeout(session.expiryTimer);
    }
    this.incoming.clear();
    for (const session of this.outbound.values()) {
      clearTimeout(session.expiryTimer);
    }
    this.outbound.clear();
    this.observers.clear();

    const wss = this.wss;
    this.wss = null;
    if (wss) {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      wss.close();
    }

    const server = this.httpServer;
    this.httpServer = null;
    this.boundPort = null;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  /** Initiator step 1: request a pairing PIN from a discovered LAN peer. */
  public async startPairing(input: { discoveryId: string; includeRelay?: boolean }): Promise<{
    pairingId: string;
    peerLabel: string;
    peerAddress: string;
    peerFingerprint: string;
    expiresAt: string;
    relayAvailable: boolean;
  }> {
    const peer = this.discovery.getPeer(input.discoveryId);
    if (!peer) {
      throw new LanPairingError(
        "peer_not_found",
        "That daemon is no longer visible on the local network. Refresh and try again.",
      );
    }
    if (!isAllowedLanAddress(peer.address, { allowLoopback: this.allowLoopback })) {
      throw new LanPairingError("invalid_peer", "Refusing to pair with a non-LAN address.");
    }

    const includeRelay = input.includeRelay === true;
    const response = await this.postPeerJson<{
      pairingId?: string;
      saltB64?: string;
      pBHex?: string;
      expiresAt?: string;
      responderDiscoveryId?: string;
      responderLabel?: string;
      responderKeyFingerprint?: string;
      relayEnabled?: boolean;
      error?: string;
    }>(peer.address, peer.pairingPort, "/lan-pair/v1/initiate", {
      initiatorDiscoveryId: this.discoveryId,
      initiatorLabel: sanitizeLanLabel(this.getLabel()),
      initiatorKeyFingerprint: this.keyFingerprint,
      includeRelay,
    });

    if (response.status !== 200 || !response.body) {
      throw new LanPairingError(
        response.status === 429 ? "rate_limited" : "pairing_failed",
        response.body?.error ?? "Peer rejected the pairing request.",
      );
    }

    const {
      pairingId,
      saltB64,
      pBHex,
      expiresAt,
      responderDiscoveryId,
      responderLabel,
      responderKeyFingerprint,
      relayEnabled,
    } = response.body;

    if (
      typeof pairingId !== "string" ||
      typeof saltB64 !== "string" ||
      typeof pBHex !== "string" ||
      typeof expiresAt !== "string" ||
      responderDiscoveryId !== peer.discoveryId ||
      responderKeyFingerprint !== peer.keyFingerprint
    ) {
      throw new LanPairingError(
        "peer_mismatch",
        "Peer identity did not match its network announcement.",
      );
    }

    const expiresAtMs = Math.min(
      Date.parse(expiresAt) || Date.now() + PAIRING_TTL_MS,
      Date.now() + PAIRING_TTL_MS,
    );
    const ttlMs = Math.max(1_000, expiresAtMs - Date.now());
    const context: Spake2Context = {
      pairingId,
      initiatorDiscoveryId: this.discoveryId,
      responderDiscoveryId,
      saltB64,
    };

    const existing = this.outbound.get(pairingId);
    if (existing) clearTimeout(existing.expiryTimer);

    const expiryTimer = setTimeout(() => {
      this.outbound.delete(pairingId);
    }, ttlMs);
    expiryTimer.unref();

    const verifiedLabel = sanitizeLanLabel(responderLabel, peer.label);
    this.outbound.set(pairingId, {
      pairingId,
      peer: { ...peer, label: verifiedLabel },
      saltB64,
      pBHex,
      expiresAtMs,
      includeRelay,
      relayAvailable: relayEnabled === true,
      context,
      expiryTimer,
    });

    return {
      pairingId,
      peerLabel: verifiedLabel,
      peerAddress: peer.address,
      peerFingerprint: peer.keyFingerprint,
      expiresAt: new Date(expiresAtMs).toISOString(),
      relayAvailable: relayEnabled === true,
    };
  }

  /** Initiator step 2: submit the PIN shown on the target machine, complete SPAKE2, and save host. */
  public async submitPin(input: {
    pairingId: string;
    pin: string;
    includeRelay?: boolean;
    clientDevicePublicKeyB64?: string;
    clientLabel?: string;
    actorSourceId: string;
    actorManageSources: boolean;
  }): Promise<LanPairingResult> {
    const session = this.outbound.get(input.pairingId);
    if (!session || session.expiresAtMs <= Date.now()) {
      this.outbound.delete(input.pairingId);
      throw new LanPairingError("pairing_expired", "Pairing session expired. Start pairing again.");
    }

    const normalizedPin = normalizePin(input.pin);
    if (!normalizedPin) {
      throw new LanPairingError("invalid_pin", "Enter the 6-digit pairing PIN.");
    }

    if (
      input.clientDevicePublicKeyB64 !== undefined &&
      !isValidEd25519PublicKeyB64(input.clientDevicePublicKeyB64)
    ) {
      throw new LanPairingError("invalid_device_key", "Invalid client device public key.");
    }

    const daemonDevicePublicKeyB64 = await this.getOrCreateHostLinkPublicKeyB64();
    const includeRelay = input.includeRelay ?? session.includeRelay;
    const exchange = computeSpake2InitiatorExchange(normalizedPin, session.context, session.pBHex);

    const requestPayload: ExchangeRequestPayload = {
      initiatorServerId: this.serverId,
      initiatorLabel: sanitizeLanLabel(this.getLabel()),
      daemonDevicePublicKeyB64,
      ...(input.clientDevicePublicKeyB64
        ? {
            clientDevicePublicKeyB64: input.clientDevicePublicKeyB64,
            clientLabel: sanitizeLanLabel(input.clientLabel, "hexu Desktop"),
          }
        : {}),
      includeRelay,
    };
    const encryptedRequest = encryptPairingPayload(exchange.keyAtoB, exchange.prk, requestPayload);

    const response = await this.postPeerJson<ExchangeResponseBody>(
      session.peer.address,
      session.peer.pairingPort,
      "/lan-pair/v1/exchange",
      {
        pairingId: session.pairingId,
        pAHex: exchange.pAHex,
        confirmAHex: exchange.confirmAHex,
        encryptedRequest,
      },
    );

    if (response.status !== 200 || !response.body) {
      if (
        response.body?.attemptsRemaining === 0 ||
        response.status === 404 ||
        response.status === 410
      ) {
        this.endOutbound(session);
      }
      throw exchangeRefusal(response);
    }

    // Past this point the peer has consumed its session, so this one ends whatever the outcome.
    this.endOutbound(session);
    const decrypted = openExchangeResponse(session, exchange, response.body);

    // Build direct URL pinned to the verified UDP source IP + pairingPort + daemonPublicKeyB64.
    const directUrl = buildEncryptedLanUrl({
      address: session.peer.address,
      port: session.peer.pairingPort,
      serverId: decrypted.serverId,
      daemonPublicKeyB64: decrypted.daemonPublicKeyB64,
    });

    const registrationId = await this.saveConnectedHost(session, decrypted, directUrl, {
      sourceId: input.actorSourceId,
      manageSources: input.actorManageSources,
    });

    return {
      serverId: decrypted.serverId,
      label: sanitizeLanLabel(decrypted.label, session.peer.label),
      keyFingerprint: session.peer.keyFingerprint,
      directUrl,
      relayUrl: decrypted.relayUrl ?? null,
      relayError: decrypted.relayError ?? null,
      registrationId,
    };
  }

  private endOutbound(session: OutboundSession): void {
    clearTimeout(session.expiryTimer);
    this.outbound.delete(session.pairingId);
  }

  /** Adds or updates the paired daemon's saved host. Null when saving failed. */
  private async saveConnectedHost(
    session: OutboundSession,
    paired: ExchangeResponsePayload,
    connection: string,
    actor: { sourceId: string; manageSources: boolean },
  ): Promise<string | null> {
    const { serverId } = paired;
    const label = sanitizeLanLabel(paired.label, session.peer.label);
    try {
      const directory = await this.connectedHosts.list();
      const existing = directory.hosts.find((host) => host.serverId === serverId);
      const saved = existing
        ? await this.connectedHosts.update(
            existing.registrationId,
            { label, connection, enabled: true },
            actor,
          )
        : await this.connectedHosts.add({ connection, label, sourceKey: `lan:${serverId}` }, actor);
      return saved.registrationId;
    } catch (err) {
      this.logger?.warn({ err, serverId }, "lan_pairing_connected_host_save_failed");
      return null;
    }
  }

  /** Cancels either an outbound pairing session (initiator) or denies an incoming one (responder). */
  public async cancelPairing(pairingId: string): Promise<void> {
    const incoming = this.incoming.get(pairingId);
    if (incoming) {
      this.incoming.delete(pairingId);
      clearTimeout(incoming.expiryTimer);
      this.emitObserver({
        type: "resolved",
        pairingId,
        outcome: "denied",
        peerLabel: incoming.requesterLabel,
      });
      return;
    }

    const outbound = this.outbound.get(pairingId);
    if (outbound) {
      this.outbound.delete(pairingId);
      clearTimeout(outbound.expiryTimer);
      void this.postPeerJson(
        outbound.peer.address,
        outbound.peer.pairingPort,
        "/lan-pair/v1/cancel",
        { pairingId },
      ).catch(() => undefined);
    }
  }

  private async getOrCreateHostLinkPublicKeyB64(): Promise<string> {
    const clientNode = await loadClientNode();
    const store = clientNode.createFileDeviceKeyStore({
      filePath: path.join(this.paseoHome, HOST_LINK_KEYPAIR_FILENAME),
    });
    const kp = await store.getOrCreateKeypair();
    return kp.publicKeyB64;
  }

  private handleEncryptedLanSocket(ws: WebSocket, remoteAddress: string): void {
    const ingressSocket: RelayIngressSocket = {
      get readyState() {
        return ws.readyState;
      },
      get bufferedAmount() {
        return ws.bufferedAmount;
      },
      send: (data, cb) => ws.send(data, cb),
      close: (code, reason) => ws.close(code, reason),
      terminate: () => ws.terminate(),
      on: (event, listener) => ws.on(event, listener),
    };
    void admitSecuredRelaySocket(
      ingressSocket,
      {
        daemonKeyPair: this.daemonKeyPair,
        logger:
          this.logger ??
          ({ warn: () => {}, debug: () => {}, info: () => {} } as unknown as pino.Logger),
        requireProtectedMode: () => true,
      },
      async ({ socket, securityMode }) => {
        await this.attachLanSocket(socket, {
          transport: "direct",
          requireAuth: true,
          remoteAddress,
          securityMode,
        });
      },
    );
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const remoteAddress = normalizeRemoteAddress(req.socket.remoteAddress);
    if (!isAllowedLanAddress(remoteAddress, { allowLoopback: this.allowLoopback })) {
      this.sendJson(res, 403, { error: "LAN pairing is restricted to local network addresses." });
      return;
    }

    const urlPath = (req.url ?? "").split("?", 1)[0];
    if (req.method !== "POST") {
      this.sendJson(res, 405, { error: "Method not allowed" });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await this.readJsonBody(req);
    } catch (err) {
      const status = err instanceof Error && err.message === "payload_too_large" ? 413 : 400;
      this.sendJson(res, status, { error: "Invalid request body" });
      return;
    }

    if (urlPath === "/lan-pair/v1/initiate") {
      await this.handleHttpInitiate(remoteAddress, body, res);
      return;
    }
    if (urlPath === "/lan-pair/v1/exchange") {
      await this.handleHttpExchange(remoteAddress, body, res);
      return;
    }
    if (urlPath === "/lan-pair/v1/cancel") {
      this.handleHttpCancel(remoteAddress, body, res);
      return;
    }
    this.sendJson(res, 404, { error: "Not found" });
  }

  private async handleHttpInitiate(
    remoteAddress: string,
    body: Record<string, unknown>,
    res: ServerResponse,
  ): Promise<void> {
    const now = Date.now();
    const rate = this.getRateState(remoteAddress);
    if (rate.lockedUntilMs > now) {
      this.sendJson(res, 429, { error: "Too many failed pairing attempts. Try again later." });
      return;
    }
    rate.initiateTimestamps = rate.initiateTimestamps.filter(
      (ts) => now - ts < IP_INITIATE_WINDOW_MS,
    );
    if (rate.initiateTimestamps.length >= IP_MAX_INITIATES_PER_WINDOW) {
      this.sendJson(res, 429, { error: "Too many pairing requests from this address." });
      return;
    }

    const initiatorDiscoveryId =
      typeof body.initiatorDiscoveryId === "string" ? body.initiatorDiscoveryId : "";
    const initiatorKeyFingerprint =
      typeof body.initiatorKeyFingerprint === "string" ? body.initiatorKeyFingerprint : "";
    if (
      !/^[0-9a-f]{32}$/.test(initiatorDiscoveryId) ||
      !/^[0-9a-f]{16}$/.test(initiatorKeyFingerprint)
    ) {
      this.sendJson(res, 400, { error: "Invalid initiator identity." });
      return;
    }
    if (initiatorDiscoveryId === this.discoveryId) {
      this.sendJson(res, 400, { error: "Cannot pair a daemon with itself." });
      return;
    }

    // Replace any existing pending session from the same initiator before enforcing global cap.
    for (const [id, existing] of this.incoming) {
      if (existing.requesterDiscoveryId === initiatorDiscoveryId) {
        this.incoming.delete(id);
        clearTimeout(existing.expiryTimer);
        this.emitObserver({
          type: "resolved",
          pairingId: id,
          outcome: "cancelled",
          peerLabel: existing.requesterLabel,
        });
      }
    }
    if (this.incoming.size >= MAX_ACTIVE_INCOMING_SESSIONS) {
      this.sendJson(res, 429, {
        error: "Another pairing request is already waiting on this daemon.",
      });
      return;
    }

    rate.initiateTimestamps.push(now);

    const pairingId = randomBytes(16).toString("hex");
    const saltB64 = randomBytes(16).toString("base64");
    const pin = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const requesterLabel = sanitizeLanLabel(
      typeof body.initiatorLabel === "string" ? body.initiatorLabel : null,
      remoteAddress,
    );
    const includeRelay = body.includeRelay === true;
    const expiresAtMs = now + PAIRING_TTL_MS;

    const context: Spake2Context = {
      pairingId,
      initiatorDiscoveryId,
      responderDiscoveryId: this.discoveryId,
      saltB64,
    };
    const spake = createSpake2ResponderState(pin, context);

    const expiryTimer = setTimeout(() => {
      const current = this.incoming.get(pairingId);
      if (!current) return;
      this.incoming.delete(pairingId);
      this.emitObserver({
        type: "resolved",
        pairingId,
        outcome: "expired",
        peerLabel: current.requesterLabel,
      });
    }, PAIRING_TTL_MS);
    expiryTimer.unref();

    const session: IncomingSession = {
      pairingId,
      requesterDiscoveryId: initiatorDiscoveryId,
      requesterLabel,
      requesterAddress: remoteAddress,
      requesterFingerprint: initiatorKeyFingerprint,
      includeRelay,
      pin,
      saltB64,
      createdAtMs: now,
      expiresAtMs,
      attemptsRemaining: MAX_PIN_ATTEMPTS,
      spake,
      context,
      expiryTimer,
    };
    this.incoming.set(pairingId, session);

    this.logger?.info(
      {
        requesterLabel,
        remoteAddress,
        expiresAt: new Date(expiresAtMs).toISOString(),
      },
      "lan_pairing_requested",
    );

    this.emitObserver({ type: "incoming", request: this.toIncomingDto(session) });

    const relaySettings = this.relayControl?.settings();
    this.sendJson(res, 200, {
      pairingId,
      saltB64,
      pBHex: spake.pBHex,
      expiresAt: new Date(expiresAtMs).toISOString(),
      responderDiscoveryId: this.discoveryId,
      responderLabel: sanitizeLanLabel(this.getLabel()),
      responderKeyFingerprint: this.keyFingerprint,
      relayEnabled: relaySettings?.enabled === true,
    });
  }

  private async handleHttpExchange(
    remoteAddress: string,
    body: Record<string, unknown>,
    res: ServerResponse,
  ): Promise<void> {
    const pairingId = typeof body.pairingId === "string" ? body.pairingId : "";
    const pAHex = typeof body.pAHex === "string" ? body.pAHex : "";
    const confirmAHex = typeof body.confirmAHex === "string" ? body.confirmAHex : "";
    const encryptedRequest = body.encryptedRequest as EncryptedEnvelope | undefined;

    const session = this.incoming.get(pairingId);
    if (!session) {
      this.sendJson(res, 404, { error: "Pairing session not found or expired." });
      return;
    }
    if (session.expiresAtMs <= Date.now()) {
      this.incoming.delete(pairingId);
      clearTimeout(session.expiryTimer);
      this.emitObserver({
        type: "resolved",
        pairingId,
        outcome: "expired",
        peerLabel: session.requesterLabel,
      });
      this.sendJson(res, 410, { error: "Pairing session expired." });
      return;
    }
    if (session.requesterAddress !== remoteAddress) {
      this.sendJson(res, 403, { error: "Pairing session belongs to another address." });
      return;
    }
    if (!encryptedRequest || typeof encryptedRequest !== "object") {
      this.sendJson(res, 400, { error: "Missing encrypted pairing payload." });
      return;
    }

    // Consume an attempt before verifying so errors can never grant unlimited retries.
    session.attemptsRemaining -= 1;
    const verified = completeSpake2ResponderExchange(
      session.spake,
      session.context,
      pAHex,
      confirmAHex,
    );

    if (!verified.ok) {
      const rate = this.getRateState(remoteAddress);
      rate.failedAttempts += 1;
      if (rate.failedAttempts >= IP_LOCKOUT_FAILURES) {
        rate.lockedUntilMs = Date.now() + IP_LOCKOUT_DURATION_MS;
      }
      if (session.attemptsRemaining <= 0) {
        this.incoming.delete(pairingId);
        clearTimeout(session.expiryTimer);
        this.emitObserver({
          type: "resolved",
          pairingId,
          outcome: "failed",
          peerLabel: session.requesterLabel,
        });
      }
      if (this.wrongPinDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.wrongPinDelayMs));
      }
      this.sendJson(res, 403, {
        error: "Incorrect pairing PIN.",
        attemptsRemaining: Math.max(0, session.attemptsRemaining),
      });
      return;
    }

    // PIN verified! Consume session immediately (single-use).
    this.incoming.delete(pairingId);
    clearTimeout(session.expiryTimer);

    let payload: ExchangeRequestPayload;
    try {
      payload = decryptPairingPayload<ExchangeRequestPayload>(
        verified.keyAtoB,
        verified.prk,
        encryptedRequest,
      );
    } catch {
      this.emitObserver({
        type: "resolved",
        pairingId,
        outcome: "failed",
        peerLabel: session.requesterLabel,
      });
      this.sendJson(res, 400, { error: "Invalid encrypted pairing request." });
      return;
    }

    if (
      typeof payload.daemonDevicePublicKeyB64 !== "string" ||
      !isValidEd25519PublicKeyB64(payload.daemonDevicePublicKeyB64)
    ) {
      this.sendJson(res, 400, { error: "Invalid daemon device public key." });
      return;
    }

    // Reset IP failure counter on successful authenticated pairing.
    const rate = this.getRateState(remoteAddress);
    rate.failedAttempts = 0;

    const initiatorLabel = sanitizeLanLabel(payload.initiatorLabel, session.requesterLabel);
    this.enrollInitiator(payload, initiatorLabel);

    // Optionally enable relay safely and produce a Noise_NK relay pairing offer.
    let relayUrl: string | null = null;
    let relayError: string | null = null;
    if (payload.includeRelay) {
      const relayResult = await this.prepareRelayOffer();
      relayUrl = relayResult.relayUrl;
      relayError = relayResult.relayError;
    }

    const reachableIp = pickReachableLanAddress(remoteAddress) ?? "127.0.0.1";
    const directUrl = buildEncryptedLanUrl({
      address: reachableIp,
      port: this.boundPort ?? this.preferredPort,
      serverId: this.serverId,
      daemonPublicKeyB64: this.daemonPublicKeyB64,
    });

    const responsePayload: ExchangeResponsePayload = {
      serverId: this.serverId,
      label: sanitizeLanLabel(this.getLabel()),
      daemonPublicKeyB64: this.daemonPublicKeyB64,
      keyFingerprint: this.keyFingerprint,
      directUrl,
      relayUrl,
      relayError,
    };
    const encryptedResponse = encryptPairingPayload(
      verified.keyBtoA,
      verified.prk,
      responsePayload,
    );

    this.emitObserver({
      type: "resolved",
      pairingId,
      outcome: "paired",
      peerLabel: initiatorLabel,
    });

    this.sendJson(res, 200, {
      confirmBHex: verified.confirmBHex,
      encryptedResponse,
    });
  }

  /** Enrolls the initiator daemon, and its desktop client when given, under the owner account. */
  private enrollInitiator(payload: ExchangeRequestPayload, initiatorLabel: string): void {
    this.accessService.enrollLanPairedDevice({
      publicKeyB64: payload.daemonDevicePublicKeyB64,
      label: `Daemon: ${initiatorLabel}`,
      clientType: "daemon",
    });
    const { clientDevicePublicKeyB64 } = payload;
    if (
      typeof clientDevicePublicKeyB64 === "string" &&
      isValidEd25519PublicKeyB64(clientDevicePublicKeyB64)
    ) {
      this.accessService.enrollLanPairedDevice({
        publicKeyB64: clientDevicePublicKeyB64,
        label: sanitizeLanLabel(payload.clientLabel, `hexu (${initiatorLabel})`),
        clientType: "desktop",
      });
    }
  }

  private handleHttpCancel(
    remoteAddress: string,
    body: Record<string, unknown>,
    res: ServerResponse,
  ): void {
    const pairingId = typeof body.pairingId === "string" ? body.pairingId : "";
    const session = this.incoming.get(pairingId);
    if (session && session.requesterAddress === remoteAddress) {
      this.incoming.delete(pairingId);
      clearTimeout(session.expiryTimer);
      this.emitObserver({
        type: "resolved",
        pairingId,
        outcome: "cancelled",
        peerLabel: session.requesterLabel,
      });
    }
    this.sendJson(res, 200, { ok: true });
  }

  private async prepareRelayOffer(): Promise<{
    relayUrl: string | null;
    relayError: string | null;
  }> {
    if (!this.relayControl) {
      return { relayUrl: null, relayError: "Relay is unavailable on the target daemon." };
    }
    try {
      let settings = this.relayControl.settings();
      if (!settings.enabled) {
        // Safely ensure unauthenticated internet clients cannot access a newly enabled relay.
        this.accessService.ensureRelayProtectedIfNoPassword();
        await this.relayControl.set({ enabled: true, confirmed: true }, { usesRelay: false });
        settings = this.relayControl.settings();
        this.discovery.announceNow();
      }
      if (!settings.enabled) {
        return { relayUrl: null, relayError: "Relay could not be enabled on the target daemon." };
      }
      const offer = await generateLocalPairingOffer({
        paseoHome: this.paseoHome,
        relayEnabled: true,
        relayEndpoint: settings.endpoint,
        relayPublicEndpoint: settings.publicEndpoint,
        relayUseTls: settings.useTls,
        relayPublicUseTls: settings.publicUseTls,
        relayRequireProtectedSecurity: settings.requireProtectedSecurity,
        appBaseUrl: this.appBaseUrl,
        includeQr: false,
        logger: this.logger,
      });
      return {
        relayUrl: offer.url ?? null,
        relayError: offer.url ? null : "Target daemon did not produce a relay pairing offer.",
      };
    } catch (err) {
      return {
        relayUrl: null,
        relayError: err instanceof Error ? err.message : "Could not enable relay on target daemon.",
      };
    }
  }

  private getRateState(ip: string): IpRateState {
    let state = this.rateByIp.get(ip);
    if (!state) {
      if (this.rateByIp.size >= 256) {
        const firstKey = this.rateByIp.keys().next().value;
        if (firstKey !== undefined) this.rateByIp.delete(firstKey);
      }
      state = { initiateTimestamps: [], failedAttempts: 0, lockedUntilMs: 0 };
      this.rateByIp.set(ip, state);
    }
    return state;
  }

  private toIncomingDto(session: IncomingSession): LanPairingIncoming {
    return {
      pairingId: session.pairingId,
      requesterLabel: session.requesterLabel,
      requesterAddress: session.requesterAddress,
      requesterFingerprint: session.requesterFingerprint,
      pin: formatPinDisplay(session.pin),
      expiresAt: new Date(session.expiresAtMs).toISOString(),
      includeRelay: session.includeRelay,
    };
  }

  private emitObserver(event: LanPairingObserverEvent): void {
    for (const observer of this.observers) {
      try {
        observer(event);
      } catch {
        // ignore observer errors
      }
    }
  }

  private readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      const timer = setTimeout(() => {
        req.destroy();
        reject(new Error("timeout"));
      }, HTTP_REQUEST_TIMEOUT_MS);
      req.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_HTTP_BODY_BYTES) {
          clearTimeout(timer);
          req.destroy();
          reject(new Error("payload_too_large"));
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        clearTimeout(timer);
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            reject(new Error("invalid_json"));
            return;
          }
          resolve(parsed as Record<string, unknown>);
        } catch {
          reject(new Error("invalid_json"));
        }
      });
      req.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  private sendJson(res: ServerResponse, status: number, payload: unknown): void {
    const json = JSON.stringify(payload);
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Length", String(Buffer.byteLength(json)));
    res.end(json);
  }

  private postPeerJson<T = Record<string, unknown>>(
    host: string,
    port: number,
    reqPath: string,
    payload: unknown,
  ): Promise<{ status: number; body: T | null }> {
    return new Promise((resolve, reject) => {
      const data = Buffer.from(JSON.stringify(payload), "utf8");
      const req = httpRequest(
        {
          hostname: host,
          port,
          path: reqPath,
          method: "POST",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Length": String(data.length),
          },
          timeout: HTTP_REQUEST_TIMEOUT_MS,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > 32 * 1024) {
              req.destroy();
              reject(
                new LanPairingError("peer_response_too_large", "Peer pairing response too large."),
              );
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            let parsed: T | null = null;
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
            } catch {
              parsed = null;
            }
            resolve({ status: res.statusCode ?? 0, body: parsed });
          });
        },
      );
      req.on("timeout", () => {
        req.destroy();
        reject(new LanPairingError("peer_timeout", "Timed out waiting for peer daemon."));
      });
      req.on("error", () => {
        reject(
          new LanPairingError(
            "peer_unreachable",
            "Could not reach peer daemon on the local network.",
          ),
        );
      });
      req.write(data);
      req.end();
    });
  }
}
