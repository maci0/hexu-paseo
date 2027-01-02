import { randomBytes } from "node:crypto";
import dgram from "node:dgram";
import { once } from "node:events";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { exportPublicKey, generateKeyPair } from "@getpaseo/relay/e2ee";
import {
  completeSpake2ResponderExchange,
  computeDiscoveryId,
  computeShortKeyFingerprint,
  computeSpake2InitiatorExchange,
  createSpake2ResponderState,
  decryptPairingPayload,
  encryptPairingPayload,
  isAllowedLanAddress,
  LanDiscoveryService,
  LanPairingService,
  sanitizeLanLabel,
  timingSafeHexEqual,
  type Spake2Context,
} from "./index.js";
import { openDaemonDatabase } from "../database/index.js";
import { accessSchema, AccessService } from "../access/index.js";
import pino from "pino";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { DaemonPasswordStore } from "../auth/daemon-password-store.js";
import { ConnectedHosts } from "../connected-hosts/index.js";
import { isPairedLanConnection } from "./network.js";
import type { RelayControl } from "../relay-control.js";

// Pairing loads this on first use. Compiling it here keeps those seconds out of a test's time limit.
await import("@getpaseo/client/node");

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("LAN network validation", () => {
  test("only an encrypted LAN pairing URL counts as a paired connection", () => {
    const query = "?key=abc&ssl=false&security=protected";
    expect(isPairedLanConnection(`relay://192.168.1.20:46768/srv_b${query}`)).toBe(true);
    expect(isPairedLanConnection("relay://192.168.1.20:46768/srv_b?key=abc")).toBe(false);
    expect(isPairedLanConnection(`relay://relay.paseo.sh:443/srv_b${query}`)).toBe(false);
    expect(isPairedLanConnection("tcp://192.168.1.20:6767?password=secret")).toBe(false);
  });

  test("allows private LAN, link-local, Tailscale, and loopback when enabled", () => {
    expect(isAllowedLanAddress("192.168.1.42")).toBe(true);
    expect(isAllowedLanAddress("::ffff:192.168.1.42")).toBe(true);
    expect(isAllowedLanAddress("10.0.0.5")).toBe(true);
    expect(isAllowedLanAddress("172.16.4.9")).toBe(true);
    expect(isAllowedLanAddress("172.31.255.1")).toBe(true);
    expect(isAllowedLanAddress("100.64.12.34")).toBe(true);
    expect(isAllowedLanAddress("169.254.1.2")).toBe(true);
    expect(isAllowedLanAddress("fe80::1%eth0")).toBe(true);
    expect(isAllowedLanAddress("fd12:3456::1")).toBe(true);
    expect(isAllowedLanAddress("127.0.0.1", { allowLoopback: true })).toBe(true);
    expect(isAllowedLanAddress("::1", { allowLoopback: true })).toBe(true);
  });

  test("rejects public, multicast, unspecified, broadcast, and disabled loopback addresses", () => {
    expect(isAllowedLanAddress("8.8.8.8")).toBe(false);
    expect(isAllowedLanAddress("1.1.1.1")).toBe(false);
    expect(isAllowedLanAddress("172.32.0.1")).toBe(false);
    expect(isAllowedLanAddress("239.255.77.67")).toBe(false);
    expect(isAllowedLanAddress("255.255.255.255")).toBe(false);
    expect(isAllowedLanAddress("0.0.0.0")).toBe(false);
    expect(isAllowedLanAddress("::")).toBe(false);
    expect(isAllowedLanAddress("2001:4860:4860::8888")).toBe(false);
    expect(isAllowedLanAddress("127.0.0.1", { allowLoopback: false })).toBe(false);
  });

  test("sanitizes labels and hides raw serverId in discoveryId", () => {
    expect(sanitizeLanLabel("  dev\x00box\n\t1  ")).toBe("devbox1");
    const discoveryId = computeDiscoveryId("srv_secret_room_123", "pubKeyB64==");
    expect(discoveryId).toMatch(/^[0-9a-f]{32}$/);
    expect(discoveryId).not.toContain("srv_secret_room_123");
  });
});

