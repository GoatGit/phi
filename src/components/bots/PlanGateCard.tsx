import { useState } from "react";
import { toast } from "sonner";
import { CheckCircle2, RotateCcw, ShieldAlert, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { taskPlanApi, type InlinePlanGate } from "@/lib/api/taskPlan";

export function PlanGateCard({ gate }: { gate: InlinePlanGate }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [resolved, setResolved] = useState<
    null | "approve" | "reject" | "cancel-cycle"
  >(null);

  const submit = async (action: "approve" | "reject" | "cancel-cycle") => {
    setBusy(true);
    try {
      await taskPlanApi.resolveGate(
        gate.planId,
        gate.stepKey,
        action,
        note.trim() || null,
      );
      setResolved(action);
      if (action === "approve") {
        toast.success("已放行，下游步骤即将自动派发");
      } else if (action === "reject") {
        toast.success("已打回重做，反馈已写入任务卡");
      } else {
        toast.info("已终止本轮计划");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="plan-gate-card"
      className="space-y-2.5 rounded-panel border border-warning bg-surface p-3.5 text-[12px]"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <ShieldAlert aria-hidden className="h-4 w-4 text-warning-text" />
        <span className="font-semibold text-fg-1">
          计划门禁 · {gate.planTitle}
        </span>
        <span className="rounded bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-fg-3">
          {gate.taskId} · 第 {gate.cycle} 轮
        </span>
      </div>

      <div className="text-[11.5px] text-fg-2">
        已完成步骤{" "}
        <span className="font-medium text-fg-1">{gate.stepTitle}</span>
        {gate.nextStepTitles.length > 0 && (
          <>
            ，确认后将自动解锁：
            <span className="font-medium text-fg-1">
              {gate.nextStepTitles.join("、")}
            </span>
          </>
        )}
      </div>

      {gate.outcome && (
        <div className="max-h-36 overflow-y-auto whitespace-pre-wrap rounded-control border border-border bg-subtle px-2.5 py-2 text-[11.5px] text-fg-2">
          {gate.outcome}
        </div>
      )}

      {resolved ? (
        <div className="rounded-control bg-subtle px-2.5 py-1.5 text-[11px] font-medium text-fg-2">
          {resolved === "approve"
            ? "已同意并解锁下游步骤"
            : resolved === "reject"
              ? "已打回本步骤返工"
              : "已终止本轮计划"}
        </div>
      ) : (
        <div className="space-y-2">
          <Input
            aria-label="审批补充意见"
            placeholder="可选：补充意见或调整方向（将自动注入下一步任务卡）"
            disabled={busy}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="h-7 bg-subtle px-2.5 text-[11.5px]"
          />
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="compact"
              disabled={busy}
              onClick={() => void submit("cancel-cycle")}
            >
              <XCircle aria-hidden className="mr-1 h-3.5 w-3.5" />
              终止本轮
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="compact"
              disabled={busy}
              onClick={() => void submit("reject")}
            >
              <RotateCcw aria-hidden className="mr-1 h-3.5 w-3.5" />
              驳回重做
            </Button>
            <Button
              type="button"
              size="compact"
              disabled={busy}
              onClick={() => void submit("approve")}
            >
              <CheckCircle2 aria-hidden className="mr-1 h-3.5 w-3.5" />
              同意进入下一步
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
