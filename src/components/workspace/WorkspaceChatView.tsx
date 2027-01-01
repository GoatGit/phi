import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Bot,
  Check,
  ChevronDown,
  Plus,
  Users,
} from "@/components/icons/phiIconSet";
import { BotChatPage } from "@/components/bots/BotChatPage";
import { AgentAvatar } from "@/components/tasks/AgentAvatar";
import { Button } from "@/components/ui/button";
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
  isLeadBot,
  type BotGroup,
  type ThreadTargetKind,
} from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import type { TaskWorkspace } from "@/lib/api/tasks";

interface WorkspaceChatViewProps {
  workspace: TaskWorkspace;
  workspaces: TaskWorkspace[];
  bots: RouterAgent[];
  groups: BotGroup[];
  onEditBot: (bot: RouterAgent) => void;
  onEditGroup: (group: BotGroup) => void;
  onUpdateBotEngine?: (
    bot: RouterAgent,
    appId: string,
    chatModel?: string | null,
  ) => Promise<void> | void;
  onCreateBot?: () => void;
  onCreateGroup?: () => void;
  onOpenBoardTab: () => void;
  onOpenFilesTab?: () => void;
  onOpenTerminal: (appId?: string) => void;
  onOpenWorker?: (root: string, taskId: string) => void | Promise<unknown>;
}

interface SelectedTarget {
  kind: ThreadTargetKind;
  id: string;
  preferredThreadId?: string | null;
}

/**
 * 工作区默认入口「对话」工作台（拍板 1-A：万能选择器）：
 * - 自动锁定挂载当前工作区（带实时 Git/任务快照 + 项目叠加记忆）；
 * - 顶栏内嵌「找谁聊」选择器，可在任意全局 Bot 与群组之间自由切换，零绑定门槛；
 * - 优先续接当前工作区最近一次挂载的对话线程。
 */