describe("SPAKE2 PAKE & AES-256-GCM pairing crypto", () => {
  const ctx: Spake2Context = {
    pairingId: "deadbeef01020304",
    initiatorDiscoveryId: "a".repeat(32),
    responderDiscoveryId: "b".repeat(32),
    saltB64: randomBytes(16).toString("base64"),
  };

  test("matching PIN completes mutual auth and encrypts payloads end-to-end", () => {
    const responder = createSpake2ResponderState("482915", ctx);
    const initiator = computeSpake2InitiatorExchange("482 915", ctx, responder.pBHex);
    const verified = completeSpake2ResponderExchange(
      responder,
      ctx,
      initiator.pAHex,
      initiator.confirmAHex,
    );
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;

    expect(timingSafeHexEqual(verified.confirmBHex, initiator.confirmBHex)).toBe(true);
    expect(verified.prk.equals(initiator.prk)).toBe(true);

    const enc = encryptPairingPayload(initiator.keyAtoB, initiator.prk, { secret: "token-123" });
    const dec = decryptPairingPayload<{ secret: string }>(verified.keyAtoB, verified.prk, enc);
    expect(dec.secret).toBe("token-123");
  });

  test("wrong PIN fails verification and cannot decrypt", () => {
    const responder = createSpake2ResponderState("482915", ctx);
    const attacker = computeSpake2InitiatorExchange("482916", ctx, responder.pBHex);
    const verified = completeSpake2ResponderExchange(
      responder,
      ctx,
      attacker.pAHex,
      attacker.confirmAHex,
    );
    expect(verified.ok).toBe(false);
  });

  test("rejects small-order and invalid curve points", () => {
    const responder = createSpake2ResponderState("123456", ctx);
    // Identity point encoding (0x01 followed by 31 zero bytes)
    const identityHex = "01" + "00".repeat(31);
    expect(() => computeSpake2InitiatorExchange("123456", ctx, identityHex)).toThrow();
    const res = completeSpake2ResponderExchange(responder, ctx, identityHex, "00".repeat(32));
    expect(res.ok).toBe(false);
  });

  test("tampered ciphertext or AAD fails AES-GCM authentication", () => {
    const responder = createSpake2ResponderState("654321", ctx);
    const initiator = computeSpake2InitiatorExchange("654321", ctx, responder.pBHex);
    const verified = completeSpake2ResponderExchange(
      responder,
      ctx,
      initiator.pAHex,
      initiator.confirmAHex,
    );
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;

    const enc = encryptPairingPayload(initiator.keyAtoB, initiator.prk, { ok: true });
    const wrongAad = Buffer.alloc(32, 7);
    expect(() => decryptPairingPayload(verified.keyAtoB, wrongAad, enc)).toThrow();
  });
});

