import type { ToolCallDetail } from "../../agent-sdk-types.js";
import { isRecord } from "./record.js";

export interface BashToolInput {
  command: string;
  timeout?: number;
}

export interface ReadToolInput {
  path: string;
  offset?: number;
  limit?: number;
}

export interface EditToolInput {
  path: string;
  edits: Array<{
    oldText: string;
    newText: string;
  }>;
}

export interface WriteToolInput {
  path: string;
  content: string;
}

export interface GrepToolInput {
  pattern: string;
  path?: string;
  glob?: string;
  ignoreCase?: boolean;
  literal?: boolean;
  context?: number;
  limit?: number;
}

export interface LsToolInput {
  path?: string;
  limit?: number;
}

export interface ToolResultTextContent {
  type: "text";
  text: string;
}

export interface ToolResultUnknownContent {
  type: string;
}

export type ToolResultContent = ToolResultTextContent | ToolResultUnknownContent;

export interface ToolResultDetailsBase {
  diff?: string;
}

export interface ToolResultObjectBase<
  TDetails extends ToolResultDetailsBase = ToolResultDetailsBase,
> {
  output?: string;
  stdout?: string;
  text?: string;
  content?: ToolResultContent[];
  exitCode?: number;
  code?: number;
  details?: TDetails;
}

export interface BashToolCall {
  kind: "bash";
  toolName: "bash";
  args: BashToolInput;
}

export interface ReadToolCall {
  kind: "read";
  toolName: "read";
  args: ReadToolInput;
}

export interface EditToolCall {
  kind: "edit";
  toolName: "edit";
  args: EditToolInput;
}

export interface WriteToolCall {
  kind: "write";
  toolName: "write";
  args: WriteToolInput;
}

export interface GrepToolCall {
  kind: "grep";
  toolName: "grep";
  args: GrepToolInput;
}

export interface LsToolCall {
  kind: "ls";
  toolName: "ls";
  args: LsToolInput;
}

export interface UnknownToolCall {
  kind: "unknown";
  toolName: string;
  args: unknown;
}

export type CommonTrackedToolCall =
  | BashToolCall
  | ReadToolCall
  | EditToolCall
  | WriteToolCall
  | GrepToolCall
  | LsToolCall;

interface ToolCallOutputSummary {
  output?: string;
  exitCode?: number | null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function hasExtraTextBlockKeys(block: Record<string, unknown>): boolean {
  for (const key in block) {
    if (key !== "type" && key !== "text") {
      return true;
    }
  }
  return false;
}

export function copyOptional<T, K extends keyof T & string>(
  raw: Record<string, unknown>,
  out: T,
  key: K,
  valid: (value: unknown) => value is T[K],
): boolean {
  const value = raw[key];
  if (value === null || !(key in raw)) return true;
  if (!valid(value)) return false;
  out[key] = value;
  return true;
}

export function optionalNumber(value: unknown): value is number | undefined {
  return value === undefined || isFiniteNumber(value);
}

export function optionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function optionalBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === "boolean";
}

function parseBashToolArgs(rawArgs: unknown): BashToolInput | null {
  if (!isRecord(rawArgs) || typeof rawArgs.command !== "string") return null;
  const out: BashToolInput = { command: rawArgs.command };
  return copyOptional(rawArgs, out, "timeout", optionalNumber) ? out : null;
}

function parseReadToolArgs(rawArgs: unknown): ReadToolInput | null {
  if (!isRecord(rawArgs) || typeof rawArgs.path !== "string") return null;
  const out: ReadToolInput = { path: rawArgs.path };
  if (!copyOptional(rawArgs, out, "offset", optionalNumber)) return null;
  if (!copyOptional(rawArgs, out, "limit", optionalNumber)) return null;
  return out;
}

function parseWriteToolArgs(rawArgs: unknown): WriteToolInput | null {
  if (!isRecord(rawArgs)) return null;
  const path = rawArgs.path;
  const content = rawArgs.content;
  if (typeof path !== "string" || typeof content !== "string") return null;
  return { path, content };
}

