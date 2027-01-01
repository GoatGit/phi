import { useTranslation } from "react-i18next";
import { Clock, CheckCircle2, RotateCcw, Sparkles } from "lucide-react";
import type { BotThread } from "@/lib/api/bots";
import { cn } from "@/lib/utils";

export type ThreadAttentionFilter = "active" | "snoozed" | "done";

export function classifyThreadAttention(
  thread: BotThread,
  nowMs = Date.now(),
): ThreadAttentionFilter {
  if (thread.doneAt && thread.doneAt > 0) return "done";
  if (thread.snoozedUntil && thread.snoozedUntil > nowMs) return "snoozed";
  return "active";
}

export function buildSnoozePresets(nowMs = Date.now()) {
  const min = 60_000;
  const hour = 60 * min;
  const tomorrow = new Date(nowMs);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  return [
    { key: "15m", ts: nowMs + 15 * min },
    { key: "1h", ts: nowMs + hour },
    { key: "3h", ts: nowMs + 3 * hour },
    { key: "tomorrow", ts: tomorrow.getTime() },
  ] as const;
}

export function ThreadAttentionTabs({
  value,
  counts,
  onChange,
}: {
  value: ThreadAttentionFilter;
  counts: Record<ThreadAttentionFilter, number>;
  onChange: (next: ThreadAttentionFilter) => void;
}) {
  const { t } = useTranslation();
  const tabs: Array<{ key: ThreadAttentionFilter; label: string }> = [
    { key: "active", label: t("bots.attention.active") },
    { key: "snoozed", label: t("bots.attention.snoozed") },
    { key: "done", label: t("bots.attention.done") },
  ];

  return (
    <div
      className="flex items-center gap-1 px-1.5 pb-1.5"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {tabs.map((tab) => (
        <button
          key={tab.key}
          type="button"
          onClick={() => onChange(tab.key)}
          className={cn(
            "flex-1 rounded px-1.5 py-0.5 text-[10.5px] transition-colors",
            value === tab.key
              ? "bg-selected font-medium text-fg-1"
              : "text-fg-3 hover:bg-subtle hover:text-fg-1",
          )}
        >
          {tab.label}
          {counts[tab.key] > 0 ? ` ${counts[tab.key]}` : ""}
        </button>
      ))}
    </div>
  );
}

export function ThreadAttentionActions({
  thread,
  onSnooze,
  onToggleDone,
}: {
  thread: BotThread;
  onSnooze: (threadId: string, until: number | null) => void;
  onToggleDone: (threadId: string, done: boolean) => void;
}) {
  const { t } = useTranslation();
  const isDone = Boolean(thread.doneAt && thread.doneAt > 0);
  const isSnoozed = Boolean(
    thread.snoozedUntil && thread.snoozedUntil > Date.now(),
  );

  return (
    <div
      className="flex shrink-0 items-center gap-0.5"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        title={
          isSnoozed
            ? t("bots.attention.unsnooze")
            : t("bots.attention.snooze1h")
        }
        aria-label={
          isSnoozed
            ? t("bots.attention.unsnooze")
            : t("bots.attention.snooze1h")
        }
        onClick={() =>
          onSnooze(thread.id, isSnoozed ? null : Date.now() + 60 * 60_000)
        }
        className="rounded p-1 text-fg-3 hover:bg-subtle hover:text-fg-1"
      >
        {isSnoozed ? (
          <RotateCcw className="h-3 w-3" />
        ) : (
          <Clock className="h-3 w-3" />
        )}
      </button>
      <button
        type="button"
        title={
          isDone
            ? t("bots.attention.reopen")
            : t("bots.attention.markDone")
        }
        aria-label={
          isDone
            ? t("bots.attention.reopen")
            : t("bots.attention.markDone")
        }
        onClick={() => onToggleDone(thread.id, !isDone)}
        className={cn(
          "rounded p-1 transition-colors hover:bg-subtle",
          isDone ? "text-emerald-600 dark:text-emerald-400" : "text-fg-3 hover:text-fg-1",
        )}
      >
        <CheckCircle2 className="h-3 w-3" />
      </button>
    </div>
  );
}

export function QuickChatBadge() {
  const { t } = useTranslation();
  return (
    <span className="inline-flex items-center gap-1 rounded bg-subtle px-1.5 py-0.5 text-[10px] text-fg-2">
      <Sparkles className="h-2.5 w-2.5" />
      <span>{t("bots.attention.quickChatReadonly")}</span>
    </span>
  );
}
