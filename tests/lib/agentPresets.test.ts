import { beforeEach, describe, expect, it } from "vitest";
import {
  clearLatestNotificationTarget,
  DEFAULT_AGENT_PRESETS,
  getLatestNotificationTarget,
  loadAgentPresets,
  pickCrossReviewEngine,
  recordLatestNotificationTarget,
  sanitizeBotTemplate,
  suggestMcpToolsForDraft,
  TIER_ROUTING_PRESETS,
  upsertAgentPreset,
} from "@/lib/agentPresets";
import { pickSmartSplitDirection } from "@/components/terminal/splitTree";

describe("agentPresets (I-043)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("loads default presets and persists upserts cleanly", () => {
    const initial = loadAgentPresets();
    expect(initial.map((p) => p.id)).toEqual(
      DEFAULT_AGENT_PRESETS.map((p) => p.id),
    );

    const updated = upsertAgentPreset(initial, {
      id: "fast",
      name: "极速草拟",
      engine: "gemini",
      reasoningEffort: "low",
    });
    expect(updated.some((p) => p.id === "fast" && p.name === "极速草拟")).toBe(
      true,
    );
    expect(loadAgentPresets().some((p) => p.id === "fast")).toBe(true);

    const replaced = upsertAgentPreset(updated, {
      id: "fast",
      name: "极速总结",
      engine: "gemini",
      reasoningEffort: "low",
    });
    expect(replaced.filter((p) => p.id === "fast")).toHaveLength(1);
    expect(replaced.find((p) => p.id === "fast")?.name).toBe("极速总结");
  });
});

describe("latestNotificationTarget (I-053)", () => {
  beforeEach(() => {
    clearLatestNotificationTarget();
  });

  it("tracks and clears the latest notification target", () => {
    expect(getLatestNotificationTarget()).toBeNull();
    recordLatestNotificationTarget(
      { kind: "bot", id: "lead", threadId: "thr-1" },
      1234,
    );
    expect(getLatestNotificationTarget()).toEqual({
      kind: "bot",
      id: "lead",
      threadId: "thr-1",
      atMs: 1234,
    });
    clearLatestNotificationTarget();
    expect(getLatestNotificationTarget()).toBeNull();
  });
});

describe("suggestMcpToolsForDraft (I-018)", () => {
  it("matches enabled MCP server names by draft intent keywords", () => {
    const enabled = ["connector-github", "connector-notion", "local-fs"];
    expect(suggestMcpToolsForDraft("帮我查一下这个 PR 的评论", enabled)).toEqual([
      "connector-github",
    ]);
    expect(suggestMcpToolsForDraft("整理 Notion 知识库", enabled)).toEqual([
      "connector-notion",
    ]);
    expect(suggestMcpToolsForDraft("你好", enabled)).toEqual([]);
  });
});

describe("pickSmartSplitDirection (I-010)", () => {
  it("splits right when wide and down when tall", () => {
    expect(pickSmartSplitDirection(800, 400)).toBe("right");
    expect(pickSmartSplitDirection(400, 800)).toBe("down");
    expect(pickSmartSplitDirection(500, 0)).toBe("right");
  });
});

describe("sanitizeBotTemplate (I-045)", () => {
  it("strips credentials, MCP, skills, and workspace fields", () => {
    const clean = sanitizeBotTemplate({
      name: "  审查员  ",
      prompt: "检查安全漏洞",
      description: "代码审计助手",
      appId: "codex",
      reasoningEffort: "high",
      apiKey: "secret",
      allowedSkillIds: ["shell"],
      defaultWorkspace: "/Users/alice/private",
      mcpServers: ["github"],
    });
    expect(clean).toEqual({
      name: "审查员",
      description: "代码审计助手",
      prompt: "检查安全漏洞",
      appId: "codex",
      reasoningEffort: "high",
    });
    expect(sanitizeBotTemplate({ name: "", prompt: "x" })).toBeNull();
  });
});

describe("tier routing & cross-review (I-040)", () => {
  it("defines 4 complexity tiers and picks a different engine for review", () => {
    expect(TIER_ROUTING_PRESETS.map((t) => t.tier)).toEqual([
      "light",
      "daily",
      "advanced",
      "frontier",
    ]);
    expect(pickCrossReviewEngine("claude", ["claude", "codex", "gemini"])).toBe(
      "codex",
    );
    expect(pickCrossReviewEngine("codex", ["codex"])).toBeNull();
  });
});
