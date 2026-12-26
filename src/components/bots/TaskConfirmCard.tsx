import { useState } from "react";
import { Check, Loader2, X } from "@/components/icons/phiIconSet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { ExecutionPattern, TriggerKind } from "@/lib/api/taskSpecs";
import {
  patternLabel,
  triggerLabel,
  type ParsedTaskDraft,
} from "./taskCommands";
import { cn } from "@/lib/utils";

const SIGNAL_SOURCES = [
  "gmail",
  "github",
  "slack",
  "linear",
  "notion",
  "discord",
  "feishu",
  "webhook",
];

export interface TaskConfirmResult {
  title: string;
  prompt: string;
  triggerKind: TriggerKind;
  pattern: ExecutionPattern;
  scheduleExpr: string | null;
  signalSource: string | null;
  signalFilter: string | null;
  participantBotIds: string[];
  threadPolicy: "reuse" | "new";
  maxHops: number | null;
}

export function TaskConfirmCard({
  initial,
  targetKind = "bot",
  availableBots,
  defaultTargetBotId,
  submitting,
  onConfirm,
  onCancel,
}: {
  initial: ParsedTaskDraft;
  targetKind?: "bot" | "group";
  availableBots?: Array<{ id: string; name: string }>;
  defaultTargetBotId?: string;
  submitting?: boolean;
  onConfirm: (result: TaskConfirmResult) => void;
  onCancel: () => void;
}) {
  const [triggerKind, setTriggerKind] = useState<TriggerKind>(
    initial.triggerKind,
  );
  const [pattern, setPattern] = useState<ExecutionPattern>(
    targetKind === "bot" ? "solo" : initial.pattern,
  );
  const [threadPolicy, setThreadPolicy] = useState<"reuse" | "new">(
    initial.triggerKind === "once" ? "new" : "reuse",
  );
  const [maxHops, setMaxHops] = useState<number>(3);
  const [title, setTitle] = useState(initial.title);
  const [prompt, setPrompt] = useState(initial.prompt);
  const [scheduleExpr, setScheduleExpr] = useState(
    initial.scheduleExpr || "daily 09:00",
  );
  const [signalSource, setSignalSource] = useState(
    initial.signalSource || "gmail",
  );
  const [signalFilter, setSignalFilter] = useState(initial.signalFilter || "");
  const [participants, setParticipants] = useState<string[]>(() => {
    if (!availableBots || availableBots.length === 0) return [];
    const base = defaultTargetBotId ? [defaultTargetBotId] : [];
    for (const b of availableBots) {
      if (!base.includes(b.id) && base.length < 2) base.push(b.id);
    }
    return base;
  });

  const toggleBot = (id: string) => {
    setParticipants((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  return (
    <div className="mb-2 rounded-panel border border-accent/35 bg-surface p-3 shadow-sm">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[12.5px] font-medium text-fg-1">
          <span>确认创建任务</span>
          <span className="rounded bg-action-soft px-1.5 py-0.5 text-[10.5px] text-action">
            {triggerLabel(triggerKind)} · {patternLabel(pattern)}
          </span>
        </div>
        <button
          type="button"
          onClick={onCancel}
          className="rounded p-1 text-fg-3 hover:bg-surface-alt hover:text-fg-1"
          aria-label="取消"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="space-y-2.5 text-[12px]">
        <div className="grid grid-cols-2 gap-2">
          <div className="space-y-1">
            <span className="text-[11px] text-fg-3">触发方式</span>
            <div className="flex gap-1">
              {(["once", "timer", "signal"] as TriggerKind[]).map((tk) => (
                <button
                  key={tk}
                  type="button"
                  onClick={() => setTriggerKind(tk)}
                  className={cn(
                    "flex-1 rounded-control border px-2 py-1 text-[11px] transition-colors",
                    triggerKind === tk
                      ? "border-action bg-action-soft font-medium text-action"
                      : "border-border bg-surface-alt/50 text-fg-2 hover:text-fg-1",
                  )}
                >
                  {triggerLabel(tk)}
                </button>
              ))}
            </div>
          </div>
          <div className="space-y-1">
            <span className="text-[11px] text-fg-3">协作模式</span>
            <div className="flex gap-1">
              {(["solo", "arena", "relay"] as ExecutionPattern[]).map((pt) => {
                const blocked = targetKind === "bot" && pt !== "solo";
                return (
                  <button
                    key={pt}
                    type="button"
                    disabled={blocked}
                    title={blocked ? "多 Bot 协作请在群组中发起" : undefined}
                    onClick={() => setPattern(pt)}
                    className={cn(
                      "flex-1 rounded-control border px-2 py-1 text-[11px] transition-colors",
                      pattern === pt
                        ? "border-action bg-action-soft font-medium text-action"
                        : "border-border bg-surface-alt/50 text-fg-2 hover:text-fg-1",
                      blocked && "cursor-not-allowed opacity-40",
                    )}
                  >
                    {patternLabel(pt)}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <Input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="任务标题（留空自动截取指令前段）"
          className="h-8 text-[12px]"
        />

        <Textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="描述具体要完成的任务内容…"
          rows={2}
          className="min-h-[54px] resize-none text-[12px]"
        />

        {triggerKind === "timer" && (
          <div className="space-y-1">
            <span className="text-[11px] text-fg-3">
              定时规则（支持 every 30m / every 2h / daily 09:00 / once
              2026-12-22 09:00）
            </span>
            <Input
              value={scheduleExpr}
              onChange={(e) => setScheduleExpr(e.target.value)}
              placeholder="daily 09:00"
              className="h-8 font-mono text-[12px]"
            />
          </div>
        )}

        {triggerKind === "signal" && (
          <div className="space-y-1.5">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <span className="text-[11px] text-fg-3">信号来源</span>
                <select
                  value={signalSource}
                  onChange={(e) => setSignalSource(e.target.value)}
                  className="h-8 w-full rounded-control border border-border bg-surface px-2 text-[12px] text-fg-1"
                >
                  {SIGNAL_SOURCES.map((src) => (
                    <option key={src} value={src}>
                      {src}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <span className="text-[11px] text-fg-3">
                  匹配关键字（可选）
                </span>
                <Input
                  value={signalFilter}
                  onChange={(e) => setSignalFilter(e.target.value)}
                  placeholder="如 invoice / urgent"
                  className="h-8 text-[12px]"
                />
              </div>
            </div>
            <p className="m-0 rounded-control bg-warning-soft px-2 py-1 text-[10.5px] text-warning-text">
              提示：外部连接器自动监听尚未接入，当前信号规则需通过手动或 Webhook
              触发。
            </p>
          </div>
        )}

        {pattern !== "solo" && availableBots && availableBots.length > 1 && (
          <div className="space-y-1">
            <span className="text-[11px] text-fg-3">参与 Bot（可多选）</span>
            <div className="flex flex-wrap gap-1.5">
              {availableBots.map((b) => {
                const selected = participants.includes(b.id);
                return (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => toggleBot(b.id)}
                    className={cn(
                      "rounded-full border px-2 py-0.5 text-[11px] transition-colors",
                      selected
                        ? "border-action bg-action-soft text-action"
                        : "border-border bg-surface-alt/40 text-fg-2",
                    )}
                  >
                    {selected ? "✓ " : ""}
                    {b.name}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px] text-fg-3">
          <div className="flex items-center gap-1.5">
            <span>话题策略</span>
            <button
              type="button"
              onClick={() => setThreadPolicy("reuse")}
              className={cn(
                "rounded border px-1.5 py-0.5",
                threadPolicy === "reuse"
                  ? "border-action bg-action-soft text-action"
                  : "border-border text-fg-2",
              )}
            >
              复用同一话题
            </button>
            <button
              type="button"
              onClick={() => setThreadPolicy("new")}
              className={cn(
                "rounded border px-1.5 py-0.5",
                threadPolicy === "new"
                  ? "border-action bg-action-soft text-action"
                  : "border-border text-fg-2",
              )}
            >
              每次新建
            </button>
          </div>
          {pattern === "relay" && (
            <label className="flex items-center gap-1.5">
              <span>最大跳数</span>
              <input
                type="number"
                min={1}
                max={5}
                value={maxHops}
                onChange={(e) =>
                  setMaxHops(
                    Math.min(5, Math.max(1, Number(e.target.value) || 1)),
                  )
                }
                className="h-6 w-12 rounded border border-border bg-surface px-1.5 text-center font-mono text-[11px] text-fg-1"
              />
            </label>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onCancel}
            className="h-7 px-2.5 text-[11.5px]"
          >
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={submitting || !prompt.trim()}
            onClick={() =>
              onConfirm({
                title: title.trim() || prompt.trim().slice(0, 32),
                prompt: prompt.trim(),
                triggerKind,
                pattern,
                scheduleExpr:
                  triggerKind === "timer"
                    ? scheduleExpr.trim() || "daily 09:00"
                    : null,
                signalSource:
                  triggerKind === "signal"
                    ? signalSource.trim() || "gmail"
                    : null,
                signalFilter:
                  triggerKind === "signal" ? signalFilter.trim() || null : null,
                participantBotIds: pattern !== "solo" ? participants : [],
                threadPolicy,
                maxHops: pattern === "relay" ? maxHops : null,
              })
            }
            className="h-7 gap-1 px-3 text-[11.5px]"
          >
            {submitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Check className="h-3.5 w-3.5" />
            )}
            {triggerKind === "once" ? "创建并执行" : "保存并启用"}
          </Button>
        </div>
      </div>
    </div>
  );
}