function parseGrepToolArgs(rawArgs: unknown): GrepToolInput | null {
  if (!isRecord(rawArgs) || typeof rawArgs.pattern !== "string") return null;
  const out: GrepToolInput = { pattern: rawArgs.pattern };
  if (!copyOptional(rawArgs, out, "path", optionalString)) return null;
  if (!copyOptional(rawArgs, out, "glob", optionalString)) return null;
  if (!copyOptional(rawArgs, out, "ignoreCase", optionalBoolean)) return null;
  if (!copyOptional(rawArgs, out, "literal", optionalBoolean)) return null;
  if (!copyOptional(rawArgs, out, "context", optionalNumber)) return null;
  if (!copyOptional(rawArgs, out, "limit", optionalNumber)) return null;
  return out;
}

function parseLsToolArgs(rawArgs: unknown): LsToolInput | null {
  if (!isRecord(rawArgs)) return null;
  const out: LsToolInput = {};
  if (!copyOptional(rawArgs, out, "path", optionalString)) return null;
  if (!copyOptional(rawArgs, out, "limit", optionalNumber)) return null;
  return out;
}

function parseStrictEditToolArgs(rawArgs: unknown): EditToolInput | null {
  if (!isRecord(rawArgs) || typeof rawArgs.path !== "string" || !Array.isArray(rawArgs.edits)) {
    return null;
  }
  const rawEdits = rawArgs.edits;
  const edits: EditToolInput["edits"] = [];
  for (let i = 0; i < rawEdits.length; i += 1) {
    const item = rawEdits[i];
    if (!isRecord(item) || typeof item.oldText !== "string" || typeof item.newText !== "string") {
      return null;
    }
    edits.push({ oldText: item.oldText, newText: item.newText });
  }
  return { path: rawArgs.path, edits };
}

function normalizeLegacyEditArgs(rawArgs: unknown): EditToolInput | null {
  if (!isRecord(rawArgs) || typeof rawArgs.path !== "string") {
    return null;
  }
  const oldSnake = rawArgs.old_string;
  const oldCamel = rawArgs.oldString;
  const newSnake = rawArgs.new_string;
  const newCamel = rawArgs.newString;
  if (
    (oldSnake !== undefined && typeof oldSnake !== "string") ||
    (oldCamel !== undefined && typeof oldCamel !== "string") ||
    (newSnake !== undefined && typeof newSnake !== "string") ||
    (newCamel !== undefined && typeof newCamel !== "string")
  ) {
    return null;
  }

  const oldText = oldSnake ?? oldCamel;
  const newText = newSnake ?? newCamel;
  if (!oldText || newText === undefined) {
    return null;
  }

  return {
    path: rawArgs.path,
    edits: [{ oldText, newText }],
  };
}

export function parseCommonToolArgs(
  toolName: string,
  rawArgs: unknown,
): CommonTrackedToolCall | null {
  switch (toolName) {
    case "edit": {
      const args = parseStrictEditToolArgs(rawArgs) ?? normalizeLegacyEditArgs(rawArgs);
      return args ? { kind: "edit", toolName: "edit", args } : null;
    }
    case "bash": {
      const args = parseBashToolArgs(rawArgs);
      return args ? { kind: "bash", toolName: "bash", args } : null;
    }
    case "read": {
      const args = parseReadToolArgs(rawArgs);
      return args ? { kind: "read", toolName: "read", args } : null;
    }
    case "write": {
      const args = parseWriteToolArgs(rawArgs);
      return args ? { kind: "write", toolName: "write", args } : null;
    }
    case "grep": {
      const args = parseGrepToolArgs(rawArgs);
      return args ? { kind: "grep", toolName: "grep", args } : null;
    }
    case "ls": {
      const args = parseLsToolArgs(rawArgs);
      return args ? { kind: "ls", toolName: "ls", args } : null;
    }
    default:
      return null;
  }
}

function parseToolResultContent(rawContent: unknown): ToolResultContent[] | null {
  if (!Array.isArray(rawContent)) return null;
  let normalizedContent: ToolResultContent[] | undefined;
  for (let i = 0; i < rawContent.length; i += 1) {
    const block = rawContent[i];
    if (!isRecord(block) || typeof block.type !== "string") return null;
    if (block.type === "text" && typeof block.text === "string" && hasExtraTextBlockKeys(block)) {
      normalizedContent ??= rawContent.slice(0, i) as ToolResultContent[];
      normalizedContent.push({ type: "text", text: block.text });
    } else if (normalizedContent) {
      normalizedContent.push(block as unknown as ToolResultContent);
    }
  }
  return normalizedContent ?? (rawContent as ToolResultContent[]);
}

