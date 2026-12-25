import { useEffect, useState } from "react";
import { Check, ChevronRight, Loader2, X } from "@/components/icons/phiIconSet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { TaskDecision, TaskDistillDraft } from "@/lib/api/bots";
import { cn } from "@/lib/utils";

export interface DistillTaskConfirmPayload {
  title: string;
  goal: string;
  scope: string;
  nonGoals: string;
  acceptance: string[];
  openQuestions: string[];
  decisions: TaskDecision[];
  assigneeBotId: string | null;
  autoStart: boolean;
}

function linesToList(raw: string): string[] {
  return raw
    .split("\n")
    .map((line) => line.replace(/^[-*•\d.)、\s]+/, "").trim())
    .filter(Boolean);
}

/**
 * 会话内「提炼为任务」极简确认条。
 *
 * - 默认只展示标题、一句话目标与负责徽标；
 * - 若有待决问题，直接以「问题 → 单行作答」呈现，全部答完即自动解锁「创建并执行」，
 *   回答原样写入任务卡 `### 已确认的决定`，也可点「跳过并执行」直接按默认推进；
 * - 范围、非目标、验收标准与负责 Bot 切换收在「编辑细节」内按需展开。
 */
function pickPreferredBotId(
  defaultBotId: string | null,
  bots: ReadonlyArray<{ id: string; name: string; disabled?: boolean }>,
): string {
  if (defaultBotId) {
    const matched = bots.find((b) => b.id === defaultBotId);
    if (matched && !matched.disabled) return matched.id;
  }
  const firstActive = bots.find((b) => !b.disabled);
  if (firstActive) return firstActive.id;
  return defaultBotId ?? bots[0]?.id ?? "";
}

