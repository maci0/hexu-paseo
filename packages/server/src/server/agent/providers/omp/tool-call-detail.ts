import type {
  McpToolIdentity,
  ToolCallDetail,
  ToolCallTimelineItem,
} from "../../agent-sdk-types.js";
import { isRecord } from "../pi-shared/record.js";
import {
  type CommonTrackedToolCall,
  copyOptional,
  extractTextFromToolResult,
  mapCommonToolDetail,
  optionalString,
  parseCommonToolArgs,
  parseCommonToolResult,
  type ToolResultDetailsBase,
  type ToolResultObjectBase,
  type UnknownToolCall,
  type WriteToolInput,
} from "../pi-shared/tool-call-detail.js";

export { extractTextFromToolResult };

interface FindToolInput {
  query: string;
  grep_keywords: string[];
  path?: string;
}

interface OmpToolResultStructuredError {
  message: string;
}

interface OmpToolResultDetails extends ToolResultDetailsBase {
  error?: string | OmpToolResultStructuredError;
  mode?: string;
  xdev?: unknown;
}

type OmpToolResultObject = ToolResultObjectBase<OmpToolResultDetails>;
export type OmpToolResult = string | OmpToolResultObject | null;

interface OmpFindToolCall {
  kind: "find";
  toolName: "find";
  args: FindToolInput;
}

export type OmpTrackedToolCall = (CommonTrackedToolCall | OmpFindToolCall | UnknownToolCall) & {
  intent?: string;
};

interface XdevExecuteDetails {
  tool: string;
  mode: "execute";
  args?: unknown;
  inner?: unknown;
}

const EXIT_CODE_MESSAGE_RE = /(?:Command|Process) exited with code \d+/i;

function isValidOmpToolResultDetails(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.diff !== undefined && typeof value.diff !== "string") return false;
  const error = value.error;
  if (error !== undefined && typeof error !== "string") {
    if (!isRecord(error) || typeof error.message !== "string") return false;
  }
  return true;
}

function parseXdevExecuteDetails(value: unknown): XdevExecuteDetails | null {
  if (!isRecord(value)) return null;
  if (value.mode !== "execute" || typeof value.tool !== "string") return null;
  const tool = value.tool.trim();
  if (tool.length === 0) return null;
  return {
    tool,
    mode: "execute",
    args: value.args,
    inner: value.inner,
  };
}

function parseFindToolArgs(rawArgs: unknown): FindToolInput | null {
  if (
    !isRecord(rawArgs) ||
    typeof rawArgs.query !== "string" ||
    !Array.isArray(rawArgs.grep_keywords) ||
    !rawArgs.grep_keywords.every((keyword) => typeof keyword === "string")
  )
    return null;
  const out: FindToolInput = { query: rawArgs.query, grep_keywords: rawArgs.grep_keywords };
  if (!copyOptional(rawArgs, out, "path", optionalString)) return null;
  return out;
}

function findFirstNonEmptyLine(text: string): string | undefined {
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf("\n", start);
    const end = nl === -1 ? text.length : nl;
    const trimmed = text.slice(start, end).trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
    if (nl === -1) {
      break;
    }
    start = nl + 1;
  }
  return undefined;
}

export function parseToolResult(rawResult: unknown): OmpToolResult {
  return parseCommonToolResult<OmpToolResultObject>(rawResult, isValidOmpToolResultDetails);
}

export function toolFailureMessage(result: OmpToolResult): string {
  const error = result && typeof result !== "string" ? result.details?.error : undefined;
  const errorMessage = typeof error === "string" ? error : error?.message;
  if (errorMessage) {
    const nl = errorMessage.indexOf("\n");
    return errorMessage.slice(0, nl === -1 || nl > 240 ? 240 : nl);
  }
  const output = extractTextFromToolResult(result);
  if (output) {
    const exitMessage = EXIT_CODE_MESSAGE_RE.exec(output)?.[0];
    if (exitMessage) return exitMessage;
    const firstLine = findFirstNonEmptyLine(output);
    if (firstLine) return firstLine.slice(0, 240);
  }
  if (result && typeof result !== "string") {
    const code = result.exitCode ?? result.code;
    if (typeof code === "number") return `Tool exited with code ${code}`;
  }
  return "Tool call failed";
}

