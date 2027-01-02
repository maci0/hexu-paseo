import type { McpToolIdentity, ToolCallDetail } from "../../agent-sdk-types.js";
import type { ProviderImageOutput } from "../provider-image-output.js";
import { isRecord } from "../pi-shared/record.js";
import {
  type CommonTrackedToolCall,
  copyOptional,
  extractTextFromToolResult,
  mapCommonToolDetail,
  optionalNumber,
  optionalString,
  parseCommonToolArgs,
  parseCommonToolResult,
  type ToolResultContent,
  type ToolResultDetailsBase,
  type ToolResultObjectBase,
  type UnknownToolCall,
} from "../pi-shared/tool-call-detail.js";

export { extractTextFromToolResult };

interface FindToolInput {
  pattern: string;
  path?: string;
  limit?: number;
}

interface PiToolResultDetails extends ToolResultDetailsBase {
  [key: string]: unknown;
}

interface PiToolResultObject extends ToolResultObjectBase<PiToolResultDetails> {
  structuredContent?: unknown;
}

export type PiToolResult = string | PiToolResultObject | null;

interface PiFindToolCall {
  kind: "find";
  toolName: "find";
  args: FindToolInput;
}

export type PiTrackedToolCall = CommonTrackedToolCall | PiFindToolCall | UnknownToolCall;

function parseFindToolArgs(rawArgs: unknown): FindToolInput | null {
  if (!isRecord(rawArgs) || typeof rawArgs.pattern !== "string") return null;
  const out: FindToolInput = { pattern: rawArgs.pattern };
  if (!copyOptional(rawArgs, out, "path", optionalString)) return null;
  if (!copyOptional(rawArgs, out, "limit", optionalNumber)) return null;
  return out;
}

function isValidPiToolResultDetails(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return value.diff === undefined || typeof value.diff === "string";
}

export function parseToolResult(rawResult: unknown): PiToolResult {
  return parseCommonToolResult<PiToolResultObject>(rawResult, isValidPiToolResultDetails);
}

// Pi returns images inside tool-result content as base64 blocks. Left in place they reach the
// tool-output stringifier, which dumps base64 into the tool output. We pull those blocks out to
// render them as image markdown and leave a "[image]" placeholder so image-only results still
// produce non-empty output (mirroring splitClaudeToolResultImages).
export function splitPiToolResultImages(result: PiToolResult): {
  images: ProviderImageOutput[];
  result: PiToolResult;
} {
  if (!result || typeof result === "string" || !result.content) {
    return { images: [], result };
  }
  const content = result.content;
  let images: ProviderImageOutput[] | undefined;
  let nextContent: ToolResultContent[] | undefined;
  for (let i = 0; i < content.length; i += 1) {
    const block = content[i];
    const image = toPiImageOutput(block);
    if (image) {
      if (!images) {
        images = [image];
        nextContent = content.slice(0, i);
      } else {
        images.push(image);
      }
      nextContent!.push({ type: "text", text: "[image]" });
    } else if (nextContent) {
      nextContent.push(block);
    }
  }
  if (!images || !nextContent) {
    return { images: [], result };
  }
  return {
    images,
    result: {
      ...result,
      content: nextContent,
      ...(result.structuredContent === undefined
        ? {}
        : { structuredContent: withoutImageData(result.structuredContent) }),
    },
  };
}

function withoutImageData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutImageData);
  if (value === null || typeof value !== "object") return value;
  const image = toPiImageOutput(value);
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = image && key === "data" ? "[image]" : withoutImageData(child);
  }
  return out;
}

function toPiImageOutput(block: unknown): ProviderImageOutput | null {
  if (!isRecord(block)) return null;
  if (block.type !== "image") return null;
  const data = block.data;
  if (typeof data !== "string" || data.length === 0) return null;
  const mimeType = block.mimeType;
  if (mimeType !== undefined && typeof mimeType !== "string") return null;
  return { data, mimeType: mimeType ?? null };
}

export interface ResolvePiToolMcpIdentityInput {
  toolName: string;
  result?: PiToolResult;
  extensionMcp?: McpToolIdentity;
  paseoToolNames?: ReadonlySet<string>;
}

export function resolvePiToolMcpIdentity(
  input: ResolvePiToolMcpIdentityInput,
): McpToolIdentity | undefined {
  if (input.extensionMcp) {
    return input.extensionMcp;
  }
  const { toolName, result, paseoToolNames } = input;
  if (result !== undefined && result !== null && typeof result !== "string" && result.details) {
    if (result.details.server === "paseo" && result.details.tool === toolName) {
      return { server: "paseo", tool: toolName };
    }
    // Reject calls whose result explicitly names another server or tool.
    if (typeof result.details.server === "string") {
      return undefined;
    }
  }
  if (paseoToolNames?.has(toolName)) {
    return { server: "paseo", tool: toolName };
  }
  return undefined;
}

export function parseToolArgs(toolName: string, rawArgs: unknown): PiTrackedToolCall {
  if (toolName === "find") {
    const args = parseFindToolArgs(rawArgs);
    if (args) return { kind: "find", toolName: "find", args };
  } else {
    const parsed = parseCommonToolArgs(toolName, rawArgs);
    if (parsed) return parsed;
  }
  return { kind: "unknown", toolName, args: rawArgs ?? null };
}

export function mapToolDetail(toolCall: PiTrackedToolCall, result?: PiToolResult): ToolCallDetail {
  const parsedResult = result ?? null;

  switch (toolCall.kind) {
    case "find":
      return {
        type: "search",
        query: toolCall.args.pattern,
        toolName: "search",
        content: extractTextFromToolResult(parsedResult),
      };
    case "unknown":
      return {
        type: "unknown",
        input: toolCall.args,
        output: parsedResult,
      };
    default:
      return mapCommonToolDetail(toolCall, parsedResult);
  }
}
