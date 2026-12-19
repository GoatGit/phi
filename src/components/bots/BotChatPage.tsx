import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  ArrowRight,
  ArrowUp,
  AtSign,
  BookOpen,
  Check,
  ChevronDown,
  Copy,
  Crown,
  Folder,
  GitBranch,
  Globe,
  ListChecks,
  ListPlus,
  Loader2,
  MessageSquarePlus,
  Pencil,
  Play,
  Quote,
  RotateCcw,
  Sparkles,
  Swords,
  Terminal as TerminalIcon,
  Trash2,
  Users,
  Workflow,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { AgentAvatar } from "@/components/tasks/AgentAvatar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { BotMarkdown } from "./BotMarkdown";
import { BotMemoryDialog } from "./BotMemoryDialog";
import { BOT_ENGINE_OPTIONS, botEngineLabel } from "./BotEditorDialog";
import {
  botsApi,
  isLeadBot,
  type ArenaCandidateReply,
  type BotAttachment,
  type BotGroup,
  type BotMessage,
  type BotThread,
  type EngineCatalogEntry,
  type GroupMode,
  type ThreadTargetKind,
  type WorkspaceLiveStatus,
} from "@/lib/api/bots";
import { superAgentApi, type RouterAgent } from "@/lib/api/superAgent";
import type { TaskWorkspace } from "@/lib/api/tasks";
import { cn } from "@/lib/utils";

function normalizeWsPath(root: string | null | undefined): string | null {
  if (!root) return null;
  const trimmed = root.trim();
  if (!trimmed) return null;
  return trimmed.length > 1 ? trimmed.replace(/[\\/]+$/, "") : trimmed;
}

function sameWorkspaceRoot(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const na = normalizeWsPath(a);
  const nb = normalizeWsPath(b);
  return na !== null && nb !== null && na === nb;
}

interface BotChatPageProps {
  targetKind: ThreadTargetKind;
  bot: RouterAgent | null;
  group: BotGroup | null;
  allBots: RouterAgent[];
  workspaces: TaskWorkspace[];
  /** 从工作区双向直达或召唤时优先选中的线程 ID。 */
  preferredThreadId?: string | null;
  /** 嵌入工作区「对话」页签时启用紧凑内联工具栏，不重复渲染 AppPageHeader。 */
  embedded?: boolean;
  /** 锁定当前对话归属的工作区（工作区入口页用）：仅列出/新建挂载到该工作区的线程。 */
  lockedWorkspaceRoot?: string | null;
  /** 嵌入态工具栏左侧插槽（例如工作区「找谁聊」Bot/群组选择器）。 */
  toolbarLeading?: ReactNode;
  onEditBot: (bot: RouterAgent) => void;
  onEditGroup: (group: BotGroup) => void;
  onUpdateBotEngine?: (bot: RouterAgent, appId: string) => Promise<void> | void;
  onOpenWorkspaceBoard?: (workspaceRoot: string) => void;
  onOpenWorkspaceTerminal?: (workspaceRoot: string, appId?: string) => void;
}

interface MentionCandidate {
  id: string;
  label: string;
  sublabel: string;
  avatar?: string;
}

