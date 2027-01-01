import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { isTauri } from "@tauri-apps/api/core";
import { subscribeRouterUpdated } from "@/lib/routerEvents";
import { tasksApi, type TaskWorkspace } from "@/lib/api/tasks";
import { superAgentApi } from "@/lib/api/superAgent";
import { settingsApi } from "@/lib/api/settings";
import { readStoredWorkspaceRoot, storeWorkspaceRoot } from "@/lib/navigation";
import type { TerminalSession } from "@/lib/api/terminal";
import { terminalAlive } from "@/components/terminal/useTerminalWorkspace";

/** 侧栏工作区状态兜底轮询节拍（毫秒）：实时更新优先由 `router:updated` 事件驱动。 */
const WORKSPACE_BADGE_POLL_MS = 30_000;

export interface WorkspaceBadgeCounts {
  /** 正在运行或已派发的 Agent 数。 */
  running: number;
  /** 审阅队列中等待处理的条目数。 */
  review: number;
  /** 失败任务数。 */
  failed: number;
  /** 等待人工确认的任务数。 */
  needsYou: number;
  /** 属于该工作区（含 `.worktrees/`）的活跃终端数。 */
  terminals: number;
}

/** 侧栏工作区展开后展示的单条活跃子项（运行中任务、待审阅卡、活跃终端）。 */
export interface WorkspaceActivityItem {
  id: string;
  kind: "run" | "review" | "terminal";
  label: string;
  sublabel?: string;
  taskId?: string;
  appId?: string;
  sessionId?: string;
}

/** 路径归一（去尾斜杠、统一 `/`），空值安全，用于判断终端 cwd 是否归属某个工作区。 */
export function normalizeWorkspacePath(
  path: string | null | undefined,
): string {
  if (!path) return "";
  const unified = path.replace(/\\/g, "/");
  return unified.length > 1 ? unified.replace(/\/+$/, "") : unified;
}

/** 跨平台提取路径末段目录名（兼容 `/` 与 Windows `\`）。 */
export function workspaceBasename(path: string | null | undefined): string {
  const norm = normalizeWorkspacePath(path);
  return norm.split("/").filter(Boolean).pop() ?? norm;
}

/** 判断一个 cwd 是否落在某个工作区目录下（含目录自身及 `.worktrees/` 子树）。 */
export function cwdBelongsToWorkspace(
  cwd: string | null | undefined,
  root: string | null | undefined,
): boolean {
  const normCwd = normalizeWorkspacePath(cwd);
  const normRoot = normalizeWorkspacePath(root);
  if (!normCwd || !normRoot) return false;
  return normCwd === normRoot || normCwd.startsWith(`${normRoot}/`);
}

/** 从已登记工作区中找出最具体（最长前缀）匹配给定 cwd 的工作区根路径。 */
export function matchWorkspaceRootForCwd(
  cwd: string,
  workspaces: readonly TaskWorkspace[],
): string | null {
  let best: string | null = null;
  let bestLen = -1;
  for (const ws of workspaces) {
    if (cwdBelongsToWorkspace(cwd, ws.root)) {
      const len = normalizeWorkspacePath(ws.root).length;
      if (len > bestLen) {
        best = ws.root;
        bestLen = len;
      }
    }
  }
  return best;
}

/**
 * 侧栏与工作区工作台共用的工作区状态管理。
 *
 * - 数据源：后端 SQLite `task_workspaces`（任意本地目录均可登记，不强求已有 `backlog/`）。
 * - 实时徽标：聚合 `superAgentApi.status()`、`superAgentApi.reviewQueue()` 与活跃终端会话。
 */
