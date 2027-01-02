import { open, mkdir, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { BeforeImportPublish } from "../agent/agent-manager.js";

interface Message {
  role: "user" | "assistant";
  text: string;
}

interface NativeMessage {
  role?: string;
  type?: string;
  text?: string;
  content?: string | { type: string; text?: string }[];
  phase?: string;
  stop_reason?: string;
  stopReason?: string;
}

function readMessage(msg: NativeMessage, fallback?: string) {
  const role = msg.role ?? fallback;
  if (role !== "user" && role !== "assistant") return;
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  const text =
    typeof msg.content === "string"
      ? msg.content
      : blocks
          .map((b) => b.text ?? "")
          .join("")
          .trim() ||
        msg.text ||
        "";
  const pending =
    role === "user" ||
    !text ||
    msg.phase === "commentary" ||
    msg.stop_reason === "tool_use" ||
    msg.stopReason === "toolUse" ||
    blocks.some((b) => b.type === "tool_use");
  return { message: { role, text } as Message, pending };
}

interface NativeEvent extends NativeMessage {
  message?: string;
  item?: NativeMessage;
}

function completedMessage(event: NativeEvent) {
  if (event.type === "item_completed" && event.item) {
    if (event.item.type === "UserMessage") return readMessage(event.item, "user");
    if (event.item.type === "AgentMessage") return readMessage(event.item, "assistant");
  }
  if (event.type === "user_message") return readMessage({ text: event.message }, "user");
  if (event.type === "agent_message")
    return readMessage({ text: event.message, phase: event.phase }, "assistant");
}

// Codex records setup context as user-role response items too. Prefer the
// explicit message events for each turn, including older event_msg logs.
class Transcript {
  readonly messages: Message[] = [];
  private readonly raw: Message[] = [];
  private readonly events: Message[] = [];
  private pending = false;
  private task = false;

  private flush() {
    const records = this.events.some((row) => row.role === "user") ? this.events : this.raw;
    for (const record of records) this.messages.push(record);
    this.raw.length = this.events.length = 0;
  }

  private event(event: NativeEvent) {
    if (event.type === "task_started") {
      this.flush();
      this.task = true;
    }
    if (event.type === "task_complete" || event.type === "turn_aborted") {
      this.flush();
      this.task = this.pending = false;
    }
    const result = completedMessage(event);
    if (result) {
      this.pending = result.pending;
      if (result.message.text) this.events.push(result.message);
    }
  }

  add(entry: { type: string; message?: NativeMessage; payload: NativeEvent; isMeta?: boolean }) {
    if (entry.type === "event_msg") return this.event(entry.payload);
    const msg = entry.type === "response_item" ? entry.payload : entry.message;
    if (
      [
        "function_call",
        "custom_tool_call",
        "function_call_output",
        "custom_tool_call_output",
        "tool_use",
        "tool_result",
      ].includes(msg?.type ?? entry.type) ||
      ["tool", "toolResult"].includes(msg?.role ?? "")
    )
      this.pending = true;
    const result = readMessage(msg ?? entry, entry.type);
    if (result) {
      this.pending = result.pending;
      if (result.message.text && !entry.isMeta) this.raw.push(result.message);
    }
  }

  finish(partial: boolean) {
    this.flush();
    return { messages: this.messages, active: this.pending || this.task, partial };
  }
}

export function parseHistory(data: Buffer) {
  const history = new Transcript();
  const lines = data.toString("utf8").split("\n");
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (error) {
      if (index === lines.length - 1) return history.finish(true);
      throw new Error("Unreadable history. Check the session log before importing.", {
        cause: error,
      });
    }
    history.add(entry);
  }
  return history.finish(false);
}

/** Resuming Codex installs the current developer instructions in the rollout.
 * Accept only complete, append-only context records, never a user or tool turn. */
export function onlyResumeContext(provider: string, before: Buffer, after: Buffer) {
  if (
    provider !== "codex" ||
    after.length <= before.length ||
    !after.subarray(0, before.length).equals(before)
  )
    return false;
  const extra = after.subarray(before.length).toString("utf8");
  if (!extra.endsWith("\n")) return false;
  return extra
    .trimEnd()
    .split("\n")
    .every((line) => {
      try {
        const record = JSON.parse(line);
        return (
          record.type === "response_item" &&
          record.payload?.type === "message" &&
          record.payload.role === "developer"
        );
      } catch {
        return false;
      }
    });
}

export async function snapshot(file: string) {
  const fd = await open(file, "r");
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.size > 128n * 1024n * 1024n)
      throw new Error(
        "Session log is too large or is not a regular file. Close the terminal and import from history.",
      );
    const data = await fd.readFile();
    const after = await stat(file, { bigint: true });
    if (
      before.ino !== after.ino ||
      before.dev !== after.dev ||
      before.mtimeNs !== after.mtimeNs ||
      BigInt(data.length) !== after.size
    )
      throw new Error("Session changed during import. Wait for it to finish and retry.");
    return { data, modified: after.mtimeNs, ...parseHistory(data) };
  } finally {
    await fd.close();
  }
}

export async function backup(home: string, data: Buffer) {
  const folder = path.join(home, "handoff-backups");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, randomUUID() + ".jsonl");
  const handle = await open(file, "wx", 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return file;
}

export function verifyHistory(expected: Message[], entries: Parameters<BeforeImportPublish>[1]) {
  // Check ordered contents as well as counts. An extra reply must never mask
  // a missing prompt, or two repeated prompts collapse into one.
  let index = 0;
  for (const { item } of entries) {
    const message = expected[index];
    if (!message) break;
    if (
      (item.type === "user_message" || item.type === "assistant_message") &&
      item.type === message.role + "_message" &&
      item.text.trim() === message.text.trim()
    )
      index++;
  }
  if (!expected.length || index !== expected.length)
    throw new Error(
      "Only " +
        index +
        " of " +
        expected.length +
        " saved messages verified. Import rolled back. Check the session log and retry.",
    );
}
