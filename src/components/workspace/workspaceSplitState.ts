import type { TerminalSession } from "@/lib/api/terminal";
import {
  paneIds,
  removePane,
  setRatioAtPath,
  splitAt,
  type DividerPath,
  type SplitDirection,
  type SplitNode,
} from "@/components/terminal/splitTree";

/** 单窗格最小占比，拖拽与异常比例输入均钳位到 [MIN_SPLIT_RATIO, MAX_SPLIT_RATIO]。 */
export const MIN_SPLIT_RATIO = 0.15;
export const MAX_SPLIT_RATIO = 0.85;

export interface WorkspaceSplitState {
  /** key = 标签页根会话 id；不存在键表示该标签页为单窗格。 */
  trees: Record<string, SplitNode>;
  /** 每个分屏根标签页当前聚焦的子窗格会话 id。 */
  activePaneByRoot: Record<string, string>;
}

/** 在指定根标签页的 `targetPaneId` 旁分出新窗格（可来自同一工作区下不同 CLI）。 */
export function splitWorkspacePane(
  state: WorkspaceSplitState,
  rootId: string,
  targetPaneId: string,
  direction: SplitDirection,
  newPaneId: string,
): WorkspaceSplitState {
  const existing: SplitNode = state.trees[rootId] ?? {
    kind: "pane",
    id: rootId,
  };
  const nextTree = splitAt(existing, targetPaneId, direction, newPaneId);
  return {
    trees: { ...state.trees, [rootId]: nextTree },
    activePaneByRoot: { ...state.activePaneByRoot, [rootId]: newPaneId },
  };
}

/** 将数组或字符串分隔条路径统一归一化为 splitTree 期望的 DividerPath。 */
function normalizeDividerPath(path: DividerPath | readonly number[]): DividerPath {
  if (typeof path === "string") return path;
  return path.map((segment) => (segment === 0 ? "0" : "1")).join("");
}

/** 调整指定分隔条比例，自动钳位防止出现零宽/负宽窗格。 */
export function resizeWorkspaceDivider(
  state: WorkspaceSplitState,
  rootId: string,
  path: DividerPath | readonly number[],
  ratio: number,
): WorkspaceSplitState {
  const tree = state.trees[rootId];
  if (!tree) return state;
  const clamped = Number.isFinite(ratio)
    ? Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio))
    : 0.5;
  return {
    ...state,
    trees: {
      ...state.trees,
      [rootId]: setRatioAtPath(tree, normalizeDividerPath(path), clamped),
    },
  };
}

/**
 * 关闭分屏树中的一个窗格：
 * - 若只剩 1 个窗格：折叠回单窗格并移除分屏树键；
 * - 若关闭的是原树根 `rootId` 且剩余 >= 2 个窗格：把剩余窗格的首个节点提升为新根键。
 */
export function closeWorkspacePane(
  state: WorkspaceSplitState,
  rootId: string,
  paneId: string,
): WorkspaceSplitState {
  const tree = state.trees[rootId];
  if (!tree) return state;
  const remaining = removePane(tree, paneId);
  const nextTrees = { ...state.trees };
  const nextActive = { ...state.activePaneByRoot };
  delete nextTrees[rootId];
  delete nextActive[rootId];

  if (!remaining || remaining.kind === "pane") {
    return { trees: nextTrees, activePaneByRoot: nextActive };
  }

  const ids = paneIds(remaining);
  const nextRoot = ids.includes(rootId) ? rootId : ids[0];
  const prevActive = state.activePaneByRoot[rootId];
  const focus =
    prevActive && prevActive !== paneId && ids.includes(prevActive)
      ? prevActive
      : ids[0];
  nextTrees[nextRoot] = remaining;
  nextActive[nextRoot] = focus;
  return { trees: nextTrees, activePaneByRoot: nextActive };
}

/** 过滤工作区终端标签栏应展示的根会话（作为其他树子窗格的会话不再重复占标签）。 */
export function workspaceRootSessions(
  sessions: readonly TerminalSession[],
  trees: Record<string, SplitNode>,
): TerminalSession[] {
  const childIds = new Set<string>();
  for (const [rootId, tree] of Object.entries(trees)) {
    for (const id of paneIds(tree)) {
      if (id !== rootId) childIds.add(id);
    }
  }
  return sessions.filter((session) => !childIds.has(session.id));
}
