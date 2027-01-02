import { cp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { z } from "zod";
import { createTempDir } from "../../test-utils/temp-dir.js";
import type { PluginRpcCaller } from "./index.js";
import {
  UI_BRIDGE_ACTION_METHOD,
  UI_BRIDGE_RENDER_METHOD,
  UI_ELEMENTS_SCHEMA_V1,
} from "./rn-ui-bridge/index.js";
import {
  createPluginTestService,
  createPluginTestServiceForStore,
  createPluginTestStore,
} from "./test-fixtures/plugin-service-harness.js";

const owner: PluginRpcCaller = {
  account: {
    id: "owner",
    service: false,
    label: "Owner",
    permissions: ["daemon.manage", "daemon.read"],
    metadata: {},
  },
  origin: { transport: "local_ipc" },
  scopedSession: { principalId: "owner", authMethod: "local_credential" },
};

const readOnlyCaller: PluginRpcCaller = {
  account: {
    id: "reader",
    service: false,
    label: "Reader",
    permissions: ["daemon.read"],
    metadata: {},
  },
  origin: { transport: "local_ipc" },
  scopedSession: { principalId: "reader", authMethod: "local_credential" },
};

const unprivilegedCaller: PluginRpcCaller = {
  account: {
    id: "guest",
    service: false,
    label: "Guest",
    permissions: [],
    metadata: {},
  },
  origin: { transport: "local_ipc" },
  scopedSession: { principalId: "guest", authMethod: "local_credential" },
};

function evaluateClientBundleContributions(bundle: string) {
  const registered = {
    screens: [] as Array<{ id: string; title: string }>,
    settingsScreens: [] as Array<{ id: string; title: string; icon: string }>,
    commandCenterItems: [] as Array<{ id: string; title: string }>,
    slashCommands: [] as Array<{ name: string; description: string; context: string }>,
  };
  const factory = new Function(`return ${bundle}`)() as (
    req: (name: string) => unknown,
  ) => { default: (plugin: unknown) => () => void };
  const mod = factory((name) => {
    if (name === "react") {
      return {
        createElement: () => null,
        useState: (v: unknown) => [v, () => {}],
        useRef: (v: unknown) => ({ current: v }),
        useCallback: (fn: unknown) => fn,
        useMemo: (fn: () => unknown) => fn(),
        useEffect: () => {},
      };
    }
    if (name === "react-native") {
      return {
        View: "View",
        Text: "Text",
        Pressable: "Pressable",
        TextInput: "TextInput",
        Switch: "Switch",
        ScrollView: "ScrollView",
      };
    }
    if (name === "zod") return { z };
    if (name === "@getpaseo/plugin") {
      return {
        defineRpc: (d: unknown) => d,
        defineSubscription: (d: unknown) => d,
      };
    }
    if (name === "@getpaseo/plugin/client") {
      return {
        useRpc: () => () => Promise.resolve({}),
        useSubscription: () => ({ status: "live" }),
        openExternalUrl: () => Promise.resolve(),
      };
    }
    throw new Error(`Disallowed client module: ${name}`);
  });
  const cleanup = mod.default({
    addScreen: (c: { id: string; title: string }) => {
      registered.screens.push({ id: c.id, title: c.title });
      return () => {};
    },
    addSettingsScreen: (c: { id: string; title: string; icon: string }) => {
      registered.settingsScreens.push({ id: c.id, title: c.title, icon: c.icon });
      return () => {};
    },
    addCommandCenterItem: (c: { id: string; title: string }) => {
      registered.commandCenterItems.push({ id: c.id, title: c.title });
      return () => {};
    },
    addSlashCommand: (c: { name: string; description: string; context: string }) => {
      registered.slashCommands.push({
        name: c.name,
        description: c.description,
        context: c.context,
      });
      return () => {};
    },
  });
  cleanup();
  return registered;
}

describe("daemon-synthesized generic React Native UI bridge E2E", () => {
  test("starts a ui.wasm plugin without WebAssembly and reports unavailable UI on demand", async () => {
    const home = await createTempDir("rn-bridge-unavailable-");
    const pluginDir = path.join(home, "wasm-ui-demo");
    await mkdir(pluginDir);
    await writeFile(
      path.join(pluginDir, "paseo-plugin.json"),
      JSON.stringify({
        id: "wasm-ui-demo",
        name: "WASM UI Demo",
        wasm: { abi: 1, ui: "ui.wasm" },
      }),
    );
    // A header-only module verifies that startup defers UI ABI validation.
    await writeFile(path.join(pluginDir, "ui.wasm"), Buffer.from("0061736d01000000", "hex"));

    vi.stubGlobal("WebAssembly", undefined);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const service = createPluginTestService(home);
    onTestFinished(() => service.stopAllPlugins());
    await service.start();

    await expect(service.installDirectory({ path: pluginDir })).resolves.toMatchObject({
      id: "wasm-ui-demo",
      status: "running",
    });
    const entry = service.catalog().find((plugin) => plugin.id === "wasm-ui-demo");
    expect(entry?.clientBundle).toContain(UI_BRIDGE_RENDER_METHOD);
    await expect(
      service.invokePluginRpc("wasm-ui-demo", UI_BRIDGE_RENDER_METHOD, {}, owner),
    ).rejects.toThrow(/UI WASM requires WebAssembly, which is unavailable/);
  });

  test("synthesizes RN bridge for declarative hexu.ui.elements@1 plugin, enforces per-RPC ACLs, and redacts secrets", async () => {
    const home = await createTempDir("rn-bridge-declarative-");
    const pluginDir = path.join(home, "declarative-ops");
    await mkdir(pluginDir, { recursive: true });

    await writeFile(
      path.join(pluginDir, "paseo-plugin.json"),
      JSON.stringify({
        id: "declarative-ops",
        name: "Declarative Ops",
        ui: {
          schema: UI_ELEMENTS_SCHEMA_V1,
          renderMethod: "ui.render",
          actionMethod: "ui.action",
          screens: [{ id: "dashboard", title: "Ops Dashboard", icon: "LayoutGrid" }],
        },
      }),
    );

    // Deliberately ship index.hexu.tsx WITHOUT index.client.tsx.
    await writeFile(
      path.join(pluginDir, "index.hexu.tsx"),
      `export default function contribute(ui: any) { ui.page({ id: "dashboard", title: "Ops Dashboard" }); }\n`,
    );

    await writeFile(
      path.join(pluginDir, "index.server.ts"),
      `
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const renderContract = defineRpc({
  name: "ui.render",
  permissions: ["daemon.read", "daemon.manage"],
  input: z.any(),
  output: z.any(),
});

const actionContract = defineRpc({
  name: "ui.action",
  permissions: ["daemon.manage"],
  input: z.any(),
  output: z.any(),
});

export default function setup(plugin: any) {
  let revision = 1;
  let concurrency = 4;
  let aborted = false;
  let lastMutationId = "";
  let lastPasswordHandle: unknown = null;

  function buildDoc() {
    return {
      schema: "hexu.ui.elements@1",
      revision,
      title: "Ops Dashboard",
      root: {
        type: "v_stack",
        children: [
          {
            type: "SegmentedProgress",
            id: "prog",
            title: "Workers",
            segments: [
              { id: "pass", label: "Pass", count: 12, tone: "success" },
              { id: "fail", label: "Fail", count: 1, tone: "danger" },
            ],
            workerBars: [
              { workerId: "w1", label: "Worker 1", elapsedMs: 5000, timeoutMs: 20000, tone: "accent" },
            ],
          },
          {
            type: "StatusGrid",
            id: "grid",
            title: "Checks",
            columns: 4,
            cells: [
              { id: "c1", shortLabel: "C1", state: aborted ? "skipped" : "pass", tooltip: "Check 1" },
            ],
          },
          {
            type: "StreamFeed",
            id: "feed",
            title: "Events",
            lines: [{ seq: 1, gutterTag: "sys", kind: "stdout", text: "Bearer " + ["sk", "live", "shouldBeScrubbed12345"].join("_") }],
          },
          {
            type: "ChecklistTree",
            id: "checks",
            title: "Readiness",
            groups: [{ id: "g1", title: "Core", items: [{ id: "i1", label: "Ready", checked: true, status: "done" }] }],
          },
          {
            type: "ActionBar",
            id: "bar",
            actions: [
              {
                actionId: "abort",
                label: aborted ? "Aborted" : "Abort Run",
                tone: "danger",
                confirm: { promptLabel: "Confirm abort?", confirmLabel: "Abort", cancelLabel: "Cancel" },
              },
            ],
          },
          {
            type: "ControlForm",
            id: "cfg",
            title: "Controls",
            fields: [
              { fieldId: "concurrency", label: "Concurrency", control: { kind: "number", value: concurrency, min: 1, max: 16, step: 1 } },
              { fieldId: "vault_pw", label: "Vault Password", control: { kind: "password", value: "plaintext-never-return", configured: Boolean(lastPasswordHandle) } },
            ],
          },
          {
            type: "SecretField",
            id: "api_secret",
            label: "API Key",
            vaultHandleRef: "pass://vault/api",
            maskedPreview: "••••••••••••",
            secret: "top-secret-raw-value",
            allowCopy: true,
            allowReveal: true,
          },
          {
            type: "CountdownCode",
            id: "totp",
            label: "TOTP",
            vaultHandleRef: "pass://vault/totp",
            expiresAtMs: Date.now() + 25000,
            periodMs: 30000,
            maskedPlaceholder: "••• •••",
            code: "991122",
          },
          {
            type: "LinePlot",
            id: "plot",
            title: "Throughput",
            series: [{ id: "s1", label: "ops/s", points: [{ x: 1, y: 10 }, { x: 2, y: 20 }] }],
          },
          {
            type: "text",
            text: "mut=" + lastMutationId + " pw=" + (lastPasswordHandle ? "staged" : "unset"),
          },
        ],
      },
    };
  }

  plugin.handle(renderContract, async () => buildDoc());
  plugin.handle(actionContract, async (input: any) => {
    lastMutationId = String(input.clientMutationId || "");
    if (input.event?.kind === "action_bar" && input.event.actionId === "abort" && input.event.stage === "confirmed") {
      aborted = true;
      revision += 1;
    } else if (input.event?.kind === "field_changed" && input.event.fieldId === "concurrency") {
      concurrency = Number(input.event.value?.value ?? concurrency);
      revision += 1;
    } else if (input.event?.kind === "field_changed" && input.event.fieldId === "vault_pw") {
      lastPasswordHandle = input.event.value;
      revision += 1;
    }
    return buildDoc();
  });

  return () => {};
}
`,
    );

    const service = createPluginTestService(home);
    onTestFinished(async () => {
      await service.stopAllPlugins();
    });
    await service.start();
    await service.installDirectory({ path: pluginDir });

    const entry = service.catalog().find((p) => p.id === "declarative-ops");
    expect(entry).toBeDefined();
    expect(entry!.clientBundle.length).toBeGreaterThan(200);

    const contributions = evaluateClientBundleContributions(entry!.clientBundle);
    expect(contributions.screens).toEqual([{ id: "dashboard", title: "Ops Dashboard" }]);
    expect(contributions.settingsScreens).toHaveLength(1);

    // Unprivileged caller is denied both render and action.
    await expect(
      service.invokePluginRpc("declarative-ops", UI_BRIDGE_RENDER_METHOD, {}, unprivilegedCaller),
    ).rejects.toThrow();
    await expect(
      service.invokePluginRpc(
        "declarative-ops",
        UI_BRIDGE_ACTION_METHOD,
        { event: { kind: "press", id: "abort" } },
        unprivilegedCaller,
      ),
    ).rejects.toThrow();

    // Read-only caller can render (matches ui.render permissions) but CANNOT invoke action (requires daemon.manage).
    const rendered = await service.invokePluginRpc(
      "declarative-ops",
      UI_BRIDGE_RENDER_METHOD,
      { screenId: "dashboard", sessionId: "s1" },
      readOnlyCaller,
    );
    const serialized = JSON.stringify(rendered.output);
    expect(serialized).toContain("Ops Dashboard");
    expect(serialized).toContain("segmented_progress");
    expect(serialized).toContain("status_grid");
    expect(serialized).toContain("stream_feed");
    expect(serialized).toContain("checklist_tree");
    expect(serialized).toContain("action_bar");
    expect(serialized).toContain("control_form");
    expect(serialized).toContain("secret_field");
    expect(serialized).toContain("countdown_code");
    expect(serialized).toContain("line_plot");
    // Secrets strictly redacted!
    expect(serialized).not.toContain("top-secret-raw-value");
    expect(serialized).not.toContain("plaintext-never-return");
    expect(serialized).not.toContain("991122");
    expect(serialized).not.toContain(["sk", "live", "shouldBeScrubbed12345"].join("_"));

    await expect(
      service.invokePluginRpc(
        "declarative-ops",
        UI_BRIDGE_ACTION_METHOD,
        {
          screenId: "dashboard",
          baseRevision: 1,
          clientMutationId: "mut_deny_1",
          event: { kind: "action_bar", actionId: "abort", stage: "confirmed" },
        },
        readOnlyCaller,
      ),
    ).rejects.toThrow();

    // Owner with daemon.manage can dispatch ControlForm number, password handle, and 2-step ActionBar confirm.
    const afterForm = await service.invokePluginRpc(
      "declarative-ops",
      UI_BRIDGE_ACTION_METHOD,
      {
        screenId: "dashboard",
        baseRevision: 1,
        clientMutationId: "mut_form_1",
        event: {
          kind: "field_changed",
          fieldId: "concurrency",
          value: { kind: "int", value: 8 },
        },
      },
      owner,
    );
    expect(afterForm.output).toMatchObject({ revision: 2 });
    expect(JSON.stringify(afterForm.output)).toContain("mut=mut_form_1");

    const afterPw = await service.invokePluginRpc(
      "declarative-ops",
      UI_BRIDGE_ACTION_METHOD,
      {
        screenId: "dashboard",
        baseRevision: 2,
        clientMutationId: "mut_pw_1",
        event: {
          kind: "field_changed",
          fieldId: "vault_pw",
          value: { kind: "password", configured: true },
        },
      },
      owner,
    );
    expect(afterPw.output).toMatchObject({ revision: 3 });
    expect(JSON.stringify(afterPw.output)).toContain("pw=staged");

    const afterConfirm = await service.invokePluginRpc(
      "declarative-ops",
      UI_BRIDGE_ACTION_METHOD,
      {
        screenId: "dashboard",
        baseRevision: 3,
        clientMutationId: "mut_confirm_1",
        event: { kind: "action_bar", actionId: "abort", stage: "confirmed" },
      },
      owner,
    );
    expect(afterConfirm.output).toMatchObject({ revision: 4 });
    expect(JSON.stringify(afterConfirm.output)).toContain("Aborted");
  });

  test("preserves native index.client.tsx precedence untouched over declarative UI", async () => {
    const home = await createTempDir("rn-bridge-precedence-");
    const pluginDir = path.join(home, "native-client-wins");
    await mkdir(pluginDir, { recursive: true });

    await writeFile(
      path.join(pluginDir, "paseo-plugin.json"),
      JSON.stringify({
        id: "native-client-wins",
        name: "Native Client Wins",
        ui: { schema: UI_ELEMENTS_SCHEMA_V1, renderMethod: "ui.render" },
      }),
    );
    await writeFile(
      path.join(pluginDir, "index.server.ts"),
      `
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
const render = defineRpc({ name: "ui.render", input: z.any(), output: z.any() });
export default function setup(plugin: any) {
  plugin.handle(render, async () => ({
    schema: "hexu.ui.elements@1",
    revision: 1,
    root: { type: "text", text: "bridge-should-not-activate" },
  }));
  return () => {};
}
`,
    );
    await writeFile(
      path.join(pluginDir, "index.client.tsx"),
      `
export const marker = "NATIVE_CLIENT_BUNDLE_MARKER";
export default function contribute() {
  return () => {};
}
`,
    );

    const service = createPluginTestService(home);
    onTestFinished(async () => {
      await service.stopAllPlugins();
    });
    await service.start();
    await service.installDirectory({ path: pluginDir });

    const entry = service.catalog().find((p) => p.id === "native-client-wins");
    expect(entry?.clientBundle).toContain("NATIVE_CLIENT_BUNDLE_MARKER");
    expect(entry?.clientBundle).not.toContain(UI_BRIDGE_RENDER_METHOD);

    await expect(
      service.invokePluginRpc("native-client-wins", UI_BRIDGE_RENDER_METHOD, {}, owner),
    ).rejects.toThrow(/does not contribute/i);
  });

  const loopbackPluginPath = process.env.HEXU_LOOPBACK_LLM_PLUGIN;
  test.skipIf(!loopbackPluginPath)(
    "compiles authored index.client.tsx alongside server.wasm for hybrid maci0/hexu-plugin-loopback-llm v0.1.1",
    async () => {
      const hasClientEntry = await stat(path.join(loopbackPluginPath!, "index.client.tsx"))
        .then((info) => info.isFile())
        .catch(() => false);
      if (!hasClientEntry) return;

      const home = await createTempDir("rn-bridge-loopback-hybrid-");
      const pluginCopy = path.join(home, "loopback-llm");
      await cp(loopbackPluginPath!, pluginCopy, { recursive: true });

      const service = createPluginTestServiceForStore({
        home,
        store: createPluginTestStore(home),
        daemonVersion: "0.23.3",
      });
      onTestFinished(async () => {
        await service.stopAllPlugins();
      });
      await service.start();

      const installed = await service.installDirectory({ path: pluginCopy });
      expect(installed.id).toBe("loopback-llm");

      // Hybrid WASM + authored index.client.tsx must publish the authored client bundle untouched.
      const catalogEntry = service.catalog().find((p) => p.id === "loopback-llm");
      expect(catalogEntry).toBeDefined();
      expect(catalogEntry!.clientBundle.length).toBeGreaterThan(200);
      expect(catalogEntry!.clientBundleHash).toMatch(/^[0-9a-f]{64}$/);
      expect(catalogEntry!.clientBundle).not.toContain(UI_BRIDGE_RENDER_METHOD);

      // Bridge RPC must NOT activate when authored index.client.tsx is present.
      await expect(
        service.invokePluginRpc("loopback-llm", UI_BRIDGE_RENDER_METHOD, {}, owner),
      ).rejects.toThrow(/does not contribute/i);

      // server.wasm RPCs continue working cleanly alongside the authored client bundle.
      const status = await service.invokePluginRpc("loopback-llm", "status", {}, owner);
      expect(status.output).toMatchObject({ enabled: false, port: 17922 });
    },
  );

  test.skipIf(!loopbackPluginPath)(
    "synthesizes RN bridge for real maci0/hexu-plugin-loopback-llm ui.wasm + server.wasm without index.client.tsx",
    async () => {
      const home = await createTempDir("rn-bridge-loopback-llm-");
      const pluginCopy = path.join(home, "loopback-llm");
      await cp(loopbackPluginPath!, pluginCopy, { recursive: true });
      await rm(path.join(pluginCopy, "index.client.tsx"), { force: true });
      await rm(path.join(pluginCopy, "index.client.ts"), { force: true });

      // Confirm this pure-WASM copy has NO index.client.tsx or index.client.ts.
      await expect(stat(path.join(pluginCopy, "index.client.tsx"))).rejects.toThrow();
      await expect(stat(path.join(pluginCopy, "index.client.ts"))).rejects.toThrow();

      const service = createPluginTestServiceForStore({
        home,
        store: createPluginTestStore(home),
        daemonVersion: "0.23.3",
      });
      onTestFinished(async () => {
        await service.stopAllPlugins();
      });
      await service.start();

      const installed = await service.installDirectory({ path: pluginCopy });
      expect(installed.id).toBe("loopback-llm");

      // Catalog must include a synthesized Paseo RN client bundle!
      const catalogEntry = service.catalog().find((p) => p.id === "loopback-llm");
      expect(catalogEntry).toBeDefined();
      expect(catalogEntry!.clientBundle.length).toBeGreaterThan(200);
      expect(catalogEntry!.clientBundleHash).toMatch(/^[0-9a-f]{64}$/);

      // Evaluate synthesized bundle against stock Paseo client contract.
      const contributions = evaluateClientBundleContributions(catalogEntry!.clientBundle);
      expect(contributions.screens).toEqual([
        { id: "loopback-llm", title: "Loopback LLM Proxy" },
      ]);
      expect(contributions.settingsScreens).toEqual([
        expect.objectContaining({ id: "loopback-llm", title: "Loopback LLM Proxy" }),
      ]);
      expect(contributions.slashCommands).toEqual([
        expect.objectContaining({ name: "loopback-llm", context: "workspace" }),
      ]);

      // ACL enforcement: unprivileged caller is rejected on render and action.
      await expect(
        service.invokePluginRpc("loopback-llm", UI_BRIDGE_RENDER_METHOD, {}, unprivilegedCaller),
      ).rejects.toThrow();
      await expect(
        service.invokePluginRpc(
          "loopback-llm",
          UI_BRIDGE_ACTION_METHOD,
          { event: { kind: "press", id: "toggle" } },
          unprivilegedCaller,
        ),
      ).rejects.toThrow();

      // Initial render hydrates status from server.wasm via ACL-checked RPC effect.
      const initial = await service.invokePluginRpc(
        "loopback-llm",
        UI_BRIDGE_RENDER_METHOD,
        { screenId: "loopback-llm", sessionId: "phone-1" },
        owner,
      );
      const initialJson = JSON.stringify(initial.output);
      expect(initialJson).toContain("Loopback OpenAI-Compatible /v1 LLM Proxy");
      expect(initialJson).toContain("Status: Disabled (opt-in)");
      expect(initialJson).toContain("http://127.0.0.1:17922/v1");
      expect(initialJson).toContain("Enable Proxy");

      // Dispatch enable via toggle press round-trip.
      const enabled = await service.invokePluginRpc(
        "loopback-llm",
        UI_BRIDGE_ACTION_METHOD,
        {
          screenId: "loopback-llm",
          sessionId: "phone-1",
          event: { kind: "press", id: "toggle" },
        },
        owner,
      );
      const enabledJson = JSON.stringify(enabled.output);
      expect(enabledJson).toContain("Status: Enabled (127.0.0.1 only)");
      expect(enabledJson).toContain("Disable Proxy");

      // Dispatch setConfig via drafts + save press round-trip.
      const saved = await service.invokePluginRpc(
        "loopback-llm",
        UI_BRIDGE_ACTION_METHOD,
        {
          screenId: "loopback-llm",
          sessionId: "phone-1",
          drafts: {
            port: "18922",
            tokenEnv: "HEXU_PROXY_TOKEN",
            aliases: "fast=claude/claude-haiku-4-5",
            fallbackChain: "claude/claude-sonnet-4-5\ncodex/gpt-5.4-mini",
          },
          event: { kind: "press", id: "save" },
        },
        owner,
      );
      const savedJson = JSON.stringify(saved.output);
      expect(savedJson).toContain("http://127.0.0.1:18922/v1");
      expect(savedJson).toContain("Bearer token env");

      // Verify server.wasm really persisted the updated config!
      const statusRpc = await service.invokePluginRpc("loopback-llm", "status", {}, owner);
      expect(statusRpc.output).toMatchObject({
        enabled: true,
        port: 18922,
        tokenEnv: "HEXU_PROXY_TOKEN",
        authConfigured: true,
        aliases: { fast: "claude/claude-haiku-4-5" },
        fallbackChain: ["claude/claude-sonnet-4-5", "codex/gpt-5.4-mini"],
      });

      // Dispatch copy_url effect and verify client copy + toast effects are returned.
      const copied = await service.invokePluginRpc(
        "loopback-llm",
        UI_BRIDGE_ACTION_METHOD,
        {
          screenId: "loopback-llm",
          sessionId: "phone-1",
          event: { kind: "press", id: "copy_url" },
        },
        owner,
      );
      expect((copied.output as { effects: unknown[] }).effects).toEqual(
        expect.arrayContaining([
          { kind: "copy", text: "http://127.0.0.1:18922/v1" },
          expect.objectContaining({ kind: "toast", variant: "success" }),
        ]),
      );

      // Dispatch disable via toggle press round-trip.
      const disabled = await service.invokePluginRpc(
        "loopback-llm",
        UI_BRIDGE_ACTION_METHOD,
        {
          screenId: "loopback-llm",
          sessionId: "phone-1",
          event: { kind: "press", id: "toggle" },
        },
        owner,
      );
      expect(JSON.stringify(disabled.output)).toContain("Status: Disabled (opt-in)");
    },
  );
});
