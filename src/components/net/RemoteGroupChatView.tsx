import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Check,
  Copy,
  Folder,
  History,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  SquarePen,
  Users,
} from "@/components/icons/phiIconSet";
import { toast } from "sonner";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { AgentAvatar } from "@/components/tasks/AgentAvatar";
import { BotMarkdown } from "@/components/bots/BotMarkdown";
import { VoiceInputButton } from "@/components/bots/VoiceInputButton";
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
  formatRemotePeerError,
  netApi,
  type RemoteBotItem,
  type RemoteGroupItem,
  type RemoteWorkspaceItem,
} from "@/lib/api/net";
import { shortMachineName } from "@/hooks/useRemoteNodes";
import { cn } from "@/lib/utils";
import {
  getGroupState,
  patchGroupState,
  useRemoteGroupState,
  type RemoteGroupTurn,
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
  groupModeForSlashCommand,
  parseSlashTaskInput,
  pathBasename,
  registerComposerFileDropHandler,
  SLASH_TASK_COMMANDS,
  syncDraftPrefixForGroupMode,
  type ComposerAttachment,
  type ParsedTaskDraft,
} from "@/components/bots/taskCommands";
import { taskSpecsApi } from "@/lib/api/taskSpecs";
import { parseBlueprintFromText, stripBlueprintBlock } from "@/lib/api/autogov";

const MODE_LABELS: Array<{ id: "mention" | "arena" | "relay"; label: string }> =
  [
    { id: "mention", label: "@点名" },
    { id: "arena", label: "同题竞跑" },
    { id: "relay", label: "自动接力" },
  ];

