import { describe, expect, it } from "vitest";
import {
  rebalanceSplitTree,
  splitAt,
  removePane,
  type SplitNode,
} from "@/components/terminal/splitTree";
import {
  consumePendingBotDraft,
  formatSendToBotDraft,
  stashPendingBotDraft,
} from "@/lib/sendToBot";

describe("rebalanceSplitTree", () => {
  it("balances 3 same-axis horizontal splits to 1/3 each instead of 1/2 + 1/4 + 1/4", () => {
    let tree: SplitNode = { kind: "pane", id: "p1" };
    tree = rebalanceSplitTree(splitAt(tree, "p1", "right", "p2"));
    expect(tree.kind).toBe("split");
    if (tree.kind === "split") expect(tree.ratio).toBeCloseTo(0.5, 4);

    tree = rebalanceSplitTree(splitAt(tree, "p2", "right", "p3"));
    expect(tree.kind).toBe("split");
    if (tree.kind === "split") {
      expect(tree.ratio).toBeCloseTo(1 / 3, 4);
      expect(tree.second.kind).toBe("split");
      if (tree.second.kind === "split") {
        expect(tree.second.ratio).toBeCloseTo(0.5, 4);
      }
    }

    const collapsed = removePane(tree, "p3");
    expect(collapsed).not.toBeNull();
    if (collapsed) {
      const rebalanced = rebalanceSplitTree(collapsed);
      if (rebalanced.kind === "split") {
        expect(rebalanced.ratio).toBeCloseTo(0.5, 4);
      }
    }
  });

  it("balances nested cross-axis splits independently", () => {
    let tree: SplitNode = { kind: "pane", id: "p1" };
    tree = splitAt(tree, "p1", "right", "p2");
    tree = splitAt(tree, "p2", "down", "p3");
    const balanced = rebalanceSplitTree(tree);
    expect(balanced.kind).toBe("split");
    if (balanced.kind === "split") {
      expect(balanced.ratio).toBeCloseTo(0.5, 4);
      if (balanced.second.kind === "split") {
        expect(balanced.second.ratio).toBeCloseTo(0.5, 4);
      }
    }
  });
});

describe("sendToBot helpers", () => {
  it("formats context with optional source URL and consumes stashed draft once", () => {
    const text = formatSendToBotDraft({
      title: "PHI-42 · 修复超时",
      context: "请求 10s 后偶发超时",
      sourceUrl: "https://linear.app/team/issue/PHI-42",
    });
    expect(text).toContain("请帮忙处理：PHI-42 · 修复超时");
    expect(text).toContain("来源：https://linear.app/team/issue/PHI-42");
    expect(text).toContain("请求 10s 后偶发超时");

    stashPendingBotDraft("lead", text);
    expect(consumePendingBotDraft("lead")).toBe(text);
    expect(consumePendingBotDraft("lead")).toBeNull();
  });
});
