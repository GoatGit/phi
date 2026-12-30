import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  Copy,
  Folder,
  GoldenFinger,
  Loader2,
  MessageSquarePlus,
  Quote,
  RefreshCw,
  RotateCcw,
  Square,
  Trash2,
} from "@/components/icons/phiIconSet";
import { toast } from "sonner";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { AgentAvatar } from "@/components/tasks/AgentAvatar";
import { BotMarkdown } from "@/components/bots/BotMarkdown";
import { BotMemoryDialog } from "@/components/bots/BotMemoryDialog";
import { VoiceInputButton } from "@/components/bots/VoiceInputButton";
import {
  DistillTaskCard,
  type DistillTaskConfirmPayload,
} from "@/components/bots/DistillTaskCard";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  formatRemotePeerError,
  netApi,
  type RemoteBotItem,
  type RemoteEngineEntry,
  type RemoteWorkspaceItem,
} from "@/lib/api/net";
import type { TaskDistillDraft } from "@/lib/api/bots";
import { shortMachineName } from "@/hooks/useRemoteNodes";
import { botEngineLabel } from "@/components/bots/BotEditorDialog";
import {
  getBotState,
  patchBotState,
  useRemoteBotState,
} from "@/components/net/remoteChatStore";
import {
  AttachmentChipsRow,
  ComposerPlusMenu,
} from "@/components/bots/ComposerPlusMenu";
import { SlashCommandMenu } from "@/components/bots/SlashCommandMenu";
import {
  TaskConfirmCard,
  type TaskConfirmResult,
} from "@/components/bots/TaskConfirmCard";
import {
  formatAttachmentsForPrompt,
  parseSlashTaskInput,
  pathBasename,
  registerComposerFileDropHandler,
  SLASH_TASK_COMMANDS,
  type ComposerAttachment,
  type ParsedTaskDraft,
} from "@/components/bots/taskCommands";
import { parseBlueprintFromText, stripBlueprintBlock } from "@/lib/api/autogov";
import { taskSpecsApi } from "@/lib/api/taskSpecs";
import { cn } from "@/lib/utils";

interface RemoteThreadSummary {
  id: string;
  title: string;
  workspaceRoot?: string | null;
  updatedAt: number;
}

