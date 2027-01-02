import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import type {
  AgentPromptInput,
  AgentProvider,
  AgentTimelineItem,
  ProviderSwitchContextSummary,
} from "../agent-sdk-types.js";
import type { ProjectedTimelineRow } from "../timeline-projection.js";
import {
  curateProjectedActivityEntries,
  MAX_FORK_CONTEXT_CHARS,
  type ActivityEntry,
} from "../activity-curator.js";

const execFileAsync = promisify(execFile);
const GIT_PROBE_TIMEOUT_MS = 2_000;
const MAX_SAMPLE_DIRTY_FILES = 5;

export interface LocalGitHandoffSummary {
  branch: string | null;
  dirtyCount: number;
  sampleDirtyFiles: string[];
  unpushedCommits: number | null;
}

async function runGitRead(cwd: string, args: readonly string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      timeout: GIT_PROBE_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
    });
    return stdout;
  } catch {
    return null;
  }
}

/** Fast, read-only git summary of `cwd` for local -> cloud handoff context. */
export async function readLocalGitHandoffSummary(
  cwd: string,
): Promise<LocalGitHandoffSummary | null> {
  const inside = (await runGitRead(cwd, ["rev-parse", "--is-inside-work-tree"]))?.trim();
  if (inside !== "true") return null;
  const [rawBranch, rawStatus, rawAhead] = await Promise.all([
    runGitRead(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
    runGitRead(cwd, ["status", "--porcelain=v1"]),
    runGitRead(cwd, ["rev-list", "--count", "@{u}..HEAD"]),
  ]);
  const branchText = rawBranch?.trim() || null;
  const branch = branchText && branchText !== "HEAD" ? branchText : null;
  const dirtyLines = (rawStatus ?? "")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length >= 4);
  const sampleDirtyFiles = dirtyLines
    .slice(0, MAX_SAMPLE_DIRTY_FILES)
    .map((line) => line.slice(3).trim())
    .filter(Boolean);
  const parsedAhead = rawAhead !== null ? Number.parseInt(rawAhead.trim(), 10) : Number.NaN;
  const unpushedCommits = Number.isFinite(parsedAhead) && parsedAhead >= 0 ? parsedAhead : null;
  return {
    branch,
    dirtyCount: dirtyLines.length,
    sampleDirtyFiles,
    unpushedCommits,
  };
}

const HANDOFF_TAIL_LIMIT = 80;
export const MAX_HANDOFF_CONTEXT_CHARS = MAX_FORK_CONTEXT_CHARS;
const MAX_HANDOFF_METADATA_CHARS = 1_000;
const HANDOFF_OMITTED_MARKER = "[Earlier chat history omitted]\n";
const HANDOFF_CONTEXT_KINDS: readonly AgentTimelineItem["type"][] = [
  "user_message",
  "assistant_message",
  "tool_call",
  "provider_switch",
];

type TextAgentAttachment = Extract<AgentAttachment, { type: "text" }>;

export interface ProviderSwitchHandoffResult {
  attachment: TextAgentAttachment | null;
  summary: ProviderSwitchContextSummary;
}

function trimMetadata(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, MAX_HANDOFF_METADATA_CHARS) : null;
}

function isCloudProvider(provider: AgentProvider): boolean {
  return provider.endsWith("-cloud");
}

function findMetric(
  metrics: readonly { label: string; value: string }[] | undefined,
  label: string,
): string | null {
  const match = metrics?.find((metric) => metric.label.toLowerCase() === label.toLowerCase());
  return trimMetadata(match?.value);
}

function describeLocalGitChanges(localGit: LocalGitHandoffSummary | null | undefined): string[] {
  const details: string[] = [];
  if (!localGit) return details;
  if (localGit.dirtyCount > 0) {
    const sample = localGit.sampleDirtyFiles.join(", ");
    const more =
      localGit.dirtyCount > localGit.sampleDirtyFiles.length
        ? `, +${localGit.dirtyCount - localGit.sampleDirtyFiles.length} more`
        : "";
    details.push(`${localGit.dirtyCount} uncommitted file(s)${sample ? `: ${sample}${more}` : ""}`);
  }
  if (localGit.unpushedCommits && localGit.unpushedCommits > 0) {
    details.push(`${localGit.unpushedCommits} unpushed commit(s)`);
  }
  return details;
}

