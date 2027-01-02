import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { createTempDir } from "../../../test-utils/temp-dir.js";
import { loadEsbuild } from "../compiler-esbuild.js";
import {
  BRIDGE_LIMITS,
  checkUiWasmAbi,
  looksLikeRawSecret,
  RnUiBridgeHost,
  sanitizeBridgePayload,
  synthesizeRnClientBridgeBundle,
  UI_BRIDGE_ACTION_METHOD,
  UI_BRIDGE_RENDER_METHOD,
  UI_ELEMENTS_SCHEMA_V1,
  type BridgeMetadata,
} from "./index.js";

function encodeUleb(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function section(id: number, body: number[]): number[] {
  return [id, ...encodeUleb(body.length), ...body];
}

function encodeString(text: string): number[] {
  const bytes = [...Buffer.from(text, "utf8")];
  return [...encodeUleb(bytes.length), ...bytes];
}

function buildMinimalUiWasm(options?: {
  withImport?: boolean;
  withStart?: boolean;
  maxPages?: number;
  unboundedMemory?: boolean;
}): Uint8Array {
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  // Type 0: () -> i32, Type 1: (i32) -> i64, Type 2: () -> ()
  const typeSection = section(1, [3, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7e, 0x60, 0, 0]);
  const importSection = options?.withImport
    ? section(2, [1, ...encodeString("env"), ...encodeString("host_fn"), 0x00, 2])
    : [];
  const fnSection = section(3, options?.withStart ? [3, 0, 1, 2] : [2, 0, 1]);
  const memBody = options?.unboundedMemory
    ? [1, 0x00, 1]
    : [1, 0x01, 1, ...encodeUleb(options?.maxPages ?? 4)];
  const memSection = section(5, memBody);
  const fnOffset = options?.withImport ? 1 : 0;
  const exportSection = section(7, [
    3,
    ...encodeString("memory"),
    0x02,
    0,
    ...encodeString("hexu_input_v1"),
    0x00,
    fnOffset,
    ...encodeString("hexu_eval_v1"),
    0x00,
    fnOffset + 1,
  ]);
  const startSection = options?.withStart ? section(8, [fnOffset + 2]) : [];
  const body0 = [0, 0x41, 0x00, 0x0b];
  const body1 = [0, 0x42, 0x00, 0x0b];
  const body2 = [0, 0x0b];
  const bodies = options?.withStart ? [body0, body1, body2] : [body0, body1];
  const codeSection = section(10, [
    bodies.length,
    ...bodies.flatMap((b) => [...encodeUleb(b.length), ...b]),
  ]);
  return new Uint8Array([
    ...header,
    ...typeSection,
    ...importSection,
    ...fnSection,
    ...memSection,
    ...exportSection,
    ...startSection,
    ...codeSection,
  ]);
}

describe("rn-ui-bridge sanitization, redaction, and DoS bounds", () => {
  it("rejects trees exceeding max depth fail-closed", () => {
    let node: Record<string, unknown> = { kind: "text", text: "leaf" };
    for (let i = 0; i <= BRIDGE_LIMITS.maxDepth + 2; i++) {
      node = { kind: "vstack", children: [node] };
    }
    expect(() =>
      sanitizeBridgePayload(
        { schema: UI_ELEMENTS_SCHEMA_V1, revision: 1, root: node },
        "deep",
        "Deep",
      ),
    ).toThrow(/max depth/i);
  });

  it("rejects trees exceeding max nodes fail-closed", () => {
    const children = Array.from({ length: BRIDGE_LIMITS.maxNodes + 10 }, (_, i) => ({
      kind: "text",
      text: `n${i}`,
    }));
    // Split across two layers so array clamp does not mask total node count.
    const groups = Array.from({ length: 4 }, (_, g) => ({
      kind: "vstack",
      children: children.slice(g * 300, (g + 1) * 300),
    }));
    expect(() =>
      sanitizeBridgePayload(
        { schema: UI_ELEMENTS_SCHEMA_V1, revision: 1, root: { kind: "vstack", children: groups } },
        "wide",
        "Wide",
      ),
    ).toThrow(/max nodes/i);
  });

  it("strictly redacts secrets in SecretField, ControlForm password, CountdownCode, CommandPreview, and StreamFeed", () => {
    const fakeApiKey = ["sk", "live", "SyntheticTokenValue1234567890"].join("_");
    const fakeGhToken = ["ghp", "1234567890abcdef1234567890abcdef"].join("_");
    const fakeJwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3OCJ9", "sig"].join(".");
    const doc = {
      schema: UI_ELEMENTS_SCHEMA_V1,
      revision: 7,
      title: "Vault Controls",
      root: {
        type: "v_stack",
        children: [
          {
            type: "SecretField",
            id: "api_key",
            label: "Provider API Key",
            vaultHandleRef: "pass://agent-vault/openai-key",
            maskedPreview: fakeApiKey,
            secret: "raw-secret-must-never-leak",
            plaintext: "raw-plaintext-must-never-leak",
            allowCopy: true,
            allowReveal: true,
          },
          {
            type: "ControlForm",
            id: "vault_form",
            fields: [
              {
                fieldId: "passphrase",
                label: "Vault Passphrase",
                control: {
                  kind: "password",
                  value: "my-raw-passphrase",
                  configured: true,
                  placeholder: "Enter passphrase",
                },
              },
            ],
          },
          {
            type: "CountdownCode",
            id: "totp",
            label: "2FA Code",
            vaultHandleRef: "pass://agent-vault/totp",
            expiresAtMs: Date.now() + 25_000,
            periodMs: 30_000,
            digits: 6,
            maskedPlaceholder: "482913",
            code: "482913",
            otp: "482913",
          },
          {
            type: "CommandPreview",
            id: "launch_cmd",
            program: "pass-cli",
            args: [
              { text: "run", redacted: false },
              { text: "super-secret-arg", redacted: true },
              { text: `Bearer ${fakeJwt}`, redacted: false },
            ],
            blockedReason: "Preflight check failed",
            launchActions: [{ actionId: "run", label: "Launch" }],
          },
          {
            type: "StreamFeed",
            id: "logs",
            lines: [
              {
                seq: 1,
                gutterTag: "w1",
                kind: "stdout",
                text: `Authorization: Bearer ${fakeGhToken}`,
              },
            ],
          },
        ],
      },
    };

    const sanitized = sanitizeBridgePayload(doc, "vault", "Vault");
    const serialized = JSON.stringify(sanitized);

    expect(sanitized.redacted).toBe(true);
    expect(serialized).not.toContain("raw-secret-must-never-leak");
    expect(serialized).not.toContain("raw-plaintext-must-never-leak");
    expect(serialized).not.toContain(fakeApiKey);
    expect(serialized).not.toContain("my-raw-passphrase");
    expect(serialized).not.toContain("482913");
    expect(serialized).not.toContain("super-secret-arg");
    expect(serialized).not.toContain(fakeGhToken);
    expect(serialized).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(serialized).toContain("••••••••••••");
    expect(serialized).toContain("••• •••");
    expect(serialized).toContain("<REDACTED>");
    expect(looksLikeRawSecret(fakeApiKey)).toBe(true);
    expect(looksLikeRawSecret("••••••••••••")).toBe(false);
  });

  it("normalizes unknown future element kinds to unsupported without crashing", () => {
    const sanitized = sanitizeBridgePayload(
      {
        schema: UI_ELEMENTS_SCHEMA_V1,
        revision: 1,
        root: {
          type: "v_stack",
          children: [{ type: "quantum_hologram_v9", id: "q1" }],
        },
      },
      "future",
      "Future",
    );
    const children = sanitized.screen.tree.children as Array<Record<string, unknown>>;
    expect(children[0]).toMatchObject({ kind: "unsupported", rawKind: "quantum_hologram_v9" });
  });
});

describe("rn-ui-bridge WASM UI ABI sandbox verifier", () => {
  it("accepts a valid import-free bounded UI WASM module", () => {
    const valid = buildMinimalUiWasm({ maxPages: 32 });
    expect(() => checkUiWasmAbi(valid)).not.toThrow();
  });

  it("rejects UI WASM modules with any host imports", () => {
    const withImport = buildMinimalUiWasm({ withImport: true });
    expect(() => checkUiWasmAbi(withImport)).toThrow(/imports are forbidden/i);
  });

  it("rejects UI WASM modules with a start section", () => {
    const withStart = buildMinimalUiWasm({ withStart: true });
    expect(() => checkUiWasmAbi(withStart)).toThrow(/start function is forbidden/i);
  });

  it("rejects UI WASM modules with unbounded or oversized memory", () => {
    expect(() => checkUiWasmAbi(buildMinimalUiWasm({ unboundedMemory: true }))).toThrow(
      /bounded 32-bit memory/i,
    );
    expect(() => checkUiWasmAbi(buildMinimalUiWasm({ maxPages: 512 }))).toThrow(
      /bounded 32-bit memory/i,
    );
  });
});

describe("rn-ui-bridge without WebAssembly", () => {
  it("loads and synthesizes a fallback screen, then rejects UI calls", async () => {
    const directory = await createTempDir("wasm-ui-unavailable-");
    await writeFile(path.join(directory, "ui.wasm"), buildMinimalUiWasm());
    vi.stubGlobal("WebAssembly", undefined);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });

    const bridge = await RnUiBridgeHost.fromWasmUi({
      directory,
      uiRelativePath: "ui.wasm",
      pluginId: "wasm-demo",
      pluginName: "WASM Demo",
    });
    onTestFinished(() => bridge.close());
    expect(bridge.metadata).toMatchObject({
      sourceKind: "wasm-ui",
      screens: [{ id: "wasm-demo", rawId: "wasm-demo", title: "WASM Demo" }],
      commands: [],
    });
    expect(synthesizeRnClientBridgeBundle(bridge.metadata)).toContain(UI_BRIDGE_RENDER_METHOD);

    const invokeRpc = vi.fn();
    const caller = { callerKey: "owner", invokeRpc, isAccessDenied: () => false };
    const unavailable = /UI WASM requires WebAssembly, which is unavailable/;
    await expect(bridge.render({ ...caller, rawInput: {} })).rejects.toThrow(unavailable);
    await expect(
      bridge.action({ ...caller, rawInput: { event: { kind: "press", id: "start" } } }),
    ).rejects.toThrow(unavailable);
    expect(invokeRpc).not.toHaveBeenCalled();
  });
});