export function RemoteBotChatView({
  bot,
  remoteWorkspaces,
  preferredThreadId = null,
  onConsumedPreferredThread,
}: {
  bot: RemoteBotItem;
  remoteWorkspaces?: RemoteWorkspaceItem[];
  preferredThreadId?: string | null;
  onConsumedPreferredThread?: () => void;
}) {
  const storeKey = `${bot.nodeId}:${bot.id}`;
  const { messages, threadId, workspaceRoot, sending, activeRequestId } =
    useRemoteBotState(storeKey);
  const mountedRoot = workspaceRoot ?? null;
  const setMountedRoot = useCallback(
    (nextRoot: string | null) => {
      patchBotState(storeKey, (prev) => ({
        ...prev,
        workspaceRoot: nextRoot,
      }));
    },
    [storeKey],
  );
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [slashIndex, setSlashIndex] = useState(0);
  const [pendingTaskDraft, setPendingTaskDraft] =
    useState<ParsedTaskDraft | null>(null);
  const [taskSubmitting, setTaskSubmitting] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // P0: 远程话题持久化与工作区挂载
  const [threads, setThreads] = useState<RemoteThreadSummary[]>([]);
  const [fetchedWorkspaces, setFetchedWorkspaces] = useState<
    RemoteWorkspaceItem[] | null
  >(null);
  const [wsLoading, setWsLoading] = useState(false);
  const [wsError, setWsError] = useState<string | null>(null);
  const [wsBranch, setWsBranch] = useState<string | null>(null);

  // P0: 右键 3 项菜单 & 提炼为任务
  const [selectionMenu, setSelectionMenu] = useState<{
    x: number;
    y: number;
    text: string;
  } | null>(null);
  const [distillState, setDistillState] = useState<{
    sourceText: string;
    draft: TaskDistillDraft;
    distilling: boolean;
  } | null>(null);
  const [distillSubmitting, setDistillSubmitting] = useState(false);
  const [distillReceipt, setDistillReceipt] = useState<{
    id: string;
    title: string;
    held: boolean;
    autoStarted: boolean;
  } | null>(null);
  const distillSeqRef = useRef(0);

  // P1: 远程记忆弹窗 & 引擎/模型切换
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [engines, setEngines] = useState<RemoteEngineEntry[]>([]);
  const [selectedEngine, setSelectedEngine] = useState(
    bot.appId || "antigravity",
  );
  const [selectedModel, setSelectedModel] = useState<string>("");

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const botKeyRef = useRef(storeKey);
  botKeyRef.current = storeKey;
  const threadLoadSeqRef = useRef(0);
  const msgLoadSeqRef = useRef(0);
  const wsReqRef = useRef(0);
  const mountActionSeqRef = useRef(0);
  const preferredThreadIdRef = useRef<string | null>(preferredThreadId);
  preferredThreadIdRef.current = preferredThreadId;
  const machineLabel = shortMachineName(bot.nodeName);

  const fallbackWorkspaces = useMemo(
    () => (remoteWorkspaces ?? []).filter((ws) => ws.nodeId === bot.nodeId),
    [bot.nodeId, remoteWorkspaces],
  );
  const workspaces = useMemo(
    () =>
      fetchedWorkspaces && fetchedWorkspaces.length > 0
        ? fetchedWorkspaces
        : fetchedWorkspaces !== null && fallbackWorkspaces.length === 0
          ? fetchedWorkspaces
          : fallbackWorkspaces,
    [fallbackWorkspaces, fetchedWorkspaces],
  );

  const loadWorkspaces = useCallback(async () => {
    const seq = ++wsReqRef.current;
    setWsLoading(true);
    setWsError(null);
    try {
      const res = await netApi.remoteWorkspaces(bot.nodeId);
      if (seq !== wsReqRef.current) return;
      if (res.ok) {
        setFetchedWorkspaces(res.workspaces);
        setWsError(null);
      } else {
        setWsError(formatRemotePeerError(res.error, "获取远端工作区失败"));
      }
    } catch (err) {
      if (seq !== wsReqRef.current) return;
      setWsError(formatRemotePeerError(err, "获取远端工作区失败"));
    } finally {
      if (seq === wsReqRef.current) setWsLoading(false);
    }
  }, [bot.nodeId]);

  const loadThreads = useCallback(async () => {
    const seq = ++threadLoadSeqRef.current;
    const keyAtStart = storeKey;
    try {
      const list = (await netApi.remoteThreadList(
        bot.nodeId,
        "bot",
        bot.id,
      )) as RemoteThreadSummary[];
      if (
        seq !== threadLoadSeqRef.current ||
        botKeyRef.current !== keyAtStart
      ) {
        return [];
      }
      setThreads(list ?? []);
      return list ?? [];
    } catch {
      return [];
    }
  }, [bot.id, bot.nodeId, storeKey]);

  const loadThreadMessages = useCallback(
    async (tid: string) => {
      const seq = ++msgLoadSeqRef.current;
      const keyAtStart = storeKey;
      try {
        const list = await netApi.remoteThreadMessages(bot.nodeId, tid);
        if (seq !== msgLoadSeqRef.current || botKeyRef.current !== keyAtStart) {
          return;
        }
        patchBotState(keyAtStart, (prev) => ({
          threadId: tid,
          sending:
            prev.threadId === tid && prev.activeRequestId
              ? prev.sending
              : false,
          activeRequestId: prev.threadId === tid ? prev.activeRequestId : null,
          messages: list.map((m) => ({
            id: m.id,
            role:
              m.senderKind === "user"
                ? "user"
                : m.status === "error"
                  ? "error"
                  : "assistant",
            content: m.content,
            attachments: (m as { attachments?: unknown[] }).attachments,
            elapsedMs: m.durationMs ?? undefined,
          })),
        }));
      } catch (err) {
        if (seq !== msgLoadSeqRef.current || botKeyRef.current !== keyAtStart) {
          return;
        }
        toast.error(formatRemotePeerError(err, "加载远端话题失败"));
      }
    },
    [bot.nodeId, storeKey],
  );

  useEffect(() => {
    let cancelled = false;
    threadLoadSeqRef.current++;
    msgLoadSeqRef.current++;
    wsReqRef.current++;
    distillSeqRef.current++;
    const mountSeqAtStart = mountActionSeqRef.current;
    setSelectedEngine(bot.appId || "antigravity");
    setSelectedModel("");
    setThreads([]);
    setFetchedWorkspaces(null);
    setWsError(null);
    setEngines([]);
    setWsBranch(null);
    setDraft("");
    setAttachments([]);
    setPendingTaskDraft(null);
    setDistillState(null);
    setDistillReceipt(null);
    setDistillSubmitting(false);
    setTaskSubmitting(false);
    setSelectionMenu(null);

    const existingThreadId = getBotState(storeKey).threadId;
    void loadThreads().then((list) => {
      if (cancelled) return;
      const targetPreferred = preferredThreadIdRef.current;
      const currentThreadId = getBotState(storeKey).threadId;
      const allowMountSync = mountActionSeqRef.current === mountSeqAtStart;
      if (targetPreferred) {
        const matched = list.find((t) => t.id === targetPreferred);
        if (matched && allowMountSync)
          setMountedRoot(matched.workspaceRoot ?? null);
      } else if (!existingThreadId && !currentThreadId && list.length > 0) {
        if (allowMountSync) setMountedRoot(list[0].workspaceRoot ?? null);
        void loadThreadMessages(list[0].id);
      } else if (currentThreadId) {
        const matched = list.find((t) => t.id === currentThreadId);
        if (matched && allowMountSync)
          setMountedRoot(matched.workspaceRoot ?? null);
      }
    });
    void loadWorkspaces();
    void netApi
      .remoteEngines(bot.nodeId)
      .then((res) => {
        if (!cancelled && res.ok) setEngines(res.engines);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bot.id, bot.nodeId, storeKey]);

  useEffect(() => {
    if (!preferredThreadId) return;
    let cancelled = false;
    void loadThreadMessages(preferredThreadId).finally(() => {
      if (!cancelled) onConsumedPreferredThread?.();
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preferredThreadId, storeKey]);

  useEffect(() => {
    let cancelled = false;
    if (!mountedRoot) {
      setWsBranch(null);
      return;
    }
    void netApi
      .peerCall<{ status?: { branch?: string | null } }>(
        bot.nodeId,
        "bot.workspace_status",
        { root: mountedRoot },
      )
      .then((res) => {
        if (!cancelled) setWsBranch(res.status?.branch ?? null);
      })
      .catch(() => {
        if (!cancelled) setWsBranch(null);
      });
    return () => {
      cancelled = true;
    };
  }, [bot.nodeId, mountedRoot]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, sending]);

  useEffect(() => {
    if (!selectionMenu) return;
    const close = () => setSelectionMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
    };
  }, [selectionMenu]);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedId(null), 1500);
    } catch {
      toast.error("复制失败");
    }
  };

  const handleNewThread = async () => {
    if (sending) return;
    const keyAtStart = storeKey;
    try {
      const res = await netApi.peerCall<{ thread: RemoteThreadSummary }>(
        bot.nodeId,
        "thread.create",
        {
          targetKind: "bot",
          targetId: bot.id,
          workspaceRoot: mountedRoot,
        },
      );
      if (botKeyRef.current !== keyAtStart) return;
      patchBotState(keyAtStart, () => ({
        messages: [],
        threadId: res.thread.id,
        sending: false,
        activeRequestId: null,
      }));
      void loadThreads();
    } catch {
      if (botKeyRef.current !== keyAtStart) return;
      patchBotState(keyAtStart, () => ({
        messages: [],
        threadId: null,
        sending: false,
        activeRequestId: null,
      }));
    }
  };

  const handleDeleteThread = async (tid: string) => {
    const keyAtStart = storeKey;
    try {
      await netApi.peerCall(bot.nodeId, "thread.delete", { threadId: tid });
      if (botKeyRef.current !== keyAtStart) return;
      const list = await loadThreads();
      if (botKeyRef.current !== keyAtStart) return;
      if (getBotState(keyAtStart).threadId === tid) {
        if (list.length > 0) void loadThreadMessages(list[0].id);
        else {
          patchBotState(keyAtStart, () => ({
            messages: [],
            threadId: null,
            sending: false,
            activeRequestId: null,
          }));
        }
      }
    } catch (err) {
      if (botKeyRef.current === keyAtStart) {
        toast.error(formatRemotePeerError(err, "删除话题失败"));
      }
    }
  };

  const handleMountWorkspace = async (root: string | null) => {
    const prev = getBotState(storeKey).workspaceRoot ?? null;
    const actionSeq = ++mountActionSeqRef.current;
    setMountedRoot(root);
    const activeTid = getBotState(storeKey).threadId;
    if (!activeTid) return;
    try {
      await netApi.peerCall(bot.nodeId, "thread.mount_workspace", {
        threadId: activeTid,
        workspaceRoot: root,
      });
      if (actionSeq !== mountActionSeqRef.current) return;
      void loadThreads();
    } catch (err) {
      if (actionSeq !== mountActionSeqRef.current) return;
      const raw = err instanceof Error ? err.message : String(err ?? "");
      if (raw.includes("thread-not-found")) {
        patchBotState(storeKey, (cur) => ({
          ...cur,
          threadId: null,
          workspaceRoot: root,
        }));
        toast.info("原远端话题已不存在，后续消息将在新话题中使用该工作区");
        return;
      }
      setMountedRoot(prev);
      toast.error(formatRemotePeerError(err, "挂载工作区失败"));
    }
  };

  const handleStop = () => {
    if (!activeRequestId) return;
    void netApi
      .remoteRunCancel(bot.nodeId, activeRequestId)
      .catch((err) => toast.error(formatRemotePeerError(err, "停止失败")));
  };

  const sendPrompt = async (
    text: string,
    opts?: { appendUserTurn?: boolean; removeErrorId?: string },
  ) => {
    const clean = text.trim();
    if (!clean || getBotState(storeKey).sending) return;
    const reqId = `bot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    patchBotState(storeKey, (prev) => {
      const base = opts?.removeErrorId
        ? prev.messages.filter((m) => m.id !== opts.removeErrorId)
        : prev.messages;
      return {
        ...prev,
        sending: true,
        activeRequestId: reqId,
        messages:
          opts?.appendUserTurn === false
            ? base
            : [
                ...base,
                { id: `u-${Date.now()}`, role: "user", content: clean },
              ],
      };
    });

    try {
      const res = await netApi.remoteBotInvoke({
        nodeId: bot.nodeId,
        appId: selectedEngine || bot.appId || "antigravity",
        botId: bot.id,
        model: selectedModel || null,
        prompt: clean,
        requestId: reqId,
        threadId: getBotState(storeKey).threadId,
        workspaceRoot: getBotState(storeKey).workspaceRoot ?? null,
      });
      patchBotState(storeKey, (prev) => {
        if (prev.activeRequestId !== reqId) return prev;
        return {
          ...prev,
          sending: false,
          activeRequestId: null,
          threadId: res.threadId ?? prev.threadId,
          messages: [
            ...prev.messages,
            {
              id: `a-${Date.now()}`,
              role: "assistant",
              content: res.text,
              model: res.model,
              elapsedMs: res.elapsedMs,
            },
          ],
        };
      });
      void loadThreads();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      patchBotState(storeKey, (prev) => {
        if (prev.activeRequestId !== reqId) return prev;
        return {
          ...prev,
          sending: false,
          activeRequestId: null,
          messages: [
            ...prev.messages,
            {
              id: `e-${Date.now()}`,
              role: "error",
              content: msg,
              promptForRetry: clean,
            },
          ],
        };
      });
    }
  };

  const handleSend = (overrideText?: string) => {
    const raw = overrideText ?? draft;
    const trimmed = raw.trim();
    if ((!trimmed && attachments.length === 0) || sending) return;
    if (!overrideText) {
      const parsed = parseSlashTaskInput(trimmed);
      if (parsed) {
        setPendingTaskDraft({
          ...parsed,
          prompt: [parsed.prompt, formatAttachmentsForPrompt(attachments)]
            .filter(Boolean)
            .join("\n\n"),
        });
        // 保留草稿与附件，避免用户取消确认卡片时丢失输入。
        return;
      }
    }
    const attBlock =
      !overrideText && attachments.length > 0
        ? formatAttachmentsForPrompt(attachments)
        : "";
    const text = attBlock
      ? trimmed
        ? `${attBlock}\n\n${trimmed}`
        : attBlock
      : trimmed;
    if (!overrideText) {
      setDraft("");
      setAttachments([]);
    }
    void sendPrompt(text);
  };

  const handleDistill = useCallback(
    async (sourceText: string) => {
      const wsRoot = mountedRoot ?? workspaces[0]?.root ?? null;
      if (!wsRoot) {
        toast.error("请先在远端挂载工作区");
        return;
      }
      const trimmed = sourceText.trim();
      if (!trimmed) return;
      const firstLine =
        trimmed
          .split("\n")
          .map((l) => l.trim().replace(/^#+\s*/, ""))
          .find((l) => l.length > 0) ?? bot.name;
      const seq = ++distillSeqRef.current;
      setPendingTaskDraft(null);
      setDistillReceipt(null);
      setDistillState({
        sourceText: trimmed,
        draft: {
          title: firstLine.slice(0, 48),
          goal: trimmed.slice(0, 320),
          scope: "",
          nonGoals: "",
          acceptance: [],
          openQuestions: [],
          usedLlm: false,
        },
        distilling: trimmed.length >= 30,
      });
      if (trimmed.length < 30) return;
      try {
        const res = await netApi.peerCall<{ draft: TaskDistillDraft }>(
          bot.nodeId,
          "bot.distill_task",
          { content: trimmed, botId: bot.id },
          60_000,
        );
        if (distillSeqRef.current !== seq) return;
        setDistillState((prev) =>
          prev ? { ...prev, draft: res.draft, distilling: false } : null,
        );
      } catch {
        if (distillSeqRef.current !== seq) return;
        toast.info("远端提炼暂不可用，已使用本地草稿预填");
        setDistillState((prev) =>
          prev ? { ...prev, distilling: false } : null,
        );
      }
    },
    [bot.id, bot.name, bot.nodeId, mountedRoot, workspaces],
  );

  const handleConfirmDistill = async (payload: DistillTaskConfirmPayload) => {
    const wsRoot = mountedRoot ?? workspaces[0]?.root ?? null;
    if (!wsRoot || !distillState) return;
    const keyAtStart = storeKey;
    setDistillSubmitting(true);
    try {
      const res = await netApi.peerCall<{
        detail: { task: { id: string; title: string } };
        heldForQuestions: boolean;
        autoStarted: boolean;
      }>(
        bot.nodeId,
        "bot.promote_task",
        {
          workspaceRoot: wsRoot,
          title: payload.title,
          content: distillState.sourceText,
          goal: payload.goal || null,
          scope: payload.scope || null,
          nonGoals: payload.nonGoals || null,
          acceptance: payload.acceptance,
          openQuestions: payload.openQuestions,
          decisions: payload.decisions,
          assigneeBotId: payload.assigneeBotId ?? bot.id,
          autoStart: payload.autoStart,
        },
        30_000,
      );
      if (botKeyRef.current !== keyAtStart) return;
      setDistillState(null);
      setDistillReceipt({
        id: res.detail.task.id,
        title: res.detail.task.title,
        held: res.heldForQuestions,
        autoStarted: res.autoStarted,
      });
      toast.success(
        res.heldForQuestions
          ? `已在 ${machineLabel} 暂缓建卡 ${res.detail.task.id}`
          : res.autoStarted
            ? `已在 ${machineLabel} 创建并执行 ${res.detail.task.id}`
            : `已在 ${machineLabel} 创建 ${res.detail.task.id}`,
      );
    } catch (err) {
      if (botKeyRef.current !== keyAtStart) return;
      toast.error(formatRemotePeerError(err, "建卡失败"));
    } finally {
      if (botKeyRef.current === keyAtStart) setDistillSubmitting(false);
    }
  };

  const handleConfirmTask = async (result: TaskConfirmResult) => {
    const keyAtStart = storeKey;
    setTaskSubmitting(true);
    try {
      await taskSpecsApi.create(
        {
          title: result.title,
          prompt: result.prompt,
          triggerKind: result.triggerKind,
          pattern: "solo",
          targetKind: "bot",
          targetId: bot.id,
          participantBotIds: [bot.id],
          workspaceRoot: mountedRoot,
          scheduleExpr:
            result.triggerKind === "timer" ? result.scheduleExpr : null,
          signalSource:
            result.triggerKind === "signal" ? result.signalSource : null,
          signalFilter:
            result.triggerKind === "signal" ? result.signalFilter : null,
          threadPolicy: result.threadPolicy,
          maxHops: null,
        },
        bot.nodeId,
      );
      if (botKeyRef.current !== keyAtStart) return;
      toast.success(`已在 ${machineLabel} 创建任务「${result.title}」`);
      setPendingTaskDraft(null);
      setDraft("");
      setAttachments([]);
    } catch (err) {
      if (botKeyRef.current !== keyAtStart) return;
      toast.error(formatRemotePeerError(err, "创建任务失败"));
    } finally {
      if (botKeyRef.current === keyAtStart) setTaskSubmitting(false);
    }
  };

  const quoteToDraft = (text: string) => {
    const excerpt = text
      .split(/\r\n?|\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .join("\n> ")
      .slice(0, 600);
    if (!excerpt) return;
    setDraft((prev) => (prev ? `${prev}\n> ${excerpt}\n` : `> ${excerpt}\n`));
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const lastMsg = messages[messages.length - 1];
  const showQuickReplies =
    !sending &&
    !draft.trim() &&
    attachments.length === 0 &&
    lastMsg?.role === "assistant";

  const slashMenuQuery =
    !pendingTaskDraft && /^\/[a-zA-Z]*$/.test(draft.trimStart())
      ? draft.trimStart()
      : null;
  const activeWsName =
    workspaces.find((w) => w.root === mountedRoot)?.name ??
    (mountedRoot ? pathBasename(mountedRoot) : null);

  useEffect(
    () =>
      registerComposerFileDropHandler(() => {
        toast.info(
          "远端对话暂不支持直接附加本地文件，请粘贴文本或使用远端技能。",
        );
      }),
    [],
  );

  return (
    <div data-bot-chat-pane className="flex h-full min-h-0 flex-col bg-canvas">
      <AppPageHeader
        title={
          <span className="flex items-center gap-2">
            <AgentAvatar
              agentId={bot.id}
              avatar={bot.avatar}
              size={24}
              className="rounded-[24%]"
            />
            <span>{bot.name}</span>
            <span className="rounded bg-subtle px-1.5 py-0.5 text-[10.5px] font-normal text-fg-3">
              {machineLabel}
            </span>
          </span>
        }
        actions={
          <div className="flex items-center gap-1.5">
            {/* 挂载工作区 */}
            <DropdownMenu
              onOpenChange={(open) => {
                if (open && (workspaces.length === 0 || wsError)) {
                  void loadWorkspaces();
                }
              }}
            >
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-[11.5px]"
                >
                  <Folder className="me-1 h-3.5 w-3.5 text-fg-3" />
                  <span className="max-w-[120px] truncate">
                    {activeWsName ?? "挂载工作区"}
                  </span>
                  {wsBranch && (
                    <span className="ms-1 text-[10.5px] text-fg-3">
                      {wsBranch}
                    </span>
                  )}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60">
                <DropdownMenuLabel className="text-[11px] text-fg-3">
                  远端工作区（{machineLabel}）
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                {mountedRoot && (
                  <DropdownMenuItem
                    onSelect={() => void handleMountWorkspace(null)}
                  >
                    解除挂载
                  </DropdownMenuItem>
                )}
                {wsLoading && workspaces.length === 0 ? (
                  <DropdownMenuItem disabled>
                    <Loader2 className="me-2 h-3.5 w-3.5 animate-spin" />
                    加载工作区中…
                  </DropdownMenuItem>
                ) : workspaces.length === 0 ? (
                  <>
                    <DropdownMenuItem disabled>
                      <span className="truncate">
                        {wsError ? wsError : "暂无可选工作区"}
                      </span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={(e) => {
                        e.preventDefault();
                        void loadWorkspaces();
                      }}
                    >
                      <RefreshCw className="me-2 h-3.5 w-3.5 text-fg-3" />
                      重新加载工作区
                    </DropdownMenuItem>
                  </>
                ) : (
                  <>
                    {workspaces.map((ws) => (
                      <DropdownMenuItem
                        key={ws.root}
                        onSelect={() => void handleMountWorkspace(ws.root)}
                      >
                        <Folder className="me-2 h-3.5 w-3.5 text-fg-3" />
                        <span className="truncate">{ws.name}</span>
                        {mountedRoot === ws.root && (
                          <Check className="ms-auto h-3.5 w-3.5 text-action" />
                        )}
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onSelect={(e) => {
                        e.preventDefault();
                        void loadWorkspaces();
                      }}
                    >
                      <RefreshCw
                        className={cn(
                          "me-2 h-3.5 w-3.5 text-fg-3",
                          wsLoading && "animate-spin",
                        )}
                      />
                      刷新工作区列表
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>

            {/* 记忆查看/微调（复用本机 BotMemoryDialog） */}
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-[11.5px]"
              onClick={() => setMemoryOpen(true)}
            >
              <BookOpen className="me-1 h-3.5 w-3.5" />
              记忆
            </Button>

            {/* 远端历史话题 */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-[11.5px]"
                >
                  <MessageSquarePlus className="me-1 h-3.5 w-3.5" />
                  话题
                  {threads.length > 0 && (
                    <span className="ms-1 text-[10.5px] text-fg-3">
                      {threads.length}
                    </span>
                  )}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64">
                <DropdownMenuItem onSelect={() => void handleNewThread()}>
                  <MessageSquarePlus className="me-2 h-3.5 w-3.5" />
                  新建话题
                </DropdownMenuItem>
                {threads.length > 0 && <DropdownMenuSeparator />}
                {threads.slice(0, 12).map((th) => (
                  <DropdownMenuItem
                    key={th.id}
                    className="group flex items-center justify-between gap-2"
                    onSelect={() => {
                      distillSeqRef.current++;
                      setDistillState(null);
                      setDistillReceipt(null);
                      setSelectionMenu(null);
                      setMountedRoot(th.workspaceRoot ?? null);
                      void loadThreadMessages(th.id);
                    }}
                  >
                    <span
                      className={cn(
                        "truncate text-[12px]",
                        th.id === threadId && "font-medium text-fg-1",
                      )}
                    >
                      {th.title || "未命名话题"}
                    </span>
                    <button
                      type="button"
                      aria-label="删除话题"
                      className="rounded p-0.5 text-fg-3 opacity-0 hover:bg-subtle hover:text-danger-text group-hover:opacity-100"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeleteThread(th.id);
                      }}
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        }
      />

      <div
        className="flex-1 overflow-y-auto px-6 py-5"
        onScroll={() => selectionMenu && setSelectionMenu(null)}
        onContextMenu={(e) => {
          const sel = window.getSelection();
          const selected = sel?.toString().trim() ?? "";
          if (!selected) return;
          const anchorEl =
            sel?.anchorNode instanceof Element
              ? sel.anchorNode
              : sel?.anchorNode?.parentElement;
          if (!anchorEl?.closest("[data-message-body]")) return;
          e.preventDefault();
          const x = Math.min(e.clientX, window.innerWidth - 156);
          const y = Math.min(e.clientY, window.innerHeight - 116);
          setSelectionMenu({
            x: Math.max(8, x),
            y: Math.max(8, y),
            text: selected,
          });
        }}
      >
        <div data-tui-stream className="mx-auto flex max-w-3xl flex-col gap-4">
          {messages.length === 0 ? (
            <div className="flex flex-col items-center gap-3 py-16 text-center">
              <AgentAvatar
                agentId={bot.id}
                avatar={bot.avatar}
                size={48}
                className="rounded-[24%]"
              />
              <p className="text-[14px] font-medium text-fg-1">
                {bot.name}（{machineLabel}）
              </p>
              {bot.description && (
                <p className="max-w-md text-[12.5px] text-fg-3">
                  {bot.description}
                </p>
              )}
            </div>
          ) : (
            messages.map((m) => (
              <div
                key={m.id}
                data-tui-user-row={m.role === "user" ? "" : undefined}
                data-tui-bot-row={m.role === "assistant" ? "" : undefined}
                className={
                  m.role === "user"
                    ? "flex justify-end"
                    : "flex items-start gap-2.5"
                }
              >
                {m.role !== "user" && (
                  <AgentAvatar
                    agentId={bot.id}
                    avatar={bot.avatar}
                    size={26}
                    className="mt-0.5 shrink-0 rounded-[24%]"
                  />
                )}
                <div
                  data-tui-user-msg={m.role === "user" ? "" : undefined}
                  data-tui-bot-body={m.role === "assistant" ? "" : undefined}
                  className={
                    m.role === "user"
                      ? "max-w-[78%] whitespace-pre-wrap rounded-2xl bg-selected px-4 py-2.5 text-[13.5px] text-fg-1"
                      : m.role === "error"
                        ? "max-w-[85%] rounded-panel border border-danger bg-danger-soft px-3.5 py-2.5 text-[12.5px] text-danger-text"
                        : "min-w-0 max-w-[88%] flex-1 text-[13.5px] text-fg-1"
                  }
                >
                  {m.role === "assistant" ? (
                    (() => {
                      const cleanText = stripBlueprintBlock(m.content);
                      const bp = parseBlueprintFromText(m.content);
                      return (
                        <>
                          <div data-message-body>
                            <BotMarkdown content={cleanText} />
                          </div>
                          {bp && (
                            <div className="mt-2 rounded-panel border border-border bg-subtle px-3 py-2 text-[11.5px] text-fg-2">
                              远端建队蓝图：{bp.summary}（{bp.bots.length} Bot ·{" "}
                              {bp.groups.length} 群，请在该节点本地确认创建）
                            </div>
                          )}
                          <div className="mt-1.5 flex items-center gap-2 text-[11px] text-fg-3">
                            <button
                              type="button"
                              onClick={() => void handleCopy(m.id, cleanText)}
                              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-subtle hover:text-fg-1"
                            >
                              {copiedId === m.id ? (
                                <Check className="h-3 w-3" />
                              ) : (
                                <Copy className="h-3 w-3" />
                              )}
                              <span>
                                {copiedId === m.id ? "已复制" : "复制"}
                              </span>
                            </button>
                            <button
                              type="button"
                              onClick={() => quoteToDraft(cleanText)}
                              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-subtle hover:text-fg-1"
                            >
                              <Quote className="h-3 w-3" />
                              <span>引用追问</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDistill(cleanText)}
                              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium text-fg-2 hover:bg-subtle hover:text-fg-1"
                            >
                              <GoldenFinger className="h-3 w-3 text-action" />
                              <span>金手指 · 提炼任务</span>
                            </button>
                          </div>
                        </>
                      );
                    })()
                  ) : m.role === "error" ? (
                    <div className="space-y-2">
                      <p className="whitespace-pre-wrap">{m.content}</p>
                      {m.promptForRetry && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={sending}
                          onClick={() =>
                            void sendPrompt(m.promptForRetry!, {
                              appendUserTurn: false,
                              removeErrorId: m.id,
                            })
                          }
                          className="h-6 px-2 text-[11px]"
                        >
                          <RotateCcw className="me-1 h-3 w-3" />
                          重试
                        </Button>
                      )}
                    </div>
                  ) : (
                    m.content
                  )}
                </div>
              </div>
            ))
          )}
          {sending && (
            <div className="flex items-center gap-2 text-[12.5px] text-fg-3">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>{bot.name} 正在思考…</span>
            </div>
          )}
          <div ref={bottomRef} />
        </div>
      </div>

      <div
        data-tui-dock
        className="border-t border-border bg-surface px-6 py-3"
      >
        <div
          data-tui-dock-inner
          className="phi-composer mx-auto max-w-3xl rounded-panel border border-border bg-surface px-3.5 py-2.5"
        >
          {distillReceipt && !distillState && (
            <div className="mb-2 flex items-center justify-between gap-2 rounded-control border border-border bg-subtle px-3 py-1.5 text-[12px]">
              <div className="flex min-w-0 items-center gap-2">
                <Check className="h-3.5 w-3.5 shrink-0 text-action-text" />
                <span className="font-mono text-[11px] font-medium text-fg-1">
                  {distillReceipt.id}
                </span>
                <span className="truncate text-fg-2">
                  {distillReceipt.title}
                </span>
                <span className="shrink-0 rounded bg-surface px-1.5 py-0.5 text-[10.5px] text-fg-3">
                  {distillReceipt.held
                    ? "待补充问题"
                    : distillReceipt.autoStarted
                      ? "后台执行中"
                      : "已创建"}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setDistillReceipt(null)}
                className="text-fg-3 hover:text-fg-1"
              >
                ×
              </button>
            </div>
          )}
          {distillState && (
            <DistillTaskCard
              draft={distillState.draft}
              distilling={distillState.distilling}
              submitting={distillSubmitting}
              availableBots={[{ id: bot.id, name: bot.name }]}
              defaultAssigneeBotId={bot.id}
              onConfirm={(p) => void handleConfirmDistill(p)}
              onCancel={() => {
                distillSeqRef.current++;
                setDistillState(null);
              }}
            />
          )}
          {slashMenuQuery !== null && (
            <SlashCommandMenu
              query={slashMenuQuery}
              activeIndex={slashIndex}
              onSelect={(def) => {
                setDraft(`${def.command} `);
                setSlashIndex(0);
              }}
            />
          )}
          {pendingTaskDraft && (
            <TaskConfirmCard
              initial={pendingTaskDraft}
              targetKind="bot"
              defaultTargetBotId={bot.id}
              submitting={taskSubmitting}
              onConfirm={(res) => void handleConfirmTask(res)}
              onCancel={() => setPendingTaskDraft(null)}
            />
          )}
          <AttachmentChipsRow
            attachments={attachments}
            onRemove={(id) =>
              setAttachments((prev) => prev.filter((x) => x.id !== id))
            }
          />
          <div data-tui-input-row className="flex items-start">
            <span data-tui-prompt aria-hidden className="hidden">
              &gt;
            </span>
            <textarea
              ref={textareaRef}
              rows={2}
              value={draft}
              disabled={sending}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (slashMenuQuery !== null) {
                  const q = slashMenuQuery.trim().toLowerCase();
                  const matched = SLASH_TASK_COMMANDS.filter((c) =>
                    c.command.startsWith(q),
                  );
                  if (matched.length > 0) {
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setSlashIndex((i) => (i + 1) % matched.length);
                      return;
                    }
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setSlashIndex(
                        (i) => (i - 1 + matched.length) % matched.length,
                      );
                      return;
                    }
                    if (
                      e.key === "Tab" ||
                      (e.key === "Enter" &&
                        !e.shiftKey &&
                        !parseSlashTaskInput(draft))
                    ) {
                      e.preventDefault();
                      setDraft(
                        `${matched[slashIndex % matched.length].command} `,
                      );
                      setSlashIndex(0);
                      return;
                    }
                  }
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  e.preventDefault();
                  handleSend();
                }
              }}
              aria-label={`给 ${bot.name} 发消息`}
              placeholder={`给 ${bot.name} 发消息…（输入 / 创建任务）`}
              className="w-full resize-none bg-transparent text-[13.5px] text-fg-1 placeholder:text-fg-3 focus:outline-none"
            />
          </div>
          <div
            data-tui-composer-bar
            className="mt-2 flex flex-wrap items-center justify-between gap-2"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <ComposerPlusMenu
                nodeId={bot.nodeId}
                disabled={sending}
                onAdd={(items) => setAttachments((prev) => [...prev, ...items])}
              />
              {/* P1: 远端引擎 / 模型二级菜单 */}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 rounded-full border border-border bg-subtle px-2.5 py-0.5 text-[11px] text-fg-2 hover:text-fg-1"
                  >
                    <span>
                      {botEngineLabel(selectedEngine)}
                      {selectedModel ? ` · ${selectedModel}` : ""}
                    </span>
                    <ChevronDown className="h-3 w-3 opacity-60" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-52">
                  <DropdownMenuLabel className="text-[11px] text-fg-3">
                    {machineLabel} 引擎与模型
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  {engines.length === 0 ? (
                    <div className="px-2 py-2 text-[11.5px] text-fg-3">
                      暂无可用引擎
                    </div>
                  ) : (
                    engines.map((eng) => (
                      <DropdownMenuSub key={eng.id}>
                        <DropdownMenuSubTrigger className="text-[12px]">
                          <span className="flex min-w-0 flex-col">
                            <span className="truncate">
                              {eng.label || botEngineLabel(eng.id)}
                            </span>
                            {eng.configured && (
                              <span className="max-w-[160px] truncate text-[9.5px] leading-tight text-fg-3">
                                {eng.isRouted && eng.routeLabel
                                  ? `已接路由：${eng.routeLabel}`
                                  : "未接路由 · 远端直连"}
                              </span>
                            )}
                          </span>
                        </DropdownMenuSubTrigger>
                        <DropdownMenuSubContent className="max-h-60 overflow-y-auto">
                          <DropdownMenuItem
                            onSelect={() => {
                              setSelectedEngine(eng.id);
                              setSelectedModel("");
                            }}
                          >
                            默认模型
                          </DropdownMenuItem>
                          {eng.availableModels.map((mod) => (
                            <DropdownMenuItem
                              key={mod}
                              onSelect={() => {
                                setSelectedEngine(eng.id);
                                setSelectedModel(mod);
                              }}
                            >
                              {mod}
                            </DropdownMenuItem>
                          ))}
                        </DropdownMenuSubContent>
                      </DropdownMenuSub>
                    ))
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {showQuickReplies && (
                <div className="mr-1 flex items-center gap-1">
                  {(["继续", "同意"] as const).map((phrase) => (
                    <button
                      key={phrase}
                      type="button"
                      onClick={() => handleSend(phrase)}
                      className="inline-flex h-7 items-center rounded-full px-2.5 text-[11.5px] font-medium text-fg-3 hover:bg-subtle hover:text-fg-1"
                    >
                      {phrase}
                    </button>
                  ))}
                </div>
              )}
              <VoiceInputButton
                disabled={sending}
                onTranscribed={(text) =>
                  setDraft((prev) => (prev.trim() ? `${prev} ${text}` : text))
                }
              />
              {sending ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={handleStop}
                  className="h-7 rounded-full px-3 text-[12px]"
                >
                  <Square className="me-1 h-3 w-3 fill-current" />
                  停止
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  disabled={!draft.trim() && attachments.length === 0}
                  onClick={() => handleSend()}
                  className="h-7 rounded-full px-3 text-[12px]"
                >
                  <ArrowUp className="me-1 h-3 w-3" />
                  发送
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>

      {selectionMenu &&
        createPortal(
          <div
            className="fixed z-[9999] min-w-[148px] rounded-control border border-border bg-surface p-1 shadow-lg"
            style={{ left: selectionMenu.x, top: selectionMenu.y }}
            role="menu"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-[12px] text-fg-1 hover:bg-subtle"
              onClick={() => {
                const quoted = selectionMenu.text
                  .split(/\r\n?|\n/)
                  .map((l) => `> ${l}`)
                  .join("\n");
                setSelectionMenu(null);
                void navigator.clipboard?.writeText(quoted).then(
                  () => toast.success("已复制引用"),
                  () => toast.error("复制失败"),
                );
              }}
            >
              <Copy className="h-3.5 w-3.5 text-fg-2" />
              <span>复制引用</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-[12px] text-fg-1 hover:bg-subtle"
              onClick={() => {
                const text = selectionMenu.text;
                setSelectionMenu(null);
                quoteToDraft(text);
              }}
            >
              <Quote className="h-3.5 w-3.5 text-fg-2" />
              <span>引用追问</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-[12px] font-medium text-fg-1 hover:bg-subtle"
              onClick={() => {
                const text = selectionMenu.text;
                setSelectionMenu(null);
                void handleDistill(text);
              }}
            >
              <GoldenFinger className="h-3.5 w-3.5 text-action" />
              <span>引用提炼任务</span>
            </button>
          </div>,
          document.body,
        )}

      <BotMemoryDialog
        open={memoryOpen}
        botId={bot.id}
        botName={`${bot.name} (${machineLabel})`}
        workspaceRoot={mountedRoot}
        nodeId={bot.nodeId}
        onOpenChange={setMemoryOpen}
      />
    </div>
  );
}
