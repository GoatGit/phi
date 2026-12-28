import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  CheckCircle2,
  ExternalLink,
  FolderOpen,
  Pause,
  Play,
  Quote,
  RotateCcw,
  SquareKanban,
  Terminal,
  AlertTriangle,
} from "@/components/icons/phiIconSet";
import { superAgentApi, type RouterTaskRun } from "@/lib/api/superAgent";
import { taskSpecsApi, type TaskSpec } from "@/lib/api/taskSpecs";
import {
  ArtifactPreviewDialog,
  type PreviewableArtifact,
} from "@/components/tasks/ArtifactPreviewDialog";
import { subscribeRouterUpdated } from "@/lib/routerEvents";
import { isTauri } from "@tauri-apps/api/core";
import { cn } from "@/lib/utils";
import {
  formatTaskCardDuration,
  type InlineTaskCard,
  type InlineTaskResult,
} from "./taskCardProtocol";
import { patternLabel, triggerLabel } from "./taskCommands";

const STATE_META: Record<
  string,
  { label: string; dot: string; tone: string }
> = {
  queued: { label: "排队中", dot: "bg-fg-3", tone: "text-fg-2" },
  dispatched: { label: "已派发", dot: "bg-action", tone: "text-action" },
  working: { label: "运行中", dot: "bg-action", tone: "text-action" },
  done: { label: "已完成", dot: "bg-success", tone: "text-success-text" },
  "needs-you": {
    label: "待你确认",
    dot: "bg-warning",
    tone: "text-warning-text",
  },
  failed: { label: "失败", dot: "bg-danger", tone: "text-danger-text" },
  paused: { label: "已暂停", dot: "bg-fg-3", tone: "text-fg-3" },
  idle: { label: "待开始", dot: "bg-fg-3", tone: "text-fg-2" },
};

export interface TaskRunCardProps {
  card: InlineTaskCard;
  onOpenWorkspaceBoard?: (workspaceRoot: string) => void;
  onOpenWorkspaceTerminal?: (workspaceRoot: string, appId?: string) => void;
  onOpenWorker?: (root: string, taskId: string) => void | Promise<unknown>;
}

/**
 * 会话内嵌的活任务卡：实时同步调度状态，直接打开终端 / 暂停 / 重试 / 跳看板。
 */