export function BotChatPage({
  targetKind,
  bot,
  group,
  allBots,
  workspaces,
  preferredThreadId = null,
  embedded = false,
  lockedWorkspaceRoot = null,
  toolbarLeading,
  onEditBot,
  onEditGroup,
  onUpdateBotEngine,
  onOpenWorkspaceBoard,
  onOpenWorkspaceTerminal,
}: BotChatPageProps) {
  const { t } = useTranslation();
  const targetId = targetKind === "bot" ? (bot?.id ?? "") : (group?.id ?? "");
  const pageTitle =
    targetKind === "bot" ? (bot?.name ?? "") : (group?.name ?? "");
  const pageDesc =
    targetKind === "bot"
      ? (bot?.description ?? "")
      : (group?.description ?? "");
  const defaultWorkspace =
    lockedWorkspaceRoot ??
    (targetKind === "bot"
      ? (bot?.defaultWorkspace ?? null)
      : (group?.defaultWorkspace ?? null));

  const [threads, setThreads] = useState<BotThread[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [messages, setMessages] = useState<BotMessage[]>([]);
  const [loadingThread, setLoadingThread] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendingMode, setSendingMode] = useState<GroupMode | null>(null);
  const [draft, setDraft] = useState("");
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryBotId, setMemoryBotId] = useState<string>("");
  const [memoryBotName, setMemoryBotName] = useState<string>("");
  // 群聊每次发送任务的协作模式与接力跳数（在输入框中按次切换，不再焊死在群组定义上）
  const [composerMode, setComposerMode] = useState<GroupMode>(
    () => group?.mode ?? "mention",
  );
  const [composerMaxHops, setComposerMaxHops] = useState<number>(
    () => group?.maxHops ?? 2,
  );

  useEffect(() => {
    setComposerMode(group?.mode ?? "mention");
    setComposerMaxHops(group?.maxHops ?? 2);
  }, [group?.id]);

  // 自动随草稿内容平滑撑开输入框高度（上限 192px，清空后自动回弹）
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 192)}px`;
  }, [draft]);

  // @mention 补全状态
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const streamEndRef = useRef<HTMLDivElement>(null);
  const activeThreadIdRef = useRef<string | null>(null);
  const appliedPreferredRef = useRef<string | null>(null);
  const [liveStatus, setLiveStatus] = useState<WorkspaceLiveStatus | null>(null);
  const statusSeqRef = useRef(0);

  const groupMembers = useMemo(() => {
    if (targetKind !== "group" || !group) return [];
    return group.memberBotIds
      .map((id) => allBots.find((b) => b.id === id))
      .filter((b): b is RouterAgent => Boolean(b));
  }, [targetKind, group, allBots]);

  // 输入框底层引擎选择器作用对象：单聊为当前 Bot；群组/工作区未显式指定时为群主 Lead Bot
  const activeEngineBot = useMemo(() => {
    if (targetKind === "bot") return bot;
    if (group) {
      return (
        groupMembers.find((m) => isLeadBot(m)) ??
        groupMembers.find((m) => m.id === group.leadBotId) ??
        allBots.find((b) => isLeadBot(b)) ??
        groupMembers[0] ??
        allBots[0] ??
        null
      );
    }
    return allBots.find((b) => isLeadBot(b)) ?? allBots[0] ?? null;
  }, [targetKind, bot, group, groupMembers, allBots]);

  const [engineOverrides, setEngineOverrides] = useState<
    Record<string, string>
  >({});
  const [engineCatalog, setEngineCatalog] = useState<EngineCatalogEntry[]>([]);
  const [resolvedEngineModel, setResolvedEngineModel] = useState<string | null>(
    null,
  );
  const [savingEngine, setSavingEngine] = useState(false);
  const engineSeqRef = useRef(0);

  const activeEngineId = activeEngineBot
    ? (
        engineOverrides[activeEngineBot.id] ??
        activeEngineBot.appId ??
        "claude"
      ).trim() || "claude"
    : "claude";

  useEffect(() => {
    let active = true;
    void botsApi
      .engineCatalog()
      .then((list) => {
        if (active && Array.isArray(list) && list.length > 0) {
          setEngineCatalog(list);
        }
      })
      .catch(() => {
        // 瞬态 IPC 失败时保留上一次成功快照，避免误标为全部未配置
      });
    return () => {
      active = false;
    };
  }, [activeEngineBot?.id]);

  // 外部（如 BotEditorDialog）同步更新该 Bot 引擎后清理旧的乐观覆盖
  useEffect(() => {
    if (!activeEngineBot) return;
    const override = engineOverrides[activeEngineBot.id];
    if (override && override === (activeEngineBot.appId ?? "").trim()) {
      setEngineOverrides((prev) => {
        const next = { ...prev };
        delete next[activeEngineBot.id];
        return next;
      });
    }
  }, [activeEngineBot?.id, activeEngineBot?.appId, engineOverrides]);

  useEffect(() => {
    const seq = ++engineSeqRef.current;
    if (!activeEngineBot) {
      setResolvedEngineModel(null);
      return;
    }
    const catalogHit = engineCatalog.find((e) => e.id === activeEngineId);
    if (catalogHit?.activeModel) {
      setResolvedEngineModel(catalogHit.activeModel);
    } else {
      setResolvedEngineModel(null);
    }
    void superAgentApi
      .agentModels(activeEngineId)
      .then((res) => {
        if (engineSeqRef.current === seq) {
          const first = res.models.find((m) => m.trim().length > 0) ?? null;
          if (first) setResolvedEngineModel(first);
        }
      })
      .catch(() => {
        // 保留 catalog 中的结果，避免闪退
      });
    return () => {
      engineSeqRef.current += 1;
    };
  }, [activeEngineBot?.id, activeEngineId, engineCatalog]);

  const handleSelectComposerEngine = useCallback(
    async (nextAppId: string) => {
      if (!activeEngineBot || savingEngine) return;
      const targetBot = activeEngineBot;
      const prevAppId =
        engineOverrides[targetBot.id] ?? targetBot.appId ?? "claude";
      if (nextAppId === prevAppId) return;

      setEngineOverrides((prev) => ({ ...prev, [targetBot.id]: nextAppId }));
      setSavingEngine(true);
      try {
        if (onUpdateBotEngine) {
          await onUpdateBotEngine(targetBot, nextAppId);
        } else {
          await botsApi.saveBot({ ...targetBot, appId: nextAppId, model: "" });
        }
        toast.success(
          t("bots.composerEngineUpdated", {
            bot: targetBot.name,
            engine: botEngineLabel(nextAppId),
          }),
        );
      } catch (err) {
        setEngineOverrides((prev) => ({ ...prev, [targetBot.id]: prevAppId }));
        toast.error(String(err));
      } finally {
        setSavingEngine(false);
      }
    },
    [activeEngineBot, savingEngine, engineOverrides, onUpdateBotEngine, t],
  );

  // 当群组成员不足 2 人时，自动将 Arena 模式回退到 @点名，避免进入空竞跑态
  useEffect(() => {
    if (
      targetKind === "group" &&
      groupMembers.length < 2 &&
      composerMode === "arena"
    ) {
      setComposerMode("mention");
    }
  }, [targetKind, groupMembers.length, composerMode]);

  const activeThread = useMemo(
    () => threads.find((th) => th.id === activeThreadId) ?? threads[0] ?? null,
    [threads, activeThreadId],
  );
  activeThreadIdRef.current = activeThread?.id ?? null;

  const mountedWorkspace = useMemo(() => {
    if (!activeThread?.workspaceRoot) return null;
    return (
      workspaces.find((ws) => ws.root === activeThread.workspaceRoot) ?? null
    );
  }, [activeThread?.workspaceRoot, workspaces]);

  // 切换目标 Bot/Group 时重置旧线程并加载/创建首个线程
  useEffect(() => {
    if (!targetId) return;
    let cancelled = false;
    setLoadingThread(true);
    setThreads([]);
    setActiveThreadId(null);
    setMessages([]);
    setDraft("");
    setMentionQuery(null);
    appliedPreferredRef.current = null;

    void botsApi
      .listThreads(targetKind, targetId)
      .then(async (rawList) => {
        if (cancelled) return;
        const list = lockedWorkspaceRoot
          ? rawList.filter((item) =>
              sameWorkspaceRoot(item.workspaceRoot, lockedWorkspaceRoot),
            )
          : rawList;
        if (list.length > 0) {
          setThreads(list);
          if (
            preferredThreadId &&
            list.some((item) => item.id === preferredThreadId)
          ) {
            appliedPreferredRef.current = preferredThreadId;
            setActiveThreadId(preferredThreadId);
          } else {
            setActiveThreadId(list[0].id);
          }
        } else {
          const created = await botsApi.createThread(
            targetKind,
            targetId,
            "",
            defaultWorkspace,
          );
          if (cancelled) return;
          setThreads([created]);
          setActiveThreadId(created.id);
        }
      })
      .catch((err) => {
        if (!cancelled) toast.error(String(err));
      })
      .finally(() => {
        if (!cancelled) setLoadingThread(false);
      });

    return () => {
      cancelled = true;
    };
  }, [targetKind, targetId, defaultWorkspace, lockedWorkspaceRoot]);

  // 仅在收到新的 preferredThreadId 时一次性选中，绝不劫持新建线程或手动切线程
  useEffect(() => {
    if (!preferredThreadId) {
      appliedPreferredRef.current = null;
      return;
    }
    if (
      appliedPreferredRef.current !== preferredThreadId &&
      threads.some((item) => item.id === preferredThreadId)
    ) {
      appliedPreferredRef.current = preferredThreadId;
      setActiveThreadId(preferredThreadId);
    }
  }, [preferredThreadId, threads]);

  const refreshLiveStatus = useCallback(
    (wsRoot: string | null, clearFirst: boolean) => {
      const seq = ++statusSeqRef.current;
      if (!wsRoot) {
        setLiveStatus(null);
        return;
      }
      if (clearFirst) {
        setLiveStatus(null);
      }
      void botsApi
        .workspaceStatus(wsRoot)
        .then((st) => {
          if (statusSeqRef.current === seq) {
            setLiveStatus(st);
          }
        })
        .catch(() => {
          if (statusSeqRef.current === seq) {
            setLiveStatus(null);
          }
        });
    },
    [],
  );

  // 加载当前挂载工作区的实时工程状态（Git 分支 / 变更数 / 待办任务数）
  useEffect(() => {
    refreshLiveStatus(activeThread?.workspaceRoot ?? null, true);
    return () => {
      statusSeqRef.current += 1;
    };
  }, [activeThread?.workspaceRoot, refreshLiveStatus]);

  // 加载当前线程的消息
  useEffect(() => {
    if (!activeThread?.id) return;
    let cancelled = false;
    void botsApi
      .listMessages(activeThread.id)
      .then((list) => {
        if (!cancelled) setMessages(list);
      })
      .catch((err) => {
        if (!cancelled) toast.error(String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [activeThread?.id]);

  // 消息更新时平滑滚动到底部
  useEffect(() => {
    streamEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, sending]);

  const handleNewThread = useCallback(async () => {
    if (!targetId) return;
    try {
      const created = await botsApi.createThread(
        targetKind,
        targetId,
        "",
        lockedWorkspaceRoot ?? activeThread?.workspaceRoot ?? defaultWorkspace,
      );
      setThreads((prev) => [created, ...prev]);
      setActiveThreadId(created.id);
      setMessages([]);
    } catch (err) {
      toast.error(String(err));
    }
  }, [
    targetId,
    targetKind,
    lockedWorkspaceRoot,
    activeThread?.workspaceRoot,
    defaultWorkspace,
  ]);

  const handleDeleteThread = useCallback(
    async (threadId: string) => {
      try {
        await botsApi.deleteThread(threadId);
        const remaining = threads.filter((th) => th.id !== threadId);
        if (remaining.length > 0) {
          setThreads(remaining);
          if (activeThreadId === threadId) {
            setActiveThreadId(remaining[0].id);
          }
        } else if (targetId) {
          const fresh = await botsApi.createThread(
            targetKind,
            targetId,
            "",
            defaultWorkspace,
          );
          setThreads([fresh]);
          setActiveThreadId(fresh.id);
          setMessages([]);
        }
      } catch (err) {
        toast.error(String(err));
      }
    },
    [threads, activeThreadId, targetId, targetKind, defaultWorkspace],
  );

  const handleMountWorkspace = useCallback(
    async (workspaceRoot: string | null) => {
      if (!activeThread) return;
      try {
        const updated = await botsApi.mountWorkspace(
          activeThread.id,
          workspaceRoot,
        );
        setThreads((prev) =>
          prev.map((th) => (th.id === updated.id ? updated : th)),
        );
        toast.success(
          workspaceRoot
            ? t("bots.workspaceMountedToast")
            : t("bots.workspaceUnmountedToast"),
        );
      } catch (err) {
        toast.error(String(err));
      }
    },
    [activeThread, t],
  );

  const handleSend = useCallback(
    async (overrideText?: string, continueRelay = false) => {
      if (!activeThread || sending) return;
      const text = (overrideText ?? draft).trim();
      if (!continueRelay && !text) return;

      const sentThreadId = activeThread.id;
      const effectiveMode: GroupMode = continueRelay
        ? "relay"
        : composerMode === "arena" && groupMembers.length < 2
          ? "mention"
          : composerMode;
      setSending(true);
      setSendingMode(targetKind === "group" ? effectiveMode : null);
      if (!overrideText && !continueRelay) {
        setDraft("");
      }
      setMentionQuery(null);

      try {
        const res =
          targetKind === "group" && !continueRelay
            ? await botsApi.sendMessage(sentThreadId, text || null, false, {
                mode: effectiveMode,
                maxHops:
                  effectiveMode === "relay" ? composerMaxHops : undefined,
              })
            : await botsApi.sendMessage(
                sentThreadId,
                text || null,
                continueRelay,
              );
        setThreads((prev) =>
          prev.map((th) => (th.id === res.thread.id ? res.thread : th)),
        );
        // 防止发送期间切换线程/Bot 后把旧回复串写到当前视图
        if (activeThreadIdRef.current !== sentThreadId) return;
        setMessages((prev) => {
          const shouldClearAwaiting =
            res.replies.length > 0 &&
            (continueRelay ||
              (targetKind === "group" && effectiveMode === "relay"));
          const clearedPrev = shouldClearAwaiting
            ? prev.map((m) =>
                m.status === "awaiting-user"
                  ? {
                      ...m,
                      status: "done" as const,
                      attachments: m.attachments.map((att) =>
                        att.kind === "relay-handoff"
                          ? { ...att, awaitingUser: false }
                          : att,
                      ),
                    }
                  : m,
              )
            : prev;
          const additions: BotMessage[] = [];
          if (res.userMessage) additions.push(res.userMessage);
          additions.push(...res.replies);
          return [...clearedPrev, ...additions];
        });
        if (res.thread.workspaceRoot) {
          refreshLiveStatus(res.thread.workspaceRoot, false);
        }
      } catch (err) {
        toast.error(String(err));
        if (
          !overrideText &&
          !continueRelay &&
          activeThreadIdRef.current === sentThreadId
        ) {
          setDraft(text);
        }
      } finally {
        setSending(false);
        setSendingMode(null);
      }
    },
    [
      activeThread,
      sending,
      draft,
      targetKind,
      composerMode,
      composerMaxHops,
      groupMembers.length,
      refreshLiveStatus,
    ],
  );

  const handlePickArenaWinner = useCallback(
    async (messageId: string, winnerBotId: string) => {
      try {
        const updated = await botsApi.selectArenaWinner(messageId, winnerBotId);
        setMessages((prev) =>
          prev.map((m) => (m.id === updated.id ? updated : m)),
        );
        toast.success(t("bots.arena.winnerSelected"));
      } catch (err) {
        toast.error(String(err));
      }
    },
    [t],
  );

  const handleDismissRelay = useCallback(async () => {
    if (!activeThread) return;
    const targetThreadId = activeThread.id;
    try {
      await botsApi.dismissRelayAwaiting(targetThreadId);
      if (activeThreadIdRef.current !== targetThreadId) return;
      setMessages((prev) =>
        prev.map((m) => ({
          ...m,
          status: m.status === "awaiting-user" ? "done" : m.status,
          attachments: m.attachments.map((att) =>
            att.kind === "relay-handoff"
              ? { ...att, awaitingUser: false }
              : att,
          ),
        })),
      );
      toast.success(t("bots.relay.dismissed"));
    } catch (err) {
      toast.error(String(err));
    }
  }, [activeThread, t]);

  const handlePromoteToTask = useCallback(
    async (content: string, assigneeBotId: string | null) => {
      const wsRoot = activeThread?.workspaceRoot;
      if (!wsRoot) return;
      const firstLine =
        content
          .split("\n")
          .map((l) => l.trim().replace(/^#+\s*/, ""))
          .find((l) => l.length > 0) ?? pageTitle;
      try {
        const created = await botsApi.promoteToTask(
          wsRoot,
          firstLine.slice(0, 80),
          content,
          assigneeBotId,
        );
        toast.success(
          t("bots.actions.promotedToTask", { id: created.task.id }),
        );
        refreshLiveStatus(wsRoot, false);
      } catch (err) {
        toast.error(String(err));
      }
    },
    [activeThread?.workspaceRoot, pageTitle, refreshLiveStatus, t],
  );

  const handleAppendMemory = useCallback(
    async (
      botId: string,
      scope: "global" | "workspace",
      content: string,
    ) => {
      try {
        await botsApi.appendMemory(
          botId,
          scope,
          activeThread?.workspaceRoot ?? null,
          content,
        );
        toast.success(
          scope === "workspace"
            ? t("bots.actions.savedWorkspaceMemory")
            : t("bots.actions.savedGlobalMemory"),
        );
      } catch (err) {
        toast.error(String(err));
      }
    },
    [activeThread?.workspaceRoot, t],
  );

  // @mention 候选列表
  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (targetKind !== "group" || mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    const list: MentionCandidate[] = [
      {
        id: "all",
        label: "@all",
        sublabel: t("bots.mentionAllDesc"),
      },
      ...groupMembers.map((m) => ({
        id: m.id,
        label: m.name,
        sublabel: `@${m.id}`,
        avatar: m.avatar,
      })),
    ];
    if (!q) return list;
    return list.filter(
      (item) =>
        item.id.toLowerCase().includes(q) ||
        item.label.toLowerCase().includes(q),
    );
  }, [targetKind, mentionQuery, groupMembers, t]);

  const handleDraftChange = (value: string) => {
    setDraft(value);
    if (targetKind !== "group") {
      setMentionQuery(null);
      return;
    }
    const cursor = textareaRef.current?.selectionStart ?? value.length;
    const beforeCursor = value.slice(0, cursor);
    const match = beforeCursor.match(/(?:^|\s)@([^\s@]*)$/);
    if (match) {
      setMentionQuery(match[1]);
      setMentionIndex(0);
    } else {
      setMentionQuery(null);
    }
  };

  const insertMention = (candidate: MentionCandidate) => {
    const cursor = textareaRef.current?.selectionStart ?? draft.length;
    const before = draft.slice(0, cursor);
    const after = draft.slice(cursor);
    const replaced = before.replace(/@([^\s@]*)$/, `@${candidate.id} `);
    setDraft(`${replaced}${after}`);
    setMentionQuery(null);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionQuery !== null && mentionCandidates.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex((i) => (i + 1) % mentionCandidates.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex(
          (i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length,
        );
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        insertMention(mentionCandidates[mentionIndex] ?? mentionCandidates[0]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionQuery(null);
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  const openMemoryFor = (targetBot: RouterAgent) => {
    setMemoryBotId(targetBot.id);
    setMemoryBotName(targetBot.name);
    setMemoryOpen(true);
  };

  if (targetKind === "bot" && !bot) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-caption text-fg-3">
        {t("bots.notFound")}
      </div>
    );
  }
  if (targetKind === "group" && !group) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-caption text-fg-3">
        {t("bots.groupNotFound")}
      </div>
    );
  }

  const modeBadge =
    targetKind === "group" && group ? (
      <span className="inline-flex items-center gap-1 rounded-full border border-border bg-subtle px-2 py-0.5 text-[11px] font-medium text-fg-2">
        <Users className="h-3 w-3" />
        <span>{groupMembers.length}</span>
      </span>
    ) : null;

  const headerActions = (
    <div className="flex items-center gap-1.5">
      {/* 工作区动态挂载切换器（工作区锁定嵌入态下隐藏，避免重复） */}
      {!lockedWorkspaceRoot && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t("bots.workspaceMountLabel")}
              className={cn(
                "flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-caption transition-colors",
                activeThread?.workspaceRoot
                  ? "border-action/40 bg-subtle text-fg-1"
                  : "border-border bg-surface text-fg-2 hover:text-fg-1",
              )}
            >
              {activeThread?.workspaceRoot ? (
                <Folder className="h-3.5 w-3.5 text-action" />
              ) : (
                <Globe className="h-3.5 w-3.5 text-fg-3" />
              )}
              <span className="max-w-[140px] truncate">
                {activeThread?.workspaceRoot
                  ? (mountedWorkspace?.projectName ??
                    mountedWorkspace?.name ??
                    activeThread.workspaceRoot.split("/").pop())
                  : t("bots.workspaceUnmountedShort")}
              </span>
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-60">
            <DropdownMenuItem onSelect={() => void handleMountWorkspace(null)}>
              <Globe className="h-3.5 w-3.5" />
              <span className="flex-1 truncate">
                {t("bots.workspaceUnmounted")}
              </span>
              {!activeThread?.workspaceRoot && (
                <Check className="h-3.5 w-3.5 text-action" />
              )}
            </DropdownMenuItem>
            {workspaces.length > 0 && <DropdownMenuSeparator />}
            {workspaces.map((ws) => (
              <DropdownMenuItem
                key={ws.root}
                onSelect={() => void handleMountWorkspace(ws.root)}
              >
                <Folder className="h-3.5 w-3.5" />
                <span className="flex-1 truncate">
                  {ws.projectName ?? ws.name}
                </span>
                {activeThread?.workspaceRoot === ws.root && (
                  <Check className="h-3.5 w-3.5 text-action" />
                )}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {/* 挂载工作区后，支持一键跳底层终端 */}
      {activeThread?.workspaceRoot && onOpenWorkspaceTerminal && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 gap-1 px-2 text-caption"
          onClick={() =>
            onOpenWorkspaceTerminal(
              activeThread.workspaceRoot!,
              bot?.appId,
            )
          }
        >
          <TerminalIcon className="h-3.5 w-3.5" />
          <span>{t("bots.openTerminal")}</span>
        </Button>
      )}

      {/* 双层记忆按钮（单 Bot 直接开，群组选成员开） */}
      {targetKind === "bot" && bot ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 gap-1 px-2 text-caption"
          onClick={() => openMemoryFor(bot)}
        >
          <BookOpen className="h-3.5 w-3.5" />
          <span>{t("bots.memory.button")}</span>
        </Button>
      ) : groupMembers.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-caption"
            >
              <BookOpen className="h-3.5 w-3.5" />
              <span>{t("bots.memory.button")}</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            {groupMembers.map((member) => (
              <DropdownMenuItem
                key={member.id}
                onSelect={() => openMemoryFor(member)}
              >
                <AgentAvatar
                  agentId={member.id}
                  avatar={member.avatar}
                  size={16}
                  className="rounded-full"
                />
                <span className="truncate">{member.name}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      {/* 线程切换 / 新建线程 */}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1 px-2 text-caption"
          >
            <MessageSquarePlus className="h-3.5 w-3.5" />
            <span>{t("bots.threads")}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          <DropdownMenuItem onSelect={() => void handleNewThread()}>
            <MessageSquarePlus className="h-3.5 w-3.5" />
            <span>{t("bots.newThread")}</span>
          </DropdownMenuItem>
          {threads.length > 0 && <DropdownMenuSeparator />}
          {threads.map((th) => (
            <DropdownMenuItem
              key={th.id}
              onSelect={() => setActiveThreadId(th.id)}
              className="flex items-center gap-2"
            >
              <span className="min-w-0 flex-1 truncate">
                {th.title || t("bots.untitledThread")}
              </span>
              {th.id === activeThread?.id && (
                <Check className="h-3.5 w-3.5 shrink-0 text-action" />
              )}
              {threads.length > 1 && (
                <button
                  type="button"
                  aria-label={t("common.delete")}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleDeleteThread(th.id);
                  }}
                  className="rounded p-0.5 text-fg-3 hover:text-danger-text"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              )}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>

      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 w-7 p-0"
        aria-label={t("common.edit")}
        onClick={() => {
          if (targetKind === "bot" && bot) onEditBot(bot);
          else if (group) onEditGroup(group);
        }}
      >
        <Pencil className="h-3.5 w-3.5" />
      </Button>
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {embedded ? (
        <div className="flex min-h-[42px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 px-6 py-1.5">
          <div className="flex min-w-0 items-center gap-2">
            {toolbarLeading}
          </div>
          {headerActions}
        </div>
      ) : (
        <AppPageHeader
          title={
            <span className="flex items-center gap-2">
              {targetKind === "bot" && bot ? (
                <AgentAvatar
                  agentId={bot.id}
                  avatar={bot.avatar}
                  size={24}
                  className="rounded-full"
                />
              ) : (
                <span className="flex h-6 w-6 items-center justify-center rounded-full bg-subtle text-fg-2">
                  <Users className="h-3.5 w-3.5" />
                </span>
              )}
              <span className="truncate">{pageTitle}</span>
              {modeBadge}
            </span>
          }
          actions={headerActions}
        />
      )}

      {/* 挂载工作区实时工程状态条（分支 / 未提交变更 / 待办任务，点击直达看板） */}
      {activeThread?.workspaceRoot &&
        liveStatus &&
        (liveStatus.branch || liveStatus.openTasks > 0 || liveStatus.dirtyCount > 0) && (
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/50 bg-subtle/30 px-6 py-1.5 text-[11px] text-fg-2">
            {liveStatus.branch && (
              <span className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-surface px-2 py-0.5 font-mono text-[11px] text-fg-1">
                <GitBranch className="h-3 w-3 text-fg-3" />
                <span>{liveStatus.branch}</span>
              </span>
            )}
            {liveStatus.dirtyCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-warning/10 px-2 py-0.5 text-warning-text">
                <span>
                  {t("bots.liveStatus.dirty", { count: liveStatus.dirtyCount })}
                </span>
              </span>
            )}
            {liveStatus.openTasks > 0 && (
              <button
                type="button"
                onClick={() =>
                  onOpenWorkspaceBoard?.(activeThread.workspaceRoot!)
                }
                className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-surface px-2 py-0.5 text-fg-2 transition-colors hover:border-action/40 hover:text-fg-1"
              >
                <ListChecks className="h-3 w-3 text-action" />
                <span>
                  {t("bots.liveStatus.openTasks", {
                    count: liveStatus.openTasks,
                  })}
                </span>
              </button>
            )}
          </div>
        )}

      {/* 群组成员条（仅群组模式显示） */}
      {targetKind === "group" && group && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/60 px-6 py-2">
          <span className="text-[11px] text-fg-3">
            {t("bots.groupMembersLabel")}
          </span>
          {groupMembers.map((member) => (
            <button
              key={member.id}
              type="button"
              onClick={() => {
                setDraft((prev) =>
                  prev.includes(`@${member.id}`)
                    ? prev
                    : `${prev ? `${prev} ` : ""}@${member.id} `,
                );
                textareaRef.current?.focus();
              }}
              className="inline-flex items-center gap-1 rounded-full border border-border bg-subtle/60 px-2 py-0.5 text-[11px] text-fg-2 transition-colors hover:border-action/40 hover:text-fg-1"
            >
              <AgentAvatar
                agentId={member.id}
                avatar={member.avatar}
                size={14}
                className="rounded-full"
              />
              <span>{member.name}</span>
              {(isLeadBot(member) || group.leadBotId === member.id) && (
                <Crown className="h-2.5 w-2.5 text-action" />
              )}
            </button>
          ))}
        </div>
      )}

      {/* 消息流主体 */}
      <div className="flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          {loadingThread ? (
            <div className="flex items-center justify-center gap-2 py-16 text-caption text-fg-3">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>{t("common.loading")}</span>
            </div>
          ) : messages.length === 0 ? (
            <div className="phi-glass-card flex flex-col items-center gap-3 rounded-card p-8 text-center">
              {targetKind === "bot" && bot ? (
                <AgentAvatar
                  agentId={bot.id}
                  avatar={bot.avatar}
                  size={48}
                  className="rounded-full"
                />
              ) : (
                <span className="flex h-12 w-12 items-center justify-center rounded-full bg-subtle text-fg-2">
                  <Users className="h-6 w-6" />
                </span>
              )}
              <div className="space-y-1">
                <h2 className="text-heading-sm font-semibold text-fg-1">
                  {pageTitle}
                </h2>
                {pageDesc && (
                  <p className="max-w-md text-caption text-fg-2">{pageDesc}</p>
                )}
              </div>
              <p className="max-w-md text-[12px] text-fg-3">
                {activeThread?.workspaceRoot
                  ? t("bots.emptyScopeMounted", {
                      workspace:
                        mountedWorkspace?.projectName ??
                        mountedWorkspace?.name ??
                        activeThread.workspaceRoot,
                    })
                  : t("bots.emptyScopeGlobal")}
              </p>
              {targetKind === "group" && group && (
                <p className="max-w-md rounded-control bg-subtle px-3 py-1.5 text-[12px] text-fg-2">
                  {composerMode === "arena"
                    ? t("bots.emptyHintArena")
                    : composerMode === "relay"
                      ? t("bots.emptyHintRelay", { hops: composerMaxHops })
                      : t("bots.emptyHintMention")}
                </p>
              )}
              <div className="mt-1 flex flex-wrap justify-center gap-1.5">
                {[
                  activeThread?.workspaceRoot
                    ? t("bots.starters.auditWorkspace")
                    : t("bots.starters.planFeature"),
                  targetKind === "group" && composerMode === "arena"
                    ? t("bots.starters.compareOptions")
                    : t("bots.starters.reviewRisks"),
                  t("bots.starters.writeChecklist"),
                ].map((starter) => (
                  <button
                    key={starter}
                    type="button"
                    onClick={() => {
                      setDraft(starter);
                      textareaRef.current?.focus();
                    }}
                    className="inline-flex items-center gap-1 rounded-full border border-border bg-subtle/60 px-3 py-1 text-[12px] text-fg-2 transition-colors hover:border-action/40 hover:text-fg-1"
                  >
                    <Sparkles className="h-3 w-3 text-fg-3" />
                    <span>{starter}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((msg) => (
              <MessageBubble
                key={msg.id}
                message={msg}
                allBots={allBots}
                mountedWorkspaceRoot={activeThread?.workspaceRoot ?? null}
                sending={sending}
                onSelectArenaWinner={handlePickArenaWinner}
                onContinueRelay={(steering) =>
                  void handleSend(steering || undefined, true)
                }
                onDismissRelay={() => void handleDismissRelay()}
                onPromoteToTask={(content, botId) =>
                  void handlePromoteToTask(content, botId)
                }
                onAppendMemory={(botId, scope, content) =>
                  void handleAppendMemory(botId, scope, content)
                }
                onQuoteReply={(content) => {
                  const excerpt =
                    content
                      .split(/\r\n?|\n/)
                      .map((l) => l.trim())
                      .find((l) => l.length > 0)
                      ?.slice(0, 140) ?? "";
                  if (!excerpt) return;
                  setDraft((prev) =>
                    prev ? `${prev}\n> ${excerpt}\n` : `> ${excerpt}\n`,
                  );
                  requestAnimationFrame(() => textareaRef.current?.focus());
                }}
                onRetry={() => {
                  const lastUser = [...messages]
                    .reverse()
                    .find((m) => m.senderKind === "user");
                  if (lastUser) void handleSend(lastUser.content, false);
                }}
                onOpenWorkspaceBoard={onOpenWorkspaceBoard}
              />
            ))
          )}

          {sending && (
            <div className="phi-glass-card flex items-center gap-3 rounded-card px-3.5 py-2.5 text-caption text-fg-2">
              {targetKind === "group" &&
              sendingMode === "arena" &&
              groupMembers.length >= 2 ? (
                <>
                  <span className="flex shrink-0 items-center -space-x-1.5">
                    {groupMembers.slice(0, 4).map((m) => (
                      <AgentAvatar
                        key={m.id}
                        agentId={m.id}
                        avatar={m.avatar}
                        size={20}
                        className="animate-pulse rounded-full ring-1 ring-surface"
                      />
                    ))}
                  </span>
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-action" />
                  <span>
                    {t("bots.thinkingArena", {
                      count: Math.min(groupMembers.length, 4),
                    })}
                  </span>
                </>
              ) : targetKind === "group" && sendingMode === "relay" ? (
                <>
                  <Workflow className="h-4 w-4 shrink-0 text-action" />
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-action" />
                  <span>
                    {t("bots.thinkingRelay", { hops: composerMaxHops })}
                  </span>
                </>
              ) : (
                <>
                  {bot && (
                    <AgentAvatar
                      agentId={bot.id}
                      avatar={bot.avatar}
                      size={20}
                      className="shrink-0 rounded-full"
                    />
                  )}
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-action" />
                  <span>{t("bots.thinking")}</span>
                </>
              )}
            </div>
          )}
          <div ref={streamEndRef} />
        </div>
      </div>

      {/* 底部悬浮液态玻璃输入坞（支持 @点名自动补全与按次切换协作模式） */}
      <div className="shrink-0 px-5 pb-5 pt-2">
        <div className="relative mx-auto max-w-3xl">
          {mentionQuery !== null && mentionCandidates.length > 0 && (
            <div
              role="listbox"
              aria-label={t("bots.mentionSuggestions")}
              className="phi-glass-popover absolute bottom-full start-0 z-20 mb-2 w-64 overflow-hidden rounded-card p-1"
            >
              {mentionCandidates.map((cand, idx) => (
                <button
                  key={cand.id}
                  type="button"
                  role="option"
                  aria-selected={idx === mentionIndex}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    insertMention(cand);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-start text-caption transition-colors",
                    idx === mentionIndex
                      ? "bg-subtle text-fg-1"
                      : "text-fg-2 hover:bg-subtle/60",
                  )}
                >
                  {cand.id === "all" ? (
                    <Users className="h-4 w-4 shrink-0 text-fg-2" />
                  ) : (
                    <AgentAvatar
                      agentId={cand.id}
                      avatar={cand.avatar}
                      size={18}
                      className="shrink-0 rounded-full"
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {cand.label}
                  </span>
                  <span className="shrink-0 text-[11px] text-fg-3">
                    {cand.sublabel}
                  </span>
                </button>
              ))}
            </div>
          )}

          <div className="phi-composer flex flex-col rounded-[20px]">
            <textarea
              ref={textareaRef}
              rows={2}
              value={draft}
              disabled={sending || !activeThread}
              onChange={(e) => handleDraftChange(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={
                targetKind === "group" && composerMode === "mention"
                  ? t("bots.composerPlaceholderMention")
                  : targetKind === "group" && composerMode === "arena"
                    ? t("bots.composerPlaceholderArena")
                    : targetKind === "group" && composerMode === "relay"
                      ? t("bots.composerPlaceholderRelay")
                      : t("bots.composerPlaceholderBot", { name: pageTitle })
              }
              className="max-h-48 min-h-[52px] w-full resize-none bg-transparent px-4 pb-2 pt-3.5 text-[14px] leading-relaxed text-fg-1 placeholder:text-fg-3/85 focus:outline-none disabled:opacity-60"
            />

            <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-2.5 pt-1">
              {/* 左侧：群聊模式切换胶囊 + 当前 Bot（或群默认 Lead Bot）交互式模型选择器 */}
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                {targetKind === "group" && group && (
                  <>
                    <div
                      role="radiogroup"
                      aria-label={t("bots.composerModeLabel")}
                      className="phi-glass-track inline-flex items-center gap-0.5 rounded-full p-0.5"
                    >
                      {(
                        [
                          {
                            mode: "mention" as const,
                            icon: AtSign,
                            label: t("bots.modes.mention"),
                            title: t("bots.modes.mentionDesc"),
                            disabled: false,
                          },
                          {
                            mode: "arena" as const,
                            icon: Swords,
                            label: t("bots.modes.arena"),
                            title:
                              groupMembers.length < 2
                                ? t("bots.groupEditor.arenaNeedsTwo")
                                : t("bots.modes.arenaDesc"),
                            disabled: groupMembers.length < 2,
                          },
                          {
                            mode: "relay" as const,
                            icon: Workflow,
                            label: t("bots.modes.relay"),
                            title: t("bots.modes.relayDesc"),
                            disabled: false,
                          },
                        ] as const
                      ).map(
                        ({ mode, icon: ModeIcon, label, title, disabled }) => {
                          const active = composerMode === mode;
                          return (
                            <button
                              key={mode}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              disabled={disabled || sending}
                              title={title}
                              onClick={() => setComposerMode(mode)}
                              className={cn(
                                "inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition-all",
                                active
                                  ? "phi-glass-pill text-fg-1"
                                  : "text-fg-2 hover:text-fg-1",
                                disabled && "cursor-not-allowed opacity-45",
                              )}
                            >
                              <ModeIcon
                                className={cn(
                                  "h-3 w-3",
                                  active && "text-action",
                                )}
                              />
                              <span>{label}</span>
                            </button>
                          );
                        },
                      )}
                    </div>

                    {composerMode === "relay" && (
                      <label className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-subtle/50 px-2 py-0.5 text-[11px] text-fg-3">
                        <span>{t("bots.composerMaxHopsLabel")}</span>
                        <select
                          aria-label={t("bots.composerMaxHopsLabel")}
                          value={composerMaxHops}
                          disabled={sending}
                          onChange={(e) =>
                            setComposerMaxHops(Number(e.target.value))
                          }
                          className="h-5 bg-transparent font-medium text-fg-1 focus:outline-none"
                        >
                          {[1, 2, 3, 4, 5].map((n) => (
                            <option key={n} value={n}>
                              {n}x
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </>
                )}

                {activeEngineBot && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        disabled={sending || savingEngine}
                        aria-label={t("bots.composerEngineSelect")}
                        className="inline-flex h-6 items-center gap-1.5 rounded-full border border-border/70 bg-subtle/55 px-2.5 text-[11px] font-medium text-fg-2 transition-colors hover:border-action/50 hover:bg-subtle hover:text-fg-1 disabled:opacity-60"
                      >
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-action/85" />
                        {targetKind === "group" && (
                          <span className="max-w-[76px] truncate text-fg-3">
                            {activeEngineBot.name} ·
                          </span>
                        )}
                        <span className="max-w-[140px] truncate text-fg-1">
                          {botEngineLabel(activeEngineId)}
                        </span>
                        {resolvedEngineModel && (
                          <span className="hidden max-w-[120px] truncate font-mono text-[10px] text-fg-3 sm:inline">
                            · {resolvedEngineModel}
                          </span>
                        )}
                        <ChevronDown className="h-3 w-3 shrink-0 text-fg-3" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent
                      side="top"
                      align="start"
                      className="phi-glass-popover min-w-[260px]"
                    >
                      <DropdownMenuLabel className="flex flex-col gap-0.5 text-[11px] font-medium text-fg-3">
                        <span className="truncate text-fg-2">
                          {targetKind === "group"
                            ? t("bots.composerLeadEngineTitle", {
                                name: activeEngineBot.name,
                              })
                            : activeEngineBot.name}
                        </span>
                        <span className="truncate font-normal text-[10.5px] text-fg-3">
                          {resolvedEngineModel
                            ? t("bots.editor.modelFollowsEngine", {
                                model: resolvedEngineModel,
                              })
                            : t("bots.editor.modelFollowsEngineDefault")}
                        </span>
                      </DropdownMenuLabel>
                      <DropdownMenuSeparator />
                      {BOT_ENGINE_OPTIONS.map((opt) => {
                        const selected = activeEngineId === opt.id;
                        const entry = engineCatalog.find(
                          (item) => item.id === opt.id,
                        );
                        return (
                          <DropdownMenuItem
                            key={opt.id}
                            aria-label={opt.label}
                            onSelect={() =>
                              void handleSelectComposerEngine(opt.id)
                            }
                            className="flex items-center justify-between gap-3 text-caption"
                          >
                            <span className="flex items-center gap-1.5">
                              <span
                                aria-hidden
                                className={cn(
                                  "h-1.5 w-1.5 rounded-full",
                                  entry?.configured
                                    ? "bg-success-text"
                                    : "bg-fg-3/40",
                                )}
                              />
                              <span>{opt.label}</span>
                            </span>
                            <span className="flex min-w-0 items-center gap-1.5">
                              {entry && (
                                <span className="max-w-[120px] truncate font-mono text-[10.5px] text-fg-3">
                                  {entry.activeModel ??
                                    t("bots.engineUnconfigured")}
                                </span>
                              )}
                              {selected && (
                                <Check className="h-3.5 w-3.5 shrink-0 text-action" />
                              )}
                            </span>
                          </DropdownMenuItem>
                        );
                      })}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </div>

              {/* 右侧：快捷键提示 + 高质感胶囊发送按钮 */}
              <div className="flex items-center gap-2">
                <span className="hidden select-none items-center gap-1 text-[11px] text-fg-3/80 sm:inline-flex">
                  <kbd className="rounded border border-border/70 bg-subtle/60 px-1 py-px font-mono text-[10px]">
                    ↵
                  </kbd>
                  <span>/</span>
                  <kbd className="rounded border border-border/70 bg-subtle/60 px-1 py-px font-mono text-[10px]">
                    ⇧↵
                  </kbd>
                </span>
                {(() => {
                  const canSend =
                    !sending && Boolean(draft.trim()) && Boolean(activeThread);
                  return (
                    <button
                      type="button"
                      disabled={!canSend}
                      onClick={() => void handleSend()}
                      className={cn(
                        "inline-flex h-8 items-center gap-1.5 rounded-full px-3.5 text-caption font-medium transition-all",
                        canSend
                          ? "phi-glass-btn-solid bg-action text-action-fg hover:bg-action-hover active:scale-[0.97]"
                          : "cursor-not-allowed border border-border/60 bg-subtle/70 text-fg-3",
                      )}
                    >
                      {sending ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <ArrowUp className="h-3.5 w-3.5" />
                      )}
                      <span>{t("bots.send")}</span>
                    </button>
                  );
                })()}
              </div>
            </div>
          </div>
        </div>
      </div>

      <BotMemoryDialog
        open={memoryOpen}
        botId={memoryBotId}
        botName={memoryBotName}
        workspaceRoot={activeThread?.workspaceRoot ?? null}
        onOpenChange={setMemoryOpen}
      />
    </div>
  );
}

// ─── 单条消息与结构化卡片渲染 ───────────────────────────────────────────────

function MessageBubble({
  message,
  allBots,
  mountedWorkspaceRoot,
  sending,
  onSelectArenaWinner,
  onContinueRelay,
  onDismissRelay,
  onPromoteToTask,
  onAppendMemory,
  onQuoteReply,
  onRetry,
  onOpenWorkspaceBoard,
}: {
  message: BotMessage;
  allBots: RouterAgent[];
  mountedWorkspaceRoot: string | null;
  sending: boolean;
  onSelectArenaWinner: (messageId: string, winnerBotId: string) => void;
  onContinueRelay: (steering?: string) => void;
  onDismissRelay: () => void;
  onPromoteToTask: (content: string, assigneeBotId: string | null) => void;
  onAppendMemory: (
    botId: string,
    scope: "global" | "workspace",
    content: string,
  ) => void;
  onQuoteReply: (content: string) => void;
  onRetry: () => void;
  onOpenWorkspaceBoard?: (workspaceRoot: string) => void;
}) {
  const { t } = useTranslation();
  const [steerText, setSteerText] = useState("");
  const [copied, setCopied] = useState(false);

  if (message.senderKind === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[82%] whitespace-pre-wrap rounded-card bg-action px-3.5 py-2.5 text-body text-action-fg shadow-v7-xs">
          {message.content}
        </div>
      </div>
    );
  }

  const bot = message.senderBotId
    ? allBots.find((b) => b.id === message.senderBotId)
    : undefined;

  const arenaAttachment = message.attachments.find(
    (a): a is Extract<BotAttachment, { kind: "arena-compare" }> =>
      a.kind === "arena-compare",
  );
  const relayAttachment = message.attachments.find(
    (a): a is Extract<BotAttachment, { kind: "relay-handoff" }> =>
      a.kind === "relay-handoff",
  );
  const routingNote = message.attachments.find(
    (a): a is Extract<BotAttachment, { kind: "routing-note" }> =>
      a.kind === "routing-note",
  );
  const executionMeta = message.attachments.find(
    (a): a is Extract<BotAttachment, { kind: "execution-meta" }> =>
      a.kind === "execution-meta",
  );

  const actionableContent =
    arenaAttachment && arenaAttachment.winnerBotId
      ? (arenaAttachment.candidates.find(
          (c) => c.botId === arenaAttachment.winnerBotId,
        )?.content ?? message.content)
      : message.content;
  const actionableBotId =
    arenaAttachment?.winnerBotId ?? message.senderBotId ?? null;
  const showActionBar =
    message.status !== "error" &&
    actionableContent.trim().length > 0 &&
    (!arenaAttachment || Boolean(arenaAttachment.winnerBotId));

  const handleCopyMessage = () => {
    void navigator.clipboard?.writeText(actionableContent).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="flex items-start gap-2.5">
      {bot ? (
        <AgentAvatar
          agentId={bot.id}
          avatar={bot.avatar}
          size={28}
          className="mt-0.5 shrink-0 rounded-full"
        />
      ) : (
        <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-subtle text-fg-2">
          <Swords className="h-3.5 w-3.5" />
        </span>
      )}

      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex flex-wrap items-center gap-2 text-caption">
          <span className="font-semibold text-fg-1">
            {message.senderName || bot?.name || "Bot"}
          </span>
          {message.hopIndex > 0 && (
            <span className="rounded bg-subtle px-1.5 py-px text-[10px] font-medium text-fg-2">
              Hop #{message.hopIndex}
            </span>
          )}
          {executionMeta && (() => {
            const trimmedModel = executionMeta.model.trim();
            const nodeLabel =
              executionMeta.nodeName.trim() || executionMeta.nodeId;
            const nodeTitle = t("bots.executionNodeTitle", { node: nodeLabel });
            return (
              <span
                title={nodeTitle}
                aria-label={`${botEngineLabel(executionMeta.engineId)}${trimmedModel ? ` ${trimmedModel}` : ""} · ${nodeTitle}`}
                className="inline-flex max-w-[240px] items-center gap-1 truncate rounded-full border border-border/60 bg-subtle/60 px-2 py-px font-mono text-[10px] text-fg-3"
              >
                <span className="shrink-0">
                  {botEngineLabel(executionMeta.engineId)}
                </span>
                {trimmedModel && (
                  <span className="truncate">· {trimmedModel}</span>
                )}
              </span>
            );
          })()}
          {message.durationMs != null && message.durationMs > 0 && (
            <span className="text-[11px] tabular-nums text-fg-3">
              {(message.durationMs / 1000).toFixed(1)}s
            </span>
          )}
        </div>

        {routingNote && (
          <div className="inline-flex items-center gap-1 rounded-control bg-subtle px-2 py-0.5 text-[11px] text-fg-3">
            <span>{routingNote.note}</span>
          </div>
        )}

        {arenaAttachment ? (
          <div className="space-y-2">
            <ArenaCompareCard
              messageId={message.id}
              candidates={arenaAttachment.candidates}
              winnerBotId={arenaAttachment.winnerBotId}
              mountedWorkspaceRoot={mountedWorkspaceRoot}
              onSelectWinner={onSelectArenaWinner}
              onOpenWorkspaceBoard={onOpenWorkspaceBoard}
            />
            {message.status === "error" && (
              <div className="flex items-center justify-between gap-3 rounded-card border border-danger/40 bg-danger/5 px-3 py-2 text-caption text-danger-text">
                <div className="flex items-center gap-2">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span>{message.content}</span>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={sending}
                  onClick={onRetry}
                  className="h-7 shrink-0 gap-1 px-2 text-caption"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>{t("bots.retry")}</span>
                </Button>
              </div>
            )}
          </div>
        ) : message.status === "error" ? (
          <div className="flex items-start justify-between gap-3 rounded-card border border-danger/40 bg-danger/5 p-3 text-caption text-danger-text">
            <div className="flex items-start gap-2">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="whitespace-pre-wrap">{message.content}</span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={sending}
              onClick={onRetry}
              className="h-7 shrink-0 gap-1 px-2 text-caption"
            >
              <RotateCcw className="h-3 w-3" />
              <span>{t("bots.retry")}</span>
            </Button>
          </div>
        ) : (
          <div className="phi-glass-card rounded-card px-3.5 py-2.5">
            <BotMarkdown content={message.content} />
          </div>
        )}

        {showActionBar && (
          <div className="flex flex-wrap items-center gap-1 text-[11px] text-fg-3">
            <button
              type="button"
              onClick={handleCopyMessage}
              className="inline-flex items-center gap-1 rounded-control px-2 py-0.5 transition-colors hover:bg-subtle hover:text-fg-1"
            >
              {copied ? (
                <Check className="h-3 w-3 text-success-text" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              <span>
                {copied ? t("bots.actions.copied") : t("bots.actions.copy")}
              </span>
            </button>

            <button
              type="button"
              onClick={() => onQuoteReply(actionableContent)}
              className="inline-flex items-center gap-1 rounded-control px-2 py-0.5 transition-colors hover:bg-subtle hover:text-fg-1"
            >
              <Quote className="h-3 w-3" />
              <span>{t("bots.actions.quote")}</span>
            </button>

            {actionableBotId && (
              <button
                type="button"
                onClick={() =>
                  onAppendMemory(actionableBotId, "global", actionableContent)
                }
                className="inline-flex items-center gap-1 rounded-control px-2 py-0.5 transition-colors hover:bg-subtle hover:text-fg-1"
              >
                <Globe className="h-3 w-3" />
                <span>{t("bots.actions.saveGlobalMemory")}</span>
              </button>
            )}

            {actionableBotId && mountedWorkspaceRoot && (
              <button
                type="button"
                onClick={() =>
                  onAppendMemory(
                    actionableBotId,
                    "workspace",
                    actionableContent,
                  )
                }
                className="inline-flex items-center gap-1 rounded-control px-2 py-0.5 transition-colors hover:bg-subtle hover:text-fg-1"
              >
                <Folder className="h-3 w-3" />
                <span>{t("bots.actions.saveWorkspaceMemory")}</span>
              </button>
            )}

            {mountedWorkspaceRoot && (
              <button
                type="button"
                onClick={() =>
                  onPromoteToTask(actionableContent, actionableBotId)
                }
                className="inline-flex items-center gap-1 rounded-control px-2 py-0.5 font-medium text-fg-2 transition-colors hover:bg-subtle hover:text-fg-1"
              >
                <ListPlus className="h-3 w-3 text-action" />
                <span>{t("bots.actions.promoteToTask")}</span>
              </button>
            )}
          </div>
        )}

        {relayAttachment && (
          <div
            className={cn(
              "space-y-2 rounded-control border px-3 py-2 text-caption",
              relayAttachment.awaitingUser
                ? "border-warning/40 bg-warning/5 text-fg-1"
                : "border-border bg-subtle/60 text-fg-2",
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Workflow className="h-3.5 w-3.5 shrink-0 text-fg-2" />
                <span>
                  Hop {relayAttachment.hop}/{relayAttachment.maxHops}
                </span>
                {relayAttachment.toBotId && (
                  <>
                    <ArrowRight className="h-3 w-3 text-fg-3" />
                    <span className="font-medium">
                      @{relayAttachment.toBotId}
                    </span>
                  </>
                )}
                <span className="text-fg-3">· {relayAttachment.note}</span>
              </div>
              {relayAttachment.awaitingUser && (
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={sending}
                    onClick={onDismissRelay}
                    className="h-7 gap-1 px-2 text-caption text-fg-2"
                  >
                    <X className="h-3 w-3" />
                    <span>{t("bots.relay.dismiss")}</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={sending}
                    onClick={() => {
                      const guidance = steerText.trim();
                      setSteerText("");
                      onContinueRelay(guidance || undefined);
                    }}
                    className="h-7 gap-1 px-2.5 text-caption"
                  >
                    <Play className="h-3 w-3" />
                    <span>{t("bots.relay.continue")}</span>
                  </Button>
                </div>
              )}
            </div>

            {relayAttachment.awaitingUser && (
              <Input
                value={steerText}
                disabled={sending}
                placeholder={t("bots.relay.steerPlaceholder")}
                onChange={(e) => setSteerText(e.target.value)}
                className="h-8 text-caption"
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function ArenaCompareCard({
  messageId,
  candidates,
  winnerBotId,
  mountedWorkspaceRoot,
  onSelectWinner,
  onOpenWorkspaceBoard,
}: {
  messageId: string;
  candidates: ArenaCandidateReply[];
  winnerBotId: string | null;
  mountedWorkspaceRoot: string | null;
  onSelectWinner: (messageId: string, winnerBotId: string) => void;
  onOpenWorkspaceBoard?: (workspaceRoot: string) => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="space-y-2.5">
      <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
        {candidates.map((cand) => {
          const isWinner = winnerBotId === cand.botId;
          return (
            <div
              key={cand.botId}
              className={cn(
                "phi-glass-card flex flex-col gap-2 rounded-card p-3 transition-all",
                isWinner && "ring-2 ring-action/60",
              )}
            >
              <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-2">
                <div className="flex min-w-0 items-center gap-2">
                  <AgentAvatar
                    agentId={cand.botId}
                    avatar={cand.botAvatar}
                    size={22}
                    className="shrink-0 rounded-full"
                  />
                  <div className="min-w-0">
                    <div className="truncate text-caption font-semibold text-fg-1">
                      {cand.botName}
                    </div>
                    <div className="truncate text-[10px] text-fg-3">
                      {cand.model || "default"}
                      {cand.durationMs > 0
                        ? ` · ${(cand.durationMs / 1000).toFixed(1)}s`
                        : ""}
                    </div>
                  </div>
                </div>
                {isWinner ? (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-action/15 px-2 py-0.5 text-[11px] font-medium text-action">
                    <Crown className="h-3 w-3" />
                    <span>{t("bots.arena.adopted")}</span>
                  </span>
                ) : !cand.error ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 shrink-0 px-2 text-[11px]"
                    onClick={() => onSelectWinner(messageId, cand.botId)}
                  >
                    {t("bots.arena.adopt")}
                  </Button>
                ) : null}
              </div>

              {cand.error ? (
                <div className="rounded bg-danger/5 p-2 text-caption text-danger-text">
                  {cand.error}
                </div>
              ) : (
                <div className="max-h-72 overflow-y-auto">
                  <BotMarkdown content={cand.content} className="text-caption" />
                </div>
              )}
            </div>
          );
        })}
      </div>

      {mountedWorkspaceRoot && onOpenWorkspaceBoard && (
        <div className="flex items-center justify-between rounded-control border border-border/70 bg-subtle/40 px-3 py-1.5 text-[11px] text-fg-2">
          <span>{t("bots.arena.worktreeHint")}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-[11px]"
            onClick={() => onOpenWorkspaceBoard(mountedWorkspaceRoot)}
          >
            {t("bots.arena.openWorkspaceBoard")}
          </Button>
        </div>
      )}
    </div>
  );
}
