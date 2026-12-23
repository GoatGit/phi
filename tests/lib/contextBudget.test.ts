import { describe, expect, it } from "vitest";
import {
  estimateContextWatermark,
  sortNeedsYouFirst,
  stalledMinutesLabel,
} from "@/lib/contextBudget";

describe("estimateContextWatermark (I-044)", () => {
  it("classifies ok, warn, and critical thresholds accurately", () => {
    expect(estimateContextWatermark(["hello world"]).level).toBe("ok");
    const warn = estimateContextWatermark(["中".repeat(300_000)]);
    expect(warn.level).toBe("warn");
    expect(warn.estimatedTokens).toBe(300_000);
    const crit = estimateContextWatermark(["a".repeat(1_400_000)]);
    expect(crit.level).toBe("critical");
    expect(crit.estimatedTokens).toBe(350_000);
  });
});

describe("stuck report helpers (I-046)", () => {
  it("pins needs-you items first and orders oldest updates ahead", () => {
    const sorted = sortNeedsYouFirst([
      { id: "run-new", state: "working", updatedAt: 200 },
      { id: "run-old", state: "working", updatedAt: 100 },
      { id: "ask-new", state: "needs-you", updatedAt: 300 },
      { id: "ask-old", state: "needs-you", updatedAt: 50 },
    ]);
    expect(sorted.map((x) => x.id)).toEqual([
      "ask-old",
      "ask-new",
      "run-old",
      "run-new",
    ]);
  });

  it("formats stalled duration labels only past threshold", () => {
    const now = 60 * 60_000 * 5;
    expect(stalledMinutesLabel(now - 5 * 60_000, now)).toBeNull();
    expect(stalledMinutesLabel(now - 12 * 60_000, now)).toBe("12 分钟无进展");
    expect(stalledMinutesLabel(now - 125 * 60_000, now)).toBe("2 小时无进展");
  });
});
