import { describe, expect, it } from "vitest";
import {
  createInputHistory,
  pushInputHistory,
  stepInputHistoryDown,
  stepInputHistoryUp,
} from "@/lib/inputHistory";

describe("inputHistory (I-055)", () => {
  it("supports push dedupe, up/down recall, and restores in-progress draft", () => {
    let h = createInputHistory();
    h = pushInputHistory(h, "git status");
    h = pushInputHistory(h, "cargo test");
    h = pushInputHistory(h, "git status"); // deduped & moved to front
    expect(h.entries).toEqual(["git status", "cargo test"]);

    const up1 = stepInputHistoryUp(h, "draft cmd");
    expect(up1.value).toBe("git status");

    const up2 = stepInputHistoryUp(up1.state, up1.value);
    expect(up2.value).toBe("cargo test");

    // 已经到最旧时继续按 ↑ 不越界
    const up3 = stepInputHistoryUp(up2.state, up2.value);
    expect(up3.value).toBe("cargo test");

    const down1 = stepInputHistoryDown(up3.state, up3.value);
    expect(down1.value).toBe("git status");

    const down2 = stepInputHistoryDown(down1.state, down1.value);
    expect(down2.value).toBe("draft cmd");
    expect(down2.state.cursor).toBe(-1);
  });

  it("ignores blank entries and respects maxEntries", () => {
    let h = createInputHistory();
    h = pushInputHistory(h, "   ", 2);
    expect(h.entries).toEqual([]);
    h = pushInputHistory(h, "a", 2);
    h = pushInputHistory(h, "b", 2);
    h = pushInputHistory(h, "c", 2);
    expect(h.entries).toEqual(["c", "b"]);
  });
});
