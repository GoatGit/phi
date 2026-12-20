import { useEffect, useRef, useState } from "react";
import { Loader2, Send } from "lucide-react";
import { toast } from "sonner";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { AgentAvatar } from "@/components/tasks/AgentAvatar";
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
}

const remoteHistoryStore = new Map<string, RemoteChatTurn[]>();

export function RemoteBotChatView({ bot }: { bot: RemoteBotItem }) {
  const storeKey = `${bot.nodeId}:${bot.id}`;
  const [messages, setMessages] = useState<RemoteChatTurn[]>(
    () => remoteHistoryStore.get(storeKey) ?? [],
  );
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setMessages(remoteHistoryStore.get(storeKey) ?? []);
  }, [storeKey]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, sending]);

  const machineLabel = shortMachineName(bot.nodeName);

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setDraft("");
    setSending(true);
    const userTurn: RemoteChatTurn = {
      id: `u-${Date.now()}`,
      role: "user",
      content: text,
    };
    const nextWithUser = [...messages, userTurn];
    remoteHistoryStore.set(storeKey, nextWithUser);
    setMessages(nextWithUser);

    try {
      const res = await netApi.remoteBotInvoke({
        nodeId: bot.nodeId,
        appId: bot.appId || "antigravity",
        prompt: text,
      });
      const replyTurn: RemoteChatTurn = {
        id: `a-${Date.now()}`,
        role: "assistant",
        content: res.text,
        model: res.model,
        elapsedMs: res.elapsedMs,
      };
      const updated = [...nextWithUser, replyTurn];
      remoteHistoryStore.set(storeKey, updated);
      setMessages(updated);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      toast.error(errMsg);
      const errTurn: RemoteChatTurn = {
        id: `e-${Date.now()}`,
        role: "error",
        content: errMsg,
      };
      const updated = [...nextWithUser, errTurn];
      remoteHistoryStore.set(storeKey, updated);
      setMessages(updated);
    } finally {
      setSending(false);
    }
  };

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
            <div className="flex flex-col items-center gap-2 py-20 text-center">
              <AgentAvatar
                agentId={bot.id}
                avatar={bot.avatar}
                size={52}
                className="rounded-[28%]"
              />
              <div className="text-[15px] font-semibold text-fg-1">
                {bot.name}
              </div>
              <div className="text-caption text-fg-3">
                {machineLabel} · {botEngineLabel(bot.appId || "antigravity")}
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
                <div key={m.id} className="flex items-start gap-2.5">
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
                    </div>
                    <div
                      className={
                        m.role === "error"
                          ? "rounded-card border border-danger/40 bg-danger-soft px-3.5 py-2.5 text-body text-danger-text"
                          : "whitespace-pre-wrap rounded-card border border-border bg-surface px-3.5 py-2.5 text-body text-fg-1"
                      }
                    >
                      {m.content}
                    </div>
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
                void handleSend();
              }
            }}
            placeholder={`给 ${bot.name}（${machineLabel}）发消息…`}
            className="w-full resize-none bg-transparent text-[13.5px] text-fg-1 placeholder:text-fg-3 focus:outline-none"
          />
          <div className="mt-2 flex items-center justify-between">
            <span className="rounded-full border border-border bg-subtle px-2.5 py-0.5 text-[11px] text-fg-2">
              {machineLabel} · {botEngineLabel(bot.appId || "antigravity")}
            </span>
            <Button
              type="button"
              size="sm"
              disabled={sending || !draft.trim()}
              onClick={() => void handleSend()}
              className="h-7 rounded-full px-3 text-[12px]"
            >
              <Send className="me-1 h-3 w-3" />
              发送
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
