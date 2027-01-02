import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net, { type Socket } from "node:net";
import {
  evaluateEgressDomain,
  type EgressDecision,
  type EgressDecisionReason,
  type EgressPolicy,
} from "./config.js";

const MAX_DOMAIN_RECORDS = 500;
const MAX_RECENT_EVENTS = 200;

export interface EgressAuditEvent {
  host: string;
  port: number;
  protocol: "http" | "https";
  decision: EgressDecision;
  reason: EgressDecisionReason;
  matchedRule?: string;
  bytesSent: number;
  bytesReceived: number;
  timestamp: string;
}

export interface AgentEgressDomainRecord {
  host: string;
  port: number;
  allowedCount: number;
  blockedCount: number;
  bytesSent: number;
  bytesReceived: number;
  lastDecision: EgressDecision;
  lastReason: EgressDecisionReason;
  matchedRule?: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface EgressAuditSnapshot {
  domains: AgentEgressDomainRecord[];
  recentEvents: EgressAuditEvent[];
  totalAllowed: number;
  totalBlocked: number;
  totalBytesSent: number;
  totalBytesReceived: number;
}

export interface AgentEgressProxyOptions {
  getPolicy: () => EgressPolicy;
  onEvent?: (event: EgressAuditEvent) => void;
}

function parseConnectAuthority(authority: string): { host: string; port: number } | null {
  const trimmed = authority.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("[")) {
    const closing = trimmed.indexOf("]");
    if (closing < 0) return null;
    const host = trimmed.slice(1, closing);
    const rest = trimmed.slice(closing + 1);
    if (!rest) return { host, port: 443 };
    if (!rest.startsWith(":")) return null;
    const port = Number.parseInt(rest.slice(1), 10);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { host, port };
  }

  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx < 0) {
    return { host: trimmed, port: 443 };
  }
  const host = trimmed.slice(0, colonIdx);
  const port = Number.parseInt(trimmed.slice(colonIdx + 1), 10);
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

function parseHttpProxyTarget(
  req: IncomingMessage,
): { host: string; port: number; path: string; url: URL } | null {
  const rawUrl = req.url ?? "";
  try {
    let parsed: URL | null = null;
    if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) {
      parsed = new URL(rawUrl);
    } else if (req.headers.host) {
      const normalizedPath = rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`;
      parsed = new URL(normalizedPath, `http://${req.headers.host}`);
    }
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
      return null;
    }
    const defaultPort = parsed.protocol === "https:" ? 443 : 80;
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : defaultPort;
    if (!parsed.hostname || !Number.isInteger(port) || port <= 0 || port > 65535) {
      return null;
    }
    return {
      host: parsed.hostname,
      port,
      path: `${parsed.pathname}${parsed.search}`,
      url: parsed,
    };
  } catch {
    return null;
  }
}

