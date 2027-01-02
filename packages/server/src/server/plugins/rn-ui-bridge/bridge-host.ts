import { randomUUID } from "node:crypto";
import {
  BridgeActionInputSchema,
  BridgeRenderInputSchema,
  normalizeContributionId,
  type BridgeActionInput,
  type BridgeMetadata,
  type BridgeRenderInput,
  type BridgeRenderResponse,
  type BridgeScreenMeta,
} from "./types.js";
import { sanitizeBridgePayload } from "./sanitize.js";
import { WasmUiHost, type BridgeRpcInvoker, type IsAccessDeniedError } from "./wasm-ui-host.js";

export interface DeclarativeUiConfig {
  pluginId: string;
  pluginName: string;
  renderMethod: string;
  actionMethod?: string;
  subscriptionMethod?: string;
  screens?: Array<{
    id: string;
    title: string;
    icon?: string;
    isSettings?: boolean;
  }>;
}

export class RnUiBridgeHost {
  readonly metadata: BridgeMetadata;
  readonly renderMethod?: string;
  readonly actionMethod?: string;
  private readonly wasmUi?: WasmUiHost;
  private readonly declarative?: DeclarativeUiConfig;

  private constructor(input: {
    metadata: BridgeMetadata;
    wasmUi?: WasmUiHost;
    declarative?: DeclarativeUiConfig;
  }) {
    this.metadata = input.metadata;
    this.wasmUi = input.wasmUi;
    this.declarative = input.declarative;
    this.renderMethod = input.declarative?.renderMethod;
    this.actionMethod = input.declarative?.actionMethod;
  }

  static async fromWasmUi(input: {
    directory: string;
    uiRelativePath: string;
    pluginId: string;
    pluginName: string;
    subscriptionMethod?: string;
  }): Promise<RnUiBridgeHost> {
    const wasmUi = await WasmUiHost.load({
      directory: input.directory,
      uiRelativePath: input.uiRelativePath,
      pluginId: input.pluginId,
      pluginName: input.pluginName,
    });
    const metadata: BridgeMetadata = {
      ...wasmUi.metadata,
      ...(input.subscriptionMethod ? { subscriptionMethod: input.subscriptionMethod } : {}),
    };
    return new RnUiBridgeHost({ metadata, wasmUi });
  }

  static fromDeclarativeUi(config: DeclarativeUiConfig): RnUiBridgeHost {
    const seen = new Set<string>();
    const screens: BridgeScreenMeta[] = (config.screens ?? []).map((screen) => {
      let id = normalizeContributionId(screen.id, "screen");
      if (seen.has(id)) {
        let suffix = 2;
        while (seen.has(`${id}-${suffix}`)) suffix++;
        id = `${id}-${suffix}`;
      }
      seen.add(id);
      const meta: BridgeScreenMeta = {
        id,
        rawId: screen.id,
        title: screen.title.trim() || config.pluginName,
      };
      if (screen.icon) meta.icon = screen.icon;
      if (screen.isSettings !== undefined) meta.isSettings = screen.isSettings;
      return meta;
    });
    if (screens.length === 0) {
      const id = normalizeContributionId(config.pluginId, "screen");
      screens.push({ id, rawId: id, title: config.pluginName });
    }
    const metadata: BridgeMetadata = {
      pluginId: config.pluginId,
      pluginName: config.pluginName,
      sourceKind: "declarative-ui",
      screens,
      commands: [],
      ...(config.subscriptionMethod ? { subscriptionMethod: config.subscriptionMethod } : {}),
    };
    return new RnUiBridgeHost({ metadata, declarative: config });
  }

  async render(input: {
    callerKey: string;
    rawInput: unknown;
    invokeRpc: BridgeRpcInvoker;
    isAccessDenied: IsAccessDeniedError;
    signal?: AbortSignal;
  }): Promise<BridgeRenderResponse> {
    const parsed: BridgeRenderInput = BridgeRenderInputSchema.parse(input.rawInput ?? {});
    const sessionKey = `${input.callerKey}:${parsed.sessionId ?? "default"}`;

    if (this.wasmUi) {
      return this.wasmUi.render(
        sessionKey,
        parsed,
        input.invokeRpc,
        input.isAccessDenied,
        input.signal,
      );
    }

    if (!this.declarative) {
      throw new Error("UI bridge has no render backend");
    }

    const rawScreenId = this.resolveRawScreenId(parsed.screenId);
    const result = await input.invokeRpc(
      this.declarative.renderMethod,
      {
        screenId: rawScreenId,
        sessionId: parsed.sessionId ?? "default",
        params: parsed.params ?? {},
      },
      input.signal,
    );
    return sanitizeBridgePayload(
      result,
      this.metadata.screens[0]!.rawId,
      this.metadata.pluginName,
      rawScreenId,
    );
  }

