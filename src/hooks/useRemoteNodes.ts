import { useCallback, useEffect, useState } from "react";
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
  refresh: () => void;
}

/**
 * 静默聚合所有已配对在线设备的 Bots、群组与工作区。
 * 窗口聚焦、网络恢复（断线重连）时立即刷新；离线或无权限设备自动跳过，不弹打扰提示。
 */
export function useRemoteNodes(pollMs = 25_000): RemoteNodesSnapshot {
  const [bots, setBots] = useState<RemoteBotItem[]>([]);
  const [groups, setGroups] = useState<RemoteGroupItem[]>([]);
  const [workspaces, setWorkspaces] = useState<RemoteWorkspaceItem[]>([]);

  const load = useCallback(async () => {
    try {
      const nodes = await netApi.listNodes();
      if (!nodes || nodes.length === 0) {
        setBots([]);
        setGroups([]);
        setWorkspaces([]);
        return;
      }
      const [botRes, grpRes, wsRes] = await Promise.allSettled([
        netApi.allRemoteBots(),
        netApi.allRemoteGroups(),
        netApi.allRemoteWorkspaces(),
      ]);
      if (botRes.status === "fulfilled") {
        setBots(botRes.value.filter((g) => g.ok).flatMap((g) => g.bots));
      }
      if (grpRes.status === "fulfilled") {
        setGroups(grpRes.value.filter((g) => g.ok).flatMap((g) => g.groups));
      }
      if (wsRes.status === "fulfilled") {
        setWorkspaces(
          wsRes.value.filter((g) => g.ok).flatMap((g) => g.workspaces),
        );
      }
    } catch {
      // ignore in non-Tauri test environments
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), pollMs);
    const onWake = () => void load();
    window.addEventListener("focus", onWake);
    window.addEventListener("online", onWake);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onWake);
      window.removeEventListener("online", onWake);
    };
  }, [load, pollMs]);

  return { bots, groups, workspaces, refresh: () => void load() };
}
