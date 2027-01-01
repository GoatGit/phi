import {
  workspaceTabFromView,
  workspaceView,
  type WorkspaceTab,
} from "./navigation";
import type { TaskWorkspace } from "./api/tasks";

const key = "phi.recent-workspaces.v1";
type Visit = { root: string; tab: WorkspaceTab };

export function recentWorkspaces(registered: TaskWorkspace[]): Visit[] {
  try {
    const saved: Visit[] = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (!Array.isArray(saved)) return [];
    return saved
      .filter(
        (v, index) =>
          typeof v?.root === "string" &&
          typeof v.tab === "string" &&
          workspaceTabFromView(workspaceView(v.tab)) === v.tab &&
          registered.some((w) => w.root === v.root && w.valid && !w.missing) &&
          saved.findIndex((entry) => entry?.root === v.root) === index,
      )
      .slice(0, 3);
  } catch {
    return [];
  }
}

export function recordVisit(
  registered: TaskWorkspace[],
  root: string | null,
  tab: WorkspaceTab | null,
) {
  if (
    !root ||
    !tab ||
    !registered.some((w) => w.root === root && w.valid && !w.missing)
  )
    return;
  const previous = recentWorkspaces(registered);
  const visits = [
    { root, tab },
    ...previous.filter((v) => v.root !== root),
  ].slice(0, 3);
  try {
    localStorage.setItem(key, JSON.stringify(visits));
  } catch {
    // Storage may be disabled. Navigation remains available.
  }
}