export function RemoteGroupChatView({
  group,
  remoteBots,
  remoteWorkspaces,
  preferredThreadId = null,
  onConsumedPreferredThread,
}: {
  group: RemoteGroupItem;
  remoteBots: RemoteBotItem[];
  remoteWorkspaces?: RemoteWorkspaceItem[];
  preferredThreadId?: string | null;
  onConsumedPreferredThread?: () => void;
}) {
  const storeKey = `${group.nodeId}:${group.id}`;
  const {
    messages,
    threadId,
    workspaceRoot,
    awaitingUser,
    sending,
    activeRequestId,
  } = useRemoteGroupState(storeKey);
  const mountedRoot = workspaceRoot ?? null;
  const setMountedRoot = useCallback(
    (nextRoot: string | null) => {
      patchGroupState(storeKey, (prev) => ({
        ...prev,
        workspaceRoot: nextRoot,
      }));
    },
    [storeKey],
  );
  const [threadsOpen, setThreadsOpen] = useState(false);
  const [remoteThreads, setRemoteThreads] = useState<
    Array<{
      id: string;
      title: string;
      workspaceRoot?: string | null;
      updatedAt: number;
    }>
  >([]);
  const remoteThreadsRef = useRef(remoteThreads);
  remoteThreadsRef.current = remoteThreads;
  const [fetchedWorkspaces, setFetchedWorkspaces] = useState<
    RemoteWorkspaceItem[] | null
  >(null);
  const [wsLoading, setWsLoading] = useState(false);
  const [wsError, setWsError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [slashIndex, setSlashIndex] = useState(0);
  const [pendingTaskDraft, setPendingTaskDraft] =
    useState<ParsedTaskDraft | null>(null);
  const [taskSubmitting, setTaskSubmitting] = useState(false);
  const [mode, setMode] = useState<"mention" | "arena" | "relay">(
    group.mode === "arena" || group.mode === "relay" ? group.mode : "mention",
  );
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const threadReqRef = useRef(0);
  const wsReqRef = useRef(0);
  const mountActionSeqRef = useRef(0);
  const groupKeyRef = useRef(storeKey);
  groupKeyRef.current = storeKey;

  const fallbackWorkspaces = useMemo(
    () => (remoteWorkspaces ?? []).filter((ws) => ws.nodeId === group.nodeId),
    [group.nodeId, remoteWorkspaces],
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
      const res = await netApi.remoteWorkspaces(group.nodeId);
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
  }, [group.nodeId]);

  const members = useMemo(
    () =>
      group.memberBotIds
        .map((id) =>
          remoteBots.find((b) => b.nodeId === group.nodeId && b.id === id),
        )
        .filter((b): b is RemoteBotItem => Boolean(b)),
    [group.memberBotIds, group.nodeId, remoteBots],
  );

  useEffect(() => {
    let cancelled = false;
    threadReqRef.current += 1;
    wsReqRef.current += 1;
    const mountSeqAtStart = mountActionSeqRef.current;
    setThreadsOpen(false);
    setRemoteThreads([]);
    setFetchedWorkspaces(null);
    setWsError(null);
    setDraft("");
    setAttachments([]);
    setPendingTaskDraft(null);
    setTaskSubmitting(false);
    setCopiedId(null);
    setMode(
      group.mode === "arena" || group.mode === "relay" ? group.mode : "mention",
    );
    void loadWorkspaces();
    const targetTid = preferredThreadId || getGroupState(storeKey).threadId;
    if (targetTid) {
      void netApi
        .remoteThreadList(group.nodeId, "group", group.id)
        .then((list) => {
          if (cancelled || !Array.isArray(list)) return;
          setRemoteThreads(list);
          if (mountActionSeqRef.current !== mountSeqAtStart) return;
          const matched = list.find((t) => t.id === targetTid);
          if (matched) setMountedRoot(matched.workspaceRoot ?? null);
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [group.id, group.mode, group.nodeId, storeKey]);

  useEffect(() => {
    if (!preferredThreadId) return;
    let cancelled = false;
    void handleLoadThread(preferredThreadId).finally(() => {
      if (!cancelled) onConsumedPreferredThread?.();
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preferredThreadId, storeKey]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, sending]);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const machineLabel = shortMachineName(group.nodeName);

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

  const handleNewTopic = () => {
    if (sending) return;
    mountActionSeqRef.current += 1;
    patchGroupState(storeKey, () => ({
      messages: [],
      threadId: null,
      awaitingUser: false,
      sending: false,
      activeRequestId: null,
    }));
  };

  const handleStop = () => {
    if (!activeRequestId) return;
    void netApi
      .remoteRunCancel(group.nodeId, activeRequestId)
      .catch((err) =>
        toast.error(err instanceof Error ? err.message : "停止失败"),
      );
  };

  const handleOpenThreads = async () => {
    const next = !threadsOpen;
    setThreadsOpen(next);
    if (!next) return;
    const seq = ++threadReqRef.current;
    try {
      const list = await netApi.remoteThreadList(
        group.nodeId,
        "group",
        group.id,
      );
      if (seq !== threadReqRef.current) return;
      setRemoteThreads(Array.isArray(list) ? list : []);
    } catch (err) {
      if (seq !== threadReqRef.current) return;
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleLoadThread = async (
    tid: string,
    explicitWorkspaceRoot?: string | null,
  ) => {
    mountActionSeqRef.current += 1;
    const seq = ++threadReqRef.current;
    try {
      const rows = await netApi.remoteThreadMessages(group.nodeId, tid);
      if (seq !== threadReqRef.current) return;
      const liveState = getGroupState(storeKey);
      if (liveState.sending && liveState.activeRequestId) {
        void netApi
          .remoteRunCancel(group.nodeId, liveState.activeRequestId)
          .catch(() => {});
      }
      const safeRows = Array.isArray(rows) ? rows : [];
      const lastBot = [...safeRows]
        .reverse()
        .find((r) => r.senderKind !== "user");
      const turns: RemoteGroupTurn[] = safeRows.map((r) => ({
        id: r.id,
        role:
          r.senderKind === "user"
            ? "user"
            : r.status === "error"
              ? "error"
              : "assistant",
        senderBotId: r.senderBotId,
        senderName: r.senderName || "Bot",
        content: r.content,
        attachments: (r as { attachments?: unknown[] }).attachments,
        durationMs: r.durationMs,
      }));
      const matched = remoteThreadsRef.current.find((t) => t.id === tid);
      const nextWsRoot =
        explicitWorkspaceRoot !== undefined
          ? explicitWorkspaceRoot
          : matched
            ? (matched.workspaceRoot ?? null)
            : undefined;
      patchGroupState(storeKey, (prev) => ({
        messages: turns,
        threadId: tid,
        workspaceRoot:
          nextWsRoot !== undefined ? nextWsRoot : (prev.workspaceRoot ?? null),
        awaitingUser: lastBot?.status === "awaiting-user",
        sending: false,
        activeRequestId: null,
      }));
      setThreadsOpen(false);
    } catch (err) {
      if (seq !== threadReqRef.current) return;
      toast.error(formatRemotePeerError(err, "加载远端话题失败"));
    }
  };

  const handleMountWorkspace = async (root: string | null) => {
    const keyAtStart = storeKey;
    const prev = getGroupState(keyAtStart).workspaceRoot ?? null;
    const actionSeq = ++mountActionSeqRef.current;
    setMountedRoot(root);
    const activeTid = getGroupState(keyAtStart).threadId;
    if (!activeTid) return;
    try {
      await netApi.peerCall(group.nodeId, "thread.mount_workspace", {
        threadId: activeTid,
        workspaceRoot: root,
      });
      if (
        actionSeq !== mountActionSeqRef.current ||
        groupKeyRef.current !== keyAtStart
      ) {
        return;
      }
      const list = await netApi.remoteThreadList(
        group.nodeId,
        "group",
        group.id,
      );
      if (groupKeyRef.current !== keyAtStart) return;
      if (Array.isArray(list)) setRemoteThreads(list);
    } catch (err) {
      if (
        actionSeq !== mountActionSeqRef.current ||
        groupKeyRef.current !== keyAtStart
      ) {
        return;
      }
      const raw = err instanceof Error ? err.message : String(err ?? "");
      if (raw.includes("thread-not-found")) {
        patchGroupState(keyAtStart, (cur) => ({
          ...cur,
          threadId: null,
          workspaceRoot: root,
        }));
        toast.info("原远端话题已不存在，后续消息将在新话题中使用该工作区");
        return;
      }
      setMountedRoot(prev);
      if (raw.includes("unsupported-op:")) {
        toast.error(
          "对端 PHI 版本过旧，暂不支持在历史话题上切换工作区；请升级对端，或先点「新话题」再选择工作区",
        );
        return;
      }
      toast.error(formatRemotePeerError(err, "挂载工作区失败"));
    }
  };

  const insertMention = (name: string) => {
    setDraft((prev) => {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`@${escaped}(?:\\s|$)`).test(prev)) return prev;
      const token = `@${name} `;
      return prev.length === 0 || /\s$/.test(prev)
        ? `${prev}${token}`
        : `${prev} ${token}`;
    });
    inputRef.current?.focus();
  };

  const sendMessage = async (
    text: string,
    opts?: {
      appendUserTurn?: boolean;
      continueRelay?: boolean;
      modeOverride?: "mention" | "arena" | "relay";
      removeErrorId?: string;
    },
  ) => {
    const clean = text.trim();
    const isContinue = Boolean(opts?.continueRelay);
    if ((!isContinue && !clean) || getGroupState(storeKey).sending) return;
    const effectiveMode = isContinue ? "relay" : (opts?.modeOverride ?? mode);
    const reqId = `grp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    patchGroupState(storeKey, (prev) => {
      const base = opts?.removeErrorId
        ? prev.messages.filter((m) => m.id !== opts.removeErrorId)
        : prev.messages;
      return {
        ...prev,
        sending: true,
        activeRequestId: reqId,
        awaitingUser: false,
        messages:
          isContinue || opts?.appendUserTurn === false
            ? base
            : [
                ...base,
                {
                  id: `u-${Date.now()}`,
                  role: "user",
                  senderName: "你",
                  content: clean,
                },
              ],
      };
    });

    try {
      const res = await netApi.remoteGroupSend({
        nodeId: group.nodeId,
        groupId: group.id,
        threadId: getGroupState(storeKey).threadId,
        workspaceRoot: getGroupState(storeKey).workspaceRoot ?? null,
        content: isContinue ? null : clean,
        mode: effectiveMode,
        maxHops: group.maxHops,
        continueRelay: isContinue,
        requestId: reqId,
      });
      const replyTurns: RemoteGroupTurn[] = (res.replies ?? []).map((r) => ({
        id: r.id || `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        role: r.status === "error" ? "error" : "assistant",
        senderBotId: r.senderBotId,
        senderName: r.senderName || "Bot",
        content: r.content,
        attachments: (r as { attachments?: unknown[] }).attachments,
        durationMs: r.durationMs,
      }));
      patchGroupState(storeKey, (prev) => {
        if (prev.activeRequestId !== reqId) return prev;
        return {
          sending: false,
          activeRequestId: null,
          threadId: res.threadId || prev.threadId,
          awaitingUser: Boolean(res.awaitingUser),
          messages: [...prev.messages, ...replyTurns],
        };
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const isActive = getGroupState(storeKey).activeRequestId === reqId;
      if (errMsg === "cancelled" || errMsg.endsWith(": cancelled")) {
        if (isActive) {
          patchGroupState(storeKey, (prev) => {
            if (prev.activeRequestId !== reqId) return prev;
            return {
              ...prev,
              sending: false,
              activeRequestId: null,
              awaitingUser: isContinue ? true : prev.awaitingUser,
            };
          });
          toast("已停止协作");
        }
        return;
      }
      if (/timeout|超时/i.test(errMsg)) {
        void netApi.remoteRunCancel(group.nodeId, reqId).catch(() => {});
      }
      if (!isActive) return;
      toast.error(errMsg);
      patchGroupState(storeKey, (prev) => {
        if (prev.activeRequestId !== reqId) return prev;
        return {
          ...prev,
          sending: false,
          activeRequestId: null,
          awaitingUser: isContinue ? true : prev.awaitingUser,
          messages: [
            ...prev.messages,
            {
              id: `e-${Date.now()}`,
              role: "error",
              senderName: group.name,
              content: errMsg,
              promptForRetry: isContinue ? undefined : clean,
              modeForRetry: effectiveMode,
            },
          ],
        };
      });
    }
  };

  const slashMenuQuery =
    !pendingTaskDraft && /^\/[a-zA-Z]*$/.test(draft.trimStart())
      ? draft.trimStart()
      : null;

  const handleConfirmTask = async (res: TaskConfirmResult) => {
    const keyAtStart = storeKey;
    setTaskSubmitting(true);
    try {
      const spec = await taskSpecsApi.create(
        {
          title: res.title,
          prompt: res.prompt,
          triggerKind: res.triggerKind,
          pattern: res.pattern,
          targetKind: "group",
          targetId: group.id,
          participantBotIds: res.participantBotIds,
          workspaceRoot: mountedRoot,
          threadPolicy: res.threadPolicy,
          maxHops: res.maxHops,
          scheduleExpr: res.scheduleExpr,
          signalSource: res.signalSource,
          signalFilter: res.signalFilter,
        },
        group.nodeId,
      );
      if (groupKeyRef.current === keyAtStart) {
        setPendingTaskDraft(null);
        setDraft("");
        setAttachments([]);
      }
      if (res.triggerKind === "once") {
        toast.success(`已在 ${machineLabel} 创建群组任务并开始执行`);
        void taskSpecsApi.runNow(spec.id, group.nodeId).catch((e) => {
          toast.error(e instanceof Error ? e.message : String(e));
        });
      } else {
        toast.success(`已在 ${machineLabel} 启用群组任务规则`);
      }
    } catch (e) {
      if (groupKeyRef.current === keyAtStart) {
        toast.error(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (groupKeyRef.current === keyAtStart) {
        setTaskSubmitting(false);
      }
    }
  };

  const handleSend = () => {
    const raw = draft.trim();
    if ((!raw && attachments.length === 0) || sending) return;
    const parsed = parseSlashTaskInput(raw);
    if (parsed) {
      setPendingTaskDraft({
        ...parsed,
        prompt: [parsed.prompt, formatAttachmentsForPrompt(attachments)]
          .filter(Boolean)
          .join("\n\n"),
      });
      return;
    }
    const text = [raw, formatAttachmentsForPrompt(attachments)]
      .filter(Boolean)
      .join("\n\n");
    if (!text) return;
    setDraft("");
    setAttachments([]);
    void sendMessage(text, { appendUserTurn: true });
  };

  const avatarFor = (botId?: string | null) =>
    botId ? members.find((m) => m.id === botId)?.avatar : undefined;

  const activeWsName =
    workspaces.find((w) => w.root === mountedRoot)?.name ??
    (mountedRoot ? pathBasename(mountedRoot) : null);

  useEffect(
    () =>
      registerComposerFileDropHandler(() => {
        toast.info(
          "远端群聊暂不支持直接附加本地文件，请粘贴文本或使用远端技能。",
        );
      }),
    [],
  );

  return (
    <div data-bot-chat-pane className="flex min-h-0 flex-1 flex-col">
      <AppPageHeader
        truncateTitle
        title={
          <span className="flex min-w-0 items-center gap-2">
            {members.length > 0 ? (
              <span className="flex shrink-0 items-center -space-x-2">
                {members.slice(0, 3).map((m) => (
                  <AgentAvatar
                    key={m.id}
                    agentId={m.id}
                    avatar={m.avatar}
                    size={24}
                    className="rounded-full ring-[1.5px] ring-surface"
                  />
                ))}
              </span>
            ) : (
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-subtle text-fg-2">
                <Users className="h-4 w-4" />
              </span>
            )}
            <span className="truncate">{group.name}</span>
            <span className="inline-flex h-[20px] shrink-0 items-center rounded-full bg-subtle px-2 text-[11px] font-normal tabular-nums text-fg-3">
              {group.memberBotIds.length} 人
            </span>
            <span className="inline-flex h-[20px] shrink-0 items-center rounded-full border border-border bg-subtle px-2 text-[11px] font-normal text-fg-2">
              {machineLabel}
            </span>
          </span>
        }
        actions={
          <div className="flex items-center gap-1">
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
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-[11.5px] text-fg-2"
                >
                  <Folder className="me-1 h-3.5 w-3.5 text-fg-3" />
                  <span className="max-w-[120px] truncate">
                    {activeWsName ?? "挂载工作区"}
                  </span>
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

            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={sending}
              onClick={() => void handleOpenThreads()}
              className="h-7 px-2 text-[11.5px] text-fg-2"
            >
              <History className="me-1 h-3.5 w-3.5" />
              话题
            </Button>
            {(messages.length > 0 || threadId) && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={sending}
                onClick={handleNewTopic}
                className="h-7 px-2 text-[11.5px] text-fg-2"
              >
                <SquarePen className="me-1 h-3.5 w-3.5" />
                新话题
              </Button>
            )}
          </div>
        }
      />

      {threadsOpen && (
        <div className="border-b border-border bg-subtle px-6 py-2.5">
          <div className="mx-auto flex max-w-3xl flex-wrap gap-1.5">
            {remoteThreads.length === 0 ? (
              <span className="text-[12px] text-fg-3">暂无历史话题</span>
            ) : (
              remoteThreads.slice(0, 12).map((th) => (
                <button
                  key={th.id}
                  type="button"
                  onClick={() =>
                    void handleLoadThread(th.id, th.workspaceRoot ?? null)
                  }
                  className={cn(
                    "max-w-[220px] truncate rounded-full border px-2.5 py-1 text-[11.5px] transition-colors",
                    threadId === th.id
                      ? "border-action bg-action-soft text-action"
                      : "border-border bg-surface text-fg-2 hover:text-fg-1",
                  )}
                >
                  {th.title || "新话题"}
                </button>
              ))
            )}
          </div>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div data-tui-stream className="mx-auto flex max-w-3xl flex-col gap-4">
          {messages.length === 0 ? (
            <div className="flex flex-col items-center gap-3 py-20 text-center">
              {members.length > 0 ? (
                <div className="flex items-center -space-x-3">
                  {members.slice(0, 4).map((m) => (
                    <AgentAvatar
                      key={m.id}
                      agentId={m.id}
                      avatar={m.avatar}
                      size={40}
                      className="rounded-full ring-2 ring-surface"
                    />
                  ))}
                </div>
              ) : (
                <Users className="h-10 w-10 text-fg-3" />
              )}
              <div className="space-y-1">
                <div className="text-[15px] font-semibold text-fg-1">
                  {group.name}
                </div>
                <div className="text-caption text-fg-3">
                  {group.description ||
                    `${machineLabel} · ${group.memberBotIds.length} 位成员`}
                </div>
              </div>
            </div>
          ) : (
            messages.map((m) =>
              m.role === "user" ? (
                <div key={m.id} data-tui-user-row className="flex justify-end">
                  <div
                    data-tui-user-msg
                    className="max-w-[82%] whitespace-pre-wrap rounded-card bg-action px-3.5 py-2.5 text-body text-action-fg shadow-v7-xs"
                  >
                    {m.content}
                  </div>
                </div>
              ) : (
                <div
                  key={m.id}
                  data-tui-bot-row={m.role === "assistant" ? "" : undefined}
                  className="group flex items-start gap-2.5"
                >
                  <AgentAvatar
                    agentId={m.senderBotId || m.senderName}
                    avatar={avatarFor(m.senderBotId)}
                    size={28}
                    className="mt-0.5 shrink-0 rounded-[24%]"
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div
                      data-tui-bot-header={
                        m.role === "assistant" ? "" : undefined
                      }
                      className="flex items-center gap-2 text-[11px] text-fg-3"
                    >
                      <span className="font-medium text-fg-2">
                        {m.senderName}
                      </span>
                      <span>{machineLabel}</span>
                      {m.durationMs != null && (
                        <span className="tabular-nums">
                          {(m.durationMs / 1000).toFixed(1)}s
                        </span>
                      )}
                      {m.role === "assistant" && (
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopy(
                              m.id,
                              stripBlueprintBlock(m.content),
                            )
                          }
                          className="ms-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-fg-3 opacity-0 transition-opacity hover:bg-subtle hover:text-fg-1 group-hover:opacity-100"
                        >
                          {copiedId === m.id ? (
                            <>
                              <Check className="h-3 w-3" />
                              已复制
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" />
                              复制
                            </>
                          )}
                        </button>
                      )}
                    </div>
                    {m.role === "error" ? (
                      <div className="flex items-center justify-between gap-3 rounded-card border border-danger bg-danger-soft px-3.5 py-2.5 text-body text-danger-text">
                        <span className="min-w-0 flex-1 break-words">
                          {m.content}
                        </span>
                        {m.promptForRetry && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={sending}
                            onClick={() =>
                              void sendMessage(m.promptForRetry!, {
                                appendUserTurn: false,
                                modeOverride: m.modeForRetry,
                                removeErrorId: m.id,
                              })
                            }
                            className="h-7 shrink-0 px-2 text-[11.5px]"
                          >
                            <RotateCcw className="me-1 h-3 w-3" />
                            重试
                          </Button>
                        )}
                      </div>
                    ) : (
                      <div
                        data-tui-bot-body
                        className="rounded-card border border-border bg-surface px-3.5 py-2.5 text-body text-fg-1"
                      >
                        <BotMarkdown content={stripBlueprintBlock(m.content)} />
                        {(() => {
                          const bp = parseBlueprintFromText(m.content);
                          return bp ? (
                            <div className="mt-2 rounded-control border border-border bg-subtle px-2.5 py-1.5 text-[11.5px] text-fg-2">
                              远端建队蓝图：{bp.summary}（{bp.bots.length} Bot ·{" "}
                              {bp.groups.length} 群，请在该节点本地确认创建）
                            </div>
                          ) : null;
                        })()}
                      </div>
                    )}
                  </div>
                </div>
              ),
            )
          )}

          {awaitingUser && !sending && (
            <div className="flex items-center justify-between gap-3 rounded-card border border-action bg-action-soft px-3.5 py-2.5 text-[12.5px] text-fg-1">
              <span>接力已暂停，等待你的确认或补充。</span>
              <Button
                type="button"
                size="sm"
                onClick={() => void sendMessage("", { continueRelay: true })}
                className="h-7 shrink-0 rounded-full px-3 text-[11.5px]"
              >
                <Play className="me-1 h-3 w-3" />
                继续接力
              </Button>
            </div>
          )}

          {sending && (
            <div className="phi-glass-card flex items-center gap-3 rounded-card px-3.5 py-2.5 text-caption text-fg-2">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-action" />
              <span>群成员协作中…</span>
            </div>
          )}
          <div ref={bottomRef} />
        </div>
      </div>

      <div data-tui-dock className="shrink-0 px-6 pb-5 pt-2">
        <div
          data-tui-dock-inner
          className="mx-auto max-w-3xl rounded-2xl border border-border bg-surface p-3 shadow-v7-xs"
        >
          {slashMenuQuery !== null && (
            <SlashCommandMenu
              query={slashMenuQuery}
              activeIndex={slashIndex}
              onSelect={(def) => {
                setDraft(`${def.command} `);
                setSlashIndex(0);
                const nextMode = groupModeForSlashCommand(def.command);
                if (nextMode) setMode(nextMode);
              }}
            />
          )}
          {pendingTaskDraft && (
            <TaskConfirmCard
              initial={pendingTaskDraft}
              targetKind="group"
              availableBots={members.map((m) => ({ id: m.id, name: m.name }))}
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
          {members.length > 0 && mode === "mention" && (
            <div className="mb-2 flex flex-wrap items-center gap-1.5">
              {members.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  disabled={sending}
                  onClick={() => insertMention(m.name)}
                  className="inline-flex items-center gap-1 rounded-full border border-border bg-subtle px-2 py-0.5 text-[11px] text-fg-2 transition-colors hover:bg-surface hover:text-fg-1 disabled:opacity-50"
                >
                  <AgentAvatar
                    agentId={m.id}
                    avatar={m.avatar}
                    size={14}
                    className="rounded-full"
                  />
                  <span>@{m.name}</span>
                </button>
              ))}
            </div>
          )}
          <div data-tui-input-row className="flex items-start">
            <span data-tui-prompt aria-hidden className="hidden">
              &gt;
            </span>
            <textarea
              ref={inputRef}
              rows={2}
              value={draft}
              disabled={sending}
              onChange={(e) => {
                const value = e.target.value;
                setDraft(value);
                if (/^\s*\/(arena|relay|task)\s/i.test(value)) {
                  const nextMode = groupModeForSlashCommand(value);
                  if (nextMode) setMode(nextMode);
                }
              }}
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
                      const chosen = matched[slashIndex % matched.length];
                      setDraft(`${chosen.command} `);
                      setSlashIndex(0);
                      const nextMode = groupModeForSlashCommand(chosen.command);
                      if (nextMode) setMode(nextMode);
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
              aria-label={`在 ${group.name} 中发消息`}
              placeholder={`在 ${group.name} 中发消息…（输入 / 创建任务）`}
              className="w-full resize-none bg-transparent text-[13.5px] text-fg-1 placeholder:text-fg-3 focus:outline-none"
            />
          </div>
          <div
            data-tui-composer-bar
            className="mt-2 flex flex-wrap items-center justify-between gap-2"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <ComposerPlusMenu
                nodeId={group.nodeId}
                disabled={sending}
                onAdd={(items) => setAttachments((prev) => [...prev, ...items])}
              />
              <div
                role="radiogroup"
                aria-label="群组协作模式"
                className="flex flex-wrap items-center gap-1 rounded-full border border-border bg-subtle p-0.5"
              >
                {MODE_LABELS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={mode === item.id}
                    onClick={() => {
                      setMode(item.id);
                      setDraft((prev) =>
                        syncDraftPrefixForGroupMode(prev, item.id),
                      );
                    }}
                    className={cn(
                      "rounded-full px-2.5 py-0.5 text-[11px] transition-colors",
                      mode === item.id
                        ? "bg-surface font-medium text-fg-1 shadow-v7-xs"
                        : "text-fg-3 hover:text-fg-1",
                    )}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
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
                  onClick={handleSend}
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
    </div>
  );
}