export function DistillTaskCard({
  draft,
  distilling,
  submitting,
  availableBots,
  defaultAssigneeBotId,
  onConfirm,
  onCancel,
}: {
  draft: TaskDistillDraft;
  distilling: boolean;
  submitting: boolean;
  availableBots: Array<{ id: string; name: string; disabled?: boolean }>;
  defaultAssigneeBotId: string | null;
  onConfirm: (payload: DistillTaskConfirmPayload) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(draft.title);
  const [goal, setGoal] = useState(draft.goal);
  const [scope, setScope] = useState(draft.scope);
  const [nonGoals, setNonGoals] = useState(draft.nonGoals);
  const [acceptanceText, setAcceptanceText] = useState(
    draft.acceptance.join("\n"),
  );
  const [questions, setQuestions] = useState<string[]>(draft.openQuestions);
  const [answers, setAnswers] = useState<string[]>(() =>
    draft.openQuestions.map(() => ""),
  );
  const [assigneeBotId, setAssigneeBotId] = useState<string>(() =>
    pickPreferredBotId(defaultAssigneeBotId, availableBots),
  );
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    setTitle(draft.title);
    setGoal(draft.goal);
    setScope(draft.scope);
    setNonGoals(draft.nonGoals);
    setAcceptanceText(draft.acceptance.join("\n"));
    setQuestions(draft.openQuestions);
    setAnswers(draft.openQuestions.map(() => ""));
  }, [draft]);

  useEffect(() => {
    setAssigneeBotId(pickPreferredBotId(defaultAssigneeBotId, availableBots));
  }, [defaultAssigneeBotId, availableBots]);

  const acceptance = linesToList(acceptanceText);
  const answeredDecisions: TaskDecision[] = [];
  const unansweredQuestions: string[] = [];
  questions.forEach((q, idx) => {
    const cleanQ = q.trim();
    if (!cleanQ) return;
    const ans = (answers[idx] ?? "").trim();
    if (ans) answeredDecisions.push({ question: cleanQ, answer: ans });
    else unansweredQuestions.push(cleanQ);
  });

  const hasUnanswered = unansweredQuestions.length > 0;
  const selectedBot = availableBots.find((b) => b.id === assigneeBotId) ?? null;
  const assigneeName = selectedBot?.name ?? null;

  const metaParts: string[] = [];
  if (acceptance.length > 0) metaParts.push(`${acceptance.length} 条验收`);
  if (scope.trim()) metaParts.push("含范围");
  if (nonGoals.trim()) metaParts.push("含非目标");

  const submit = (forceStart = false) => {
    if (submitting || distilling || !title.trim()) return;
    onConfirm({
      title: title.trim(),
      goal: goal.trim(),
      scope: scope.trim(),
      nonGoals: nonGoals.trim(),
      acceptance,
      openQuestions: forceStart ? [] : unansweredQuestions,
      decisions: answeredDecisions,
      assigneeBotId: assigneeBotId.trim() || null,
      autoStart: forceStart || !hasUnanswered,
    });
  };

  if (distilling) {
    return (
      <div
        className="mb-2 flex items-center justify-between gap-3 rounded-panel border border-border bg-surface px-3.5 py-2.5"
        role="region"
        aria-label="提炼为任务"
      >
        <div className="flex min-w-0 items-center gap-2 text-[12.5px] text-fg-2">
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-action-text" />
          <span className="truncate">正在提炼任务…</span>
        </div>
        <button
          type="button"
          onClick={onCancel}
          className="rounded p-1 text-fg-3 hover:bg-subtle hover:text-fg-1"
          aria-label="取消"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }

  return (
    <div
      className="mb-2 rounded-panel border border-border bg-surface px-3.5 py-3"
      role="region"
      aria-label="提炼为任务确认"
    >
      {/* 顶栏：可直接点改的标题 + 负责 Bot 徽标 + 关闭 */}
      <div className="flex items-start gap-2">
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          disabled={submitting}
          placeholder="任务标题"
          aria-label="任务标题"
          className="min-w-0 flex-1 bg-transparent text-[13.5px] font-medium text-fg-1 outline-none placeholder:text-fg-3 focus:rounded focus:bg-subtle focus:px-1.5"
        />
        {assigneeName && (
          <span
            className={cn(
              "mt-0.5 shrink-0 rounded-full bg-subtle px-2 py-0.5 text-[11px]",
              selectedBot?.disabled ? "text-warning-text" : "text-fg-2",
            )}
          >
            {selectedBot?.disabled
              ? `${assigneeName}（已停用派发）`
              : assigneeName}
          </span>
        )}
        <button
          type="button"
          onClick={onCancel}
          className="shrink-0 rounded p-0.5 text-fg-3 hover:bg-subtle hover:text-fg-1"
          aria-label="取消"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* 目标摘要 */}
      {!editing && goal.trim() ? (
        <p className="m-0 mt-1.5 line-clamp-2 text-[12px] leading-relaxed text-fg-2">
          {goal.trim()}
        </p>
      ) : null}

      {/* 待决问题：逐条 Q→A，全部回答即解锁「创建并执行」 */}
      {questions.length > 0 && (
        <div className="mt-2.5 space-y-2 rounded-control border border-border bg-subtle px-2.5 py-2">
          <div className="flex items-center justify-between text-[11px]">
            <span
              className={cn(
                "font-medium",
                hasUnanswered ? "text-warning-text" : "text-action-text",
              )}
            >
              {hasUnanswered
                ? `待确认 ${unansweredQuestions.length}/${questions.length} 项（答完即可自动执行）`
                : `已全部回答（${answeredDecisions.length} 项），可直接创建并执行`}
            </span>
          </div>
          {questions.map((q, idx) => (
            <div key={`${idx}-${q.slice(0, 12)}`} className="space-y-1">
              <div className="text-[11.5px] leading-snug text-fg-1">
                {idx + 1}. {q}
              </div>
              <input
                value={answers[idx] ?? ""}
                disabled={submitting}
                placeholder="输入你的决定…"
                aria-label={`回答问题 ${idx + 1}`}
                onChange={(e) => {
                  const val = e.target.value;
                  setAnswers((prev) => {
                    const next = [...prev];
                    next[idx] = val;
                    return next;
                  });
                }}
                className="h-7 w-full rounded-control border border-border bg-surface px-2 text-[11.5px] text-fg-1 outline-none placeholder:text-fg-3 focus:border-ring"
              />
            </div>
          ))}
        </div>
      )}

      {/* 按需展开的细节编辑区 */}
      {editing && (
        <div className="mt-2.5 space-y-2 border-t border-border pt-2.5 text-[12px]">
          <div className="space-y-1">
            <span className="text-[11px] text-fg-3">目标</span>
            <Textarea
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              rows={2}
              className="min-h-[52px] resize-y text-[12px]"
              disabled={submitting}
            />
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <span className="text-[11px] text-fg-3">范围</span>
              <Input
                value={scope}
                onChange={(e) => setScope(e.target.value)}
                placeholder="可选"
                className="h-7 text-[11.5px]"
                disabled={submitting}
              />
            </div>
            <div className="space-y-1">
              <span className="text-[11px] text-fg-3">非目标</span>
              <Input
                value={nonGoals}
                onChange={(e) => setNonGoals(e.target.value)}
                placeholder="可选"
                className="h-7 text-[11.5px]"
                disabled={submitting}
              />
            </div>
          </div>

          <div className="space-y-1">
            <span className="text-[11px] text-fg-3">验收标准（每行一条）</span>
            <Textarea
              value={acceptanceText}
              onChange={(e) => setAcceptanceText(e.target.value)}
              rows={3}
              className="min-h-[64px] resize-y text-[11.5px]"
              disabled={submitting}
            />
          </div>

          {availableBots.length > 1 && (
            <label className="inline-flex items-center gap-2 text-[11.5px] text-fg-3">
              <span>负责 Bot</span>
              <select
                value={assigneeBotId}
                onChange={(e) => setAssigneeBotId(e.target.value)}
                disabled={submitting}
                className="h-7 rounded-control border border-border bg-surface px-2 text-[11.5px] text-fg-1"
              >
                {availableBots.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.disabled ? `${b.name}（已停用派发）` : b.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}

      {/* 底栏：极简元信息 + 折叠细节 + 单一主动作 */}
      <div className="mt-2.5 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setEditing((v) => !v)}
          className="inline-flex min-w-0 items-center gap-1 text-[11.5px] text-fg-3 transition-colors hover:text-fg-1"
        >
          <ChevronRight
            className={cn(
              "h-3 w-3 shrink-0 transition-transform",
              editing ? "rotate-90" : "rotate-0",
            )}
          />
          <span className="truncate">
            {editing
              ? "收起细节"
              : metaParts.length > 0
                ? `编辑细节 · ${metaParts.join(" · ")}`
                : "编辑细节"}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {hasUnanswered && (
            <Button
              type="button"
              variant="ghost"
              size="compact"
              disabled={submitting || !title.trim()}
              onClick={() => submit(true)}
            >
              跳过并执行
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="compact"
            disabled={submitting}
            onClick={onCancel}
          >
            取消
          </Button>
          <Button
            type="button"
            size="compact"
            disabled={submitting || !title.trim()}
            onClick={() => submit(false)}
          >
            {submitting ? (
              <Loader2 className="mr-1 h-3 w-3 animate-spin" />
            ) : (
              <Check className="mr-1 h-3 w-3" />
            )}
            {hasUnanswered ? "暂缓建卡" : "创建并执行"}
          </Button>
        </div>
      </div>
    </div>
  );
}