export function TaskRunCard({
  card,
  onOpenWorkspaceBoard,
  onOpenWorkspaceTerminal,
  onOpenWorker,
}: TaskRunCardProps) {
  const [run, setRun] = useState<RouterTaskRun | null>(null);
  const [spec, setSpec] = useState<TaskSpec | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  const seqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setRun(null);
    setSpec(null);
    setLoaded(false);
  }, [card.kind, card.root, card.specId, card.taskId]);

  const refresh = useCallback(async () => {
    if (!isTauri()) return;
    const seq = ++seqRef.current;
    if (card.kind === "board" && card.root && card.taskId) {
      try {
        const status = await superAgentApi.status();
        if (!mountedRef.current || seq !== seqRef.current) return;
        const found = status.runs.find(
          (r) => r.root === card.root && r.taskId === card.taskId,
        );
        setRun(found ?? null);
        setLoaded(true);
      } catch {
        if (mountedRef.current && seq === seqRef.current) setLoaded(true);
      }
    } else if (card.kind === "spec" && card.specId) {
      try {
        const list = await taskSpecsApi.list();
        if (!mountedRef.current || seq !== seqRef.current) return;
        setSpec(list.find((s) => s.id === card.specId) ?? null);
        setLoaded(true);
      } catch {
        if (mountedRef.current && seq === seqRef.current) setLoaded(true);
      }
    }
  }, [card.kind, card.root, card.specId, card.taskId]);

  useEffect(() => {
    void refresh();
    if (!isTauri()) return;
    return subscribeRouterUpdated(() => {
      void refresh();
    });
  }, [refresh]);

  if (card.kind === "spec") {
    const running = Boolean(spec?.activeRunId);
    const enabled = spec?.enabled ?? true;
    return (
      <div
        data-task-run-card="spec"
        className="phi-glass-card flex flex-col gap-2 rounded-card border border-border px-3.5 py-2.5"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-fg-3">
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  running
                    ? "bg-action"
                    : enabled
                      ? "bg-success"
                      : "bg-fg-3",
                )}
              />
              <span className="font-medium text-fg-2">
                {triggerLabel(card.triggerKind ?? spec?.triggerKind ?? "once")} ·{" "}
                {patternLabel(card.pattern ?? spec?.pattern ?? "solo")}
              </span>
              {spec?.runCount ? <span>已跑 {spec.runCount} 次</span> : null}
            </div>
            <div className="mt-0.5 truncate text-body font-medium text-fg-1">
              {card.title}
            </div>
          </div>
          {card.specId && (
            <Button
              size="compact"
              variant="outline"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await taskSpecsApi.runNow(card.specId!);
                  toast.success("已触发执行");
                  await refresh();
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : String(err));
                } finally {
                  setBusy(false);
                }
              }}
            >
              <Play className="h-3 w-3" />
              立即触发
            </Button>
          )}
        </div>
      </div>
    );
  }

  const stateKey = run?.state ?? (loaded ? "idle" : "queued");
  const meta = STATE_META[stateKey] ?? STATE_META.queued;
  const canPause = stateKey === "working" || stateKey === "dispatched";
  const canRetry =
    stateKey === "failed" ||
    stateKey === "paused" ||
    stateKey === "needs-you" ||
    stateKey === "idle";

  return (
    <div
      data-task-run-card="board"
      className="phi-glass-card flex flex-col gap-2 rounded-card border border-border px-3.5 py-2.5"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className={cn("h-1.5 w-1.5 rounded-full", meta.dot)} />
            <span className={cn("font-medium", meta.tone)}>{meta.label}</span>
            {card.taskId && (
              <code className="rounded bg-subtle px-1 py-0.5 font-mono text-[10.5px] text-fg-2">
                {card.taskId}
              </code>
            )}
            {(run?.agentName || card.assignee) && (
              <span className="text-fg-3">
                {run?.agentName || card.assignee}
              </span>
            )}
            {run?.attempts ? (
              <span className="text-fg-3">第 {run.attempts} 次</span>
            ) : null}
          </div>
          <div className="mt-0.5 truncate text-body font-medium text-fg-1">
            {card.title}
          </div>
          {run?.detail && stateKey !== "done" && (
            <p className="m-0 mt-0.5 line-clamp-2 text-[11.5px] text-fg-3">
              {run.detail}
            </p>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {card.root && card.taskId && canPause && (
          <Button
            size="compact"
            variant="outline"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                if (onOpenWorker) {
                  await onOpenWorker(card.root!, card.taskId!);
                } else {
                  onOpenWorkspaceTerminal?.(card.root!, run?.workerApp ?? undefined);
                }
              } catch (err) {
                toast.error(err instanceof Error ? err.message : String(err));
              } finally {
                if (mountedRef.current) setBusy(false);
              }
            }}
          >
            <Terminal className="h-3 w-3" />
            打开终端
          </Button>
        )}
        {card.root && card.taskId && canPause && (
          <Button
            size="compact"
            variant="ghost"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await superAgentApi.pause(card.root!, card.taskId!);
                await refresh();
              } catch (err) {
                toast.error(err instanceof Error ? err.message : String(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            <Pause className="h-3 w-3" />
            暂停
          </Button>
        )}
        {card.root && card.taskId && canRetry && (
          <Button
            size="compact"
            variant="outline"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await superAgentApi.start(card.root!, card.taskId!);
                toast.success(`已重新启动 ${card.taskId}`);
                await refresh();
              } catch (err) {
                toast.error(err instanceof Error ? err.message : String(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            <RotateCcw className="h-3 w-3" />
            重试
          </Button>
        )}
        {card.root && onOpenWorkspaceBoard && (
          <Button
            size="compact"
            variant="ghost"
            onClick={() => onOpenWorkspaceBoard(card.root!)}
          >
            <SquareKanban className="h-3 w-3" />
            去看板查看
          </Button>
        )}
      </div>
    </div>
  );
}

export interface TaskResultCardProps {
  result: InlineTaskResult;
  onOpenWorkspaceBoard?: (workspaceRoot: string) => void;
  onQuoteReply?: (text: string) => void;
}

/**
 * 任务终态自动回流到发起会话的完成汇报卡：展示 `## 结果`、`## 产物` 与下一步动作。
 */
export function TaskResultCard({
  result,
  onOpenWorkspaceBoard,
  onQuoteReply,
}: TaskResultCardProps) {
  const isDone = result.state === "done";
  const isNeedsYou = result.state === "needs-you";
  const duration = formatTaskCardDuration(result.durationMs);
  const Icon = isDone ? CheckCircle2 : AlertTriangle;
  const label = isDone ? "任务已完成" : isNeedsYou ? "待你确认" : "执行失败";
  const tone = isDone
    ? "text-success-text"
    : isNeedsYou
      ? "text-warning-text"
      : "text-danger-text";

  const [previewArtifact, setPreviewArtifact] =
    useState<PreviewableArtifact | null>(null);

  const openArtifact = (art: { label: string; path: string }) => {
    if (/^https?:\/\//i.test(art.path)) {
      window.open(art.path, "_blank", "noopener,noreferrer");
      return;
    }
    setPreviewArtifact({ label: art.label, path: art.path });
  };

  return (
    <div
      data-task-result-card={result.taskId}
      className="phi-glass-card flex flex-col gap-2 rounded-card border border-border px-3.5 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11.5px]">
          <Icon className={cn("h-3.5 w-3.5 shrink-0", tone)} />
          <span className={cn("font-medium", tone)}>{label}</span>
          <code className="rounded bg-subtle px-1 py-0.5 font-mono text-[10.5px] text-fg-2">
            {result.taskId}
          </code>
          {duration && <span className="text-fg-3">{duration}</span>}
        </div>
      </div>

      <div className="text-body font-medium text-fg-1">{result.title}</div>

      {(result.outcome || result.detail) && (
        <p className="m-0 whitespace-pre-wrap text-[12.5px] leading-relaxed text-fg-2">
          {result.outcome || result.detail}
        </p>
      )}

      {result.artifacts.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {result.artifacts.map((art) => (
            <button
              key={`${art.path}-${art.label}`}
              type="button"
              onClick={() => openArtifact(art)}
              className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-control border border-border bg-subtle px-2 py-0.5 text-[11.5px] text-fg-2 transition-colors hover:border-border-strong hover:text-fg-1"
              title={`点击预览：${art.path}`}
            >
              {/^https?:\/\//i.test(art.path) ? (
                <ExternalLink className="h-3 w-3 shrink-0" />
              ) : (
                <FolderOpen className="h-3 w-3 shrink-0" />
              )}
              <span className="truncate">{art.label}</span>
            </button>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        {result.root && onOpenWorkspaceBoard && (
          <Button
            size="compact"
            variant="outline"
            onClick={() => onOpenWorkspaceBoard(result.root)}
          >
            <SquareKanban className="h-3 w-3" />
            查看改动 / 看板
          </Button>
        )}
        {onQuoteReply && (
          <Button
            size="compact"
            variant="ghost"
            onClick={() =>
              onQuoteReply(
                `关于 ${result.taskId}（${result.title}）：${(result.outcome || result.detail || "").slice(0, 200)}`,
              )
            }
          >
            <Quote className="h-3 w-3" />
            继续追问
          </Button>
        )}
      </div>
      <ArtifactPreviewDialog
        open={Boolean(previewArtifact)}
        onOpenChange={(next) => {
          if (!next) setPreviewArtifact(null);
        }}
        root={result.root || null}
        taskId={result.taskId}
        artifact={previewArtifact}
      />
    </div>
  );
}
