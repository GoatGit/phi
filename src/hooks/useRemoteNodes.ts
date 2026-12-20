import { useCallback, useEffect, useState } from "react";
import {
  netApi,
  type RemoteBotItem,
  type RemoteWorkspaceItem,
} from "@/lib/api/net";

export function shortMachineName(name: string): string {
  const clean = name.trim();
  return clean.replace(/\.local$/i, "") || clean;
}

export interface RemoteNodesSnapshot {
  bots: RemoteBotItem[];
  workspaces: RemoteWorkspaceItem[];
  refresh: () => void;
}

/**
 * 静默聚合所有已配对在线设备的 Bots 与工作区。
 * 离线或无权限设备自动跳过，不弹打扰提示。
 */
export function useRemoteNodes(pollMs = 30_000): RemoteNodesSnapshot {
  const [bots, setBots] = useState<RemoteBotItem[]>([]);
  const [workspaces, setWorkspaces] = useState<RemoteWorkspaceItem[]>([]);

  const load = useCallback(async () => {
    try {
      const nodes = await netApi.listNodes();
      if (!nodes || nodes.length === 0) {
        setBots([]);
        setWorkspaces([]);
        return;
      }
      const [botRes, wsRes] = await Promise.allSettled([
        netApi.allRemoteBots(),
        netApi.allRemoteWorkspaces(),
      ]);
      if (botRes.status === "fulfilled") {
        setBots(botRes.value.filter((g) => g.ok).flatMap((g) => g.bots));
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
    return () => clearInterval(timer);
  }, [load, pollMs]);

  return { bots, workspaces, refresh: () => void load() };
}
