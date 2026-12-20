import { useEffect, useRef, useState } from "react";
import { ArrowUp, Check, Copy, Loader2, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { AgentAvatar } from "@/components/tasks/AgentAvatar";
import { BotMarkdown } from "@/components/bots/BotMarkdown";
import { Button } from "@/components/ui/button";
import { netApi, type RemoteBotItem } from "@/lib/api/net";
import { shortMachineName } from "@/hooks/useRemoteNodes";
import { botEngineLabel } from "@/components/bots/BotEditorDialog";

interface RemoteChatTurn {
  id: string;
  role: "user" | "assistant" | "error";
  content: string;
  model?: string;
  elapsedMs?: number;
  promptForRetry?: string;
}

const remoteHistoryStore = new Map<string, RemoteChatTurn[]>();
const remoteInFlight = new Set<string>();

export function RemoteBotChatView({ bot }: { bot: RemoteBotItem }) {
  const storeKey = `${bot.nodeId}:${bot.id}`;
  const [messages, setMessages] = useState<RemoteChatTurn[]>(
    () => remoteHistoryStore.get(storeKey) ?? [],
  );
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(() => remoteInFlight.has(storeKey));
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setMessages(remoteHistoryStore.get(storeKey) ?? []);
    setSending(remoteInFlight.has(storeKey));
  }, [storeKey]);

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

  const sendPrompt = async (text: string, appendUserTurn = true) => {
    const clean = text.trim();
    if (!clean || remoteInFlight.has(storeKey)) return;
    remoteInFlight.add(storeKey);
    setSending(true);

    const current = remoteHistoryStore.get(storeKey) ?? [];
    const nextWithUser = appendUserTurn
      ? [
          ...current,
          { id: `u-${Date.now()}`, role: "user" as const, content: clean },
        ]
      : current;
    remoteHistoryStore.set(storeKey, nextWithUser);
    setMessages(nextWithUser);

    try {
      const res = await netApi.remoteBotInvoke({
        nodeId: bot.nodeId,
        appId: bot.appId || "antigravity",
        botId: bot.id,
        prompt: clean,
      });
      const updated: RemoteChatTurn[] = [
        ...nextWithUser,
        {
          id: `a-${Date.now()}`,
          role: "assistant",
          content: res.text,
          model: res.model,
          elapsedMs: res.elapsedMs,
        },
      ];
      remoteHistoryStore.set(storeKey, updated);
      setMessages(updated);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      toast.error(errMsg);
      const updated: RemoteChatTurn[] = [
        ...nextWithUser,
        {
          id: `e-${Date.now()}`,
          role: "error",
          content: errMsg,
          promptForRetry: clean,
        },
      ];
      remoteHistoryStore.set(storeKey, updated);
      setMessages(updated);
    } finally {
      remoteInFlight.delete(storeKey);
      setSending(false);
    }
  };

  const handleSend = () => {
    const text = draft.trim();
    if (!text || sending) return;
    setDraft("");
    void sendPrompt(text, true);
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
            <span className="shrink-0 rounded-full border border-border bg-subtle px-2 py-0.5 text-[11px] font-normal text-fg-2">
              {machineLabel}
            </span>
          </span>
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
                    onClick={() => void sendPrompt(prompt, true)}
                    className="rounded-full border border-border bg-subtle px-3.5 py-1.5 text-[12px] text-fg-2 transition-colors hover:bg-surface hover:text-fg-1"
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
                              void sendPrompt(m.promptForRetry!, false)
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
          <textarea
            rows={2}
            value={draft}
            disabled={sending}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleSend();
              }
            }}
            placeholder={`给 ${bot.name} 发消息…`}
            className="w-full resize-none bg-transparent text-[13.5px] text-fg-1 placeholder:text-fg-3 focus:outline-none"
          />
          <div className="mt-2 flex items-center justify-between">
            <span className="rounded-full border border-border bg-subtle px-2.5 py-0.5 text-[11px] text-fg-2">
              {botEngineLabel(bot.appId || "antigravity")} · {machineLabel}
            </span>
            <Button
              type="button"
              size="sm"
              disabled={sending || !draft.trim()}
              onClick={handleSend}
              className="h-7 rounded-full px-3 text-[12px]"
            >
              <ArrowUp className="me-1 h-3 w-3" />
              发送
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
