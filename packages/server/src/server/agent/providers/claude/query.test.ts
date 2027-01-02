import { expect, test, vi } from "vitest";
import { claudeQuery, loadClaudeQuery } from "./query.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => ({ close() {}, interrupt: async () => "interrupted" }),
}));

test("a query from the loaded SDK can be returned from an async function", async () => {
  const queryFactory = await loadClaudeQuery();
  const query = claudeQuery({ prompt: "", options: {} }, { queryFactory });
  const returned = await (async () => query)();
  expect(returned).toBe(query);
  expect(await returned.interrupt()).toBe("interrupted");
  returned.close();
});
