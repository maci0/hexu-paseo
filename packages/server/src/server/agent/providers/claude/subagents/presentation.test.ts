import { describe, expect, it } from "vitest";

import { buildClaudeSubagentSubtitle } from "./presentation.js";

describe("buildClaudeSubagentSubtitle", () => {
  it("formats Claude facts into one compact provider-owned label", () => {
    expect(
      buildClaudeSubagentSubtitle({
        title: "general-purpose",
        model: "claude-opus-5",
        effort: "high",
        usage: { totalTokens: 16_484 },
      }),
    ).toBe("general-purpose · Opus 5 · High · 16.5k tokens");
  });

  it("uses the manifest label for dated and context-window model variants", () => {
    expect(buildClaudeSubagentSubtitle({ model: "claude-opus-4-8[1m]" })).toBe("Opus 4.8 1M");
  });

  it("keeps unknown compatible-provider model names visible", () => {
    expect(buildClaudeSubagentSubtitle({ model: "glm-5.1" })).toBe("glm-5.1");
  });

  it("omits facts that were not observed", () => {
    expect(buildClaudeSubagentSubtitle({ title: "Explore", usage: { totalTokens: 0 } })).toBe(
      "Explore",
    );
    expect(
      buildClaudeSubagentSubtitle({ title: "Explore", usage: { totalTokens: Number.NaN } }),
    ).toBe("Explore");
    expect(
      buildClaudeSubagentSubtitle({
        title: "Explore",
        usage: { totalTokens: Number.POSITIVE_INFINITY },
      }),
    ).toBe("Explore");
    expect(buildClaudeSubagentSubtitle({})).toBeUndefined();
  });

  it("formats token boundaries with canonical ties-to-even k/M rollover", () => {
    expect(buildClaudeSubagentSubtitle({ usage: { totalTokens: 1_050 } })).toBe("1k tokens");
    expect(buildClaudeSubagentSubtitle({ usage: { totalTokens: 1_150 } })).toBe("1.2k tokens");
    expect(buildClaudeSubagentSubtitle({ usage: { totalTokens: 99_950 } })).toBe("100k tokens");
    expect(buildClaudeSubagentSubtitle({ usage: { totalTokens: 999_499 } })).toBe("999k tokens");
    expect(buildClaudeSubagentSubtitle({ usage: { totalTokens: 999_500 } })).toBe("1M tokens");
    expect(buildClaudeSubagentSubtitle({ usage: { totalTokens: 1_200_000 } })).toBe("1.2M tokens");
  });
});
