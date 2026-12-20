import { useCallback, useEffect, useState } from "react";
import { FolderGit2, Plus, RefreshCw, Terminal } from "lucide-react";
import { toast } from "sonner";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { netApi, type RemoteWorkspaceItem } from "@/lib/api/net";
import { shortMachineName } from "@/hooks/useRemoteNodes";

interface RemoteTaskRow {
  id: string;
  title: string;
  status: string;
}

export function RemoteWorkspaceView({
  workspace,
}: {
  workspace: RemoteWorkspaceItem;
}) {
  const machineLabel = shortMachineName(workspace.nodeName);
  const [tasks, setTasks] = useState<RemoteTaskRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [newTitle, setNewTitle] = useState("");
  const [creating, setCreating] = useState(false);

  const [cmd, setCmd] = useState("");
  const [runningCmd, setRunningCmd] = useState(false);
  const [cmdOutput, setCmdOutput] = useState<{
    exitCode: number | null;
    stdout: string;
    stderr: string;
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
        <div className="mx-auto flex max-w-4xl flex-col gap-5">
          {/* 任务列表 */}
          <section className="space-y-3 rounded-panel border border-border bg-surface p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13.5px] font-semibold text-fg-1">
                任务 ({tasks.length})
              </span>
              <div className="flex items-center gap-2">
                <Input
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleCreateTask();
                  }}
                  placeholder={`在 ${machineLabel} 新建任务…`}
                  className="h-8 w-56 text-[12px]"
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
              <div className="py-6 text-center text-[12px] text-fg-3">
                加载中…
              </div>
            ) : tasks.length === 0 ? (
              <div className="py-6 text-center text-[12px] text-fg-3">
                暂无任务
              </div>
            ) : (
              <div className="space-y-1.5">
                {tasks.map((t) => (
                  <div
                    key={t.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border bg-subtle px-3 py-2 text-[12.5px]"
                  >
                    <span className="min-w-0 flex-1 truncate text-fg-1">
                      <span className="me-2 font-mono text-[11px] text-fg-3">
                        {t.id}
                      </span>
                      {t.title}
                    </span>
                    <span className="shrink-0 rounded-full bg-surface px-2 py-0.5 text-[10.5px] text-fg-2">
                      {t.status}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* 远程命令 */}
          <section className="space-y-3 rounded-panel border border-border bg-surface p-4">
            <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-fg-1">
              <Terminal className="h-4 w-4 text-fg-2" />
              <span>远程命令</span>
            </div>
            <div className="flex items-center gap-2">
              <Input
                value={cmd}
                onChange={(e) => setCmd(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleRunCmd();
                }}
                placeholder={`在 ${workspace.name} (${machineLabel}) 执行命令…`}
                className="h-8 font-mono text-[12px]"
              />
              <Button
                type="button"
                size="sm"
                disabled={runningCmd || !cmd.trim()}
                onClick={() => void handleRunCmd()}
                className="h-8 px-3 text-[12px]"
              >
                {runningCmd ? "执行中…" : "运行"}
              </Button>
            </div>
            {cmdOutput && (
              <pre className="max-h-64 overflow-auto rounded-lg border border-border bg-subtle p-3 font-mono text-[11.5px] leading-relaxed text-fg-1">
                {cmdOutput.stdout || cmdOutput.stderr || `(exit ${cmdOutput.exitCode ?? 0})`}
              </pre>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
