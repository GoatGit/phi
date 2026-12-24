import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Check,
  Copy,
  History,
  Loader2,
  Play,
  RotateCcw,
  Square,
  SquarePen,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { AgentAvatar } from "@/components/tasks/AgentAvatar";
import { BotMarkdown } from "@/components/bots/BotMarkdown";
import { VoiceInputButton } from "@/components/bots/VoiceInputButton";
import { Button } from "@/components/ui/button";
import {
  netApi,
  type RemoteBotItem,
  type RemoteGroupItem,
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
  SLASH_TASK_COMMANDS,
  syncDraftPrefixForGroupMode,
  type ComposerAttachment,
  type ParsedTaskDraft,
} from "@/components/bots/taskCommands";
import { taskSpecsApi } from "@/lib/api/taskSpecs";

const MODE_LABELS: Array<{ id: "mention" | "arena" | "relay"; label: string }> =
  [
    { id: "mention", label: "@点名" },
    { id: "arena", label: "同题竞跑" },
    { id: "relay", label: "自动接力" },
  ];

export function RemoteGroupChatView({
  group,
  remoteBots,
  preferredThreadId = null,
  onConsumedPreferredThread,
}: {
  group: RemoteGroupItem;
  remoteBots: RemoteBotItem[];
  preferredThreadId?: string | null;
  onConsumedPreferredThread?: () => void;
}) {
  const storeKey = `${group.nodeId}:${group.id}`;
  const { messages, threadId, awaitingUser, sending, activeRequestId } =
    useRemoteGroupState(storeKey);
  const [threadsOpen, setThreadsOpen] = useState(false);
  const [remoteThreads, setRemoteThreads] = useState<
    Array<{ id: string; title: string; updatedAt: number }>
  >([]);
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
    threadReqRef.current += 1;
    setThreadsOpen(false);
    setRemoteThreads([]);
    setDraft("");
    setCopiedId(null);
    setMode(
      group.mode === "arena" || group.mode === "relay" ? group.mode : "mention",
    );
  }, [group.mode, storeKey]);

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

  const handleLoadThread = async (tid: string) => {
    const seq = ++threadReqRef.current;
    try {
      const rows = await netApi.remoteThreadMessages(group.nodeId, tid);
      if (seq !== threadReqRef.current) return;
      const turns: RemoteGroupTurn[] = (Array.isArray(rows) ? rows : []).map(
        (r) => ({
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
          durationMs: r.durationMs,
        }),
      );
      patchGroupState(storeKey, () => ({
        messages: turns,
        threadId: tid,
        awaitingUser: false,
        sending: false,
        activeRequestId: null,
      }));
      setThreadsOpen(false);
    } catch (err) {
      if (seq !== threadReqRef.current) return;
      toast.error(err instanceof Error ? err.message : String(err));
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
      if (errMsg === "cancelled") {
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
        return;
      }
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
          threadPolicy: res.threadPolicy,
          maxHops: res.maxHops,
          scheduleExpr: res.scheduleExpr,
          signalSource: res.signalSource,
          signalFilter: res.signalFilter,
        },
        group.nodeId,
      );
      setPendingTaskDraft(null);
      if (res.triggerKind === "once") {
        toast.success(`已在 ${machineLabel} 创建群组任务并开始执行`);
        void taskSpecsApi.runNow(spec.id, group.nodeId).catch((e) => {
          toast.error(e instanceof Error ? e.message : String(e));
        });
      } else {
        toast.success(`已在 ${machineLabel} 启用群组任务规则`);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setTaskSubmitting(false);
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
      setDraft("");
      setAttachments([]);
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

  return (
    <div className="flex min-h-0 flex-1 flex-col">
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
                  onClick={() => void handleLoadThread(th.id)}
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
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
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
                <div key={m.id} className="flex justify-end">
                  <div className="max-w-[82%] whitespace-pre-wrap rounded-card bg-action px-3.5 py-2.5 text-body text-action-fg shadow-v7-xs">
                    {m.content}
                  </div>
                </div>
              ) : (
                <div key={m.id} className="group flex items-start gap-2.5">
                  <AgentAvatar
                    agentId={m.senderBotId || m.senderName}
                    avatar={avatarFor(m.senderBotId)}
                    size={28}
                    className="mt-0.5 shrink-0 rounded-[24%]"
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2 text-[11px] text-fg-3">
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
                          onClick={() => void handleCopy(m.id, m.content)}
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
                      <div className="flex items-center justify-between gap-3 rounded-card border border-danger/40 bg-danger-soft px-3.5 py-2.5 text-body text-danger-text">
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
                      <div className="rounded-card border border-border bg-surface px-3.5 py-2.5 text-body text-fg-1">
                        <BotMarkdown content={m.content} />
                      </div>
                    )}
                  </div>
                </div>
              ),
            )
          )}

          {awaitingUser && !sending && (
            <div className="flex items-center justify-between gap-3 rounded-card border border-action/30 bg-action-soft px-3.5 py-2.5 text-[12.5px] text-fg-1">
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

      <div className="shrink-0 px-6 pb-5 pt-2">
        <div className="mx-auto max-w-3xl rounded-2xl border border-border bg-surface p-3 shadow-v7-xs">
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
            placeholder={`在 ${group.name} 中发消息…（输入 / 创建任务）`}
            className="w-full resize-none bg-transparent text-[13.5px] text-fg-1 placeholder:text-fg-3 focus:outline-none"
          />
          <div className="mt-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ComposerPlusMenu
                nodeId={group.nodeId}
                disabled={sending}
                onAdd={(items) => setAttachments((prev) => [...prev, ...items])}
              />
              <div className="flex items-center gap-1 rounded-full border border-border bg-subtle p-0.5">
                {MODE_LABELS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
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
