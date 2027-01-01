import { useCallback, useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  ChevronDown,
  ChevronRight,
  Clock,
  Loader2,
  Pause,
  Play,
  Radio,
  RefreshCw,
  RotateCw,
  Trash2,
} from "@/components/icons/phiIconSet";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  taskSpecsApi,
  type TaskSpec,
  type TaskSpecRun,
} from "@/lib/api/taskSpecs";
import { patternLabel, triggerLabel } from "./taskCommands";
import { cn } from "@/lib/utils";

const STATUS_META: Record<string, { label: string; cls: string }> = {
  running: { label: "运行中", cls: "bg-action-soft text-action" },
  ok: { label: "已完成", cls: "bg-success-soft text-success-text" },
  awaiting_user: {
    label: "待人工确认",
    cls: "bg-warning-soft text-warning-text",
  },
  interrupted: { label: "已中断", cls: "bg-danger-soft text-danger-text" },
  cancelled: { label: "已取消", cls: "bg-surface text-fg-3" },
  error: { label: "失败", cls: "bg-danger-soft text-danger-text" },
};

function StatusBadge({ status }: { status?: string | null }) {
  if (!status) return null;
  const meta = STATUS_META[status] ?? {
    label: "状态未知",
    cls: "bg-surface text-fg-3",
  };
  return (
    <span
      title={status}
      className={cn("rounded px-1.5 py-0.5 text-[10px]", meta.cls)}
    >
      {meta.label}
    </span>
  );
}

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
  targetKind?: "bot" | "group";
  targetId?: string;
  targetName: string;
  nodeId?: string;
}) {
  const [specs, setSpecs] = useState<TaskSpec[]>([]);
  const [loading, setLoading] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [resumingRunId, setResumingRunId] = useState<string | null>(null);
  const [expandedSpecId, setExpandedSpecId] = useState<string | null>(null);
  const expandedSpecIdRef = useRef<string | null>(null);
  expandedSpecIdRef.current = expandedSpecId;
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const loadSeqRef = useRef(0);
  const runsSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [runsBySpec, setRunsBySpec] = useState<Record<string, TaskSpecRun[]>>(
    {},
  );

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const list = await taskSpecsApi.list({ nodeId, targetKind, targetId });
      if (!mountedRef.current || !openRef.current || seq !== loadSeqRef.current)
        return;
      setSpecs(list);
    } catch (e) {
      if (!mountedRef.current || !openRef.current || seq !== loadSeqRef.current)
        return;
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
    }
  }, [nodeId, targetId, targetKind]);

  const loadRuns = useCallback(
    async (specId: string) => {
      const seq = ++runsSeqRef.current;
      try {
        const list = await taskSpecsApi.runs(specId, 12, nodeId);
        if (
          !mountedRef.current ||
          !openRef.current ||
          seq !== runsSeqRef.current
        )
          return;
        setRunsBySpec((prev) => ({ ...prev, [specId]: list }));
      } catch (e) {
        if (
          !mountedRef.current ||
          !openRef.current ||
          seq !== runsSeqRef.current
        )
          return;
        toast.error(e instanceof Error ? e.message : String(e));
      }
    },
    [nodeId],
  );

  useEffect(() => {
    if (!open) {
      loadSeqRef.current += 1;
      runsSeqRef.current += 1;
      return;
    }
    void load();
  }, [open, load]);

  useEffect(() => {
    if (!open || !isTauri()) return;
    if (nodeId) {
      // 远端规则打开时轻量轮询保持状态同步
      const timer = setInterval(() => {
        void load();
        if (expandedSpecIdRef.current) void loadRuns(expandedSpecIdRef.current);
      }, 5000);
      return () => clearInterval(timer);
    }
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen("taskspec:updated", () => {
      if (disposed) return;
      void load();
      if (expandedSpecIdRef.current) void loadRuns(expandedSpecIdRef.current);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [open, nodeId, load, loadRuns]);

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
      const run = await taskSpecsApi.runNow(
        spec.id,
        nodeId,
        `run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      );
      if (run.status === "ok" || run.status === "awaiting_user") {
        toast.success(
          run.status === "awaiting_user"
            ? "已暂停等待人工确认"
            : "任务已触发完成",
        );
      } else {
        toast.error(run.error || "执行失败");
      }
      await load();
      if (expandedSpecIdRef.current === spec.id) await loadRuns(spec.id);
    } catch (e) {
      if (mountedRef.current)
        toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      if (mountedRef.current) setRunningId(null);
    }
  };

  const handleResumeRun = async (specId: string, runId: string) => {
    setResumingRunId(runId);
    try {
      const next = await taskSpecsApi.resumeRun(runId, nodeId);
      if (next.status === "ok" || next.status === "awaiting_user") {
        toast.success("已从断点续做");
      } else {
        toast.error(next.error || "续做失败");
      }
      await load();
      await loadRuns(specId);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setResumingRunId(null);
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
              暂无任务规则。在输入框输入{" "}
              <code className="font-mono text-fg-1">/task</code>、{" "}
              <code className="font-mono text-fg-1">/timer</code> 或{" "}
              <code className="font-mono text-fg-1">/signal</code> 即可创建。
            </div>
          ) : (
            specs.map((spec) => {
              const expanded = expandedSpecId === spec.id;
              const runs = runsBySpec[spec.id] ?? [];
              return (
                <div
                  key={spec.id}
                  className="space-y-1.5 rounded-panel border border-border bg-subtle p-2.5"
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
                        {spec.boardTaskId && (
                          <span className="rounded bg-surface px-1 py-0.5 font-mono text-[10px] text-fg-2">
                            {spec.boardTaskId}
                          </span>
                        )}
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
                        <span>· {spec.runCount} 次</span>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {spec.activeRunId ? (
                        <StatusBadge status="running" />
                      ) : (
                        <StatusBadge status={spec.lastStatus} />
                      )}
                      <span
                        className={cn(
                          "rounded px-1.5 py-0.5 text-[10px]",
                          spec.enabled
                            ? "bg-success-soft text-success-text"
                            : "bg-surface text-fg-3",
                        )}
                      >
                        {spec.enabled ? "启用" : "暂停"}
                      </span>
                    </div>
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
                      disabled={
                        runningId === spec.id || Boolean(spec.activeRunId)
                      }
                      onClick={() => void handleRunNow(spec)}
                      className="h-6 gap-1 px-2 text-[11px]"
                    >
                      {runningId === spec.id || spec.activeRunId ? (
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
                      onClick={() => {
                        const nextId = expanded ? null : spec.id;
                        setExpandedSpecId(nextId);
                        if (nextId) void loadRuns(nextId);
                      }}
                      className="h-6 gap-0.5 px-2 text-[11px] text-fg-2"
                    >
                      {expanded ? (
                        <ChevronDown className="h-3 w-3" />
                      ) : (
                        <ChevronRight className="h-3 w-3" />
                      )}
                      记录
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

                  {expanded && (
                    <div className="mt-1.5 space-y-1 border-t border-border/60 pt-1.5">
                      {runs.length === 0 ? (
                        <div className="py-1 text-[11px] text-fg-3">
                          暂无运行记录
                        </div>
                      ) : (
                        runs.map((r) => {
                          const canResume =
                            r.status === "interrupted" ||
                            r.status === "awaiting_user" ||
                            r.status === "cancelled" ||
                            r.status === "error";
                          return (
                            <div
                              key={r.id}
                              className="flex items-center justify-between gap-2 rounded bg-surface px-2 py-1 text-[11px]"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5">
                                  <StatusBadge status={r.status} />
                                  <span className="truncate text-fg-3">
                                    {r.triggerReason}
                                    {r.attempt > 1 ? ` · 第${r.attempt}次` : ""}
                                  </span>
                                </div>
                                {r.error && (
                                  <div className="truncate text-[10.5px] text-danger-text">
                                    {r.error}
                                  </div>
                                )}
                              </div>
                              {canResume && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  disabled={resumingRunId === r.id}
                                  onClick={() =>
                                    void handleResumeRun(spec.id, r.id)
                                  }
                                  className="h-5 shrink-0 gap-1 px-1.5 text-[10px]"
                                >
                                  {resumingRunId === r.id ? (
                                    <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                  ) : (
                                    <RotateCw className="h-2.5 w-2.5" />
                                  )}
                                  续做
                                </Button>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
