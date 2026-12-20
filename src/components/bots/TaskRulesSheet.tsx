import { useCallback, useEffect, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Clock,
  Loader2,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { taskSpecsApi, type TaskSpec } from "@/lib/api/taskSpecs";
import { patternLabel, triggerLabel } from "./taskCommands";
import { cn } from "@/lib/utils";

export function TaskRulesSheet({
  open,
  onOpenChange,
  targetKind,
  targetId,
  targetName,
  nodeId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targetKind: "bot" | "group";
  targetId: string;
  targetName: string;
  nodeId?: string;
}) {
  const [specs, setSpecs] = useState<TaskSpec[]>([]);
  const [loading, setLoading] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!targetId) return;
    setLoading(true);
    try {
      const list = await taskSpecsApi.list({ nodeId, targetKind, targetId });
      setSpecs(list);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [nodeId, targetId, targetKind]);

  useEffect(() => {
    if (!open) return;
    void load();
  }, [open, load]);

  useEffect(() => {
    if (!open || !isTauri() || nodeId) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen("taskspec:updated", () => {
      if (!disposed) void load();
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [open, nodeId, load]);

  const handleToggle = async (spec: TaskSpec) => {
    try {
      const updated = await taskSpecsApi.toggle(spec.id, !spec.enabled, nodeId);
      setSpecs((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };

  const handleDelete = async (spec: TaskSpec) => {
    try {
      await taskSpecsApi.remove(spec.id, nodeId);
      setSpecs((prev) => prev.filter((s) => s.id !== spec.id));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };

  const handleRunNow = async (spec: TaskSpec) => {
    setRunningId(spec.id);
    try {
      const run = await taskSpecsApi.runNow(spec.id, nodeId);
      if (run.status === "ok") {
        toast.success("任务已触发完成");
      } else {
        toast.error(run.error || "执行失败");
      }
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setRunningId(null);
    }
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        closeLabel="关闭"
        className="flex w-full max-w-md flex-col gap-3 p-4"
      >
        <SheetHeader className="flex-row items-center justify-between space-y-0 border-b border-border pb-2.5">
          <SheetTitle className="text-[14px]">
            任务规则 · {targetName}
          </SheetTitle>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void load()}
            className="h-7 px-2"
            disabled={loading}
          >
            <RefreshCw
              className={cn("h-3.5 w-3.5", loading && "animate-spin")}
            />
          </Button>
        </SheetHeader>

        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-0.5">
          {loading && specs.length === 0 ? (
            <div className="flex items-center justify-center py-12 text-[12px] text-fg-3">
              <Loader2 className="me-2 h-4 w-4 animate-spin" />
              加载中…
            </div>
          ) : specs.length === 0 ? (
            <div className="rounded-panel border border-dashed border-border px-4 py-10 text-center text-[12px] text-fg-3">
              暂无任务规则。在输入框输入 <code className="font-mono text-fg-1">/timer</code> 或{" "}
              <code className="font-mono text-fg-1">/signal</code> 即可创建。
            </div>
          ) : (
            specs.map((spec) => (
              <div
                key={spec.id}
                className="space-y-1.5 rounded-panel border border-border bg-surface-alt/40 p-2.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      {spec.triggerKind === "timer" ? (
                        <Clock className="h-3.5 w-3.5 shrink-0 text-accent" />
                      ) : spec.triggerKind === "signal" ? (
                        <Radio className="h-3.5 w-3.5 shrink-0 text-accent" />
                      ) : null}
                      <span className="truncate text-[12.5px] font-medium text-fg-1">
                        {spec.title}
                      </span>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-fg-3">
                      <span>
                        {triggerLabel(spec.triggerKind)} ·{" "}
                        {patternLabel(spec.pattern)}
                      </span>
                      {spec.scheduleExpr && (
                        <span className="font-mono text-fg-2">
                          {spec.scheduleExpr}
                        </span>
                      )}
                      {spec.signalSource && (
                        <span className="font-mono text-fg-2">
                          {spec.signalSource}
                          {spec.signalFilter ? `:${spec.signalFilter}` : ""}
                        </span>
                      )}
                      <span>· 已运行 {spec.runCount} 次</span>
                    </div>
                  </div>
                  <span
                    className={cn(
                      "shrink-0 rounded px-1.5 py-0.5 text-[10px]",
                      spec.enabled
                        ? "bg-success/15 text-success"
                        : "bg-surface text-fg-3",
                    )}
                  >
                    {spec.enabled ? "启用" : "暂停"}
                  </span>
                </div>

                {spec.nextRunAt && spec.enabled && (
                  <div className="text-[10.5px] text-fg-3">
                    下次触发：{new Date(spec.nextRunAt).toLocaleString()}
                  </div>
                )}

                <div className="flex items-center gap-1 pt-0.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={runningId === spec.id}
                    onClick={() => void handleRunNow(spec)}
                    className="h-6 gap-1 px-2 text-[11px]"
                  >
                    {runningId === spec.id ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Play className="h-3 w-3" />
                    )}
                    立即触发
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => void handleToggle(spec)}
                    className="h-6 gap-1 px-2 text-[11px]"
                  >
                    {spec.enabled ? (
                      <>
                        <Pause className="h-3 w-3" /> 暂停
                      </>
                    ) : (
                      <>
                        <Play className="h-3 w-3" /> 启用
                      </>
                    )}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => void handleDelete(spec)}
                    className="ms-auto h-6 px-2 text-[11px] text-danger-text"
                  >
                    <Trash2 className="h-3 w-3" />
                  </Button>
                </div>
              </div>
            ))
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
