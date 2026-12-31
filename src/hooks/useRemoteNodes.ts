import { useCallback, useEffect, useRef, useState } from "react";
import {
  netApi,
  type RemoteBotItem,
  type RemoteGroupItem,
  type RemoteWorkspaceItem,
} from "@/lib/api/net";

export function shortMachineName(name: string): string {
  const clean = name.trim();
  return clean.replace(/\.local$/i, "") || clean;
}

export interface RemoteNodesSnapshot {
  bots: RemoteBotItem[];
  groups: RemoteGroupItem[];
  workspaces: RemoteWorkspaceItem[];
  unavailableWorkspaces: RemoteWorkspaceItem[];
  onlineNodeIds: string[];
  hasPairedNodes: boolean;
  loading: boolean;
  refresh: () => void;
}

/**
 * 静默聚合所有已配对在线设备的 Bots、群组与工作区。
 * - 使用递增序号守卫防止慢轮询覆盖最新 focus / online 刷新结果
 * - 窗口聚焦、网络恢复时立即刷新；失败且存在已配对设备时按指数退避重试
 */
export function useRemoteNodes(pollMs = 25_000): RemoteNodesSnapshot {
  const [bots, setBots] = useState<RemoteBotItem[]>([]);
  const [groups, setGroups] = useState<RemoteGroupItem[]>([]);
  const [workspaces, setWorkspaces] = useState<RemoteWorkspaceItem[]>([]);
  const lastProjects = useRef<RemoteWorkspaceItem[]>([]);
  const [unavailableWorkspaces, setUnavailableWorkspaces] = useState<
    RemoteWorkspaceItem[]
  >([]);
  const [onlineNodeIds, setOnlineNodeIds] = useState<string[]>([]);
  const [hasPairedNodes, setHasPairedNodes] = useState(false);
  const [loading, setLoading] = useState(false);
  const seqRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const backoffRef = useRef(10_000);
  const lastLoadAtRef = useRef(0);
  const inFlightRef = useRef(false);

  const load = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    lastLoadAtRef.current = Date.now();
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const nodes = await netApi.listNodes();
      if (seq !== seqRef.current) return;
      if (!nodes || nodes.length === 0) {
        lastProjects.current = [];
        setUnavailableWorkspaces([]);
        setHasPairedNodes(false);
        setOnlineNodeIds([]);
        setBots([]);
        setGroups([]);
        setWorkspaces([]);
        backoffRef.current = 10_000;
        return;
      }
      setHasPairedNodes(true);
      const allowed = new Set(
        nodes.filter((n) => n.permissions?.tasks).map((n) => n.nodeId),
      );
      const permitted = (w: RemoteWorkspaceItem) => allowed.has(w.nodeId);
      lastProjects.current = lastProjects.current.filter(permitted);
      setWorkspaces((prev) => prev.filter(permitted));
      setUnavailableWorkspaces((prev) => prev.filter(permitted));
      const [botRes, grpRes, wsRes] = await Promise.allSettled([
        netApi.allRemoteBots(),
        netApi.allRemoteGroups(),
        netApi.allRemoteWorkspaces(),
      ]);
      if (seq !== seqRef.current) return;

      const online = new Set<string>();
      if (botRes.status === "fulfilled") {
        const okLists = botRes.value.filter((g) => g.ok);
        okLists.forEach((g) => online.add(g.nodeId));
        setBots(okLists.flatMap((g) => g.bots));
      }
      if (grpRes.status === "fulfilled") {
        const okLists = grpRes.value.filter((g) => g.ok);
        okLists.forEach((g) => online.add(g.nodeId));
        setGroups(okLists.flatMap((g) => g.groups));
      }
      const successful =
        wsRes.status === "fulfilled"
          ? wsRes.value.filter((g) => g.ok && allowed.has(g.nodeId))
          : [];
      const refreshed = new Set(successful.map((g) => g.nodeId));
      refreshed.forEach((id) => online.add(id));
      const reachable = successful.flatMap((g) =>
        g.workspaces.filter((w) => w.nodeId === g.nodeId),
      );
      const unavailable = lastProjects.current.filter(
        (w) => !refreshed.has(w.nodeId),
      );
      lastProjects.current = [...reachable, ...unavailable];
      setWorkspaces(reachable);
      setUnavailableWorkspaces(unavailable);

      setOnlineNodeIds(Array.from(online));
      if (
        online.size === 0 &&
        (typeof document === "undefined" ||
          document.visibilityState === "visible")
      ) {
        // 已配对但暂时无在线响应（对方可能正在重启或网络切换），仅在窗口可见时退避重试
        if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
        const delay = backoffRef.current;
        backoffRef.current = Math.min(delay * 2, pollMs);
        retryTimerRef.current = setTimeout(() => {
          if (
            typeof document === "undefined" ||
            document.visibilityState === "visible"
          ) {
            void load();
          }
        }, delay);
      } else {
        backoffRef.current = 10_000;
      }
    } catch {
      if (seq === seqRef.current) {
        lastProjects.current = [];
        setUnavailableWorkspaces([]);
        setWorkspaces([]);
        setOnlineNodeIds([]);
      }
    } finally {
      if (seq === seqRef.current) {
        inFlightRef.current = false;
        setLoading(false);
      }
    }
  }, [pollMs]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      )
        return;
      void load();
    }, pollMs);
    const onWake = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      )
        return;
      if (Date.now() - lastLoadAtRef.current < 5_000) return;
      backoffRef.current = 10_000;
      void load();
    };
    window.addEventListener("focus", onWake);
    window.addEventListener("online", onWake);
    document.addEventListener("visibilitychange", onWake);
    return () => {
      seqRef.current += 1;
      inFlightRef.current = false;
      clearInterval(timer);
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      window.removeEventListener("focus", onWake);
      window.removeEventListener("online", onWake);
      document.removeEventListener("visibilitychange", onWake);
    };
  }, [load, pollMs]);

  const refresh = useCallback(() => {
    backoffRef.current = 10_000;
    void load();
  }, [load]);

  return {
    bots,
    groups,
    workspaces,
    unavailableWorkspaces,
    onlineNodeIds,
    hasPairedNodes,
    loading,
    refresh,
  };
}
