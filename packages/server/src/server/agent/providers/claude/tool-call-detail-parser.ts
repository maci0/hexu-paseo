import type { ToolCallDetail } from "../../agent-sdk-types.js";
import {
  type ParsedToolGrepOutput,
  parseToolEditInput,
  parseToolEditOutput,
  parseToolGlobOutput,
  parseToolGrepOutput,
  parseToolReadInput,
  parseToolReadOutput,
  parseToolSearchInput,
  parseToolShellInput,
  parseToolShellOutput,
  parseToolWebFetchInput,
  parseToolWebFetchOutput,
  parseToolWebSearchOutput,
  parseToolWriteInput,
  parseToolWriteOutput,
  toEditToolDetail,
  toFetchToolDetail,
  toReadToolDetail,
  toSearchToolDetail,
  toShellToolDetail,
  toWriteToolDetail,
} from "../tool-call-detail-primitives.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseClaudeGrepOutput(value: unknown): ParsedToolGrepOutput | undefined {
  const parsed = parseToolGrepOutput(value);
  if (parsed !== undefined) {
    return parsed;
  }
  if (isRecord(value) && typeof value.output === "string") {
    return { numFiles: 0, filenames: [], content: value.output };
  }
  return undefined;
}

function parseClaudeSkillDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  let skillName: string | undefined;
  if (input !== null) {
    if (!isRecord(input) || typeof input.skill !== "string") {
      return undefined;
    }
    skillName = input.skill;
  }

  let outputText: string | null = null;
  if (output !== null) {
    if (typeof output === "string") {
      outputText = output;
    } else if (isRecord(output) && typeof output.output === "string") {
      outputText = output.output;
    } else {
      return undefined;
    }
  }

  if (!skillName) {
    return undefined;
  }

  return {
    type: "plain_text",
    label: skillName,
    icon: "sparkles",
    ...(outputText ? { text: outputText } : {}),
  };
}

function parseClaudeSpeakDetail(input: unknown): ToolCallDetail | undefined {
  if (input === null) {
    return undefined;
  }

  let rawText: string | undefined;
  if (typeof input === "string") {
    rawText = input;
  } else if (isRecord(input) && typeof input.text === "string") {
    rawText = input.text;
  } else {
    return undefined;
  }

  const text = rawText.trim();
  if (!text) {
    return undefined;
  }

  return {
    type: "unknown",
    input: text,
    output: null,
  };
}

function deriveClaudeQuestionDetail(result: unknown): ToolCallDetail | undefined {
  if (!isRecord(result) || !Array.isArray(result.questions) || !isRecord(result.answers)) {
    return undefined;
  }

  const questions: string[] = [];
  for (let i = 0; i < result.questions.length; i += 1) {
    const item = result.questions[i];
    if (!isRecord(item) || typeof item.question !== "string" || item.question.length === 0) {
      return undefined;
    }
    questions.push(item.question);
  }

  const answers = result.answers;
  for (const key in answers) {
    if (Object.prototype.hasOwnProperty.call(answers, key) && typeof answers[key] !== "string") {
      return undefined;
    }
  }

  const answered: Array<{ question: string; answer: string }> = [];
  for (let i = 0; i < questions.length; i += 1) {
    const question = questions[i]!;
    if (!Object.prototype.hasOwnProperty.call(answers, question)) {
      continue;
    }
    const answer = answers[question];
    if (typeof answer === "string" && answer.trim()) {
      answered.push({ question, answer });
    }
  }

  const first = answered[0];
  if (!first) {
    return undefined;
  }

  return {
    type: "plain_text",
    label: first.question,
    text: answered.map(({ question, answer }) => `${question}\n${answer}`).join("\n\n"),
  };
}

type ClaudeToolDetailHandler = (input: unknown, output: unknown) => ToolCallDetail | undefined;

function deriveShellToolDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolShellInput(input);
  if (parsedInput !== undefined) {
    const parsedOutput = output === null ? null : parseToolShellOutput(output);
    if (parsedOutput !== undefined) {
      const detail = toShellToolDetail(parsedInput, parsedOutput);
      if (detail) {
        return detail;
      }
    }
  }
  return output === null ? { type: "shell", command: "" } : undefined;
}

function deriveReadToolDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolReadInput(input);
  if (parsedInput !== undefined) {
    const parsedOutput = output === null ? null : (parseToolReadOutput(output) ?? null);
    const detail = toReadToolDetail(parsedInput, parsedOutput);
    if (detail) {
      return detail;
    }
  }
  return output === null ? { type: "read", filePath: "" } : undefined;
}

function deriveWriteToolDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolWriteInput(input);
  if (parsedInput !== undefined) {
    const parsedOutput = output === null ? null : parseToolWriteOutput(output);
    if (parsedOutput !== undefined) {
      const detail = toWriteToolDetail(parsedInput, parsedOutput);
      if (detail) {
        return detail;
      }
    }
  }
  return output === null ? { type: "write", filePath: "" } : undefined;
}

function deriveEditToolDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolEditInput(input);
  if (parsedInput !== undefined) {
    const parsedOutput = output === null ? null : parseToolEditOutput(output);
    if (parsedOutput !== undefined) {
      const detail = toEditToolDetail(parsedInput, parsedOutput);
      if (detail) {
        return detail;
      }
    }
  }
  return output === null ? { type: "edit", filePath: "" } : undefined;
}

function deriveWebSearchToolDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolSearchInput(input);
  if (parsedInput !== undefined) {
    const parsedOutput = output === null ? null : parseToolWebSearchOutput(output);
    if (parsedOutput !== undefined) {
      const detail = toSearchToolDetail({
        input: parsedInput,
        output: parsedOutput,
        toolName: "web_search",
      });
      if (detail) {
        return detail;
      }
    }
  }
  return output === null ? { type: "search", query: "", toolName: "web_search" } : undefined;
}

function deriveSearchToolDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolSearchInput(input);
  if (parsedInput !== undefined) {
    const detail = toSearchToolDetail({ input: parsedInput, toolName: "search" });
    if (detail) {
      return detail;
    }
  }
  return output === null ? { type: "search", query: "", toolName: "search" } : undefined;
}

function deriveGrepToolDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolSearchInput(input);
  if (parsedInput !== undefined) {
    const parsedOutput = output === null ? null : parseClaudeGrepOutput(output);
    if (parsedOutput !== undefined) {
      const detail = toSearchToolDetail({
        input: parsedInput,
        output: parsedOutput,
        toolName: "grep",
      });
      if (detail) {
        return detail;
      }
    }
  }
  return output === null ? { type: "search", query: "", toolName: "grep" } : undefined;
}

function deriveGlobToolDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolSearchInput(input);
  if (parsedInput !== undefined) {
    const parsedOutput = output === null ? null : parseToolGlobOutput(output);
    if (parsedOutput !== undefined) {
      const detail = toSearchToolDetail({
        input: parsedInput,
        output: parsedOutput,
        toolName: "glob",
      });
      if (detail) {
        return detail;
      }
    }
  }
  return output === null ? { type: "search", query: "", toolName: "glob" } : undefined;
}

function deriveFetchToolDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolWebFetchInput(input);
  if (parsedInput !== undefined) {
    const parsedOutput = output === null ? null : parseToolWebFetchOutput(output);
    if (parsedOutput !== undefined) {
      const detail = toFetchToolDetail(parsedInput, parsedOutput);
      if (detail) {
        return detail;
      }
    }
  }
  return output === null ? { type: "fetch", url: "" } : undefined;
}

