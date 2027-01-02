import type { ProviderRuntimeSettings } from "../../provider-launch-config.js";
import {
  buildPiLikeLaunch,
  type PiLikeImageInput,
  type PiLikeRuntimeLaunch,
  type PiLikeStartSessionInput,
} from "../pi-shared/runtime.js";
import type {
  OmpAgentMessage,
  OmpEventFilter,
  OmpEventFilterResult,
  OmpExtensionUiResponse,
  OmpModel,
  OmpPromptAck,
  OmpRpcHostToolDefinition,
  OmpRpcHostToolResult,
  OmpRpcHostToolUpdate,
  OmpRpcSlashCommand,
  OmpRuntimeEvent,
  OmpSessionState,
  OmpSessionStats,
  OmpSubagentSubscriptionLevel,
  OmpThinkingLevel,
} from "./rpc-types.js";

export type OmpRuntimeLaunch = PiLikeRuntimeLaunch;

export interface OmpStartSessionInput extends PiLikeStartSessionInput {
  systemPrompt?: string;
}

export interface OmpPromptInput {
  message: string;
  images?: PiLikeImageInput[];
  streamingBehavior?: "steer" | "followUp";
}

export interface OmpRuntimeSession {
  readonly environment: Record<string, string>;
  onEvent(callback: (event: OmpRuntimeEvent) => void): () => void;
  // With streamingBehavior, a busy OMP queues the message instead of rejecting it, and an
  // idle OMP starts a run with it.
  prompt(input: OmpPromptInput): Promise<OmpPromptAck>;
  compact(customInstructions?: string): Promise<void>;
  setAutoCompaction(enabled: boolean): Promise<void>;
  abort(canRetire?: () => boolean): Promise<void>;
  getState(): Promise<OmpSessionState>;
  setFastMode(enabled: boolean): Promise<{ enabled: boolean; active: boolean }>;
  getMessages(): Promise<OmpAgentMessage[]>;
  getAvailableModels(timeoutMs?: number | null): Promise<OmpModel[]>;
  setModel(provider: string, modelId: string): Promise<OmpModel>;
  setThinkingLevel(level: OmpThinkingLevel): Promise<void>;
  getSessionStats(): Promise<OmpSessionStats>;
  getCommands(): Promise<OmpRpcSlashCommand[]>;
  setSubagentSubscription(level: OmpSubagentSubscriptionLevel): Promise<void>;
  setEventFilter(filter: OmpEventFilter): Promise<OmpEventFilterResult>;
  setHostTools(tools: OmpRpcHostToolDefinition[]): Promise<string[]>;
  sendHostToolResult(result: OmpRpcHostToolResult): void;
  sendHostToolUpdate(update: OmpRpcHostToolUpdate): void;
  branch(entryId: string): Promise<{ text: string }>;
  getBranchMessages(): Promise<Array<{ entryId: string; text: string }>>;
  activeBranchEntryId?: string;
  steer(message: string, images?: PiLikeImageInput[]): Promise<void>;
  handoff(customInstructions?: string): Promise<void>;
  respondToExtensionUiRequest(id: string, response: OmpExtensionUiResponse): void;
  cancelExtensionUiRequest(id: string): void;
  close(): Promise<void>;
}

export interface OmpRuntime {
  startSession(input: OmpStartSessionInput): Promise<OmpRuntimeSession>;
}

export function buildOmpLaunch(input: {
  command: [string, ...string[]];
  runtimeSettings?: ProviderRuntimeSettings;
  session: OmpStartSessionInput;
}): OmpRuntimeLaunch {
  return buildPiLikeLaunch(input);
}
