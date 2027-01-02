import http from "node:http";
import net from "node:net";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import { spawnProcess } from "../../../utils/spawn.js";
import { DaemonConfigStore } from "../../daemon-config-store.js";
import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import { PersistedConfigSchema } from "../../persisted-config.js";
import {
  AgentEgressProxy,
  AgentIsolationManager,
  AgentIsolationUnavailableError,
  BWRAP_SANDBOX_HOSTNAME,
  ISOLATION_ENV_ALLOWLIST_MARKER,
  buildIsolationEnvAllowlist,
  evaluateEgressDomain,
  generateSeatbeltProfile,
  matchesDomainPattern,
  prepareWindowsIsolatedProfile,
  probeLinuxBwrap,
  resolveAgentIsolationConfig,
  scrubIsolatedEnv,
} from "./index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await createTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await removeTempDir(dir).catch(() => {});
    }
  }
});

function sendProxiedHttpRequest(options: {
  proxyPort: number;
  targetHost: string;
  targetPort: number;
  reqPath: string;
  authHeader: string;
  body: string;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.proxyPort,
        method: "POST",
        path: `http://${options.targetHost}:${options.targetPort}${options.reqPath}`,
        headers: {
          Host: `${options.targetHost}:${options.targetPort}`,
          Authorization: options.authHeader,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

function sendProxyConnect(
  proxyPort: number,
  authority: string,
  followUpRequest?: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, "127.0.0.1", () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let data = "";
    let sentInner = false;
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
      if (followUpRequest && !sentInner && data.includes("200 Connection Established")) {
        sentInner = true;
        socket.write(followUpRequest);
      }
    });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
  });
}

describe("Agent isolation config and domain policy", () => {
  it("defaults to off mode with zero overhead settings", () => {
    const { config, overrideControlledPaths } = resolveAgentIsolationConfig({ env: {} });
    expect(config).toEqual({
      mode: "off",
      egressAudit: false,
      allowFallback: false,
      extraAllowedPaths: [],
      extraAllowedEnv: [],
      allowedDomains: [],
      blockedDomains: [],
    });
    expect(overrideControlledPaths).toEqual([]);
  });

  it("validates daemon.agentIsolation in PersistedConfigSchema and rejects invalid values", () => {
    const valid = PersistedConfigSchema.parse({
      daemon: {
        agentIsolation: {
          mode: "strict",
          egressAudit: true,
          allowFallback: false,
          extraAllowedPaths: ["/opt/shared-sdk"],
          extraAllowedEnv: ["MY_TOOL_*", "CUSTOM_FLAG"],
          allowedDomains: ["api.anthropic.com", "*.openai.com"],
          blockedDomains: ["*.telemetry.example"],
        },
      },
    });
    expect(valid.daemon?.agentIsolation?.mode).toBe("strict");
    expect(
      PersistedConfigSchema.safeParse({ daemon: { agentIsolation: { mode: "invalid" } } }).success,
    ).toBe(false);
    expect(
      PersistedConfigSchema.safeParse({ daemon: { agentIsolation: { extraAllowedEnv: ["1BAD"] } } })
        .success,
    ).toBe(false);
    expect(
      PersistedConfigSchema.safeParse({
        daemon: { agentIsolation: { blockedDomains: ["https://bad/path"] } },
      }).success,
    ).toBe(false);
    expect(
      PersistedConfigSchema.safeParse({ daemon: { agentIsolation: { unknownKey: true } } }).success,
    ).toBe(false);
  });

  it("applies env overrides and implicitly enables egressAudit in strict mode", () => {
    const { config, overrideControlledPaths } = resolveAgentIsolationConfig({
      persisted: { mode: "off", egressAudit: false },
      env: {
        PASEO_AGENT_ISOLATION_MODE: "strict",
        PASEO_AGENT_ISOLATION_ALLOW_FALLBACK: "true",
      },
    });
    expect(config.mode).toBe("strict");
    expect(config.egressAudit).toBe(true);
    expect(config.allowFallback).toBe(true);
    expect(overrideControlledPaths).toEqual([
      "daemon.agentIsolation.mode",
      "daemon.agentIsolation.allowFallback",
    ]);
  });

  it("evaluates exact, wildcard subdomain, and blocklist-first domain rules accurately", () => {
    expect(matchesDomainPattern("api.anthropic.com", "api.anthropic.com")).toBe(true);
    expect(matchesDomainPattern("API.Anthropic.COM.", "api.anthropic.com")).toBe(true);
    expect(matchesDomainPattern("api.openai.com", "*.openai.com")).toBe(true);
    expect(matchesDomainPattern("sub.api.openai.com", "*.openai.com")).toBe(true);
    expect(matchesDomainPattern("openai.com", "*.openai.com")).toBe(false);
    expect(matchesDomainPattern("notopenai.com", "*.openai.com")).toBe(false);
    expect(matchesDomainPattern("openai.com", ".openai.com")).toBe(true);
    expect(matchesDomainPattern("api.openai.com", ".openai.com")).toBe(true);

    const policy = {
      allowedDomains: ["api.anthropic.com", "*.openai.com"],
      blockedDomains: ["telemetry.openai.com"],
    };
    expect(evaluateEgressDomain("api.anthropic.com", policy)).toMatchObject({
      allowed: true,
      decision: "allowed",
      reason: "allowed_by_rule",
      matchedRule: "api.anthropic.com",
    });
    expect(evaluateEgressDomain("telemetry.openai.com", policy)).toMatchObject({
      allowed: false,
      decision: "blocked",
      reason: "blocked_by_rule",
      matchedRule: "telemetry.openai.com",
    });
    expect(evaluateEgressDomain("evil.example.net", policy)).toMatchObject({
      allowed: false,
      decision: "blocked",
      reason: "not_in_allowlist",
    });
  });
});

