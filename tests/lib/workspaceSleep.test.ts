import { beforeEach, describe, expect, it } from "vitest";
import {
  canAutoResumeWorkspace,
  isWorkspaceSleeping,
  listSleepingWorkspaces,
  setWorkspaceSleeping,
} from "@/lib/workspaceSleep";

describe("workspaceSleep (I-058)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("persists sleeping state and blocks auto-resume", () => {
    expect(canAutoResumeWorkspace("/repo/a")).toBe(true);
    setWorkspaceSleeping("/repo/a/", true);
    expect(isWorkspaceSleeping("/repo/a")).toBe(true);
    expect(canAutoResumeWorkspace("/repo/a")).toBe(false);
    expect(listSleepingWorkspaces()).toEqual(["/repo/a"]);

    setWorkspaceSleeping("/repo/a", false);
    expect(isWorkspaceSleeping("/repo/a")).toBe(false);
    expect(canAutoResumeWorkspace("/repo/a")).toBe(true);
  });
});
