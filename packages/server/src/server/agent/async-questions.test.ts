import { describe, expect, it, vi } from "vitest";
import { AsyncQuestions, asyncQuestionsFor } from "./async-questions.js";

describe("async questions", () => {
  it("records immediately and delivers out of order while independent work continues", async () => {
    const queue = new AsyncQuestions();
    const first = queue.ask("parent", "First question?");
    const second = queue.ask("parent", "Second question?");
    expect(queue.list("parent").map((item) => item.answer)).toEqual([null, null]);

    const enqueue = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    let release!: () => void;
    enqueue.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const answering = queue.answer("parent", second.questionId, "Second answer", enqueue);
    const child = queue.ask("child", "Child question?");
    await queue.answer("child", child.questionId, "Independent answer", enqueue);
    expect(queue.list("child")[0].answer).toBe("Independent answer");
    expect(queue.list("parent").map((item) => item.answer)).toEqual([null, null]);

    release();
    await answering;
    expect(queue.list("parent").map((item) => item.answer)).toEqual([null, "Second answer"]);
    await queue.answer("parent", first.questionId, "First\nanswer", enqueue);
    expect(queue.list("parent").map((item) => item.answer)).toEqual([
      "Second answer",
      "First\nanswer",
    ]);
    expect(enqueue.mock.calls.map(([text]) => text)).toEqual([
      expect.stringContaining(second.questionId),
      expect.stringContaining(child.questionId),
      expect.stringContaining(first.questionId),
    ]);
  });

  it("coalesces duplicate answers, rejects races and retries failed admission", async () => {
    const queue = new AsyncQuestions();
    const { questionId } = queue.ask("agent", "Question?");
    const enqueue = vi
      .fn<(text: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("Could not queue"))
      .mockResolvedValue(undefined);
    const first = queue.answer("agent", questionId, "yes", enqueue);
    const duplicate = queue.answer("agent", questionId, "yes", enqueue);
    await expect(queue.answer("agent", questionId, "no", enqueue)).rejects.toThrow("already");
    await expect(first).rejects.toThrow("Could not queue");
    await expect(duplicate).rejects.toThrow("Could not queue");
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(queue.list("agent")[0].answer).toBeNull();
    await expect(queue.answer("other", questionId, "yes", enqueue)).rejects.toThrow("not found");

    await queue.answer("agent", questionId, "yes", enqueue);
    await queue.answer("agent", questionId, "yes", enqueue);
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it("shares the queue across connections to the same daemon", () => {
    const manager = {};
    asyncQuestionsFor(manager).ask("agent", "Question?");
    expect(asyncQuestionsFor(manager).list("agent")).toHaveLength(1);
    expect(asyncQuestionsFor({}).list("agent")).toEqual([]);
  });
});
