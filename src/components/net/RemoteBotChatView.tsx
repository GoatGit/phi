import { useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  Check,
  Copy,
  Loader2,
  RotateCcw,
  Square,
  SquarePen,
} from "lucide-react";
import { toast } from "sonner";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { AgentAvatar } from "@/components/tasks/AgentAvatar";
import { BotMarkdown } from "@/components/bots/BotMarkdown";
import { Button } from "@/components/ui/button";
import { netApi, type RemoteBotItem } from "@/lib/api/net";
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
import { TaskRulesSheet } from "@/components/bots/TaskRulesSheet";
import {
  formatAttachmentsForPrompt,
  parseSlashTaskInput,
  SLASH_TASK_COMMANDS,
  type ComposerAttachment,
  type ParsedTaskDraft,
} from "@/components/bots/taskCommands";
import { taskSpecsApi } from "@/lib/api/taskSpecs";

export function RemoteBotChatView({ bot }: { bot: RemoteBotItem }) {
  const storeKey = `${bot.nodeId}:${bot.id}`;
  const { messages, threadId, sending, activeRequestId } =
    useRemoteBotState(storeKey);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [slashIndex, setSlashIndex] = useState(0);
  const [pendingTaskDraft, setPendingTaskDraft] =
    useState<ParsedTaskDraft | null>(null);
  const [taskSubmitting, setTaskSubmitting] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, sending]);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const machineLabel = shortMachineName(bot.nodeName);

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

  const handleReset = () => {
    if (sending) return;
    patchBotState(storeKey, () => ({
      messages: [],
      threadId: null,
      sending: false,
      activeRequestId: null,
    }));
  };

  const handleStop = () => {
    if (!activeRequestId) return;
    void netApi
      .remoteRunCancel(bot.nodeId, activeRequestId)
      .catch((err) =>
        toast.error(err instanceof Error ? err.message : "停止失败"),
      );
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
                { id: `u-${Date.now()}`, role: "user" as const, content: clean },
              ],
      };
    });

    try {
      const res = await netApi.remoteBotInvoke({
        nodeId: bot.nodeId,
        appId: bot.appId || "antigravity",
        botId: bot.id,
        prompt: clean,
        requestId: reqId,
        threadId,
      });
      patchBotState(storeKey, (prev) => ({
        ...prev,
        threadId: res.threadId ?? prev.threadId,
        sending: false,
        activeRequestId: null,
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
      }));
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (errMsg === "cancelled") {
        patchBotState(storeKey, (prev) => ({
          ...prev,
          sending: false,
          activeRequestId: null,
        }));
        toast("已停止生成");
        return;
      }
      toast.error(errMsg);
      patchBotState(storeKey, (prev) => ({
        ...prev,
        sending: false,
        activeRequestId: null,
        messages: [
          ...prev.messages,
          {
            id: `e-${Date.now()}`,
            role: "error",
            content: errMsg,
            promptForRetry: clean,
          },
        ],
      }));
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
          targetKind: "bot",
          targetId: bot.id,
          participantBotIds: res.participantBotIds,
          threadPolicy: res.threadPolicy,
          maxHops: res.maxHops,
          scheduleExpr: res.scheduleExpr,
          signalSource: res.signalSource,
          signalFilter: res.signalFilter,
        },
        bot.nodeId,
      );
      setPendingTaskDraft(null);
      if (res.triggerKind === "once") {
        toast.success(`已在 ${machineLabel} 创建任务并开始执行`);
        void taskSpecsApi.runNow(spec.id, bot.nodeId).catch((e) => {
          toast.error(e instanceof Error ? e.message : String(e));
        });
      } else {
        toast.success(`已在 ${machineLabel} 启用任务规则`);
        setRulesOpen(true);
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
    void sendPrompt(text, { appendUserTurn: true });
  };

  const quickPrompts = [
    "简要汇报当前状态与待办",
    "列出你当前可用的能力",
    "帮我分析一个问题",
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AppPageHeader
        truncateTitle
        title={
          <span className="flex min-w-0 items-center gap-2">
            <AgentAvatar
              agentId={bot.id}
              avatar={bot.avatar}
              size={30}
              className="rounded-[24%]"
            />
            <span className="truncate">{bot.name}</span>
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
              onClick={() => setRulesOpen(true)}
              className="h-7 px-2 text-[11.5px] text-fg-2"
            >
              规则
            </Button>
            {messages.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={sending}
                onClick={handleReset}
                className="h-7 px-2 text-[11.5px] text-fg-2"
              >
                <SquarePen className="me-1 h-3.5 w-3.5" />
                新对话
              </Button>
            )}
          </div>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          {messages.length === 0 ? (
            <div className="flex flex-col items-center gap-3 py-20 text-center">
              <AgentAvatar
                agentId={bot.id}
                avatar={bot.avatar}
                size={52}
                className="rounded-[28%]"
              />
              <div className="space-y-1">
                <div className="text-[15px] font-semibold text-fg-1">
                  {bot.name}
                </div>
                <div className="text-caption text-fg-3">
                  {bot.description ||
                    `${machineLabel} · ${botEngineLabel(bot.appId || "antigravity")}`}
                </div>
              </div>
              <div className="mt-2 flex flex-wrap justify-center gap-2">
                {quickPrompts.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    disabled={sending}
                    onClick={() =>
                      void sendPrompt(prompt, { appendUserTurn: true })
                    }
                    className="rounded-full border border-border bg-subtle px-3.5 py-1.5 text-[12px] text-fg-2 transition-colors hover:bg-surface hover:text-fg-1 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {prompt}
                  </button>
                ))}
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
                    agentId={bot.id}
                    avatar={bot.avatar}
                    size={28}
                    className="mt-0.5 shrink-0 rounded-[24%]"
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2 text-[11px] text-fg-3">
                      <span className="font-medium text-fg-2">{bot.name}</span>
                      <span>
                        {machineLabel}
                        {m.model ? ` · ${m.model}` : ""}
                      </span>
                      {m.elapsedMs != null && (
                        <span className="tabular-nums">
                          {(m.elapsedMs / 1000).toFixed(1)}s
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
                              void sendPrompt(m.promptForRetry!, {
                                appendUserTurn: false,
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

          {sending && (
            <div className="phi-glass-card flex items-center gap-3 rounded-card px-3.5 py-2.5 text-caption text-fg-2">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-action" />
              <span>思考中…</span>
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
          <textarea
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
                    setDraft(`${matched[slashIndex % matched.length].command} `);
                    setSlashIndex(0);
                    return;
                  }
                }
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleSend();
              }
            }}
            placeholder={`给 ${bot.name} 发消息…（输入 / 创建任务）`}
            className="w-full resize-none bg-transparent text-[13.5px] text-fg-1 placeholder:text-fg-3 focus:outline-none"
          />
          <div className="mt-2 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ComposerPlusMenu
                nodeId={bot.nodeId}
                disabled={sending}
                onAdd={(items) =>
                  setAttachments((prev) => [...prev, ...items])
                }
              />
              <span className="rounded-full border border-border bg-subtle px-2.5 py-0.5 text-[11px] text-fg-2">
                {botEngineLabel(bot.appId || "antigravity")} · {machineLabel}
              </span>
            </div>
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

      <TaskRulesSheet
        open={rulesOpen}
        onOpenChange={setRulesOpen}
        targetKind="bot"
        targetId={bot.id}
        targetName={`${bot.name} · ${machineLabel}`}
        nodeId={bot.nodeId}
      />
    </div>
  );
}