export function WorkspaceChatView({
  workspace,
  workspaces,
  bots,
  groups,
  onEditBot,
  onEditGroup,
  onUpdateBotEngine,
  onCreateBot,
  onCreateGroup,
  onOpenBoardTab,
  onOpenFilesTab,
  onOpenTerminal,
  onOpenWorker,
}: WorkspaceChatViewProps) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<SelectedTarget | null>(null);
  const [resolving, setResolving] = useState(true);
  const requestSeqRef = useRef(0);

  const fallbackTarget = useMemo<SelectedTarget | null>(() => {
    const leadBot = bots.find((b) => isLeadBot(b));
    if (leadBot) {
      return { kind: "bot", id: leadBot.id };
    }
    if (groups.length > 0) {
      return { kind: "group", id: groups[0].id };
    }
    if (bots.length > 0) {
      return { kind: "bot", id: bots[0].id };
    }
    return null;
  }, [groups, bots]);

  const latestRosterRef = useRef({ bots, groups, fallbackTarget });
  latestRosterRef.current = { bots, groups, fallbackTarget };

  // 仅在切换工作区时续接挂载在该工作区最近更新的 Bot / 群组线程，避免 bots/groups 刷新把用户踢回旧对象
  useEffect(() => {
    const seq = ++requestSeqRef.current;
    // 切换工作区时立即清空旧选中目标，严防在新工作区加载完成前误用旧 Bot 建空线程
    setSelected(null);
    setResolving(true);
    void botsApi
      .listThreadsForWorkspace(workspace.root)
      .then((mounted) => {
        if (requestSeqRef.current !== seq) return;
        const {
          bots: curBots,
          groups: curGroups,
          fallbackTarget: fb,
        } = latestRosterRef.current;
        const firstValid = mounted.find((th) =>
          th.targetKind === "group"
            ? curGroups.some((g) => g.id === th.targetId)
            : curBots.some((b) => b.id === th.targetId),
        );
        if (firstValid) {
          setSelected({
            kind: firstValid.targetKind,
            id: firstValid.targetId,
            preferredThreadId: firstValid.id,
          });
        } else {
          setSelected(fb);
        }
      })
      .catch(() => {
        if (requestSeqRef.current === seq) {
          setSelected(latestRosterRef.current.fallbackTarget);
        }
      })
      .finally(() => {
        if (requestSeqRef.current === seq) setResolving(false);
      });
    return () => {
      requestSeqRef.current += 1;
    };
  }, [workspace.root]);

  // 校验当前选中目标是否仍存在，若已被删则回退到 fallbackTarget
  const effectiveTarget = useMemo<SelectedTarget | null>(() => {
    if (selected) {
      const exists =
        selected.kind === "group"
          ? groups.some((g) => g.id === selected.id)
          : bots.some((b) => b.id === selected.id);
      if (exists) return selected;
    }
    return fallbackTarget;
  }, [selected, groups, bots, fallbackTarget]);

  const activeBot =
    effectiveTarget?.kind === "bot"
      ? (bots.find((b) => b.id === effectiveTarget.id) ?? null)
      : null;
  const activeGroup =
    effectiveTarget?.kind === "group"
      ? (groups.find((g) => g.id === effectiveTarget.id) ?? null)
      : null;

  if (resolving) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-caption text-fg-3">
        {t("common.loading")}
      </div>
    );
  }

  if (!effectiveTarget || (!activeBot && !activeGroup)) {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <div className="phi-glass-card flex max-w-md flex-col items-center gap-3 rounded-card p-8 text-center">
          <span className="flex h-11 w-11 items-center justify-center rounded-full bg-subtle text-fg-2">
            <Bot className="h-5 w-5" />
          </span>
          <h2 className="text-heading-sm font-semibold text-fg-1">
            {t("workspace.chat.emptyTitle")}
          </h2>
          <p className="text-caption leading-relaxed text-fg-3">
            {t("workspace.chat.emptyHint")}
          </p>
          <div className="mt-1 flex items-center gap-2">
            {onCreateBot && (
              <Button type="button" size="sm" onClick={onCreateBot}>
                <Plus className="h-3.5 w-3.5" />
                <span>{t("bots.newBot")}</span>
              </Button>
            )}
            {onCreateGroup && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onCreateGroup}
              >
                <Users className="h-3.5 w-3.5" />
                <span>{t("bots.newGroup")}</span>
              </Button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const targetPicker = (
    <div className="flex items-center gap-2">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={t("workspace.chat.switchTarget")}
            className="flex h-7 items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 text-caption font-medium text-fg-1 transition-colors hover:border-action hover:bg-subtle"
          >
            {activeBot ? (
              <AgentAvatar
                agentId={activeBot.id}
                avatar={activeBot.avatar}
                size={18}
                className="shrink-0 rounded-[24%]"
              />
            ) : (
              <Users className="h-3.5 w-3.5 shrink-0 text-fg-2" />
            )}
            <span className="max-w-[160px] truncate">
              {activeBot ? activeBot.name : activeGroup?.name}
            </span>
            {activeGroup && (
              <span className="rounded bg-subtle px-1 py-px text-[10px] tabular-nums text-fg-3">
                {activeGroup.memberBotIds.length}
              </span>
            )}
            <ChevronDown className="h-3 w-3 shrink-0 text-fg-3" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-60">
          {groups.length > 0 && (
            <>
              <DropdownMenuLabel className="text-[11px] font-medium text-fg-3">
                {t("workspace.chat.groupsSection")}
              </DropdownMenuLabel>
              {groups.map((grp) => (
                <DropdownMenuItem
                  key={`grp:${grp.id}`}
                  onSelect={() =>
                    setSelected({
                      kind: "group",
                      id: grp.id,
                      preferredThreadId: null,
                    })
                  }
                >
                  <Users className="h-3.5 w-3.5 shrink-0 text-fg-2" />
                  <span className="min-w-0 flex-1 truncate">{grp.name}</span>
                  <span className="rounded bg-subtle px-1 py-px text-[10px] tabular-nums text-fg-3">
                    {grp.memberBotIds.length}
                  </span>
                  {effectiveTarget.kind === "group" &&
                    effectiveTarget.id === grp.id && (
                      <Check className="h-3.5 w-3.5 shrink-0 text-action" />
                    )}
                </DropdownMenuItem>
              ))}
              {bots.length > 0 && <DropdownMenuSeparator />}
            </>
          )}

          {bots.length > 0 && (
            <>
              <DropdownMenuLabel className="text-[11px] font-medium text-fg-3">
                {t("workspace.chat.botsSection")}
              </DropdownMenuLabel>
              {bots.map((bot) => (
                <DropdownMenuItem
                  key={`bot:${bot.id}`}
                  onSelect={() =>
                    setSelected({
                      kind: "bot",
                      id: bot.id,
                      preferredThreadId: null,
                    })
                  }
                >
                  <AgentAvatar
                    agentId={bot.id}
                    avatar={bot.avatar}
                    size={16}
                    className="shrink-0 rounded-full"
                  />
                  <span className="min-w-0 flex-1 truncate">{bot.name}</span>
                  {effectiveTarget.kind === "bot" &&
                    effectiveTarget.id === bot.id && (
                      <Check className="h-3.5 w-3.5 shrink-0 text-action" />
                    )}
                </DropdownMenuItem>
              ))}
            </>
          )}

          {(onCreateBot || onCreateGroup) && (
            <>
              <DropdownMenuSeparator />
              {onCreateBot && (
                <DropdownMenuItem onSelect={onCreateBot}>
                  <Plus className="h-3.5 w-3.5" />
                  <span>{t("bots.newBot")}</span>
                </DropdownMenuItem>
              )}
              {onCreateGroup && (
                <DropdownMenuItem onSelect={onCreateGroup}>
                  <Users className="h-3.5 w-3.5" />
                  <span>{t("bots.newGroup")}</span>
                </DropdownMenuItem>
              )}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );

  return (
    <BotChatPage
      key={`ws-chat:${workspace.root}`}
      embedded
      lockedWorkspaceRoot={workspace.root}
      toolbarLeading={targetPicker}
      targetKind={effectiveTarget.kind}
      bot={activeBot}
      group={activeGroup}
      allBots={bots}
      workspaces={workspaces}
      preferredThreadId={effectiveTarget.preferredThreadId ?? null}
      onEditBot={onEditBot}
      onEditGroup={onEditGroup}
      onUpdateBotEngine={onUpdateBotEngine}
      onOpenWorkspaceBoard={() => onOpenBoardTab()}
      onOpenWorkspaceFiles={onOpenFilesTab ? () => onOpenFilesTab() : undefined}
      onOpenWorkspaceTerminal={(_root, appId) => onOpenTerminal(appId)}
      onOpenWorker={onOpenWorker}
    />
  );
}
