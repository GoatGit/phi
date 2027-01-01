import { expect, it } from "vitest";
import { recentWorkspaces, recordVisit } from "@/lib/recentWorkspaces";
import type { TaskWorkspace } from "@/lib/api/tasks";

it("每个项目恢复上次页签，移除失效项目并限制为最近三个", () => {
  const list = ["a", "b", "c", "d"].map((root) => ({
    root,
    valid: true,
  })) as TaskWorkspace[];
  for (const ws of list) recordVisit(list, ws.root, "board");
  expect(recentWorkspaces(list).map((v) => v.root)).toEqual(["d", "c", "b"]);
  recordVisit(list, "c", "terminal");
  recordVisit(list, "unregistered", "files");
  expect(recentWorkspaces(list.slice(0, 3))).toEqual([
    { root: "c", tab: "terminal" },
    { root: "b", tab: "board" },
  ]);
  localStorage.removeItem("phi.recent-workspaces.v1");
});