function stripHopByHopHeaders(
  headers: IncomingMessage["headers"],
): Record<string, string | string[]> {
  const next: Record<string, string | string[]> = {};
  for (const [rawKey, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (
      key === "proxy-connection" ||
      key === "proxy-authorization" ||
      key === "proxy-authenticate" ||
      key === "connection" ||
      key === "keep-alive" ||
      key === "te" ||
      key === "trailer" ||
      key === "transfer-encoding" ||
      key === "upgrade"
    ) {
      continue;
    }
    next[rawKey] = value;
  }
  return next;
}

/**
 * Lightweight per-agent loopback HTTP/HTTPS CONNECT egress audit and policy proxy.
 *
 * Strictly records destination host, port, decision, reason, matched rule, timestamp, and byte
 * counters. Never decrypts TLS traffic, never inspects request bodies, and never logs auth headers.
 */
export class AgentEgressProxy {
  private readonly getPolicy: () => EgressPolicy;
  private readonly onEvent: ((event: EgressAuditEvent) => void) | undefined;
  private readonly server: http.Server;
  private readonly activeSockets = new Set<Socket>();
  private readonly domainRecords = new Map<string, AgentEgressDomainRecord>();
  private readonly recentEvents: EgressAuditEvent[] = [];
  private totalAllowed = 0;
  private totalBlocked = 0;
  private totalBytesSent = 0;
  private totalBytesReceived = 0;
  private listenPort: number | null = null;
  private closed = false;

  constructor(options: AgentEgressProxyOptions) {
    this.getPolicy = options.getPolicy;
    this.onEvent = options.onEvent;
    this.server = http.createServer((req, res) => {
      this.handleHttpRequest(req, res);
    });
    this.server.on("connect", (req, clientSocket, head) => {
      this.handleConnect(req, clientSocket as Socket, head);
    });
    this.server.on("connection", (socket) => {
      this.trackSocket(socket);
    });
  }

  get port(): number | null {
    return this.listenPort;
  }

  get proxyUrl(): string | null {
    return this.listenPort !== null ? `http://127.0.0.1:${this.listenPort}` : null;
  }

  async start(): Promise<string> {
    if (this.closed) {
      throw new Error("Egress proxy has already been closed");
    }
    if (this.listenPort !== null) {
      return `http://127.0.0.1:${this.listenPort}`;
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.off("error", onError);
        const addr = this.server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Egress proxy failed to bind to a TCP port"));
          return;
        }
        this.listenPort = addr.port;
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(0, "127.0.0.1");
    });
    return `http://127.0.0.1:${this.listenPort}`;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const socket of this.activeSockets) {
      socket.destroy();
    }
    this.activeSockets.clear();
    if (this.listenPort === null) return;
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  getSnapshot(): EgressAuditSnapshot {
    const domains = Array.from(this.domainRecords.values()).sort((a, b) =>
      b.lastSeenAt.localeCompare(a.lastSeenAt),
    );
    return {
      domains,
      recentEvents: [...this.recentEvents],
      totalAllowed: this.totalAllowed,
      totalBlocked: this.totalBlocked,
      totalBytesSent: this.totalBytesSent,
      totalBytesReceived: this.totalBytesReceived,
    };
  }

  private trackSocket(socket: Socket): void {
    this.activeSockets.add(socket);
    socket.once("close", () => {
      this.activeSockets.delete(socket);
    });
  }

  private recordAuditEntry(input: {
    host: string;
    port: number;
    protocol: "http" | "https";
    decision: EgressDecision;
    reason: EgressDecisionReason;
    matchedRule?: string;
  }): { record: AgentEgressDomainRecord; event: EgressAuditEvent } {
    const now = new Date().toISOString();
    const normalizedHost = input.host
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, "");
    const key = `${normalizedHost}:${input.port}`;

    let record = this.domainRecords.get(key);
    if (!record) {
      if (this.domainRecords.size >= MAX_DOMAIN_RECORDS) {
        const oldestKey = this.domainRecords.keys().next().value;
        if (oldestKey !== undefined) this.domainRecords.delete(oldestKey);
      }
      record = {
        host: normalizedHost,
        port: input.port,
        allowedCount: 0,
        blockedCount: 0,
        bytesSent: 0,
        bytesReceived: 0,
        lastDecision: input.decision,
        lastReason: input.reason,
        ...(input.matchedRule !== undefined ? { matchedRule: input.matchedRule } : {}),
        firstSeenAt: now,
        lastSeenAt: now,
      };
      this.domainRecords.set(key, record);
    }

    if (input.decision === "allowed") {
      record.allowedCount += 1;
      this.totalAllowed += 1;
    } else {
      record.blockedCount += 1;
      this.totalBlocked += 1;
    }
    record.lastDecision = input.decision;
    record.lastReason = input.reason;
    if (input.matchedRule !== undefined) {
      record.matchedRule = input.matchedRule;
    } else {
      delete record.matchedRule;
    }
    record.lastSeenAt = now;

    const event: EgressAuditEvent = {
      host: normalizedHost,
      port: input.port,
      protocol: input.protocol,
      decision: input.decision,
      reason: input.reason,
      ...(input.matchedRule !== undefined ? { matchedRule: input.matchedRule } : {}),
      bytesSent: 0,
      bytesReceived: 0,
      timestamp: now,
    };
    this.recentEvents.push(event);
    if (this.recentEvents.length > MAX_RECENT_EVENTS) {
      this.recentEvents.shift();
    }
    this.onEvent?.(event);
    return { record, event };
  }

  private addTransferredBytes(
    entry: { record: AgentEgressDomainRecord; event: EgressAuditEvent },
    sentDelta: number,
    receivedDelta: number,
  ): void {
    if (sentDelta > 0) {
      entry.record.bytesSent += sentDelta;
      entry.event.bytesSent += sentDelta;
      this.totalBytesSent += sentDelta;
    }
    if (receivedDelta > 0) {
      entry.record.bytesReceived += receivedDelta;
      entry.event.bytesReceived += receivedDelta;
      this.totalBytesReceived += receivedDelta;
    }
  }

  private handleConnect(req: IncomingMessage, clientSocket: Socket, head: Buffer): void {
    this.trackSocket(clientSocket);
    const parsed = parseConnectAuthority(req.url ?? "");
    if (!parsed) {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }

    const evaluation = evaluateEgressDomain(parsed.host, this.getPolicy());
    const audit = this.recordAuditEntry({
      host: parsed.host,
      port: parsed.port,
      protocol: "https",
      decision: evaluation.decision,
      reason: evaluation.reason,
      matchedRule: evaluation.matchedRule,
    });

    if (!evaluation.allowed) {
      const body = `Blocked by Hexu agent isolation egress policy (${evaluation.reason})\n`;
      clientSocket.end(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
      return;
    }

    const upstream = net.connect(parsed.port, parsed.host);
    this.trackSocket(upstream);

    const teardown = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };

    upstream.once("connect", () => {
      if (clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) {
        this.addTransferredBytes(audit, head.length, 0);
        upstream.write(head);
      }
      clientSocket.on("data", (chunk: Buffer) => {
        this.addTransferredBytes(audit, chunk.length, 0);
      });
      upstream.on("data", (chunk: Buffer) => {
        this.addTransferredBytes(audit, 0, chunk.length);
      });
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    upstream.once("error", () => {
      if (!clientSocket.destroyed && clientSocket.writable) {
        clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      }
      teardown();
    });
    clientSocket.once("error", teardown);
    upstream.once("close", () => {
      if (!clientSocket.destroyed) clientSocket.end();
    });
    clientSocket.once("close", () => {
      if (!upstream.destroyed) upstream.end();
    });
  }

  private handleHttpRequest(req: IncomingMessage, res: ServerResponse): void {
    const parsed = parseHttpProxyTarget(req);
    if (!parsed) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad proxy request\n");
      return;
    }

    const evaluation = evaluateEgressDomain(parsed.host, this.getPolicy());
    const audit = this.recordAuditEntry({
      host: parsed.host,
      port: parsed.port,
      protocol: "http",
      decision: evaluation.decision,
      reason: evaluation.reason,
      matchedRule: evaluation.matchedRule,
    });

    if (!evaluation.allowed) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`Blocked by Hexu agent isolation egress policy (${evaluation.reason})\n`);
      return;
    }

    const upstreamReq = http.request(
      {
        hostname: parsed.host,
        port: parsed.port,
        method: req.method,
        path: parsed.path,
        headers: stripHopByHopHeaders(req.headers),
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.on("data", (chunk: Buffer) => {
          this.addTransferredBytes(audit, 0, chunk.length);
        });
        upstreamRes.pipe(res);
      },
    );

    req.on("data", (chunk: Buffer) => {
      this.addTransferredBytes(audit, chunk.length, 0);
    });
    upstreamReq.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      }
      if (!res.writableEnded) {
        res.end("Bad Gateway\n");
      }
    });
    req.on("aborted", () => {
      upstreamReq.destroy();
    });
    req.pipe(upstreamReq);
  }
}