  async action(input: {
    callerKey: string;
    rawInput: unknown;
    invokeRpc: BridgeRpcInvoker;
    isAccessDenied: IsAccessDeniedError;
    signal?: AbortSignal;
  }): Promise<BridgeRenderResponse> {
    const parsed: BridgeActionInput = BridgeActionInputSchema.parse(input.rawInput ?? {});
    const sessionKey = `${input.callerKey}:${parsed.sessionId ?? "default"}`;

    if (this.wasmUi) {
      return this.wasmUi.action(
        sessionKey,
        parsed,
        input.invokeRpc,
        input.isAccessDenied,
        input.signal,
      );
    }

    if (!this.declarative) {
      throw new Error("UI bridge has no action backend");
    }

    const rawScreenId = this.resolveRawScreenId(parsed.screenId);
    const targetMethod = this.declarative.actionMethod ?? this.declarative.renderMethod;
    const sanitizedEvent = sanitizeOutgoingEvent(parsed.event);
    const envelope = {
      screenId: rawScreenId,
      sessionId: parsed.sessionId ?? "default",
      ...(parsed.runId ? { runId: parsed.runId } : {}),
      baseRevision: parsed.baseRevision ?? 0,
      clientMutationId: parsed.clientMutationId ?? `mut_${randomUUID()}`,
      ...(parsed.drafts ? { drafts: parsed.drafts } : {}),
      event: sanitizedEvent,
    };

    const result = await input.invokeRpc(targetMethod, envelope, input.signal);

    // If the action endpoint returned a full screen/document tree, sanitize and return it directly.
    if (
      typeof result === "object" &&
      result !== null &&
      ("root" in result ||
        "screens" in result ||
        "tree" in result ||
        "kind" in result ||
        "type" in result)
    ) {
      return sanitizeBridgePayload(
        result,
        this.metadata.screens[0]!.rawId,
        this.metadata.pluginName,
        rawScreenId,
      );
    }

    // Otherwise re-render via the plugin's render RPC so the client receives the updated tree.
    const refreshed = await input.invokeRpc(
      this.declarative.renderMethod,
      {
        screenId: rawScreenId,
        sessionId: parsed.sessionId ?? "default",
        lastActionResult: result,
      },
      input.signal,
    );
    return sanitizeBridgePayload(
      refreshed,
      this.metadata.screens[0]!.rawId,
      this.metadata.pluginName,
      rawScreenId,
    );
  }

  private resolveRawScreenId(requested?: string): string {
    if (!requested) return this.metadata.screens[0]!.rawId;
    const match = this.metadata.screens.find(
      (screen) => screen.id === requested || screen.rawId === requested,
    );
    return match?.rawId ?? requested;
  }

  async close(): Promise<void> {
    await this.wasmUi?.close();
  }
}

function sanitizeOutgoingEvent(event: BridgeActionInput["event"]): Record<string, unknown> {
  const out: Record<string, unknown> = {
    kind: event.kind,
    ...(event.id !== undefined ? { id: event.id } : {}),
    ...(event.elementId !== undefined ? { elementId: event.elementId } : {}),
    ...(event.actionId !== undefined ? { actionId: event.actionId } : {}),
    ...(event.fieldId !== undefined ? { fieldId: event.fieldId } : {}),
    ...(event.stage !== undefined ? { stage: event.stage } : {}),
    ...(event.confirmToken !== undefined ? { confirmToken: event.confirmToken } : {}),
    ...(event.gen !== undefined ? { gen: event.gen } : {}),
  };
  if (event.value !== undefined) {
    // Convert password field payloads into opaque host-handled tokens so plaintext
    // never travels in unredacted telemetry or event logs.
    if (
      typeof event.value === "object" &&
      event.value !== null &&
      !Array.isArray(event.value) &&
      (event.value as Record<string, unknown>).kind === "password"
    ) {
      const configured = Boolean((event.value as Record<string, unknown>).configured);
      out.value = {
        kind: "password_handle",
        tokenId: `host-input://ephemeral/${randomUUID()}`,
        configured,
      };
    } else {
      out.value = event.value;
    }
  }
  return out;
}