describe("Strict environment allowlist scrubbing", () => {
  it("strips unrelated host secrets and other providers' API keys", () => {
    const hostEnv: Record<string, string> = {
      PATH: "/usr/bin:/bin",
      HOME: "/isolated/home",
      TERM: "xterm-256color",
      ANTHROPIC_API_KEY: "sk-ant-test",
      CLAUDE_CONFIG_DIR: "/isolated/claude",
      OPENAI_API_KEY: "sk-openai-secret",
      XAI_API_KEY: "xai-secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      GITHUB_TOKEN: "ghp_secret",
      PERSONAL_DB_PASSWORD: "db-password",
      CUSTOM_TEAM_VAR: "allowed-value",
    };

    const claudeAllow = buildIsolationEnvAllowlist({
      provider: "claude",
      extraAllowedEnv: ["CUSTOM_TEAM_*"],
      egressAuditEnabled: true,
      platform: "linux",
    });
    const claudeEnv = scrubIsolatedEnv(hostEnv, claudeAllow, "linux");
    expect(claudeEnv.ANTHROPIC_API_KEY).toBe("sk-ant-test");
    expect(claudeEnv.CLAUDE_CONFIG_DIR).toBe("/isolated/claude");
    expect(claudeEnv.CUSTOM_TEAM_VAR).toBe("allowed-value");
    expect(claudeEnv.PATH).toBe("/usr/bin:/bin");
    expect(claudeEnv.OPENAI_API_KEY).toBeUndefined();
    expect(claudeEnv.XAI_API_KEY).toBeUndefined();
    expect(claudeEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(claudeEnv.GITHUB_TOKEN).toBeUndefined();
    expect(claudeEnv.PERSONAL_DB_PASSWORD).toBeUndefined();

    const codexAllow = buildIsolationEnvAllowlist({
      provider: "codex",
      egressAuditEnabled: false,
      platform: "linux",
    });
    const codexEnv = scrubIsolatedEnv(hostEnv, codexAllow, "linux");
    expect(codexEnv.OPENAI_API_KEY).toBe("sk-openai-secret");
    expect(codexEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(codexEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });
});

describe("Platform backends and fail-closed semantics", () => {
  it("keeps off mode completely transparent with zero side effects", async () => {
    const paseoHome = await makeTempDir("paseo-iso-off-");
    const workspaceDir = await makeTempDir("paseo-iso-ws-");
    const manager = new AgentIsolationManager({
      paseoHome,
      config: resolveAgentIsolationConfig({ persisted: { mode: "off" }, env: {} }).config,
    });
    await manager.initialize();

    const existingWrap = ["/usr/bin/env"] as const;
    const prepared = await manager.prepareLaunch({
      agentId: "agent-off-1",
      provider: "claude",
      cwd: workspaceDir,
      wrap: existingWrap,
      env: { FOO: "bar" },
    });

    expect(prepared.isolated).toBe(false);
    expect(prepared.summary).toBeNull();
    expect(prepared.wrap).toEqual(existingWrap);
    expect(prepared.env).toEqual({ FOO: "bar" });
    expect(prepared.env[ISOLATION_ENV_ALLOWLIST_MARKER]).toBeUndefined();
    expect(existsSync(path.join(paseoHome, "agent-isolation"))).toBe(false);
    expect(manager.getAgentIsolationStatus("agent-off-1")).toBeNull();
  });

  it("fails closed when isolation is requested and OS sandbox is unavailable unless allowFallback is true", async () => {
    const paseoHome = await makeTempDir("paseo-iso-fc-");
    const workspaceDir = await makeTempDir("paseo-iso-ws-");

    const failClosed = new AgentIsolationManager({
      paseoHome,
      platform: "linux",
      config: resolveAgentIsolationConfig({ persisted: { mode: "sandbox" }, env: {} }).config,
      probeCapabilities: async () => ({
        platform: "linux",
        available: false,
        backend: "none",
        diagnostic: "Bubblewrap (bwrap) is not installed on this Linux host.",
        installHint: "Install bubblewrap: sudo apt install bubblewrap",
      }),
    });
    await failClosed.initialize();

    await expect(
      failClosed.prepareLaunch({
        agentId: "agent-fc-1",
        provider: "claude",
        cwd: workspaceDir,
      }),
    ).rejects.toThrow(AgentIsolationUnavailableError);

    const withFallback = new AgentIsolationManager({
      paseoHome,
      platform: "linux",
      config: resolveAgentIsolationConfig({
        persisted: { mode: "sandbox", allowFallback: true },
        env: {},
      }).config,
      probeCapabilities: async () => ({
        platform: "linux",
        available: false,
        backend: "none",
        diagnostic: "bwrap missing",
        installHint: "Install bubblewrap",
      }),
    });
    await withFallback.initialize();

    const prepared = await withFallback.prepareLaunch({
      agentId: "agent-fb-1",
      provider: "claude",
      cwd: workspaceDir,
    });
    expect(prepared.isolated).toBe(true);
    expect(prepared.summary?.backend).toBe("env-fallback");
    expect(prepared.summary?.fallback).toBe(true);
    expect(prepared.env[ISOLATION_ENV_ALLOWLIST_MARKER]).toBeDefined();
    await withFallback.shutdown();
  });

  it("generates macOS Seatbelt profile denying host home and sensitive directories while allowing workspace", () => {
    const profile = generateSeatbeltProfile({
      hostHome: "/Users/example",
      workspaceDir: "/Users/example/projects/app",
      isolatedHome: "/Users/example/.paseo/agent-isolation/homes/ag_test",
      isolatedTmp: "/Users/example/.paseo/agent-isolation/tmp/ag_test",
      extraAllowedPaths: ["/opt/sdks"],
    });
    expect(profile).toContain('(deny file-read* file-write* (subpath "/Users/example"))');
    expect(profile).toContain('(deny file-read* file-write* (subpath "/Users/example/.ssh"))');
    expect(profile).toContain('(deny file-read* file-write* (subpath "/Users/example/.aws"))');
    expect(profile).toContain('(deny file-read* file-write* (subpath "/Users/example/.gnupg"))');
    expect(profile).toContain(
      '(allow file-read* file-write* (subpath "/Users/example/projects/app"))',
    );
    expect(profile).toContain('(allow file-read* (subpath "/opt/sdks"))');
  });

  it("prepares isolated Windows profile directories and env vars", async () => {
    const isolatedHome = await makeTempDir("paseo-iso-win-");
    const env = await prepareWindowsIsolatedProfile(isolatedHome);
    expect(env.USERPROFILE).toBe(isolatedHome);
    expect(env.APPDATA).toBe(path.join(isolatedHome, "AppData", "Roaming"));
    expect(env.LOCALAPPDATA).toBe(path.join(isolatedHome, "AppData", "Local"));
    expect(existsSync(env.APPDATA!)).toBe(true);
    expect(existsSync(env.LOCALAPPDATA!)).toBe(true);
    expect(existsSync(env.TEMP!)).toBe(true);
  });
});

describe("Loopback egress audit and policy proxy", () => {
  it("logs contacted domains and bytes, blocks denied domains with 403, and never records auth headers or bodies", async () => {
    // Local HTTP upstream server for testing proxy forwarding + CONNECT tunneling.
    let upstreamHits = 0;
    const upstream = http.createServer((req, res) => {
      upstreamHits += 1;
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("upstream-ok-payload");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamAddr = upstream.address();
    if (!upstreamAddr || typeof upstreamAddr === "string") {
      throw new Error("Failed to bind upstream test server");
    }
    const upstreamPort = upstreamAddr.port;

    let policy = {
      allowedDomains: ["127.0.0.1", "localhost"],
      blockedDomains: ["telemetry.blocked.example"],
    };

    const proxy = new AgentEgressProxy({
      getPolicy: () => policy,
    });
    const proxyUrl = await proxy.start();
    const proxyPort = proxy.port!;

    try {
      // 1. Plain HTTP request to allowed host (with secret Authorization header that must NEVER appear in audit!).
      const httpResp = await sendProxiedHttpRequest({
        proxyPort,
        targetHost: "127.0.0.1",
        targetPort: upstreamPort,
        reqPath: "/v1/messages",
        authHeader: "Bearer super-secret-token-value",
        body: "top-secret-request-body",
      });
      expect(httpResp.status).toBe(200);
      expect(httpResp.body).toBe("upstream-ok-payload");
      expect(upstreamHits).toBe(1);

      // 2. HTTPS CONNECT tunnel to allowed local upstream.
      const connectAllowed = await sendProxyConnect(
        proxyPort,
        `127.0.0.1:${upstreamPort}`,
        `GET /ping HTTP/1.1\r\nHost: 127.0.0.1:${upstreamPort}\r\nConnection: close\r\n\r\n`,
      );
      expect(connectAllowed).toContain("200 Connection Established");
      expect(connectAllowed).toContain("upstream-ok-payload");

      // 3. CONNECT to explicitly blocked domain returns 403 immediately.
      const connectBlocked = await sendProxyConnect(proxyPort, "telemetry.blocked.example:443");
      expect(connectBlocked).toContain("403 Forbidden");
      expect(connectBlocked).toContain("blocked_by_rule");

      // 4. CONNECT to unlisted domain returns 403 (not_in_allowlist).
      const connectUnlisted = await sendProxyConnect(proxyPort, "unlisted.example.org:443");
      expect(connectUnlisted).toContain("403 Forbidden");
      expect(connectUnlisted).toContain("not_in_allowlist");

      // Verify audit snapshot.
      const snapshot = proxy.getSnapshot();
      expect(proxyUrl).toBe(`http://127.0.0.1:${proxyPort}`);
      expect(snapshot.totalAllowed).toBe(2);
      expect(snapshot.totalBlocked).toBe(2);
      expect(snapshot.totalBytesSent).toBeGreaterThan(0);
      expect(snapshot.totalBytesReceived).toBeGreaterThan(0);

      const allowedRec = snapshot.domains.find(
        (d) => d.host === "127.0.0.1" && d.port === upstreamPort,
      );
      expect(allowedRec).toMatchObject({
        allowedCount: 2,
        blockedCount: 0,
        lastDecision: "allowed",
      });
      const blockedRec = snapshot.domains.find((d) => d.host === "telemetry.blocked.example");
      expect(blockedRec).toMatchObject({
        allowedCount: 0,
        blockedCount: 1,
        lastDecision: "blocked",
        lastReason: "blocked_by_rule",
        matchedRule: "telemetry.blocked.example",
      });
      const unlistedRec = snapshot.domains.find((d) => d.host === "unlisted.example.org");
      expect(unlistedRec).toMatchObject({
        allowedCount: 0,
        blockedCount: 1,
        lastDecision: "blocked",
        lastReason: "not_in_allowlist",
      });

      // Strictly verify zero secret header/body leakage into audit output!
      const serialized = JSON.stringify(snapshot);
      expect(serialized).not.toContain("super-secret-token-value");
      expect(serialized).not.toContain("top-secret-request-body");

      // 5. Dynamic live policy update takes effect immediately without restarting proxy.
      policy = {
        allowedDomains: ["127.0.0.1", "unlisted.example.org"],
        blockedDomains: ["127.0.0.1"],
      };
      const nowBlocked = await sendProxyConnect(proxyPort, `127.0.0.1:${upstreamPort}`);
      expect(nowBlocked).toContain("403 Forbidden");
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});

describe("Linux bwrap real OS isolation integration", () => {
  it("isolates filesystem, host ~/.ssh, /etc/machine-id, /sys/class/dmi, PIDs, hostname, env, and egress", async () => {
    const probe = await probeLinuxBwrap();
    if (!probe.available) {
      // Skip cleanly on non-Linux or restricted environments where bwrap namespaces are unavailable.
      return;
    }

    const paseoHome = await makeTempDir("paseo-bwrap-home-");
    const workspaceDir = await makeTempDir("paseo-bwrap-ws-");
    await writeFile(path.join(workspaceDir, "hello.txt"), "workspace-readable", "utf8");

    // Ensure host ~/.ssh sentinel exists for this test without mutating real user keys.
    const hostSshDir = path.join(os.homedir(), ".ssh");
    const hostMachineId = existsSync("/etc/machine-id")
      ? (await readFile("/etc/machine-id", "utf8")).trim()
      : "";

    const manager = new AgentIsolationManager({
      paseoHome,
      config: resolveAgentIsolationConfig({
        persisted: {
          mode: "strict",
          extraAllowedEnv: ["HEXU_TEST_ALLOWED"],
          blockedDomains: ["blocked.telemetry.test"],
        },
        env: {},
      }).config,
    });
    await manager.initialize();

    try {
      const prepared = await manager.prepareLaunch({
        agentId: "agent-bwrap-1",
        provider: "claude",
        cwd: workspaceDir,
        env: {},
      });
      expect(prepared.isolated).toBe(true);
      expect(prepared.summary?.backend).toBe("bwrap");
      expect(prepared.wrap?.[0]).toBe("bwrap");

      const script = [
        "const fs = require('node:fs');",
        "const os = require('node:os');",
        "const net = require('node:net');",
        "const path = require('node:path');",
        "async function main() {",
        "  const wsRead = fs.readFileSync(path.join(process.cwd(), 'hello.txt'), 'utf8');",
        "  fs.writeFileSync(path.join(process.cwd(), 'written.txt'), 'sandbox-wrote-ok', 'utf8');",
        `  let canReadHostSsh = false; try { fs.readdirSync(${JSON.stringify(hostSshDir)}); canReadHostSsh = true; } catch {}`,
        "  let machineId = null; try { machineId = fs.readFileSync('/etc/machine-id', 'utf8'); } catch {}",
        "  let dmiEntries = []; try { dmiEntries = fs.readdirSync('/sys/class/dmi'); } catch {}",
        "  let dmiVirtualEntries = []; try { dmiVirtualEntries = fs.readdirSync('/sys/devices/virtual/dmi'); } catch {}",
        "  const procPids = fs.readdirSync('/proc').filter((n) => /^\\d+$/.test(n));",
        `  const seesParentPid = procPids.includes(${JSON.stringify(String(process.pid))});`,
        "  const proxyUrl = new URL(process.env.HTTPS_PROXY);",
        "  const blockedResp = await new Promise((resolve, reject) => {",
        "    const s = net.connect(Number(proxyUrl.port), proxyUrl.hostname, () => {",
        "      s.write('CONNECT blocked.telemetry.test:443 HTTP/1.1\\r\\nHost: blocked.telemetry.test:443\\r\\n\\r\\n');",
        "    });",
        "    let buf = ''; s.on('data', (c) => buf += c.toString()); s.on('end', () => resolve(buf)); s.on('error', reject);",
        "  });",
        "  console.log(JSON.stringify({",
        "    hostname: os.hostname(),",
        "    home: process.env.HOME,",
        "    wsRead,",
        "    canReadHostSsh,",
        "    machineId,",
        "    dmiEntries,",
        "    dmiVirtualEntries,",
        "    procPidCount: procPids.length,",
        "    seesParentPid,",
        "    envKeys: Object.keys(process.env).sort(),",
        "    anthropicKey: process.env.ANTHROPIC_API_KEY ?? null,",
        "    openaiKey: process.env.OPENAI_API_KEY ?? null,",
        "    awsSecret: process.env.AWS_SECRET_ACCESS_KEY ?? null,",
        "    extraAllowed: process.env.HEXU_TEST_ALLOWED ?? null,",
        "    markerLeaked: Object.prototype.hasOwnProperty.call(process.env, '__PASEO_ISOLATION_ENV_ALLOWLIST'),",
        "    blockedStatus: blockedResp.split('\\r\\n')[0],",
        "  }));",
        "}",
        "main().catch((err) => { console.error(err); process.exit(1); });",
      ].join("\n");

      const child = spawnProcess(process.execPath, ["-e", script], {
        cwd: workspaceDir,
        wrap: prepared.wrap,
        baseEnv: {
          ...process.env,
          ANTHROPIC_API_KEY: "sk-ant-allowed",
          OPENAI_API_KEY: "sk-openai-must-strip",
          AWS_SECRET_ACCESS_KEY: "aws-secret-must-strip",
          HEXU_TEST_ALLOWED: "yes-passed",
        },
        envOverlay: prepared.env,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const { stdout, stderr, code } = await new Promise<{
        stdout: string;
        stderr: string;
        code: number | null;
      }>((resolve, reject) => {
        let out = "";
        let err = "";
        child.stdout?.on("data", (c) => {
          out += c.toString("utf8");
        });
        child.stderr?.on("data", (c) => {
          err += c.toString("utf8");
        });
        child.once("error", reject);
        child.once("close", (exitCode) => resolve({ stdout: out, stderr: err, code: exitCode }));
      });

      expect(code, `bwrap child failed: ${stderr}`).toBe(0);
      const result = JSON.parse(stdout.trim()) as {
        hostname: string;
        home: string;
        wsRead: string;
        canReadHostSsh: boolean;
        machineId: string | null;
        dmiEntries: string[];
        dmiVirtualEntries: string[];
        procPidCount: number;
        seesParentPid: boolean;
        envKeys: string[];
        anthropicKey: string | null;
        openaiKey: string | null;
        awsSecret: string | null;
        extraAllowed: string | null;
        markerLeaked: boolean;
        blockedStatus: string;
      };

      // Filesystem & workspace isolation
      expect(result.wsRead).toBe("workspace-readable");
      expect(await readFile(path.join(workspaceDir, "written.txt"), "utf8")).toBe(
        "sandbox-wrote-ok",
      );
      expect(result.canReadHostSsh).toBe(false);
      expect(result.home).toBe(prepared.summary?.isolatedHome);
      expect(result.home).not.toBe(os.homedir());

      // Hostname & hardware identity masking
      expect(result.hostname).toBe(BWRAP_SANDBOX_HOSTNAME);
      expect(result.machineId).toBe("");
      if (hostMachineId) {
        expect(result.machineId).not.toBe(hostMachineId);
      }
      expect(result.dmiEntries).toEqual([]);
      expect(result.dmiVirtualEntries).toEqual([]);

      // PID namespace isolation
      expect(result.seesParentPid).toBe(false);
      expect(result.procPidCount).toBeLessThan(10);

      // Strict env allowlist scrubbing
      expect(result.anthropicKey).toBe("sk-ant-allowed");
      expect(result.extraAllowed).toBe("yes-passed");
      expect(result.openaiKey).toBeNull();
      expect(result.awsSecret).toBeNull();
      expect(result.markerLeaked).toBe(false);

      // Egress proxy audit and blocking
      expect(result.blockedStatus).toContain("403 Forbidden");
      const status = manager.getAgentIsolationStatus("agent-bwrap-1");
      expect(status).not.toBeNull();
      expect(status?.totalEgressBlocked).toBe(1);
      expect(status?.egressDomains).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            host: "blocked.telemetry.test",
            port: 443,
            blockedCount: 1,
            lastDecision: "blocked",
            lastReason: "blocked_by_rule",
          }),
        ]),
      );
    } finally {
      await manager.shutdown();
    }
  });
});

describe("DaemonConfigStore live agentIsolation patch and reload", () => {
  it("persists and live-reloads agentIsolation settings via DaemonConfigStore", async () => {
    const paseoHome = await makeTempDir("paseo-iso-store-");
    const manager = new AgentIsolationManager({
      paseoHome,
      config: resolveAgentIsolationConfig({ env: {} }).config,
      probeCapabilities: async () => ({
        platform: "linux",
        available: true,
        backend: "bwrap",
        diagnostic: "Linux bwrap available.",
        installHint: null,
      }),
    });
    await manager.initialize();

    const store = new DaemonConfigStore(
      paseoHome,
      MutableDaemonConfigSchema.parse({ mcp: { injectIntoAgents: true } }),
    );
    store.attachAgentIsolationOwner(manager);
    expect(store.get().agentIsolation?.mode).toBe("off");

    const updated = await store.patch({
      agentIsolation: {
        mode: "strict",
        blockedDomains: ["*.telemetry.example"],
        extraAllowedEnv: ["TEAM_CUSTOM_VAR"],
      },
    });
    expect(updated.agentIsolation?.mode).toBe("strict");
    expect(updated.agentIsolation?.egressAudit).toBe(true);
    expect(updated.agentIsolation?.blockedDomains).toEqual(["*.telemetry.example"]);
    expect(manager.currentConfig.mode).toBe("strict");
    expect(manager.currentConfig.extraAllowedEnv).toEqual(["TEAM_CUSTOM_VAR"]);
    await manager.shutdown();
  });
});
