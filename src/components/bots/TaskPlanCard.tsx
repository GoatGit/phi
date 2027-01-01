import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CalendarClock,
  GitBranch,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  taskPlanApi,
  type PreflightIssue,
  type TaskPlanDraft,
  type TaskPlanSchedule,
} from "@/lib/api/taskPlan";

const MODE_LABELS: Record<string, string> = {
  single: "单任务",
  parallel: "并行执行",
  pipeline: "串行接力",
  recurring: "周期循环",
};

export interface TaskPlanBotOption {
  id: string;
  name: string;
}

export function TaskPlanCard({
  plan,
  bots,
  defaultWorkspaceRoot,
  defaultThreadId,
  submitting,
  onConfirm,
  onCancel,
}: {
  plan: TaskPlanDraft;
  bots: TaskPlanBotOption[];
  defaultWorkspaceRoot?: string | null;
  defaultThreadId?: string | null;
  submitting: boolean;
  onConfirm: (finalPlan: TaskPlanDraft) => void;
  onCancel: () => void;
}) {
  const [steps, setSteps] = useState(() => plan.steps.map((s) => ({ ...s })));
  const [scheduleEnabled, setScheduleEnabled] = useState(
    Boolean(plan.schedule),
  );
  const [scheduleKind, setScheduleKind] = useState<string>(
    plan.schedule?.kind ?? "daily",
  );
  const [scheduleExpr, setScheduleExpr] = useState<string>(
    plan.schedule?.expr ?? "09:00",
  );
  const [issues, setIssues] = useState<PreflightIssue[]>([]);
  const [preflightOk, setPreflightOk] = useState(true);

  const effectiveWorkspace = plan.workspaceRoot || defaultWorkspaceRoot || null;
  const effectiveThreadId = plan.threadId || defaultThreadId || null;

  const finalPlan: TaskPlanDraft = useMemo(() => {
    const schedule: TaskPlanSchedule | null =
      scheduleEnabled && scheduleExpr.trim()
        ? { kind: scheduleKind, expr: scheduleExpr.trim() }
        : null;
    const activeKeys = new Set(steps.map((s) => s.key));
    return {
      ...plan,
      workspaceRoot: effectiveWorkspace,
      threadId: effectiveThreadId,
      mode: schedule
        ? "recurring"
        : steps.length <= 1
          ? "single"
          : plan.mode === "parallel"
            ? "parallel"
            : "pipeline",
      schedule,
      steps: steps.map((s) => ({
        ...s,
        dependsOn: s.dependsOn.filter((d) => activeKeys.has(d)),
      })),
    };
  }, [
    effectiveThreadId,
    effectiveWorkspace,
    plan,
    scheduleEnabled,
    scheduleExpr,
    scheduleKind,
    steps,
  ]);

  // 实时前置体检：在点击确认前就暴露工作区、Bot 白名单、同文件冲突与排期错误。
  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void taskPlanApi
        .preflight(finalPlan)
        .then((report) => {
          if (cancelled) return;
          setIssues(report.issues);
          setPreflightOk(report.ok);
        })
        .catch(() => {
          if (!cancelled) {
            setPreflightOk(true);
            setIssues([]);
          }
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [finalPlan]);

  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");

  return (
    <div
      data-testid="task-plan-card"
      className="space-y-3 rounded-panel border border-action bg-surface p-3.5 text-[12px]"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <GitBranch aria-hidden className="h-4 w-4 text-action" />
            <span className="font-semibold text-fg-1">
              任务计划 · {plan.title}
            </span>
            <span className="rounded bg-action-soft px-1.5 py-0.5 text-[10px] font-medium text-action">
              {MODE_LABELS[finalPlan.mode] ?? finalPlan.mode}
            </span>
          </div>
          {plan.summary && (
            <p className="m-0 mt-0.5 text-[11.5px] text-fg-2">{plan.summary}</p>
          )}
        </div>
        <button
          type="button"
          aria-label="收起任务计划"
          disabled={submitting}
          onClick={onCancel}
          className="rounded p-1 text-fg-3 hover:bg-subtle hover:text-fg-1 disabled:opacity-50"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* 周期 / 定时设置 */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border bg-subtle px-2.5 py-1.5 text-[11px]">
        <label className="flex cursor-pointer items-center gap-2 text-fg-2">
          <CalendarClock aria-hidden className="h-3.5 w-3.5 text-fg-3" />
          <span>定时 / 周期循环执行</span>
          <Switch
            size="sm"
            checked={scheduleEnabled}
            disabled={submitting}
            onCheckedChange={setScheduleEnabled}
          />
        </label>
        {scheduleEnabled && (
          <div className="flex items-center gap-1.5">
            <select
              aria-label="排期类型"
              disabled={submitting}
              value={scheduleKind}
              onChange={(e) => setScheduleKind(e.target.value)}
              className="h-6 rounded-control border border-border bg-surface px-1.5 text-[11px] text-fg-1"
            >
              <option value="daily">每天</option>
              <option value="interval">每隔</option>
              <option value="once">单次</option>
            </select>
            <Input
              aria-label="排期表达式"
              disabled={submitting}
              value={scheduleExpr}
              placeholder={
                scheduleKind === "interval"
                  ? "2h"
                  : scheduleKind === "once"
                    ? "2026-12-30 09:00"
                    : "09:00"
              }
              onChange={(e) => setScheduleExpr(e.target.value)}
              className="h-6 w-28 bg-surface px-2 font-mono text-[11px]"
            />
          </div>
        )}
      </div>

      {/* 步骤编排列表 */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-medium text-fg-3">
          执行步骤（确认前可改派 Bot、开关回群审批门禁或删减步骤）
        </div>
        {steps.map((step, idx) => (
          <div
            key={step.key}
            className="space-y-1.5 rounded-control border border-border bg-subtle px-2.5 py-2"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold text-fg-2">
                #{idx + 1} {step.key}
              </span>
              <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-fg-1">
                {step.title}
              </span>
              {step.dependsOn.length > 0 && (
                <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-[10px] text-fg-3">
                  依赖 {step.dependsOn.join(", ")}
                </span>
              )}
              <select
                aria-label={`步骤 ${step.title} 执行 Bot`}
                disabled={submitting}
                value={step.assigneeBotId ?? ""}
                onChange={(e) =>
                  setSteps((prev) =>
                    prev.map((item, i) =>
                      i === idx
                        ? { ...item, assigneeBotId: e.target.value || null }
                        : item,
                    ),
                  )
                }
                className="h-6 rounded-control border border-border bg-surface px-1.5 text-[11px] text-fg-1"
              >
                <option value="">自动分配</option>
                {bots.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={submitting}
                onClick={() =>
                  setSteps((prev) =>
                    prev.map((item, i) =>
                      i === idx
                        ? {
                            ...item,
                            gate:
                              item.gate === "group-approval"
                                ? "auto"
                                : "group-approval",
                          }
                        : item,
                    ),
                  )
                }
                className={
                  step.gate === "group-approval"
                    ? "rounded bg-warning-soft px-1.5 py-0.5 text-[10px] font-medium text-warning-text"
                    : "rounded bg-surface px-1.5 py-0.5 text-[10px] text-fg-3 hover:text-fg-1"
                }
              >
                {step.gate === "group-approval" ? "回群等确认" : "自动接力"}
              </button>
              {steps.length > 1 && (
                <button
                  type="button"
                  aria-label={`移除步骤 ${step.title}`}
                  disabled={submitting}
                  onClick={() =>
                    setSteps((prev) => prev.filter((_, i) => i !== idx))
                  }
                  className="rounded p-0.5 text-fg-3 hover:bg-surface hover:text-danger-text disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            {step.acceptance.length > 0 && (
              <div className="truncate text-[11px] text-fg-3">
                验收：{step.acceptance.join(" · ")}
              </div>
            )}
          </div>
        ))}
      </div>

      {/* 前置体检提示 */}
      {errors.length > 0 && (
        <div className="space-y-1 rounded-control border border-danger bg-danger-soft px-2.5 py-2 text-[11px] text-danger-text">
          {errors.map((e, i) => (
            <div key={`${e.code}-${i}`} className="flex items-start gap-1.5">
              <AlertTriangle aria-hidden className="mt-0.5 h-3 w-3 shrink-0" />
              <span>{e.message}</span>
            </div>
          ))}
        </div>
      )}
      {warnings.length > 0 && (
        <div className="space-y-1 rounded-control border border-warning bg-warning-soft px-2.5 py-1.5 text-[11px] text-warning-text">
          {warnings.map((w, i) => (
            <div key={`${w.code}-${i}`}>{w.message}</div>
          ))}
        </div>
      )}

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <span className="flex items-center gap-1 text-[11px] text-fg-3">
          <ShieldCheck aria-hidden className="h-3.5 w-3.5" />
          <span>确认前不会建卡；同一计划幂等防重</span>
        </span>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="compact"
            disabled={submitting}
            onClick={onCancel}
          >
            暂不执行
          </Button>
          <Button
            type="button"
            size="compact"
            disabled={submitting || steps.length === 0 || !preflightOk}
            onClick={() => onConfirm(finalPlan)}
          >
            {submitting ? "启动中…" : `确认并启动（${steps.length} 步）`}
          </Button>
        </div>
      </div>
    </div>
  );
}
