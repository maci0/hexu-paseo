import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createTempDirSync, removeTempDirSync } from "../../../../test-utils/temp-dir.js";
import { decodeWithoutImages, withClaudeReplayHistory } from "./transcript-history.js";

const IMAGE = "iVBORw0KGgo".repeat(1000);

describe("decodeWithoutImages", () => {
  const decode = (value: unknown) =>
    JSON.parse(decodeWithoutImages(Buffer.from(JSON.stringify(value))));

  test("empties both copies of a screenshot and keeps everything around them", () => {
    const record = (image: string) => ({
      type: "user",
      message: {
        content: [
          { type: "text", text: 'Größe "quoted" \\ 🎉' },
          { type: "image", source: { type: "base64", media_type: "image/png", data: image } },
          { type: "text", text: "after" },
        ],
      },
      toolUseResult: { type: "image", file: { base64: image, type: "image/png" } },
      uuid: "last",
    });
    expect(decode(record(IMAGE))).toEqual(record(""));
  });

  test.each([
    ["a short payload", { data: "aGVsbG8=", pad: "x".repeat(5000) }],
    ["long text under an image key", { data: "plain words ".repeat(1000) }],
    ["a long value that ends in an escape", { data: "a".repeat(5000) + '"' + "b".repeat(5000) }],
    ["a key quoted inside text", { text: '"data":"' + IMAGE + '"' }],
  ])("keeps %s", (_, value) => {
    expect(decode(value)).toEqual(value);
  });
});

const replay = (file: string, onRecord: () => void) =>
  withClaudeReplayHistory(file, async ({ parentEntries }) => {
    for await (const entry of parentEntries) {
      expect(entry.type).toBe("user");
      onRecord();
    }
  });

describe("concurrent replays", () => {
  let root: string;
  beforeEach(() => {
    root = createTempDirSync("claude-replay-turns-");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    removeTempDirSync(root);
  });

  test("share one slice per event-loop turn", async () => {
    // Every clock read spends a whole slice, so each record needs a turn of its own.
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (now += 1000));
    let turn = 0;
    let counting = true;
    const count = () => {
      turn += 1;
      if (counting) setImmediate(count);
    };
    setImmediate(count);

    const recordsByTurn = new Map<number, number>();
    const countRecord = () => recordsByTurn.set(turn, (recordsByTurn.get(turn) ?? 0) + 1);
    await Promise.all(
      ["a", "b", "c"].map((name) => {
        const file = path.join(root, `${name}.jsonl`);
        writeFileSync(file, `${JSON.stringify({ type: "user", uuid: name })}\n`.repeat(20));
        return replay(file, countRecord);
      }),
    );
    counting = false;

    expect([...recordsByTurn.values()].reduce((sum, records) => sum + records, 0)).toBe(60);
    expect(Math.max(...recordsByTurn.values())).toBe(1);
  });
});