function wrapHandoffContextText(input: {
  body: string;
  fromProvider: AgentProvider;
  toProvider: AgentProvider;
  agentTitle?: string | null;
  cwd?: string | null;
  sourceMetrics?: readonly { label: string; value: string }[];
  localGit?: LocalGitHandoffSummary | null;
}): string {
  const header = [
    `Chat history from this Paseo conversation before switching from ${input.fromProvider} to ${input.toProvider}.`,
  ];
  const agentTitle = trimMetadata(input.agentTitle);
  const cwd = trimMetadata(input.cwd);
  const cloudSession = findMetric(input.sourceMetrics, "Cloud session");
  const cloudBranch = findMetric(input.sourceMetrics, "Branch");
  if (agentTitle) header.push(`Conversation: ${agentTitle}`);
  if (cwd) header.push(`Directory: ${cwd}`);
  if (cloudSession) header.push(`Cloud session: ${cloudSession}`);
  if (cloudBranch) header.push(`Cloud branch: ${cloudBranch}`);
  if (!isCloudProvider(input.fromProvider) && isCloudProvider(input.toProvider)) {
    const localBranch = trimMetadata(input.localGit?.branch);
    if (localBranch) header.push(`Local branch: ${localBranch}`);
    const details = describeLocalGitChanges(input.localGit);
    if (details.length > 0) {
      header.push(
        `Environment: Migrated from a local checkout to a cloud sandbox (${details.join("; ")}). Those local changes are not in the remote repository.`,
      );
    } else if (input.localGit && input.localGit.unpushedCommits === 0) {
      header.push(
        "Environment: Migrated from a local checkout to a cloud sandbox (local checkout was clean and pushed).",
      );
    } else {
      header.push(
        "Environment: Migrated from a local checkout to a cloud sandbox. Uncommitted or unpushed local changes are not in the remote repository.",
      );
    }
  } else if (isCloudProvider(input.fromProvider) && !isCloudProvider(input.toProvider)) {
    header.push(
      cloudBranch
        ? `Environment: Migrated from a cloud sandbox to this local checkout. Fetch and inspect remote branch ${cloudBranch} before assuming cloud edits are local.`
        : "Environment: Migrated from a cloud sandbox to this local checkout. Check remote branches and git status before assuming cloud edits are local.",
    );
  }
  return `<chat-history-summary>\n${header.join("\n")}\n\n${input.body}\n</chat-history-summary>`;
}

function fitHandoffEntries(
  entries: readonly ActivityEntry[],
  budget: number,
  alreadyHasOlder: boolean,
): { body: string; includedItems: number; charBudgetTruncated: boolean } {
  const prefix = alreadyHasOlder ? HANDOFF_OMITTED_MARKER : "";
  const fullJoined = entries.map((entry) => entry.text).join("\n");
  if (prefix.length + fullJoined.length <= budget) {
    return {
      body: prefix + fullJoined,
      includedItems: entries.length,
      charBudgetTruncated: false,
    };
  }

  const selected: string[] = [];
  let remaining = Math.max(0, budget - HANDOFF_OMITTED_MARKER.length);
  for (let index = entries.length - 1; index >= 0; index--) {
    const text = entries[index]!.text;
    const size = text.length + (selected.length > 0 ? 1 : 0);
    if (size > remaining) {
      if (selected.length === 0 && remaining > 0) {
        const marker = "\n[Message truncated]\n";
        if (remaining > marker.length + 2) {
          const available = remaining - marker.length;
          const head = Math.ceil(available / 2);
          selected.push(text.slice(0, head) + marker + text.slice(-(available - head)));
        } else {
          selected.push(text.slice(0, remaining));
        }
      }
      break;
    }
    selected.push(text);
    remaining -= size;
  }

  return {
    body: HANDOFF_OMITTED_MARKER + selected.toReversed().join("\n"),
    includedItems: selected.length,
    charBudgetTruncated: true,
  };
}

