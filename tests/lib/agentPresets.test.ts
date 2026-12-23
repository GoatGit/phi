import { beforeEach, describe, expect, it } from "vitest";
import {
  clearLatestNotificationTarget,
  DEFAULT_AGENT_PRESETS,
  getLatestNotificationTarget,
  loadAgentPresets,
  recordLatestNotificationTarget,
  upsertAgentPreset,
} from "@/lib/agentPresets";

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