describe("Two-daemon LAN discovery and PIN pairing end-to-end", () => {
  /** A free port and a random group, used on loopback only. */
  async function createDiscoveryNetwork() {
    const probe = dgram.createSocket("udp4");
    probe.bind(0);
    await once(probe, "listening");
    const { port } = probe.address();
    probe.close();
    await once(probe, "close");
    const [high, low] = randomBytes(2);
    return {
      port,
      multicastGroup: `239.254.${high}.${low}`,
      listInterfaces: () => [
        { name: "lo", address: "127.0.0.1", netmask: "255.0.0.0", internal: true },
      ],
    };
  }

  async function createTestNode(
    name: string,
    network: Awaited<ReturnType<typeof createDiscoveryNetwork>>,
    relayInitiallyEnabled: boolean,
  ) {
    const home = await createTempDir(`paseo-lan-${name}-`);

    const database = openDaemonDatabase({
      path: path.join(home, "daemon.sqlite"),
      modules: [accessSchema],
      logger: pino({ level: "silent" }),
    });
    cleanups.push(() => database.close());

    const serverId = `srv_${name}_${randomBytes(6).toString("hex")}`;
    const daemonKeyPair = generateKeyPair();
    const daemonPublicKeyB64 = exportPublicKey(daemonKeyPair.publicKey);
    const passwordStore = new DaemonPasswordStore({
      initialHash: null,
      managedByEnv: false,
      persistHash: async () => {},
    });
    const accessService = new AccessService({
      database,
      paseoHome: home,
      serverId,
      daemonPublicKeyB64,
      passwordStore,
    });
    const connectedHosts = new ConnectedHosts({
      home,
      self: { serverId, label: name, version: "0.23.0" },
    });
    cleanups.push(() => connectedHosts.close());

    let relayEnabled = relayInitiallyEnabled;
    const relayControl: RelayControl = {
      settings: () => ({
        enabled: relayEnabled,
        endpoint: "relay.paseo.sh:443",
        publicEndpoint: "relay.paseo.sh:443",
        useTls: true,
        publicUseTls: true,
        requireProtectedSecurity: true,
      }),
      status: () => ({
        enabled: relayEnabled,
        endpoint: "relay.paseo.sh:443",
        publicEndpoint: "relay.paseo.sh:443",
        useTls: true,
        publicUseTls: true,
        requireProtectedSecurity: true,
        isDefaultEndpoint: true,
        state: relayEnabled ? "connected" : "disabled",
        lastError: null,
        disconnectsCurrentConnection: false,
        connectedClientCount: 0,
      }),
      set: async (change) => {
        if (typeof change.enabled === "boolean") relayEnabled = change.enabled;
        return {
          confirmationRequired: false,
          disconnectedSessionCount: 0,
          relay: relayControl.status({ usesRelay: false }),
        };
      },
    };

    let pairingRef: LanPairingService | null = null;
    const discovery = new LanDiscoveryService({
      discoveryId: computeDiscoveryId(serverId, daemonPublicKeyB64),
      keyFingerprint: computeShortKeyFingerprint(daemonPublicKeyB64),
      getLabel: () => name,
      getMachineKind: () => "desktop",
      version: "0.23.0",
      getPairingPort: () => pairingRef?.getPairingPort() ?? null,
      getRelayEnabled: () => relayEnabled,
      ...network,
      allowLoopback: true,
    });
    const pairing = new LanPairingService({
      paseoHome: home,
      serverId,
      daemonKeyPair,
      daemonPublicKeyB64,
      getLabel: () => name,
      accessService,
      connectedHosts,
      discovery,
      relayControl,
      attachLanSocket: async () => {},
      preferredPort: 0,
      allowLoopback: true,
      wrongPinDelayMs: 0,
    });
    pairingRef = pairing;

    await pairing.start();
    await discovery.start();
    cleanups.push(() => discovery.stop());
    cleanups.push(() => pairing.stop());

    return {
      home,
      serverId,
      daemonPublicKeyB64,
      accessService,
      connectedHosts,
      discovery,
      pairing,
      getRelayEnabled: () => relayEnabled,
    };
  }

  test("discovers peer, enforces PIN attempt cap, pairs with SPAKE2, enrolls keys, and enables protected relay", async () => {
    const network = await createDiscoveryNetwork();
    const nodeA = await createTestNode("laptop-a", network, false);
    const findB = () => nodeA.discovery.listPeers().find((p) => p.label === "studio-b");
    const discovered = new Promise<void>((resolve) => {
      nodeA.discovery.observe(() => {
        if (findB()) resolve();
      });
    });
    const nodeB = await createTestNode("studio-b", network, false);
    await discovered;
    const peerB = findB();
    expect(peerB).toBeDefined();
    expect(peerB!.keyFingerprint).toBe(computeShortKeyFingerprint(nodeB.daemonPublicKeyB64));
    expect(peerB!.relayEnabled).toBe(false);

    // 1. Start pairing -> nodeB emits incoming PIN
    const incomingEvents: Array<{ pairingId: string; pin: string }> = [];
    nodeB.pairing.observe((ev) => {
      if (ev.type === "incoming") {
        incomingEvents.push({ pairingId: ev.request.pairingId, pin: ev.request.pin });
      }
    });

    const started = await nodeA.pairing.startPairing({
      discoveryId: peerB!.discoveryId,
      includeRelay: true,
    });
    expect(incomingEvents).toHaveLength(1);
    expect(incomingEvents[0]!.pairingId).toBe(started.pairingId);
    const correctPin = incomingEvents[0]!.pin;

    // 2. Wrong PIN fails without exposing credentials
    const wrongPin = correctPin.startsWith("0") ? "999999" : "000000";
    await expect(
      nodeA.pairing.submitPin({
        pairingId: started.pairingId,
        pin: wrongPin,
        includeRelay: true,
        actorSourceId: "owner",
        actorManageSources: true,
      }),
    ).rejects.toThrow(/Incorrect pairing PIN/);

    // 3. Correct PIN succeeds, enrolls both daemon + desktop client Ed25519 keys, and safely enables relay
    const clientPriv = ed25519.utils.randomSecretKey();
    const clientPubB64 = Buffer.from(ed25519.getPublicKey(clientPriv)).toString("base64");

    const paired = await nodeA.pairing.submitPin({
      pairingId: started.pairingId,
      pin: correctPin,
      includeRelay: true,
      clientDevicePublicKeyB64: clientPubB64,
      clientLabel: "hexu Desktop",
      actorSourceId: "owner",
      actorManageSources: true,
    });

    expect(paired.serverId).toBe(nodeB.serverId);
    expect(paired.directUrl).toContain("security=protected");
    expect(paired.directUrl).toContain("ssl=false");
    expect(paired.relayUrl).toBeTruthy();
    expect(paired.relayUrl).toContain("#offer=");
    expect(paired.relayError).toBeNull();

    // Relay was automatically enabled AND relayRequiresAuth latched ON because nodeB had no password!
    expect(nodeB.getRelayEnabled()).toBe(true);
    expect(nodeB.accessService.getPolicy().relayRequiresAuth).toBe(true);

    // Client device key was enrolled on nodeB under owner account
    const accounts = nodeB.accessService.listAccounts({
      accountId: "owner",
      permissions: ["access.manage"],
    });
    const owner = accounts.accounts.find((a) => a.id === "owner");
    const enrolledKeys = owner?.credentials.map((c) => c.publicKeyB64) ?? [];
    expect(enrolledKeys).toContain(clientPubB64);

    // 4. Replaying the same pairingId after completion fails
    await expect(
      nodeA.pairing.submitPin({
        pairingId: started.pairingId,
        pin: correctPin,
        actorSourceId: "owner",
        actorManageSources: true,
      }),
    ).rejects.toThrow(/expired|not found/i);

    // 5. Three wrong PIN attempts burn a session completely
    const started2 = await nodeA.pairing.startPairing({
      discoveryId: peerB!.discoveryId,
      includeRelay: false,
    });
    const pin2 = incomingEvents[1]!.pin;
    const bad2 = pin2.startsWith("1") ? "222222" : "111111";
    for (let i = 0; i < 3; i += 1) {
      await expect(
        nodeA.pairing.submitPin({
          pairingId: started2.pairingId,
          pin: bad2,
          actorSourceId: "owner",
          actorManageSources: true,
        }),
      ).rejects.toThrow();
    }
    expect(nodeB.pairing.listPendingIncoming()).toHaveLength(0);
  });

  test("LAN encrypted listener enforces authentication even when daemon access mode is open", async () => {
    const network = await createDiscoveryNetwork();
    const nodeB = await createTestNode("open-host-b", network, false);

    // Access mode is open and no password is set.
    expect(nodeB.accessService.getPolicy().mode).toBe("open");

    // An unauthenticated direct LAN socket with requireAuth: true MUST be rejected.
    const unauth = await nodeB.accessService.resolveHello({
      hello: {
        type: "hello",
        clientId: "attacker-1",
        clientType: "cli",
        protocolVersion: 1,
      },
      transport: "direct",
      requireAuth: true,
    });
    expect(unauth.kind).toBe("rejected");
    if (unauth.kind === "rejected") {
      expect(unauth.reason).toBe("auth_required");
    }

    // An enrolled LAN-paired Ed25519 device key passes challenge + proof and IS admitted.
    const priv = ed25519.utils.randomSecretKey();
    const pubB64 = Buffer.from(ed25519.getPublicKey(priv)).toString("base64");
    nodeB.accessService.enrollLanPairedDevice({
      publicKeyB64: pubB64,
      label: "Paired Laptop",
      clientType: "desktop",
    });

    const hello = {
      type: "hello" as const,
      clientId: "paired-1",
      clientType: "cli" as const,
      protocolVersion: 1,
      capabilities: { device_auth: true },
      device: {
        alg: "ed25519" as const,
        publicKeyB64: pubB64,
        label: "Paired Laptop",
      },
    };
    const challenged = await nodeB.accessService.resolveHello({
      hello,
      transport: "direct",
      requireAuth: true,
    });
    expect(challenged.kind).toBe("challenge");
    if (challenged.kind !== "challenge") return;

    const admitted = await nodeB.accessService.resolveHello({
      hello,
      transport: "direct",
      requireAuth: true,
      proof: challenged.proof,
    });
    expect(admitted.kind).toBe("admitted");
    if (admitted.kind === "admitted") {
      expect(admitted.admission.authMethod).toBe("device_key");
    }
  });
});
