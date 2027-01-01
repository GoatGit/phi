import { useCallback, useEffect, useState } from "react";
import { botsApi, type BotGroup } from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";

export interface UseBotsResult {
  bots: RouterAgent[];
  groups: BotGroup[];
  loading: boolean;
  refresh: () => Promise<void>;
  saveBot: (bot: RouterAgent) => Promise<RouterAgent>;
  deleteBot: (id: string) => Promise<void>;
  saveGroup: (group: BotGroup) => Promise<BotGroup>;
  deleteGroup: (id: string) => Promise<void>;
}

/**
 * 全局 Bots 与群组状态管理。
 *
 * Bots 与 `router_settings.agents` 共享同一份事实来源，保存后自动刷新列表，
 * 让侧栏、对话工作台与看板智能体始终保持一致。
 */
export function useBots(): UseBotsResult {
  const [bots, setBots] = useState<RouterAgent[]>([]);
  const [groups, setGroups] = useState<BotGroup[]>([]);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const [nextBots, nextGroups] = await Promise.all([
        botsApi.listBots(),
        botsApi.listGroups(),
      ]);
      setBots(nextBots);
      setGroups(nextGroups);
    } catch {
      // 非 Tauri 测试环境或初始化阶段静默降级为空，避免阻塞主窗口挂载
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onUpdated = () => void refresh();
    window.addEventListener("phi:bots-updated", onUpdated);
    return () => window.removeEventListener("phi:bots-updated", onUpdated);
  }, [refresh]);

  const saveBot = useCallback(
    async (bot: RouterAgent) => {
      const saved = await botsApi.saveBot(bot);
      await refresh();
      return saved;
    },
    [refresh],
  );

  const deleteBot = useCallback(
    async (id: string) => {
      await botsApi.deleteBot(id);
      await refresh();
    },
    [refresh],
  );

  const saveGroup = useCallback(
    async (group: BotGroup) => {
      const saved = await botsApi.saveGroup(group);
      await refresh();
      return saved;
    },
    [refresh],
  );

  const deleteGroup = useCallback(
    async (id: string) => {
      await botsApi.deleteGroup(id);
      await refresh();
    },
    [refresh],
  );

  return {
    bots,
    groups,
    loading,
    refresh,
    saveBot,
    deleteBot,
    saveGroup,
    deleteGroup,
  };
}