export async function buildProviderSwitchHandoff(input: {
  newestFirst: AsyncIterable<ProjectedTimelineRow>;
  fromProvider: AgentProvider;
  toProvider: AgentProvider;
  agentTitle?: string | null;
  cwd?: string | null;
  sourceMetrics?: readonly { label: string; value: string }[];
  localGit?: LocalGitHandoffSummary | null;
  budgetChars?: number;
}): Promise<ProviderSwitchHandoffResult> {
  const budgetChars = input.budgetChars ?? MAX_HANDOFF_CONTEXT_CHARS;
  const boundedRows: ProjectedTimelineRow[] = [];
  let hasOlder = false;
  for await (const row of input.newestFirst) {
    if (!HANDOFF_CONTEXT_KINDS.includes(row.item.type)) continue;
    if (boundedRows.length === HANDOFF_TAIL_LIMIT) {
      hasOlder = true;
      break;
    }
    boundedRows.push(row);
  }
  boundedRows.reverse();
  const entries = curateProjectedActivityEntries(
    boundedRows.map((row) => row.item),
    {
      maxItems: 0,
      labelAssistantMessages: true,
      includeKinds: HANDOFF_CONTEXT_KINDS,
      includeExternalToolInput: false,
    },
  );

  const hasConversation =
    entries.length > 0 && boundedRows.some((row) => row.item.type !== "provider_switch");
  if (!hasConversation && !hasOlder) {
    return {
      attachment: null,
      summary: {
        includedItems: 0,
        truncated: false,
        charCount: 0,
        budgetChars,
      },
    };
  }

  const wrapperOverhead = wrapHandoffContextText({
    body: "",
    fromProvider: input.fromProvider,
    toProvider: input.toProvider,
    agentTitle: input.agentTitle,
    cwd: input.cwd,
    sourceMetrics: input.sourceMetrics,
    localGit: input.localGit,
  }).length;
  const bodyBudget = Math.max(0, budgetChars - wrapperOverhead);

  const fitted =
    entries.length > 0
      ? fitHandoffEntries(entries, bodyBudget, hasOlder)
      : { body: HANDOFF_OMITTED_MARKER.trimEnd(), includedItems: 0, charBudgetTruncated: false };

  const omittedReasons: string[] = [];
  if (hasOlder) omittedReasons.push("tail_window_limit");
  if (fitted.charBudgetTruncated) omittedReasons.push("char_budget");

  const text = wrapHandoffContextText({
    body: fitted.body,
    fromProvider: input.fromProvider,
    toProvider: input.toProvider,
    agentTitle: input.agentTitle,
    cwd: input.cwd,
    sourceMetrics: input.sourceMetrics,
    localGit: input.localGit,
  });

  return {
    attachment: {
      type: "text",
      mimeType: "text/plain",
      contextKind: "chat_history",
      title: "Chat history",
      text,
    },
    summary: {
      includedItems: fitted.includedItems,
      truncated: omittedReasons.length > 0,
      charCount: text.length,
      budgetChars,
      ...(omittedReasons.length > 0 ? { omittedReasons } : {}),
    },
  };
}

export function promptHasChatHistoryAttachment(prompt: AgentPromptInput): boolean {
  if (!Array.isArray(prompt)) return false;
  return prompt.some(
    (block) =>
      block.type === "text" && "contextKind" in block && block.contextKind === "chat_history",
  );
}

export function prependHandoffAttachment(
  prompt: AgentPromptInput,
  attachment: TextAgentAttachment | null,
): AgentPromptInput {
  if (!attachment) return prompt;
  if (typeof prompt === "string") {
    return [attachment, { type: "text", text: prompt }];
  }
  if (!Array.isArray(prompt)) {
    return prompt;
  }
  return [attachment, ...prompt];
}

export function renderProviderPromptText(prompt: AgentPromptInput): string {
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) return "";
  return prompt
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n\n")
    .trim();
}