export function useWorkspaces(terminalSessions: readonly TerminalSession[]) {
  const [workspaces, setWorkspaces] = useState<TaskWorkspace[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeRoot, setActiveRootState] = useState<string | null>(() =>
    readStoredWorkspaceRoot(),
  );

  const setActiveRoot = useCallback((root: string | null) => {
    setActiveRootState(root);
    storeWorkspaceRoot(root);
  }, []);

  const refresh = useCallback(async () => {
    if (!isTauri()) {
      setLoading(false);
      return [] as TaskWorkspace[];
    }
    try {
      const list = await tasksApi.workspaces();
      setWorkspaces(list);
      return list;
    } catch {
      return [] as TaskWorkspace[];
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const statusQuery = useQuery({
    queryKey: ["sidebar-workspace-router-status"],
    queryFn: () => superAgentApi.status(),
    enabled: isTauri() && workspaces.length > 0,
    refetchInterval: WORKSPACE_BADGE_POLL_MS,
    retry: false,
  });

  const reviewQuery = useQuery({
    queryKey: ["sidebar-workspace-review-queue"],
    queryFn: () => superAgentApi.reviewQueue(),
    enabled: isTauri() && workspaces.length > 0,
    refetchInterval: WORKSPACE_BADGE_POLL_MS,
    retry: false,
  });

  useEffect(() => {
    if (!isTauri() || workspaces.length === 0) return;
    return subscribeRouterUpdated(() => {
      void statusQuery.refetch();
      void reviewQuery.refetch();
    });
  }, [workspaces.length, statusQuery.refetch, reviewQuery.refetch]);

  const { badgesByRoot, activitiesByRoot } = useMemo(() => {
    const map: Record<string, WorkspaceBadgeCounts> = {};
    const act: Record<string, WorkspaceActivityItem[]> = {};
    for (const ws of workspaces) {
      map[ws.root] = {
        running: 0,
        review: 0,
        failed: 0,
        needsYou: 0,
        terminals: 0,
      };
      act[ws.root] = [];
    }
    for (const run of statusQuery.data?.runs ?? []) {
      const bucket = map[run.root];
      if (run.state === "failed" && bucket) {
        bucket.failed += 1;
      } else if (run.state === "needs-you" && bucket) {
        bucket.needsYou += 1;
      } else if (run.state === "working" || run.state === "dispatched") {
        if (bucket) bucket.running += 1;
        act[run.root]?.push({
          id: `run:${run.taskId}`,
          kind: "run",
          label: run.taskId,
          sublabel: run.agentName ?? run.workerApp ?? undefined,
          taskId: run.taskId,
          appId: run.workerApp ?? undefined,
          sessionId: run.sessionId ?? undefined,
        });
      }
    }
    for (const item of reviewQuery.data ?? []) {
      const bucket = map[item.root];
      if (bucket) bucket.review += 1;
      act[item.root]?.push({
        id: `review:${item.taskId}`,
        kind: "review",
        label: item.title || item.taskId,
        sublabel:
          item.files > 0 ? `+${item.added} −${item.deleted}` : undefined,
        taskId: item.taskId,
      });
    }
    for (const session of terminalSessions) {
      if (!terminalAlive(session)) continue;
      const matched = matchWorkspaceRootForCwd(session.launchCwd, workspaces);
      if (matched && map[matched]) {
        map[matched].terminals += 1;
        act[matched]?.push({
          id: `terminal:${session.id}`,
          kind: "terminal",
          label: session.title || session.appId,
          sublabel: session.appId,
          appId: session.appId,
          sessionId: session.id,
        });
      }
    }
    return { badgesByRoot: map, activitiesByRoot: act };
  }, [workspaces, statusQuery.data, reviewQuery.data, terminalSessions]);

  const addWorkspaceByPath = useCallback(
    async (directory: string) => {
      const trimmed = directory.trim();
      if (!trimmed) return null;
      const info = await tasksApi.registerWorkspace(trimmed);
      await refresh();
      setActiveRoot(info.root);
      return info;
    },
    [refresh, setActiveRoot],
  );

  const pickingRef = useRef(false);
  const addWorkspaceByPicker = useCallback(async () => {
    if (pickingRef.current) return null;
    pickingRef.current = true;
    let directory: string | null = null;
    try {
      directory = await settingsApi.pickDirectory().catch(() => null);
    } finally {
      pickingRef.current = false;
    }
    if (!directory) return null;
    return await addWorkspaceByPath(directory);
  }, [addWorkspaceByPath]);

  const removeWorkspace = useCallback(
    async (root: string) => {
      await tasksApi.removeWorkspace(root);
      const list = await refresh();
      if (activeRoot === root) {
        setActiveRoot(list[0]?.root ?? null);
      }
    },
    [activeRoot, refresh, setActiveRoot],
  );

  const initWorkspaceBacklog = useCallback(
    async (root: string, projectName?: string) => {
      const info = await tasksApi.initWorkspace(root, projectName);
      await refresh();
      return info;
    },
    [refresh],
  );

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.root === activeRoot) ?? null,
    [workspaces, activeRoot],
  );

  return {
    workspaces,
    loading,
    activeRoot,
    activeWorkspace,
    badgesByRoot,
    activitiesByRoot,
    setActiveRoot,
    refresh,
    addWorkspaceByPath,
    addWorkspaceByPicker,
    removeWorkspace,
    initWorkspaceBacklog,
  };
}