describe("rn-ui-bridge generic React Native client bundle synthesis", () => {
  const metadata: BridgeMetadata = {
    pluginId: "demo-bridge",
    pluginName: "Demo Bridge",
    sourceKind: "declarative-ui",
    screens: [{ id: "overview", rawId: "overview", title: "Demo Overview", icon: "LayoutGrid" }],
    commands: [
      {
        name: "demo-bridge",
        rawId: "/demo-bridge",
        title: "Open Demo Overview",
        context: "workspace",
        argumentHint: "status",
        screenId: "overview",
      },
    ],
  };

  it("synthesizes Hermes-safe ES2020 code with zero async/await and zero polling timers", async () => {
    const bundle = synthesizeRnClientBridgeBundle(metadata);
    expect(bundle).not.toMatch(/\basync\s+function\b|\bawait\b/);
    expect(bundle).not.toMatch(/\bsetInterval\b/);

    // Verify esbuild parses and accepts it cleanly under Hermes ES2020 settings.
    const { transform } = loadEsbuild();
    const transformed = await transform(bundle, {
      target: "es2020",
      supported: { "async-await": false },
    });
    expect(transformed.code.length).toBeGreaterThan(100);
  });

  it("evaluates under stock Paseo plugin client require contract and renders all node families", async () => {
    const bundle = synthesizeRnClientBridgeBundle(metadata);

    const renderedNodes: unknown[] = [];
    const registered = {
      screens: [] as Array<{ id: string; title: string; Component: (p: unknown) => unknown }>,
      settings: [] as Array<{ id: string; title: string; icon: string }>,
      commands: [] as Array<{ id: string; title: string }>,
      slashes: [] as Array<{ name: string; description: string; context: string }>,
    };

    // Minimal synchronous React mock to execute the synthesized component render path
    // using ONLY standard React + React Native primitives.
    const states: unknown[] = [];
    let stateIdx = 0;
    const refs: Array<{ current: unknown }> = [];
    let refIdx = 0;
    const effects: Array<() => void | (() => void)> = [];

    const mockReact = {
      createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) {
        const el = { type, props: props ?? {}, children };
        renderedNodes.push(el);
        return el;
      },
      useState(initial: unknown) {
        const idx = stateIdx++;
        if (states.length <= idx)
          states.push(typeof initial === "function" ? (initial as () => unknown)() : initial);
        const setState = (next: unknown) => {
          states[idx] =
            typeof next === "function" ? (next as (prev: unknown) => unknown)(states[idx]) : next;
        };
        return [states[idx], setState];
      },
      useRef(initial: unknown) {
        const idx = refIdx++;
        if (refs.length <= idx) refs.push({ current: initial });
        return refs[idx];
      },
      useCallback(fn: unknown) {
        return fn;
      },
      useMemo(fn: () => unknown) {
        return fn();
      },
      useEffect(fn: () => void | (() => void)) {
        effects.push(fn);
      },
    };

    // Strict RN runtime allowing ONLY the 6 stock primitives (no extra native modules).
    const allowedRn = {
      View: "View",
      Text: "Text",
      Pressable: "Pressable",
      TextInput: "TextInput",
      Switch: "Switch",
      ScrollView: "ScrollView",
    };

    const fullFixtureDoc = sanitizeBridgePayload(
      {
        schema: UI_ELEMENTS_SCHEMA_V1,
        revision: 3,
        title: "All Elements Showcase",
        root: {
          type: "v_stack",
          children: [
            { type: "heading", text: "Operations", level: 2 },
            { type: "divider" },
            {
              type: "MetricGrid",
              title: "KPIs",
              items: [
                {
                  type: "MetricCard",
                  label: "Pass Rate",
                  value: "98.6",
                  unit: "%",
                  deltaLabel: "+1.2%",
                  deltaTone: "success",
                  meterRatio: 0.986,
                  sparkline: { values: [90, 94, 96, 98.6] },
                },
              ],
            },
            {
              type: "SegmentedProgress",
              title: "Suite Progress",
              segments: [
                { id: "pass", label: "Pass", count: 70, tone: "success" },
                { id: "fail", label: "Fail", count: 4, tone: "danger" },
              ],
              workerBars: [
                {
                  workerId: "w1",
                  label: "Worker 1",
                  elapsedMs: 12000,
                  timeoutMs: 30000,
                  tone: "accent",
                },
              ],
            },
            {
              type: "StatusGrid",
              title: "Review Matrix",
              columns: 4,
              filterChips: [{ id: "all", label: "All", count: 2, active: true }],
              cells: [
                { id: "r1", shortLabel: "R1", state: "pass", tooltip: "Passed" },
                { id: "r2", shortLabel: "R2", state: "fail", tooltip: "Failed" },
              ],
            },
            {
              type: "StreamFeed",
              title: "Worker Logs",
              lines: [
                { seq: 1, gutterTag: "w1", kind: "stdout", text: "Compiling...", repeatCount: 2 },
              ],
            },
            {
              type: "ChecklistTree",
              title: "Preflight",
              groups: [
                {
                  id: "g1",
                  title: "Environment",
                  items: [
                    {
                      id: "i1",
                      label: "WASM verified",
                      checked: true,
                      status: "done",
                      interactive: true,
                    },
                  ],
                },
              ],
            },
            {
              type: "ActionBar",
              id: "main_actions",
              actions: [
                {
                  actionId: "abort",
                  label: "Force Abort",
                  tone: "danger",
                  confirm: {
                    promptLabel: "Abort all workers?",
                    confirmLabel: "Yes, Abort",
                    cancelLabel: "Cancel",
                  },
                },
              ],
            },
            {
              type: "ControlForm",
              id: "runtime_cfg",
              title: "Runtime Controls",
              fields: [
                {
                  fieldId: "fail_fast",
                  label: "Fail Fast",
                  control: { kind: "toggle", value: true },
                },
                {
                  fieldId: "workers",
                  label: "Workers",
                  control: { kind: "slider", value: 4, min: 1, max: 16, step: 1 },
                },
                {
                  fieldId: "retries",
                  label: "Retries",
                  control: { kind: "number", value: 2, min: 0, max: 5, step: 1 },
                },
                {
                  fieldId: "profile",
                  label: "Profile",
                  control: {
                    kind: "select",
                    value: "fast",
                    options: [{ value: "fast", label: "Fast" }],
                  },
                },
                { fieldId: "branch", label: "Branch", control: { kind: "text", value: "main" } },
                {
                  fieldId: "token",
                  label: "Token",
                  control: { kind: "password", configured: true },
                },
              ],
            },
            {
              type: "CommandPreview",
              title: "Launch Command",
              program: "gauntlet",
              args: [
                { text: "run", redacted: false },
                { text: "secret", redacted: true },
              ],
              blockedReason: "Waiting on preflight",
              launchActions: [{ actionId: "launch", label: "Launch" }],
            },
            {
              type: "SecretField",
              label: "Vault Secret",
              vaultHandleRef: "pass://agent/token",
              maskedPreview: "••••••••••••",
              allowCopy: true,
              allowReveal: true,
            },
            {
              type: "CountdownCode",
              label: "TOTP",
              vaultHandleRef: "pass://agent/totp",
              expiresAtMs: Date.now() + 20_000,
              periodMs: 30_000,
              maskedPlaceholder: "••• •••",
            },
            {
              type: "BadgeRow",
              title: "Isolation",
              badges: [{ id: "iso", label: "Vault", value: "Isolated", tone: "success" }],
            },
            {
              type: "Split",
              left: {
                type: "Callout",
                tone: "info",
                title: "Note",
                body: "Responsive mobile stack",
              },
              right: {
                type: "KeyValueGrid",
                entries: [{ key: "Host", value: "127.0.0.1", mono: true }],
              },
            },
            {
              type: "Tabs",
              id: "main_tabs",
              tabs: [
                {
                  id: "charts",
                  label: "Charts",
                  content: {
                    type: "v_stack",
                    children: [
                      {
                        type: "LinePlot",
                        title: "Loss",
                        series: [
                          {
                            id: "s1",
                            label: "Train",
                            points: [
                              { x: 1, y: 1.5 },
                              { x: 2, y: 0.9 },
                            ],
                          },
                        ],
                      },
                      {
                        type: "ScatterPlot",
                        title: "Pareto",
                        series: [{ id: "p1", label: "Runs", points: [{ x: 10, y: 0.95 }] }],
                      },
                      {
                        type: "BarChart",
                        title: "Errors",
                        categories: ["Timeout", "Conflict"],
                        series: [{ id: "b1", label: "Count", values: [3, 1] }],
                      },
                      {
                        type: "Histogram",
                        title: "Latency",
                        samples: [10, 20, 30, 45, 80, 120],
                        quantileMarkers: [50, 95],
                      },
                      {
                        type: "Heatmap",
                        title: "Matrix",
                        rowLabels: ["R1"],
                        colLabels: ["C1", "C2"],
                        values: [0.2, 0.9],
                        showCellValues: true,
                      },
                      { type: "Sparkline", values: [1, 3, 2, 5], latestLabel: "5ms" },
                    ],
                  },
                },
              ],
            },
            {
              type: "DataTable",
              title: "Timings",
              filterable: true,
              columns: [{ id: "name", label: "Name" }],
              rows: [{ id: "1", cells: [{ kind: "text", text: "case-1" }] }],
            },
            { type: "Stepper", steps: [{ id: "s1", label: "Init", status: "done" }] },
            {
              type: "DiffStrip",
              path: "src/app.ts",
              addedLines: 2,
              removedLines: 1,
              lines: [{ kind: 1, text: "added" }],
            },
            { type: "unknown_future_node_v2" },
          ],
        },
      },
      "overview",
      "Demo Overview",
    );

    const rpcCalls: Array<{ method: string; input: unknown }> = [];
    const mockRequire = (name: string): unknown => {
      if (name === "react") return mockReact;
      if (name === "react-native") return allowedRn;
      if (name === "zod") return { z };
      if (name === "@getpaseo/plugin") {
        return {
          defineRpc: (def: { name: string }) => def,
          defineSubscription: (def: { name: string }) => def,
        };
      }
      if (name === "@getpaseo/plugin/client") {
        return {
          useRpc: (contract: { name: string }) => (input: unknown) => {
            rpcCalls.push({ method: contract.name, input });
            return Promise.resolve(fullFixtureDoc);
          },
          useSubscription: () => ({ status: "live" }),
          openExternalUrl: vi.fn(),
        };
      }
      throw new Error(`Unexpected module requested by synthesized bundle: ${name}`);
    };

    const factory = new Function(`return ${bundle}`)() as (req: (name: string) => unknown) => {
      default: (plugin: unknown) => () => void;
    };
    const exported = factory(mockRequire);
    expect(typeof exported.default).toBe("function");

    const cleanup = exported.default({
      addScreen: (c: { id: string; title: string; Component: (p: unknown) => unknown }) => {
        registered.screens.push(c);
        return () => {};
      },
      addSettingsScreen: (c: { id: string; title: string; icon: string }) => {
        registered.settings.push(c);
        return () => {};
      },
      addCommandCenterItem: (c: { id: string; title: string }) => {
        registered.commands.push(c);
        return () => {};
      },
      addSlashCommand: (c: { name: string; description: string; context: string }) => {
        registered.slashes.push(c);
        return () => {};
      },
    });

    expect(registered.screens).toHaveLength(1);
    expect(registered.settings).toHaveLength(1);
    expect(registered.commands).toHaveLength(1);
    expect(registered.slashes).toEqual([
      expect.objectContaining({ name: "demo-bridge", context: "workspace" }),
    ]);

    const Screen = registered.screens[0]!.Component;
    const screenProps = {
      theme: { appearance: "dark", colors: { surface0: "#000", foreground: "#fff" } },
      layout: { compact: true, platform: "ios" },
      params: {},
      openScreen: vi.fn(),
    };

    // First mount render triggers loadScreen effect calling hexu.ui_bridge.render.
    Screen(screenProps);
    for (const eff of effects.splice(0)) eff();
    await Promise.resolve();
    await Promise.resolve();

    expect(rpcCalls[0]?.method).toBe(UI_BRIDGE_RENDER_METHOD);

    // Re-render with hydrated fullFixtureDoc snapshot in compact mobile mode.
    stateIdx = 0;
    refIdx = 0;
    renderedNodes.length = 0;
    const tree = Screen(screenProps);
    const renderedText = JSON.stringify(tree);

    expect(renderedText).toContain("All Elements Showcase");
    expect(renderedText).toContain("Suite Progress");
    expect(renderedText).toContain("Review Matrix");
    expect(renderedText).toContain("Worker Logs");
    expect(renderedText).toContain("Preflight");
    expect(renderedText).toContain("Force Abort");
    expect(renderedText).toContain("Runtime Controls");
    expect(renderedText).toContain("Blocked: Waiting on preflight");
    expect(renderedText).toContain("<REDACTED>");
    expect(renderedText).toContain("••••••••••••");
    expect(renderedText).toContain("••• •••");
    expect(renderedText).toContain("s remaining");
    expect(renderedText).toContain("Unsupported element: unknown_future_node_v2");
    expect(renderedText).toContain('flexDirection":"column"');
    expect(renderedText).toContain("n=6 | p50=");

    // Trigger 2-step ActionBar confirm: first press arms, second press confirms.
    const findPressable = (node: unknown, label: string): (() => void) | null => {
      if (!node || typeof node !== "object") return null;
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findPressable(item, label);
          if (hit) return hit;
        }
        return null;
      }
      const rec = node as {
        type?: unknown;
        props?: { onPress?: () => void };
        children?: unknown[];
      };
      if (
        rec.type === "Pressable" &&
        JSON.stringify(rec.children).includes(label) &&
        typeof rec.props?.onPress === "function"
      ) {
        return rec.props.onPress;
      }
      if (Array.isArray(rec.children)) {
        for (const ch of rec.children) {
          const hit = findPressable(ch, label);
          if (hit) return hit;
        }
      }
      return null;
    };

    const pressAbort = findPressable(tree, "Force Abort");
    expect(pressAbort).toBeTypeOf("function");
    pressAbort!();
    await Promise.resolve();
    await Promise.resolve();

    expect(rpcCalls.at(-1)).toMatchObject({
      method: UI_BRIDGE_ACTION_METHOD,
      input: {
        baseRevision: 3,
        clientMutationId: expect.any(String),
        event: { kind: "action_bar", actionId: "abort", stage: "armed" },
      },
    });
    const armedMutId = (rpcCalls.at(-1)!.input as { clientMutationId: string }).clientMutationId;

    // Re-render to expose inline 2-step confirm button.
    stateIdx = 0;
    refIdx = 0;
    const armedTree = Screen(screenProps);
    expect(JSON.stringify(armedTree)).toContain("Abort all workers?");
    const pressConfirm = findPressable(armedTree, "Yes, Abort");
    expect(pressConfirm).toBeTypeOf("function");
    pressConfirm!();
    await Promise.resolve();
    await Promise.resolve();

    expect(rpcCalls.at(-1)).toMatchObject({
      method: UI_BRIDGE_ACTION_METHOD,
      input: {
        baseRevision: 3,
        clientMutationId: expect.any(String),
        event: { kind: "action_bar", actionId: "abort", stage: "confirmed" },
      },
    });
    expect((rpcCalls.at(-1)!.input as { clientMutationId: string }).clientMutationId).not.toBe(
      armedMutId,
    );

    cleanup();
  });
});
