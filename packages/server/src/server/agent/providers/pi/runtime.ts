import type { ProviderRuntimeSettings } from "../../provider-launch-config.js";
import {
  buildPiLikeLaunch,
  type PiLikeImageInput,
  type PiLikeRuntimeLaunch,
  type PiLikeStartSessionInput,
} from "../pi-shared/runtime.js";
import type {
  PiModel,
  PiPromptAck,
  PiRpcSlashCommand,
  PiRuntimeEvent,
  PiSessionState,
  PiSessionStats,
} from "./rpc-types.js";
import type { PiTranscript } from "./transcript.js";

export interface PiRuntimeLaunch extends PiLikeRuntimeLaunch {
  mcpConfigPath?: string;
  extensionPaths?: string[];
}

export interface PiStartSessionInput extends PiLikeStartSessionInput {
  mcpConfigPath?: string;
  extensionPaths?: string[];
}

export interface PiRuntimeSession {
  readonly environment: Record<string, string>;
  onEvent(callback: (event: PiRuntimeEvent) => void): () => void;
  prompt(message: string, images?: PiLikeImageInput[]): Promise<PiPromptAck>;
  steer(message: string, images?: PiLikeImageInput[]): Promise<void>;
  clearQueue(canRetire?: () => boolean): Promise<void>;
  compact(customInstructions?: string): Promise<void>;
  setAutoCompaction(enabled: boolean): Promise<void>;
  abort(canRetire?: () => boolean): Promise<void>;
  getState(): Promise<PiSessionState>;
  getHistory(): Promise<PiTranscript>;
  getAvailableModels(timeoutMs?: number | null): Promise<PiModel[]>;
  setModel(provider: string, modelId: string): Promise<PiModel>;
  setThinkingLevel(level: string): Promise<void>;
  getSessionStats(): Promise<PiSessionStats>;
  getCommands(): Promise<PiRpcSlashCommand[]>;
  request(
    command: { type: string; [key: string]: unknown },
    timeoutMs?: number | null,
  ): Promise<unknown>;
  sendRawFrame(frame: object & { type: string }): void;
  respondToExtensionUiRequest(
    id: string,
    response: { value?: string; confirmed?: boolean; cancelled?: boolean },
  ): void;
  cancelExtensionUiRequest(id: string): void;
  close(): Promise<void>;
}

export interface PiRuntime {
  startSession(input: PiStartSessionInput): Promise<PiRuntimeSession>;
}

export function buildPiLaunch(input: {
  command: [string, ...string[]];
  runtimeSettings?: ProviderRuntimeSettings;
  session: PiStartSessionInput;
}): PiRuntimeLaunch {
  const launch = buildPiLikeLaunch(input);
  if (input.session.mcpConfigPath) {
    launch.argv.push("--mcp-config", input.session.mcpConfigPath);
  }
  for (const extensionPath of input.session.extensionPaths ?? []) {
    launch.argv.push("--extension", extensionPath);
  }

  return {
    ...launch,
    mcpConfigPath: input.session.mcpConfigPath,
    extensionPaths: input.session.extensionPaths,
  };
}