function nonEmptyClaudeString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readClaudeOutputText(value: unknown): string | undefined {
  if (typeof value === "string") return nonEmptyClaudeString(value);
  if (isRecord(value)) {
    return (
      readClaudeOutputText(value.output) ??
      readClaudeOutputText(value.text) ??
      readClaudeOutputText(value.content) ??
      readClaudeOutputText(value.result)
    );
  }
  if (Array.isArray(value)) {
    const parts = value
      .map((entry) => readClaudeOutputText(entry))
      .filter((text): text is string => text !== undefined);
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  return undefined;
}

function extractClaudeSubagentId(value: unknown): string | undefined {
  if (typeof value === "string") {
    const match = /\bagentId:\s*([\w-]+)/.exec(value);
    return match?.[1];
  }
  if (isRecord(value)) {
    return (
      nonEmptyClaudeString(value.agentId) ??
      nonEmptyClaudeString(value.agent_id) ??
      nonEmptyClaudeString(value.resumedAgentId) ??
      nonEmptyClaudeString(value.task_id) ??
      nonEmptyClaudeString(value.taskId) ??
      extractClaudeSubagentId(value.output) ??
      extractClaudeSubagentId(value.content)
    );
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const id = extractClaudeSubagentId(entry);
      if (id) return id;
    }
  }
  return undefined;
}

function deriveClaudeSubagentLaunchDetail(
  input: unknown,
  output: unknown,
  toolUseResult: unknown,
): ToolCallDetail | undefined {
  if (!isRecord(input)) return undefined;
  const subAgentType =
    nonEmptyClaudeString(input.name) ?? nonEmptyClaudeString(input.subagent_type);
  const description = nonEmptyClaudeString(input.description) ?? nonEmptyClaudeString(input.prompt);
  const childSessionId =
    nonEmptyClaudeString(input.resume) ??
    extractClaudeSubagentId(toolUseResult) ??
    extractClaudeSubagentId(output);
  if (!subAgentType && !description && !childSessionId) {
    return undefined;
  }
  return {
    type: "sub_agent",
    ...(subAgentType ? { subAgentType } : {}),
    ...(description ? { description } : {}),
    ...(childSessionId ? { childSessionId } : {}),
    // COMPAT(subagent-log): remove after 2027-04-30.
    log: "",
    actions: [],
  };
}

function deriveClaudeSendMessageDetail(input: unknown): ToolCallDetail | undefined {
  if (!isRecord(input)) return undefined;
  const target = nonEmptyClaudeString(input.to) ?? nonEmptyClaudeString(input.recipient);
  const summary = nonEmptyClaudeString(input.summary);
  const body =
    nonEmptyClaudeString(input.message) ??
    nonEmptyClaudeString(input.content) ??
    nonEmptyClaudeString(input.prompt);
  if (!target && !summary && !body) return undefined;
  const text = [summary && body && summary !== body ? summary : null, body ?? summary]
    .filter(Boolean)
    .join("\n\n");
  return {
    type: "plain_text",
    icon: "bot",
    label: target ? `To ${target}` : "Send message",
    ...(text ? { text } : {}),
  };
}

function deriveClaudeTeamCreateDetail(input: unknown): ToolCallDetail | undefined {
  if (!isRecord(input)) return undefined;
  const teamName = nonEmptyClaudeString(input.team_name) ?? nonEmptyClaudeString(input.name);
  const description = nonEmptyClaudeString(input.description);
  if (!teamName && !description) return undefined;
  return {
    type: "plain_text",
    icon: "bot",
    label: teamName ?? "Create team",
    ...(description ? { text: description } : {}),
  };
}

function deriveClaudeTaskOutputDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  const taskId = isRecord(input)
    ? (nonEmptyClaudeString(input.task_id) ?? nonEmptyClaudeString(input.agent_id))
    : undefined;
  const text = readClaudeOutputText(output);
  if (!taskId && !text) return undefined;
  return {
    type: "plain_text",
    icon: "bot",
    label: taskId ? `Output ${taskId}` : "Agent output",
    ...(text ? { text } : {}),
  };
}

function deriveClaudeTaskStopDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  const taskId = isRecord(input)
    ? (nonEmptyClaudeString(input.task_id) ?? nonEmptyClaudeString(input.agent_id))
    : undefined;
  const text = readClaudeOutputText(output);
  if (!taskId && !text) return undefined;
  return {
    type: "plain_text",
    icon: "bot",
    label: taskId ? `Stop ${taskId}` : "Stop task",
    ...(text ? { text } : {}),
  };
}