export function parseCommonToolResult<TResult extends ToolResultObjectBase>(
  rawResult: unknown,
  isValidDetails: (value: unknown) => boolean,
): string | TResult | null {
  if (rawResult === null || typeof rawResult === "string") {
    return rawResult;
  }
  if (!isRecord(rawResult)) {
    return null;
  }

  if (rawResult.output !== undefined && typeof rawResult.output !== "string") return null;
  if (rawResult.stdout !== undefined && typeof rawResult.stdout !== "string") return null;
  if (rawResult.text !== undefined && typeof rawResult.text !== "string") return null;
  if (rawResult.exitCode !== undefined && !isFiniteNumber(rawResult.exitCode)) return null;
  if (rawResult.code !== undefined && !isFiniteNumber(rawResult.code)) return null;
  if (rawResult.details !== undefined && !isValidDetails(rawResult.details)) {
    return null;
  }

  const rawContent = rawResult.content;
  if (rawContent !== undefined) {
    const content = parseToolResultContent(rawContent);
    if (!content) return null;
    if (content !== rawContent) {
      return { ...rawResult, content } as TResult;
    }
  }

  return rawResult as TResult;
}

export function extractTextFromToolResult(
  result: string | ToolResultObjectBase | null,
): string | undefined {
  if (typeof result === "string") {
    return result;
  }
  if (!result) {
    return undefined;
  }

  const directText = result.output ?? result.stdout ?? result.text;
  if (directText) {
    return directText;
  }
  if (!result.content) {
    return undefined;
  }

  const textParts: string[] = [];
  for (const block of result.content) {
    if (block.type === "text" && "text" in block) {
      textParts.push(block.text);
    }
  }

  return textParts.length > 0 ? textParts.join("\n") : undefined;
}

function resolveToolCallOutput(
  result: string | ToolResultObjectBase | null,
): ToolCallOutputSummary {
  if (typeof result === "string") {
    return { output: result };
  }
  if (!result) {
    return {};
  }

  const summary: ToolCallOutputSummary = {
    output: extractTextFromToolResult(result),
  };
  if (typeof result.exitCode === "number") {
    summary.exitCode = result.exitCode;
    return summary;
  }
  if (typeof result.code === "number") {
    summary.exitCode = result.code;
    return summary;
  }
  summary.exitCode = null;
  return summary;
}

export function mapCommonToolDetail(
  toolCall: CommonTrackedToolCall,
  parsedResult: string | ToolResultObjectBase | null,
): ToolCallDetail {
  switch (toolCall.kind) {
    case "bash": {
      const summary = resolveToolCallOutput(parsedResult);
      return {
        type: "shell",
        command: toolCall.args.command,
        output: summary.output,
        exitCode: summary.exitCode,
      };
    }
    case "read":
      return {
        type: "read",
        filePath: toolCall.args.path,
        content: extractTextFromToolResult(parsedResult),
        offset: toolCall.args.offset,
        limit: toolCall.args.limit,
      };
    case "edit": {
      const firstEdit = toolCall.args.edits[0];
      const unifiedDiff =
        parsedResult && typeof parsedResult !== "string" ? parsedResult.details?.diff : undefined;

      return {
        type: "edit",
        filePath: toolCall.args.path,
        oldString: firstEdit?.oldText,
        newString: firstEdit?.newText,
        unifiedDiff,
      };
    }
    case "write":
      return { type: "write", filePath: toolCall.args.path, content: toolCall.args.content };
    case "grep":
      return {
        type: "search",
        query: toolCall.args.pattern,
        toolName: "grep",
        content: extractTextFromToolResult(parsedResult),
      };
    case "ls":
      return {
        type: "search",
        query: toolCall.args.path ?? "ls",
        content: extractTextFromToolResult(parsedResult),
      };
  }
}
