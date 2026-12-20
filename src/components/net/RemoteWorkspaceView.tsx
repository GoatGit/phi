import { useCallback, useEffect, useState } from "react";
import {
  Check,
  Copy,
  FolderGit2,
  Plus,
  RefreshCw,
  Terminal,
} from "lucide-react";
import { toast } from "sonner";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { netApi, type RemoteWorkspaceItem } from "@/lib/api/net";
import { shortMachineName } from "@/hooks/useRemoteNodes";
import { cn } from "@/lib/utils";

interface RemoteTaskRow {
  id: string;
  title: string;
  status: string;
}

const STATUS_LABEL: Record<string, string> = {
  backlog: "待办",
  todo: "待办",
  in_progress: "进行中",
  review: "待审阅",
  done: "已完成",
  blocked: "阻塞",
};

export function RemoteWorkspaceView({
  workspace,
}: {
  workspace: RemoteWorkspaceItem;
}) {
  const machineLabel = shortMachineName(workspace.nodeName);
  const [tab, setTab] = useState<"tasks" | "terminal">("tasks");
  const [tasks, setTasks] = useState<RemoteTaskRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [newTitle, setNewTitle] = useState("");
  const [creating, setCreating] = useState(false);

  const [cmd, setCmd] = useState("");
  const [runningCmd, setRunningCmd] = useState(false);
  const [copiedOut, setCopiedOut] = useState(false);
  const [cmdOutput, setCmdOutput] = useState<{
    exitCode: number | null;
    stdout: string;
    stderr: string;
    elapsedMs: number;
  } | null>(null);

  const loadTasks = useCallback(async () => {
    setLoading(true);
    try {
      const list = await netApi.remoteTaskList(
        workspace.nodeId,
        workspace.root,
      );
      setTasks(Array.isArray(list) ? (list as RemoteTaskRow[]) : []);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [workspace.nodeId, workspace.root]);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks]);

  const handleCreateTask = async () => {
    const title = newTitle.trim();
    if (!title || creating) return;
    setCreating(true);
    try {
      await netApi.remoteTaskCreate({
        nodeId: workspace.nodeId,
        root: workspace.root,
        title,
      });
      setNewTitle("");
      toast.success("已创建任务");
      void loadTasks();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setCreating(false);
    }
  };

  const handleRunCmd = async () => {
    const command = cmd.trim();
    if (!command || runningCmd) return;
    setRunningCmd(true);
    try {
      const res = await netApi.remoteTerminalExec({
        nodeId: workspace.nodeId,
        cwd: workspace.root,
        command,
      });
      setCmdOutput(res);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setRunningCmd(false);
    }
  };

  const handleCopyOutput = async () => {
    if (!cmdOutput) return;
    const text = cmdOutput.stdout || cmdOutput.stderr || "";
    try {
      await navigator.clipboard.writeText(text);
      setCopiedOut(true);
      setTimeout(() => setCopiedOut(false), 1500);
    } catch {
      toast.error("复制失败");
    }
  };

  const openCount = tasks.filter(
    (t) => t.status.toLowerCase() !== "done",
  ).length;
  const doneCount = tasks.length - openCount;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AppPageHeader
        truncateTitle
        title={
          <span className="flex min-w-0 items-center gap-2">
            <FolderGit2 className="h-5 w-5 shrink-0 text-fg-2" />
            <span className="truncate">{workspace.name}</span>
            <span className="shrink-0 rounded-full border border-border bg-subtle px-2 py-0.5 text-[11px] font-normal text-fg-2">
              {machineLabel}
            </span>
          </span>
        }
        tabs={
          <div className="flex items-center gap-5">
            {(
              [
                { id: "tasks", label: `任务 (${openCount})` },
                { id: "terminal", label: "终端" },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={cn(
                  "relative pb-2.5 text-[13.5px] transition-colors",
                  tab === item.id
                    ? "font-semibold text-fg-1"
                    : "font-medium text-fg-3 hover:text-fg-1",
                )}
              >
                {item.label}
                {tab === item.id && (
                  <span className="absolute inset-x-0 bottom-0 h-[2px] rounded-full bg-fg-1" />
                )}
              </button>
            ))}
          </div>
        }
        actions={
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={loading}
            onClick={() => void loadTasks()}
            className="h-7 px-2.5 text-[11.5px]"
          >
            <RefreshCw className="me-1 h-3 w-3" />
            刷新
          </Button>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto flex max-w-4xl flex-col gap-4">
          {tab === "tasks" ? (
            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-[12px] text-fg-3">
                  <span>待办 {openCount}</span>
                  <span>·</span>
                  <span>已完成 {doneCount}</span>
                </div>
                <div className="flex items-center gap-2">
                  <Input
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void handleCreateTask();
                    }}
                    placeholder="新建任务…"
                    className="h-8 w-64 text-[12px]"
                  />
                  <Button
                    type="button"
                    size="sm"
                    disabled={creating || !newTitle.trim()}
                    onClick={() => void handleCreateTask()}
                    className="h-8 px-3 text-[12px]"
                  >
                    <Plus className="me-1 h-3.5 w-3.5" />
                    新建
                  </Button>
                </div>
              </div>

              {loading ? (
                <div className="py-10 text-center text-[12px] text-fg-3">
                  加载中…
                </div>
              ) : tasks.length === 0 ? (
                <div className="rounded-panel border border-dashed border-border py-12 text-center text-[12.5px] text-fg-3">
                  暂无任务
                </div>
              ) : (
                <div className="space-y-1.5">
                  {tasks.map((t) => {
                    const key = t.status.toLowerCase();
                    const label = STATUS_LABEL[key] ?? t.status;
                    return (
                      <div
                        key={t.id}
                        className="flex items-center justify-between gap-3 rounded-panel border border-border bg-surface px-3.5 py-2.5 text-[13px]"
                      >
                        <span className="min-w-0 flex-1 truncate text-fg-1">
                          <span className="me-2 font-mono text-[11px] text-fg-3">
                            {t.id}
                          </span>
                          {t.title}
                        </span>
                        <span
                          className={cn(
                            "shrink-0 rounded-full px-2 py-0.5 text-[10.5px]",
                            key === "done"
                              ? "bg-success-soft text-success"
                              : key === "in_progress"
                                ? "bg-action-soft text-action"
                                : "bg-subtle text-fg-2",
                          )}
                        >
                          {label}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          ) : (
            <section className="space-y-3">
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <Terminal className="pointer-events-none absolute start-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3" />
                  <Input
                    value={cmd}
                    onChange={(e) => setCmd(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void handleRunCmd();
                    }}
                    placeholder={`在 ${workspace.name} 执行命令…`}
                    className="h-9 ps-8 font-mono text-[12px]"
                  />
                </div>
                <Button
                  type="button"
                  size="sm"
                  disabled={runningCmd || !cmd.trim()}
                  onClick={() => void handleRunCmd()}
                  className="h-9 px-3.5 text-[12px]"
                >
                  {runningCmd ? "执行中…" : "运行"}
                </Button>
              </div>
              {cmdOutput && (
                <div className="overflow-hidden rounded-panel border border-border bg-surface">
                  <div className="flex items-center justify-between border-b border-border bg-subtle px-3 py-1.5 text-[11px] text-fg-3">
                    <span className="tabular-nums">
                      exit {cmdOutput.exitCode ?? 0} ·{" "}
                      {(cmdOutput.elapsedMs / 1000).toFixed(2)}s
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopyOutput()}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-surface hover:text-fg-1"
                    >
                      {copiedOut ? (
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
                  </div>
                  <pre className="max-h-96 overflow-auto p-3 font-mono text-[11.5px] leading-relaxed text-fg-1">
                    {cmdOutput.stdout ||
                      cmdOutput.stderr ||
                      `(无输出，exit ${cmdOutput.exitCode ?? 0})`}
                  </pre>
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