const CLAUDE_TOOL_DETAIL_HANDLERS = new Map<string, ClaudeToolDetailHandler>([
  ["Bash", deriveShellToolDetail],
  ["bash", deriveShellToolDetail],
  ["shell", deriveShellToolDetail],
  ["exec_command", deriveShellToolDetail],
  ["Read", deriveReadToolDetail],
  ["read", deriveReadToolDetail],
  ["read_file", deriveReadToolDetail],
  ["view_file", deriveReadToolDetail],
  ["Write", deriveWriteToolDetail],
  ["write", deriveWriteToolDetail],
  ["write_file", deriveWriteToolDetail],
  ["create_file", deriveWriteToolDetail],
  ["Edit", deriveEditToolDetail],
  ["MultiEdit", deriveEditToolDetail],
  ["multi_edit", deriveEditToolDetail],
  ["edit", deriveEditToolDetail],
  ["apply_patch", deriveEditToolDetail],
  ["apply_diff", deriveEditToolDetail],
  ["str_replace_editor", deriveEditToolDetail],
  ["WebSearch", deriveWebSearchToolDetail],
  ["web_search", deriveWebSearchToolDetail],
  ["search", deriveSearchToolDetail],
  ["Grep", deriveGrepToolDetail],
  ["grep", deriveGrepToolDetail],
  ["Glob", deriveGlobToolDetail],
  ["glob", deriveGlobToolDetail],
  ["WebFetch", deriveFetchToolDetail],
  ["web_fetch", deriveFetchToolDetail],
  ["WebFetchTool", deriveFetchToolDetail],
  ["web_fetch_tool", deriveFetchToolDetail],
  ["webfetch", deriveFetchToolDetail],
  ["Skill", parseClaudeSkillDetail],
  ["speak", (input) => parseClaudeSpeakDetail(input)],
  ["SendMessage", (input) => deriveClaudeSendMessageDetail(input)],
  ["TeamCreate", (input) => deriveClaudeTeamCreateDetail(input)],
  ["TaskOutput", deriveClaudeTaskOutputDetail],
  ["AgentOutput", deriveClaudeTaskOutputDetail],
  ["TaskStop", deriveClaudeTaskStopDetail],
]);

function deriveKnownClaudeToolDetail(
  name: string,
  input: unknown,
  output: unknown,
  toolUseResult: unknown,
): ToolCallDetail | undefined {
  if (name === "Task" || name === "Agent") {
    return deriveClaudeSubagentLaunchDetail(input, output, toolUseResult);
  }
  const handler = CLAUDE_TOOL_DETAIL_HANDLERS.get(name);
  return handler ? handler(input, output) : undefined;
}

export function deriveClaudeToolDetail({
  name,
  input,
  output,
  toolUseResult,
}: {
  name: string;
  input: unknown;
  output: unknown;
  toolUseResult: unknown;
}): ToolCallDetail {
  if (name === "AskUserQuestion" && toolUseResult !== undefined) {
    const detail = deriveClaudeQuestionDetail(toolUseResult);
    if (detail) return detail;
  }

  const normalizedInput = input ?? null;
  const structuredWebSearch =
    name === "WebSearch" || name === "web_search"
      ? parseToolWebSearchOutput(toolUseResult)
      : undefined;
  const normalizedOutput = structuredWebSearch ?? output ?? null;

  if (typeof name !== "string" || name.length === 0) {
    return {
      type: "unknown",
      input: normalizedInput,
      output: normalizedOutput,
    };
  }

  const detail = deriveKnownClaudeToolDetail(
    name,
    normalizedInput,
    normalizedOutput,
    toolUseResult,
  );
  if (detail) {
    return detail;
  }

  return {
    type: "unknown",
    input: normalizedInput,
    output: normalizedOutput,
  };
}
