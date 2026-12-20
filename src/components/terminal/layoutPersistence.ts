import type { AppId } from "@/lib/api";
import type { TerminalSession } from "@/lib/api/terminal";
import type { SplitNode } from "./splitTree";

export const TERMINAL_LAYOUT_KEY = "phi.terminal.layout.v1";

export type SavedSplitNode =
  | { kind: "pane"; appId: AppId; cwd: string; args: string }
  | {
      kind: "split";
      axis: "x" | "y";
      ratio: number;
      first: SavedSplitNode;
      second: SavedSplitNode;
    };

export interface SavedTerminalTab {
  appId: AppId;
  tree: SavedSplitNode;
}

export function serializeSplitTree(
  tree: SplitNode,
  sessions: TerminalSession[],
): SavedSplitNode | null {
  if (tree.kind === "pane") {
    const s = sessions.find((item) => item.id === tree.id);
    if (!s) return null;
    return {
      kind: "pane",
      appId: s.appId,
      cwd: s.launchCwd,
      args: s.launchArgs,
    };
  }
  const first = serializeSplitTree(tree.first, sessions);
  const second = serializeSplitTree(tree.second, sessions);
  if (!first && !second) return null;
  if (!first) return second;
  if (!second) return first;
  return {
    kind: "split",
    axis: tree.axis,
    ratio: tree.ratio,
    first,
    second,
  };
}

export function saveTerminalLayout(
  trees: Record<string, SplitNode>,
  sessions: TerminalSession[],
): void {
  try {
    const tabs: SavedTerminalTab[] = [];
    for (const [key, tree] of Object.entries(trees)) {
      const appId = key.split(":")[0] as AppId;
      const saved = serializeSplitTree(tree, sessions);
      if (saved) tabs.push({ appId, tree: saved });
    }
    if (tabs.length === 0) {
      localStorage.removeItem(TERMINAL_LAYOUT_KEY);
      return;
    }
    localStorage.setItem(TERMINAL_LAYOUT_KEY, JSON.stringify({ tabs }));
  } catch {
    // 忽略配额或隐私模式写入失败
  }
}

export function loadTerminalLayout(): SavedTerminalTab[] {
  try {
    const raw = localStorage.getItem(TERMINAL_LAYOUT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { tabs?: SavedTerminalTab[] };
    return Array.isArray(parsed?.tabs) ? parsed.tabs : [];
  } catch {
    return [];
  }
}