export function isOmpToolFailure(
  toolCall: OmpTrackedToolCall,
  result: OmpToolResult,
  isError: boolean,
): boolean {
  return (
    isError ||
    (toolCall.toolName === "web_search" &&
      result !== null &&
      typeof result !== "string" &&
      typeof result.details?.error === "string")
  );
}

/**
 * `intent` is the harness-level value OMP reports beside the arguments. Never derive it from
 * `rawArgs.i`: OMP copies its own `i` into `intent`, and any other `i` belongs to the tool.
 */
export function parseToolArgs(
  toolName: string,
  rawArgs: unknown,
  intent?: unknown,
): OmpTrackedToolCall {
  const toolCall = parseToolArgsByName(toolName, rawArgs);
  // Replayed session files are unvalidated, so a non-string intent is dropped here.
  return typeof intent === "string" ? { ...toolCall, intent } : toolCall;
}

export function withOmpToolIntent(
  item: ToolCallTimelineItem,
  toolCall: OmpTrackedToolCall,
): ToolCallTimelineItem {
  if (toolCall.intent === undefined) return item;
  return { ...item, metadata: { ...item.metadata, intent: toolCall.intent } };
}

function parseToolArgsByName(toolName: string, rawArgs: unknown): OmpTrackedToolCall {
  if (toolName === "find") {
    const args = parseFindToolArgs(rawArgs);
    if (args) return { kind: "find", toolName: "find", args };
  } else {
    const parsed = parseCommonToolArgs(toolName, rawArgs);
    if (parsed) return parsed;
  }
  return { kind: "unknown", toolName, args: rawArgs ?? null };
}

/** The row and approval name of an MCP tool Paseo bridged into OMP. */
export function formatBridgedToolName(mcp: McpToolIdentity): string {
  return `${mcp.server} / ${mcp.tool}`;
}

export function resolveToolCallName(toolCall: OmpTrackedToolCall, result?: OmpToolResult): string {
  if (
    (toolCall.kind === "read" || toolCall.kind === "write") &&
    toolCall.args.path.startsWith("xd://")
  ) {
    return toolCall.args.path.slice("xd://".length).split(/[/?#]/, 1)[0] || toolCall.toolName;
  }
  if (toolCall.kind === "write" && result && typeof result !== "string") {
    const xdev = parseXdevExecuteDetails(result.details?.xdev);
    if (xdev) {
      return xdev.tool;
    }
  }

  return toolCall.toolName;
}

export function mapToolDetail(
  toolCall: OmpTrackedToolCall,
  result?: OmpToolResult,
): ToolCallDetail {
  const parsedResult = result ?? null;

  switch (toolCall.kind) {
    case "read":
      if (toolCall.args.path.startsWith("xd://")) {
        return {
          type: "plain_text",
          label: resolveToolCallName(toolCall),
          text: extractTextFromToolResult(parsedResult),
        };
      }
      if (/^https?:\/\//.test(toolCall.args.path)) {
        return {
          type: "fetch",
          url: toolCall.args.path,
          result: extractTextFromToolResult(parsedResult),
        };
      }
      return mapCommonToolDetail(toolCall, parsedResult);
    case "write":
      return mapWriteToolDetail(toolCall.args, parsedResult);
    case "find":
      return {
        type: "search",
        query: toolCall.args.query,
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

function mapWriteToolDetail(args: WriteToolInput, result: OmpToolResult): ToolCallDetail {
  if (result && typeof result !== "string" && result.details && "xdev" in result.details) {
    const xdev = parseXdevExecuteDetails(result.details.xdev);
    if (xdev) {
      return {
        type: "unknown",
        input: xdev.args ?? null,
        output: {
          ...result,
          details: xdev.inner ?? null,
        },
      };
    }

    return {
      type: "unknown",
      input: args,
      output: result,
    };
  }

  // A write to `xd://` runs a tool, not a file write. Name the invoked tool while it runs.
  if (args.path.startsWith("xd://")) {
    return {
      type: "plain_text",
      label: args.path.slice("xd://".length).split(/[/?#]/, 1)[0],
      text: extractTextFromToolResult(result),
    };
  }

  return {
    type: "write",
    filePath: args.path,
    content: args.content,
  };
}
