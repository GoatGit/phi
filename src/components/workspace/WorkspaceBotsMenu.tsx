import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Bot, MessageSquare, Swords, Users, Workflow } from "lucide-react";
import { AgentAvatar } from "@/components/tasks/AgentAvatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  botsApi,
  type BotGroup,
  type BotThread,
  type ThreadTargetKind,
} from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import { cn } from "@/lib/utils";

interface WorkspaceBotsMenuProps {
  workspaceRoot: string;
  bots: RouterAgent[];
  groups: BotGroup[];
  onOpenMountedThread: (
    targetKind: ThreadTargetKind,
    targetId: string,
    threadId: string,
  ) => void;
  onSummonForWorkspace: (
    targetKind: ThreadTargetKind,
    targetId: string,
    workspaceRoot: string,
  ) => void;
}

/**
 * 工作区顶栏「关联 Bots & 群组」双向协同入口：
 * - 查看当前已挂载到本工作区的所有全局 Bot / 群组对话并一键直达；
 * - 从工作区反向召唤任意全局 Bot 或群组，自动新建并挂载本工作区上下文。
 */
export function WorkspaceBotsMenu({
  workspaceRoot,
  bots,
  groups,
  onOpenMountedThread,
  onSummonForWorkspace,
}: WorkspaceBotsMenuProps) {
  const { t } = useTranslation();
  const [mountedThreads, setMountedThreads] = useState<BotThread[]>([]);
  const requestSeqRef = useRef(0);

  const refreshThreads = useCallback(() => {
    const seq = ++requestSeqRef.current;
    void botsApi
      .listThreadsForWorkspace(workspaceRoot)
      .then((list) => {
        if (requestSeqRef.current === seq) {
          setMountedThreads(list);
        }
      })
      .catch((error) => {
        console.warn("[WorkspaceBotsMenu] listThreadsForWorkspace failed:", error);
        if (requestSeqRef.current === seq) {
          setMountedThreads([]);
        }
      });
  }, [workspaceRoot]);

  useEffect(() => {
    setMountedThreads([]);
    refreshThreads();
    return () => {
      requestSeqRef.current += 1;
    };
  }, [refreshThreads]);

  const resolveThreadLabel = (th: BotThread) => {
    if (th.targetKind === "group") {
      const grp = groups.find((g) => g.id === th.targetId);
      return grp?.name ?? th.targetId;
    }
    const bot = bots.find((b) => b.id === th.targetId);
    return bot?.name ?? th.targetId;
  };

  return (
    <DropdownMenu onOpenChange={(open) => open && refreshThreads()}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t("workspace.botsMenu.ariaLabel")}
          className={cn(
            "flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-caption transition-colors",
            mountedThreads.length > 0
              ? "border-action/40 bg-subtle text-fg-1"
              : "border-border bg-surface text-fg-2 hover:text-fg-1",
          )}
        >
          <Bot className="h-3.5 w-3.5 text-fg-2" />
          <span>{t("workspace.botsMenu.button")}</span>
          {mountedThreads.length > 0 && (
            <span className="rounded-full bg-action/15 px-1.5 py-px text-[10px] font-semibold tabular-nums text-action">
              {mountedThreads.length}
            </span>
          )}
        </button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="end" className="w-64">
        {mountedThreads.length > 0 && (
          <>
            <DropdownMenuLabel className="text-[11px] font-medium text-fg-3">
              {t("workspace.botsMenu.mountedSection")}
            </DropdownMenuLabel>
            {mountedThreads.map((th) => (
              <DropdownMenuItem
                key={th.id}
                onSelect={() =>
                  onOpenMountedThread(th.targetKind, th.targetId, th.id)
                }
              >
                <MessageSquare className="h-3.5 w-3.5 shrink-0 text-action" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-caption font-medium text-fg-1">
                    {th.title || t("bots.untitledThread")}
                  </div>
                  <div className="truncate text-[10px] text-fg-3">
                    {resolveThreadLabel(th)}
                  </div>
                </div>
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
          </>
        )}

        <DropdownMenuLabel className="text-[11px] font-medium text-fg-3">
          {t("workspace.botsMenu.summonSection")}
        </DropdownMenuLabel>

        {groups.length === 0 && bots.length === 0 ? (
          <div className="px-2 py-2 text-caption text-fg-3">
            {t("bots.groupEditor.noBotsYet")}
          </div>
        ) : (
          <>
            {groups.map((grp) => {
              const Icon =
                grp.mode === "arena"
                  ? Swords
                  : grp.mode === "relay"
                    ? Workflow
                    : Users;
              return (
                <DropdownMenuItem
                  key={`grp:${grp.id}`}
                  onSelect={() =>
                    onSummonForWorkspace("group", grp.id, workspaceRoot)
                  }
                >
                  <Icon className="h-3.5 w-3.5 shrink-0 text-fg-2" />
                  <span className="min-w-0 flex-1 truncate">{grp.name}</span>
                  <span className="shrink-0 rounded bg-subtle px-1 py-px text-[10px] text-fg-3">
                    {grp.mode === "arena"
                      ? "Arena"
                      : grp.mode === "relay"
                        ? "Relay"
                        : "@"}
                  </span>
                </DropdownMenuItem>
              );
            })}
            {bots.map((bot) => (
              <DropdownMenuItem
                key={`bot:${bot.id}`}
                onSelect={() =>
                  onSummonForWorkspace("bot", bot.id, workspaceRoot)
                }
              >
                <AgentAvatar
                  agentId={bot.id}
                  avatar={bot.avatar}
                  size={16}
                  className="shrink-0 rounded-full"
                />
                <span className="min-w-0 flex-1 truncate">{bot.name}</span>
              </DropdownMenuItem>
            ))}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
