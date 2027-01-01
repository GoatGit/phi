import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { CalendarClock, Pause, Play, RefreshCw, X } from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { Button } from "@/components/ui/button";
import { subscribeRouterUpdated } from "@/lib/routerEvents";
import { taskPlanApi, type TaskPlanView } from "@/lib/api/taskPlan";

const STATUS_LABELS: Record<string, string> = {
  active: "运行中",
  paused: "已暂停",
  completed: "已完成",
  cancelled: "已终止",
};

export function TaskPlansDrawer({
  threadId,
  onClose,
}: {
  threadId?: string | null;
  onClose: () => void;
}) {
  const [plans, setPlans] = useState<TaskPlanView[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const list = await taskPlanApi.list(threadId);
      setPlans(list);
    } catch {
      // ignore transient load failure
    }
  }, [threadId]);

  useEffect(() => {
    void load();
    if (!isTauri()) return;
    return subscribeRouterUpdated(() => {
      void load();
    });
  }, [load]);

  const togglePause = async (plan: TaskPlanView) => {
    setBusyId(plan.id);
    try {
      const next = plan.status === "paused" ? "active" : "paused";
      await taskPlanApi.setStatus(plan.id, next);
      await load();
      toast.success(next === "paused" ? "已暂停该计划" : "已恢复该计划");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const triggerNow = async (plan: TaskPlanView) => {
    setBusyId(plan.id);
    try {
      await taskPlanApi.triggerCycle(plan.id);
      await load();
      toast.success(`已派生第 ${plan.cycle + 1} 轮任务`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      data-testid="task-plans-drawer"
      className="flex h-full w-80 shrink-0 flex-col border-l border-border bg-surface text-[12px]"
    >
      <div className="flex items-center justify-between border-b border-border px-3.5 py-2.5">
        <div className="flex items-center gap-1.5 font-semibold text-fg-1">
          <CalendarClock aria-hidden className="h-4 w-4 text-action" />
          <span>编排计划</span>
          <span className="rounded bg-subtle px-1.5 py-0.5 text-[10px] text-fg-3">
            {plans.length}
          </span>
        </div>
        <button
          type="button"
          aria-label="关闭编排计划面板"
          onClick={onClose}
          className="rounded p-1 text-fg-3 hover:bg-subtle hover:text-fg-1"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="flex-1 space-y-2.5 overflow-y-auto p-3">
        {plans.length === 0 ? (
          <div className="rounded-control border border-dashed border-border px-3 py-6 text-center text-[11.5px] text-fg-3">
            当前会话还没有任务计划。向 Lead 描述多步目标或定时监控即可生成。
          </div>
        ) : (
          plans.map((plan) => (
            <div
              key={plan.id}
              className="space-y-2 rounded-panel border border-border bg-subtle p-2.5"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate font-semibold text-fg-1">
                    {plan.title}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[10.5px] text-fg-3">
                    <span>{STATUS_LABELS[plan.status] ?? plan.status}</span>
                    <span>· 第 {plan.cycle} 轮</span>
                    {plan.scheduleKind && plan.scheduleExpr && (
                      <span className="font-mono">
                        · {plan.scheduleKind} {plan.scheduleExpr}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="space-y-1">
                {plan.steps.map((s) => (
                  <div
                    key={s.stepKey}
                    className="flex items-center justify-between gap-1.5 rounded bg-surface px-2 py-1 text-[10.5px]"
                  >
                    <span className="min-w-0 flex-1 truncate text-fg-2">
                      {s.title}
                    </span>
                    <span className="shrink-0 font-mono text-fg-3">
                      {s.gateStatus === "awaiting"
                        ? "等门禁"
                        : (s.runState ?? s.currentTaskId ?? "待排")}
                    </span>
                  </div>
                ))}
              </div>

              <div className="flex items-center justify-end gap-1.5 pt-0.5">
                {plan.status !== "cancelled" && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="compact"
                    disabled={busyId === plan.id}
                    onClick={() => void togglePause(plan)}
                  >
                    {plan.status === "paused" ? (
                      <>
                        <Play aria-hidden className="mr-1 h-3 w-3" />
                        恢复
                      </>
                    ) : (
                      <>
                        <Pause aria-hidden className="mr-1 h-3 w-3" />
                        暂停
                      </>
                    )}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="secondary"
                  size="compact"
                  disabled={busyId === plan.id}
                  onClick={() => void triggerNow(plan)}
                >
                  <RefreshCw aria-hidden className="mr-1 h-3 w-3" />
                  再跑一轮
                </Button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
