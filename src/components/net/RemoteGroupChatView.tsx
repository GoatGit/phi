import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, Check, Copy, Loader2, RotateCcw, Users } from "lucide-react";
import { toast } from "sonner";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { AgentAvatar } from "@/components/tasks/AgentAvatar";
import { BotMarkdown } from "@/components/bots/BotMarkdown";
import { Button } from "@/components/ui/button";
import {
  netApi,
  type RemoteBotItem,
  type RemoteGroupItem,
} from "@/lib/api/net";
import { shortMachineName } from "@/hooks/useRemoteNodes";
import { cn } from "@/lib/utils";

interface RemoteGroupTurn {
  id: string;
  role: "user" | "assistant" | "error";
  senderBotId?: string | null;
  senderName: string;
  content: string;
  durationMs?: number | null;
  promptForRetry?: string;
}

const groupHistoryStore = new Map<string, RemoteGroupTurn[]>();
const groupThreadStore = new Map<string, string>();
const groupInFlight = new Set<string>();

const MODE_LABELS: Array<{ id: "mention" | "arena" | "relay"; label: string }> = [
  { id: "mention", label: "@点名" },
  { id: "arena", label: "同题竞跑" },
  { id: "relay", label: "自动接力" },
];

export function RemoteGroupChatView({
  group,
  remoteBots,
}: {
  group: RemoteGroupItem;
  remoteBots: RemoteBotItem[];
}) {
  const storeKey = `${group.nodeId}:${group.id}`;
  const [messages, setMessages] = useState<RemoteGroupTurn[]>(
    () => groupHistoryStore.get(storeKey) ?? [],
  );
  const [draft, setDraft] = useState("");
  const [mode, setMode] = useState<"mention" | "arena" | "relay">(
    group.mode === "arena" || group.mode === "relay" ? group.mode : "mention",
  );
  const [sending, setSending] = useState(() => groupInFlight.has(storeKey));
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
    setMessages(groupHistoryStore.get(storeKey) ?? []);
    setSending(groupInFlight.has(storeKey));
    setMode(
      group.mode === "arena" || group.mode === "relay" ? group.mode : "mention",
    );
  }, [group.mode, storeKey]);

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

  const sendMessage = async (text: string, appendUserTurn = true) => {
    const clean = text.trim();
    if (!clean || groupInFlight.has(storeKey)) return;
    groupInFlight.add(storeKey);
    setSending(true);

    const current = groupHistoryStore.get(storeKey) ?? [];
    const nextWithUser: RemoteGroupTurn[] = appendUserTurn
      ? [
          ...current,
          {
            id: `u-${Date.now()}`,
            role: "user",
            senderName: "你",
            content: clean,
          },
        ]
      : current;
    groupHistoryStore.set(storeKey, nextWithUser);
    setMessages(nextWithUser);

    try {
      const res = await netApi.remoteGroupSend({
        nodeId: group.nodeId,
        groupId: group.id,
        threadId: groupThreadStore.get(storeKey) ?? null,
        content: clean,
        mode,
        maxHops: group.maxHops,
      });
      if (res.threadId) {
        groupThreadStore.set(storeKey, res.threadId);
      }
      const replyTurns: RemoteGroupTurn[] = (res.replies ?? []).map((r) => ({
        id: r.id || `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        role: r.status === "error" ? "error" : "assistant",
        senderBotId: r.senderBotId,
        senderName: r.senderName || "Bot",
        content: r.content,
        durationMs: r.durationMs,
      }));
      const updated = [...nextWithUser, ...replyTurns];
      groupHistoryStore.set(storeKey, updated);
      setMessages(updated);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      toast.error(errMsg);
      const updated: RemoteGroupTurn[] = [
        ...nextWithUser,
        {
          id: `e-${Date.now()}`,
          role: "error",
          senderName: group.name,
          content: errMsg,
          promptForRetry: clean,
        },
      ];
      groupHistoryStore.set(storeKey, updated);
      setMessages(updated);
    } finally {
      groupInFlight.delete(storeKey);
      setSending(false);
    }
  };

  const handleSend = () => {
    const text = draft.trim();
    if (!text || sending) return;
    setDraft("");
    void sendMessage(text, true);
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
            <span className="shrink-0 rounded-full bg-subtle px-2 py-0.5 text-[11px] font-normal tabular-nums text-fg-3">
              {group.memberBotIds.length} 人
            </span>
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
                              void sendMessage(m.promptForRetry!, false)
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
              <span>群成员协作中…</span>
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
            placeholder={`在 ${group.name} 中发消息…`}
            className="w-full resize-none bg-transparent text-[13.5px] text-fg-1 placeholder:text-fg-3 focus:outline-none"
          />
          <div className="mt-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1 rounded-full border border-border bg-subtle p-0.5">
              {MODE_LABELS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setMode(item.id)}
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
