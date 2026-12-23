import { beforeEach, describe, expect, it } from "vitest";
import {
  getWorkspaceModelOverride,
  listWorkspaceModelOverrides,
  setWorkspaceModelOverride,
} from "@/lib/workspaceModelOverride";

describe("workspaceModelOverride (I-030)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("stores and clears per-workspace model override without affecting others", () => {
    expect(getWorkspaceModelOverride("/repo/private")).toBeNull();
    setWorkspaceModelOverride("/repo/private/", "ollama/qwen2.5-coder:32b");
    expect(getWorkspaceModelOverride("/repo/private")).toBe(
      "ollama/qwen2.5-coder:32b",
    );
    expect(getWorkspaceModelOverride("/repo/public")).toBeNull();
    expect(listWorkspaceModelOverrides()).toEqual({
      "/repo/private": "ollama/qwen2.5-coder:32b",
    });

    setWorkspaceModelOverride("/repo/private", "");
    expect(getWorkspaceModelOverride("/repo/private")).toBeNull();
  });
});
