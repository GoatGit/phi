import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { humanizeError } from "@/utils/errorUtils";
import { listen } from "@tauri-apps/api/event";
import {
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Circle,
  Copy,
  FileText,
  Folder,
  FolderGit2,
  GitMerge,
  GitPullRequest,
  GoldenFinger,
  MessageSquare,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Square,
  Terminal,
  Trash2,
  X,
} from "@/components/icons/phiIconSet";
import { toast } from "sonner";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  formatRemotePeerError,
  netApi,
  type RemoteWorkspaceItem,
} from "@/lib/api/net";
import { dispatchGoldenFinger } from "@/lib/goldenFinger";
import { shortMachineName } from "@/hooks/useRemoteNodes";
import { cn } from "@/lib/utils";
import { WorkspaceGithubPanel } from "@/components/workspace/WorkspaceGithubPanel";
import { RemotePtyPanel } from "./RemotePtyPanel";

interface RemoteTaskRow {
  id: string;
  title: string;
  status: string;
}

interface RemoteFsEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
}

interface TerminalChunkEvent {
  streamId: string;
  nodeId: string;
  ok: boolean;
  payload?: {
    stream?: string;
    data?: string;
    exitCode?: number | null;
    elapsedMs?: number;
    cancelled?: boolean;
  };
  error?: string | null;
}

const STATUS_LABEL: Record<string, string> = {
  backlog: "待办",
  todo: "待办",
  in_progress: "进行中",
  review: "待审阅",
  done: "已完成",
  blocked: "阻塞",
};

type WsTab = "chat" | "tasks" | "files" | "diff" | "terminal";

export function RemoteWorkspaceView({
  workspace,
  onOpenThread,
}: {
  workspace: RemoteWorkspaceItem;
  onOpenThread?: (thread: {
    id: string;
    targetKind: string;
    targetId: string;
  }) => void;
}) {
  const machineLabel = shortMachineName(workspace.nodeName);
  const wsKey = `${workspace.nodeId}:${workspace.root}`;
  const [tab, setTab] = useState<WsTab>("tasks");

  // Tasks state
  const [tasks, setTasks] = useState<RemoteTaskRow[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [updatingTaskId, setUpdatingTaskId] = useState<string | null>(null);
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [expandedBody, setExpandedBody] = useState<string>("");
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [newTitle, setNewTitle] = useState("");
  const [creating, setCreating] = useState(false);

  // Files state
  const [filesSubMode, setFilesSubMode] = useState<"files" | "github">("files");
  const [cwdRel, setCwdRel] = useState("");
  const [entries, setEntries] = useState<RemoteFsEntry[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [previewFile, setPreviewFile] = useState<{
    path: string;
    content: string;
    truncated: boolean;
    isBinary?: boolean;
  } | null>(null);

  // Diff state
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [gitDiff, setGitDiff] = useState<{
    status: string;
    diff: string;
    truncated: boolean;
    isRepo?: boolean;
  } | null>(null);

  // Streaming terminal state
  const [termMode, setTermMode] = useState<"stream" | "pty">("stream");
  const [cmd, setCmd] = useState("");
  const [runningStreamId, setRunningStreamId] = useState<string | null>(null);
  const [streamLines, setStreamLines] = useState<
    Array<{ stream: string; data: string }>
  >([]);
  const [streamMeta, setStreamMeta] = useState<{
    exitCode: number | null;
    elapsedMs?: number;
    cancelled?: boolean;
  } | null>(null);
  // P1: 工作区关联话题与待合并 worktree
  const [wsThreads, setWsThreads] = useState<
    Array<{
      id: string;
      title: string;
      targetKind: string;
      targetId: string;
      updatedAt: number;
    }>
  >([]);
  const [threadsLoading, setThreadsLoading] = useState(false);
  const [deliverTasks, setDeliverTasks] = useState<
    Array<{ id: string; title: string; branch: string; worktree: string }>
  >([]);
  const [deliveringId, setDeliveringId] = useState<string | null>(null);

  // P2: 文件搜索与在线编辑保存
  const [fileSearch, setFileSearch] = useState("");
  const [searchResults, setSearchResults] = useState<Array<{
    name: string;
    path: string;
    size: number;
  }> | null>(null);
  const [searchingFiles, setSearchingFiles] = useState(false);
  const [editingFile, setEditingFile] = useState(false);
  const [editContent, setEditContent] = useState("");
  const [savingFile, setSavingFile] = useState(false);

  // P2: 多 Tab 终端会话
  const [ptyTabs, setPtyTabs] = useState<Array<{ id: string; label: string }>>([
    { id: "t-1", label: "终端 1" },
  ]);
  const [activePtyTabId, setActivePtyTabId] = useState("t-1");

  const [copiedOut, setCopiedOut] = useState(false);

  const taskReqRef = useRef(0);
  const detailReqRef = useRef(0);
  const fsReqRef = useRef(0);
  const fsReadReqRef = useRef(0);
  const diffReqRef = useRef(0);
  const filesLoadedKeyRef = useRef<string | null>(null);
  const diffLoadedKeyRef = useRef<string | null>(null);
  const activeStreamRef = useRef<string | null>(null);
  const termBottomRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wsKeyRef = useRef(wsKey);
  wsKeyRef.current = wsKey;
  const previewPathRef = useRef<string | null>(null);
  previewPathRef.current = previewFile?.path ?? null;
  const threadsReqRef = useRef(0);
  const deliverReqRef = useRef(0);
  const searchReqRef = useRef(0);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  // 订阅实时终端输出流（带 disposed 守卫防止挂载即卸载竞态泄漏监听器）
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<TerminalChunkEvent>("net:terminal-chunk", (ev) => {
      if (disposed) return;
      const msg = ev.payload;
      if (!msg || msg.streamId !== activeStreamRef.current) return;
      const kind = msg.payload?.stream;
      if (kind === "stdout" || kind === "stderr") {
        const line = msg.payload?.data ?? "";
        setStreamLines((prev) =>
          prev.length >= 1000
            ? [...prev.slice(-999), { stream: kind, data: line }]
            : [...prev, { stream: kind, data: line }],
        );
      } else if (kind === "exit") {
        setStreamMeta({
          exitCode: msg.payload?.exitCode ?? null,
          elapsedMs: msg.payload?.elapsedMs,
          cancelled: Boolean(msg.payload?.cancelled),
        });
      }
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
  }, []);

  useEffect(() => {
    if (tab === "terminal") {
      termBottomRef.current?.scrollIntoView({ behavior: "auto" });
    }
  }, [streamLines, tab]);

  // 切换页签时清除删除二次确认态，防止误触
  useEffect(() => {
    setPendingDeleteId(null);
  }, [tab]);

  // 工作区切换时彻底重置所有本地状态
  useEffect(() => {
    taskReqRef.current += 1;
    detailReqRef.current += 1;
    fsReqRef.current += 1;
    fsReadReqRef.current += 1;
    diffReqRef.current += 1;
    threadsReqRef.current += 1;
    deliverReqRef.current += 1;
    searchReqRef.current += 1;
    filesLoadedKeyRef.current = null;
    diffLoadedKeyRef.current = null;
    activeStreamRef.current = null;
    setTasks(null);
    setLoading(false);
    setFilesLoading(false);
    setFilesError(null);
    setDiffLoading(false);
    setDiffError(null);
    setLoadError(null);
    setExpandedTaskId(null);
    setExpandedBody("");
    setPendingDeleteId(null);
    setNewTitle("");
    setCwdRel("");
    setEntries([]);
    setPreviewFile(null);
    setGitDiff(null);
    setCmd("");
    setRunningStreamId(null);
    setStreamLines([]);
    setStreamMeta(null);
    setTab("tasks");
    setUpdatingTaskId(null);
    setCreating(false);
    setCopiedOut(false);
    setWsThreads([]);
    setThreadsLoading(false);
    setDeliverTasks([]);
    setDeliveringId(null);
    setFileSearch("");
    setSearchResults(null);
    setSearchingFiles(false);
    setEditingFile(false);
    setEditContent("");
    setSavingFile(false);
    setPtyTabs([{ id: "t-1", label: "终端 1" }]);
    setActivePtyTabId("t-1");
  }, [wsKey]);

  const loadTasks = useCallback(async () => {
    const seq = ++taskReqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const list = await netApi.remoteTaskList(
        workspace.nodeId,
        workspace.root,
      );
      if (seq !== taskReqRef.current) return;
      setTasks(Array.isArray(list) ? (list as RemoteTaskRow[]) : []);
    } catch (e) {
      if (seq !== taskReqRef.current) return;
      const msg = e instanceof Error ? e.message : String(e);
      setLoadError(msg);
      toast.error(msg);
    } finally {
      if (seq === taskReqRef.current) setLoading(false);
    }
  }, [workspace.nodeId, workspace.root]);

  const loadFiles = useCallback(
    async (rel: string) => {
      const seq = ++fsReqRef.current;
      setFilesLoading(true);
      setFilesError(null);
      try {
        const list = await netApi.remoteFsList(
          workspace.nodeId,
          workspace.root,
          rel,
        );
        if (seq !== fsReqRef.current) return;
        setCwdRel(rel);
        setEntries(Array.isArray(list) ? list : []);
      } catch (e) {
        if (seq !== fsReqRef.current) return;
        const msg = humanizeError(e);
        setFilesError(msg);
        toast.error(msg);
      } finally {
        if (seq === fsReqRef.current) setFilesLoading(false);
      }
    },
    [workspace.nodeId, workspace.root],
  );

  const loadWsThreads = useCallback(async () => {
    const seq = ++threadsReqRef.current;
    setThreadsLoading(true);
    try {
      const r = await netApi.peerCall<{
        threads?: Array<{
          id: string;
          title: string;
          targetKind: string;
          targetId: string;
          updatedAt: number;
        }>;
      }>(workspace.nodeId, "bot.threads_for_workspace", {
        root: workspace.root,
      });
      if (seq !== threadsReqRef.current) return;
      setWsThreads(r.threads ?? []);
    } catch (e) {
      if (seq !== threadsReqRef.current) return;
      setWsThreads([]);
      toast.error(formatRemotePeerError(e, "加载工作区话题失败"));
    } finally {
      if (seq === threadsReqRef.current) setThreadsLoading(false);
    }
  }, [workspace.nodeId, workspace.root]);

  const loadDeliverTasks = useCallback(async () => {
    const seq = ++deliverReqRef.current;
    try {
      const r = await netApi.peerCall<{
        items?: Array<{
          root: string;
          task: {
            id: string;
            title: string;
            branch?: string | null;
            worktree?: string | null;
          };
        }>;
      }>(workspace.nodeId, "task.inbox", {});
      if (seq !== deliverReqRef.current) return;
      const list = (r.items ?? [])
        .filter(
          (it) =>
            it.root === workspace.root && it.task.branch && it.task.worktree,
        )
        .map((it) => ({
          id: it.task.id,
          title: it.task.title,
          branch: it.task.branch!,
          worktree: it.task.worktree!,
        }));
      setDeliverTasks(list);
    } catch (e) {
      if (seq !== deliverReqRef.current) return;
      setDeliverTasks([]);
      toast.error(formatRemotePeerError(e, "加载待合并分支失败"));
    }
  }, [workspace.nodeId, workspace.root]);

  const confirmDiscardEdit = useCallback((): boolean => {
    if (savingFile) return false;
    if (editingFile && previewFile && editContent !== previewFile.content) {
      return window.confirm("当前文件有未保存修改，确定放弃并切换吗？");
    }
    return true;
  }, [editContent, editingFile, previewFile, savingFile]);

  const loadDiff = useCallback(async () => {
    const seq = ++diffReqRef.current;
    setDiffLoading(true);
    setDiffError(null);
    try {
      const res = await netApi.remoteGitDiff(workspace.nodeId, workspace.root);
      if (seq !== diffReqRef.current) return;
      setGitDiff(res);
    } catch (e) {
      if (seq !== diffReqRef.current) return;
      const msg = humanizeError(e);
      setDiffError(msg);
      toast.error(msg);
    } finally {
      if (seq === diffReqRef.current) setDiffLoading(false);
    }
  }, [workspace.nodeId, workspace.root]);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks]);

  useEffect(() => {
    if (tab === "files") {
      const key = `${wsKey}:${cwdRel}`;
      if (filesLoadedKeyRef.current !== key && !filesLoading) {
        filesLoadedKeyRef.current = key;
        void loadFiles(cwdRel);
      }
    } else if (tab === "diff") {
      if (diffLoadedKeyRef.current !== wsKey && !diffLoading) {
        diffLoadedKeyRef.current = wsKey;
        void loadDiff();
      }
    }
  }, [cwdRel, diffLoading, filesLoading, loadDiff, loadFiles, tab, wsKey]);

  const handleCreateTask = async () => {
    const title = newTitle.trim();
    if (!title || creating) return;
    const seqAtStart = taskReqRef.current;
    setCreating(true);
    try {
      await netApi.remoteTaskCreate({
        nodeId: workspace.nodeId,
        root: workspace.root,
        title,
      });
      if (seqAtStart !== taskReqRef.current) return;
      setNewTitle("");
      toast.success("已创建任务");
      void loadTasks();
    } catch (e) {
      if (seqAtStart !== taskReqRef.current) return;
      toast.error(humanizeError(e));
    } finally {
      if (seqAtStart === taskReqRef.current) setCreating(false);
    }
  };

  const handleToggleDone = async (task: RemoteTaskRow) => {
    if (updatingTaskId) return;
    const seqAtStart = taskReqRef.current;
    const isDone = task.status.toLowerCase() === "done";
    const nextStatus = isDone ? "todo" : "done";
    setUpdatingTaskId(task.id);
    try {
      await netApi.remoteTaskUpdateStatus({
        nodeId: workspace.nodeId,
        root: workspace.root,
        taskId: task.id,
        status: nextStatus,
      });
      if (seqAtStart !== taskReqRef.current) return;
      setTasks((prev) =>
        prev
          ? prev.map((t) =>
              t.id === task.id ? { ...t, status: nextStatus } : t,
            )
          : prev,
      );
    } catch (e) {
      if (seqAtStart !== taskReqRef.current) return;
      toast.error(humanizeError(e));
    } finally {
      if (seqAtStart === taskReqRef.current) setUpdatingTaskId(null);
    }
  };

  const handleExpandTask = async (taskId: string) => {
    if (expandedTaskId === taskId) {
      detailReqRef.current += 1;
      setExpandedTaskId(null);
      return;
    }
    const seq = ++detailReqRef.current;
    setExpandedTaskId(taskId);
    setExpandedBody("加载中…");
    try {
      const detail = await netApi.remoteTaskRead(
        workspace.nodeId,
        workspace.root,
        taskId,
      );
      if (seq !== detailReqRef.current) return;
      setExpandedBody(detail.body?.trim() || "（无详细说明）");
    } catch (e) {
      if (seq !== detailReqRef.current) return;
      setExpandedBody(e instanceof Error ? e.message : String(e));
    }
  };

  const handleDeleteTask = async (taskId: string) => {
    if (pendingDeleteId !== taskId) {
      setPendingDeleteId(taskId);
      return;
    }
    setPendingDeleteId(null);
    const seqAtStart = taskReqRef.current;
    try {
      await netApi.remoteTaskDelete(workspace.nodeId, workspace.root, taskId);
      if (seqAtStart !== taskReqRef.current) return;
      setTasks((prev) => (prev ? prev.filter((t) => t.id !== taskId) : prev));
      if (expandedTaskId === taskId) setExpandedTaskId(null);
      toast.success("已删除任务");
    } catch (e) {
      if (seqAtStart !== taskReqRef.current) return;
      toast.error(humanizeError(e));
    }
  };

  const handleOpenFile = async (entry: RemoteFsEntry) => {
    if (!confirmDiscardEdit()) return;
    setEditingFile(false);
    if (entry.isDir) {
      fsReadReqRef.current += 1;
      setPreviewFile(null);
      filesLoadedKeyRef.current = `${wsKey}:${entry.path}`;
      void loadFiles(entry.path);
      return;
    }
    const seq = ++fsReadReqRef.current;
    try {
      const res = await netApi.remoteFsRead(
        workspace.nodeId,
        workspace.root,
        entry.path,
      );
      if (seq !== fsReadReqRef.current) return;
      setPreviewFile({
        path: res.path,
        content: res.content,
        truncated: res.truncated,
        isBinary: res.isBinary,
      });
    } catch (e) {
      if (seq !== fsReadReqRef.current) return;
      toast.error(humanizeError(e));
    }
  };

  const handleGoUp = () => {
    if (!cwdRel || !confirmDiscardEdit()) return;
    setEditingFile(false);
    fsReadReqRef.current += 1;
    const parts = cwdRel.split("/").filter(Boolean);
    parts.pop();
    const nextRel = parts.join("/");
    setPreviewFile(null);
    filesLoadedKeyRef.current = `${wsKey}:${nextRel}`;
    void loadFiles(nextRel);
  };

  const handleRunCmd = async () => {
    const command = cmd.trim();
    if (!command || runningStreamId) return;
    const streamId = `term-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    activeStreamRef.current = streamId;
    setRunningStreamId(streamId);
    setStreamLines([]);
    setStreamMeta(null);
    try {
      await netApi.remoteTerminalStream({
        nodeId: workspace.nodeId,
        cwd: workspace.root,
        command,
        streamId,
      });
    } catch (e) {
      if (activeStreamRef.current === streamId) {
        toast.error(humanizeError(e));
      }
    } finally {
      if (activeStreamRef.current === streamId) {
        setRunningStreamId(null);
      }
    }
  };

  const handleStopCmd = () => {
    if (!runningStreamId) return;
    void netApi
      .remoteRunCancel(workspace.nodeId, runningStreamId)
      .catch((err) => toast.error(formatRemotePeerError(err, "停止命令失败")));
  };

  const handleCopyOutput = async () => {
    const text = streamLines.map((l) => l.data).join("\n");
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedOut(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedOut(false), 1500);
    } catch {
      toast.error("复制失败");
    }
  };

  const handleRefresh = () => {
    if (tab === "chat") void loadWsThreads();
    else if (tab === "tasks") void loadTasks();
    else if (tab === "files") void loadFiles(cwdRel);
    else if (tab === "diff") {
      void loadDiff();
      void loadDeliverTasks();
    }
  };

  const diffLinesMemo = useMemo(() => {
    if (!gitDiff?.diff) return { lines: [] as string[], capped: false };
    const all = gitDiff.diff.split("\n");
    const MAX_RENDER_LINES = 1200;
    return {
      lines: all.slice(0, MAX_RENDER_LINES),
      capped: all.length > MAX_RENDER_LINES,
    };
  }, [gitDiff?.diff]);

  const taskList = tasks ?? [];
  const openCount =
    tasks === null
      ? workspace.openTasks
      : taskList.filter((t) => t.status.toLowerCase() !== "done").length;
  const doneCount =
    tasks === null ? workspace.doneTasks : taskList.length - openCount;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AppPageHeader
        truncateTitle
        title={
          <span className="flex min-w-0 items-center gap-2">
            <FolderGit2 className="h-5 w-5 shrink-0 text-fg-2" />
            <span className="truncate">{workspace.name}</span>
            <span className="inline-flex h-[20px] shrink-0 items-center rounded-full border border-border bg-subtle px-2 text-[11px] font-normal text-fg-2">
              {machineLabel}
            </span>
          </span>
        }
        tabs={
          <div className="flex items-center gap-5">
            {(
              [
                { id: "chat", label: "对话" },
                { id: "tasks", label: `任务 (${openCount})` },
                { id: "files", label: "文件" },
                { id: "diff", label: "Diff / 审阅" },
                { id: "terminal", label: "终端" },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                onClick={() => {
                  setTab(item.id);
                  if (item.id === "chat") {
                    void loadWsThreads();
                  }
                  if (item.id === "diff") {
                    void loadDeliverTasks();
                  }
                }}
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
          tab !== "terminal" ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loading || filesLoading || diffLoading}
              onClick={handleRefresh}
              className="h-7 px-2.5 text-[11.5px]"
            >
              <RefreshCw className="me-1 h-3 w-3" />
              刷新
            </Button>
          ) : undefined
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto flex max-w-4xl flex-col gap-4">
          {tab === "chat" ? (
            <section className="space-y-3">
              {threadsLoading ? (
                <div className="py-10 text-center text-[12px] text-fg-3">
                  加载中…
                </div>
              ) : wsThreads.length === 0 ? (
                <div className="rounded-panel border border-dashed border-border py-12 text-center text-[12.5px] text-fg-3">
                  该远端工作区暂无关联话题，可在左侧远端 Bot 中挂载此工作区
                </div>
              ) : (
                <div className="space-y-1.5">
                  {wsThreads.map((th) => (
                    <button
                      key={th.id}
                      type="button"
                      onClick={() => onOpenThread?.(th)}
                      className="flex w-full items-center justify-between gap-3 rounded-panel border border-border bg-surface px-4 py-3 text-left transition-colors hover:border-border-strong hover:bg-subtle"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <MessageSquare className="h-4 w-4 shrink-0 text-fg-3" />
                        <span className="truncate text-[13px] font-medium text-fg-1">
                          {th.title || "未命名话题"}
                        </span>
                        <span className="shrink-0 rounded bg-subtle px-1.5 py-0.5 text-[10.5px] text-fg-3">
                          {th.targetKind === "group" ? "群组" : "Bot"}
                        </span>
                      </div>
                      <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-fg-3">
                        <span className="tabular-nums">
                          {new Date(th.updatedAt).toLocaleString()}
                        </span>
                        {onOpenThread && (
                          <ChevronRight className="h-3.5 w-3.5 text-fg-3" />
                        )}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </section>
          ) : tab === "tasks" ? (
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
                      if (e.nativeEvent.isComposing || e.keyCode === 229)
                        return;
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

              {loading && tasks === null ? (
                <div className="py-10 text-center text-[12px] text-fg-3">
                  加载中…
                </div>
              ) : loadError && tasks === null ? (
                <div className="flex flex-col items-center gap-2 rounded-panel border border-danger bg-danger-soft py-10 text-center">
                  <p className="text-[12.5px] text-danger-text">{loadError}</p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void loadTasks()}
                    className="h-7 px-2.5 text-[11.5px]"
                  >
                    <RotateCcw className="me-1 h-3 w-3" />
                    重试
                  </Button>
                </div>
              ) : taskList.length === 0 ? (
                <div className="rounded-panel border border-dashed border-border py-12 text-center text-[12.5px] text-fg-3">
                  暂无任务
                </div>
              ) : (
                <div className="space-y-1.5">
                  {taskList.map((t) => {
                    const key = t.status.toLowerCase();
                    const isDone = key === "done";
                    const label = STATUS_LABEL[key] ?? t.status;
                    const isExpanded = expandedTaskId === t.id;
                    return (
                      <div
                        key={t.id}
                        className="rounded-panel border border-border bg-surface"
                      >
                        <div className="flex items-center justify-between gap-2.5 px-3.5 py-2.5 text-[13px]">
                          <button
                            type="button"
                            disabled={updatingTaskId === t.id}
                            onClick={() => void handleToggleDone(t)}
                            title={isDone ? "标记为待办" : "标记为已完成"}
                            className="shrink-0 text-fg-3 transition-colors hover:text-action disabled:opacity-50"
                          >
                            {isDone ? (
                              <CheckCircle2 className="h-4 w-4 text-success" />
                            ) : (
                              <Circle className="h-4 w-4" />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleExpandTask(t.id)}
                            className={cn(
                              "min-w-0 flex-1 truncate text-start text-fg-1 hover:text-action",
                              isDone && "text-fg-3 line-through",
                            )}
                          >
                            <span className="me-2 font-mono text-[11px] text-fg-3">
                              {t.id}
                            </span>
                            {t.title}
                          </button>
                          <span
                            className={cn(
                              "shrink-0 rounded-full px-2 py-0.5 text-[10.5px]",
                              isDone
                                ? "bg-success-soft text-success"
                                : key === "in_progress"
                                  ? "bg-action-soft text-action"
                                  : "bg-subtle text-fg-2",
                            )}
                          >
                            {label}
                          </span>
                          <button
                            type="button"
                            onClick={() => void handleDeleteTask(t.id)}
                            title={
                              pendingDeleteId === t.id
                                ? "再次点击确认删除"
                                : "删除任务"
                            }
                            className={cn(
                              "shrink-0 rounded p-1 transition-colors",
                              pendingDeleteId === t.id
                                ? "bg-danger-soft text-danger-text"
                                : "text-fg-3 hover:bg-subtle hover:text-danger-text",
                            )}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                        {isExpanded && (
                          <div className="whitespace-pre-wrap border-t border-border bg-subtle px-4 py-3 text-[12px] leading-relaxed text-fg-2">
                            {expandedBody}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          ) : tab === "files" ? (
            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-fg-3">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex rounded-control border border-border bg-subtle p-0.5">
                    <button
                      type="button"
                      onClick={() => setFilesSubMode("files")}
                      className={cn(
                        "rounded px-2.5 py-1 text-[11.5px] transition-colors",
                        filesSubMode === "files"
                          ? "bg-surface font-medium text-fg-1"
                          : "text-fg-3 hover:text-fg-1",
                      )}
                    >
                      文件
                    </button>
                    <button
                      type="button"
                      onClick={() => setFilesSubMode("github")}
                      className={cn(
                        "inline-flex items-center gap-1 rounded px-2.5 py-1 text-[11.5px] transition-colors",
                        filesSubMode === "github"
                          ? "bg-surface font-medium text-fg-1"
                          : "text-fg-3 hover:text-fg-1",
                      )}
                    >
                      <GitPullRequest className="h-3 w-3" />
                      Issues / PR / CI
                    </button>
                  </div>
                  {filesSubMode === "files" && (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={!cwdRel || filesLoading}
                        onClick={handleGoUp}
                        className="h-7 px-2 text-[12px]"
                      >
                        <ChevronLeft className="me-0.5 h-3.5 w-3.5" />
                        上级
                      </Button>
                      <span className="truncate font-mono text-fg-2">
                        /{cwdRel || "."}
                      </span>
                    </>
                  )}
                </div>
                {filesSubMode === "files" && (
                  <div className="flex items-center gap-1.5">
                    <div className="relative">
                      <Search className="pointer-events-none absolute start-2 top-1/2 h-3 w-3 -translate-y-1/2 text-fg-3" />
                      <Input
                        value={fileSearch}
                        onChange={(e) => setFileSearch(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229)
                            return;
                          if (e.key === "Enter") {
                            const q = fileSearch.trim();
                            if (!q) {
                              setSearchResults(null);
                              return;
                            }
                            const seq = ++searchReqRef.current;
                            setSearchingFiles(true);
                            void netApi
                              .peerCall<{
                                matches?: Array<{
                                  name: string;
                                  path: string;
                                  size: number;
                                }>;
                              }>(workspace.nodeId, "fs.search", {
                                root: workspace.root,
                                query: q,
                              })
                              .then((r) => {
                                if (seq === searchReqRef.current) {
                                  setSearchResults(r.matches ?? []);
                                }
                              })
                              .catch((err) => {
                                if (seq === searchReqRef.current) {
                                  setSearchResults([]);
                                  toast.error(
                                    err instanceof Error
                                      ? err.message
                                      : "远程文件搜索失败",
                                  );
                                }
                              })
                              .finally(() => {
                                if (seq === searchReqRef.current) {
                                  setSearchingFiles(false);
                                }
                              });
                          }
                        }}
                        aria-label="搜索远程文件名"
                        placeholder="搜索文件名…"
                        className="h-7 w-48 ps-6 text-[11.5px]"
                      />
                    </div>
                    {searchResults !== null && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-[11px]"
                        onClick={() => {
                          setSearchResults(null);
                          setFileSearch("");
                        }}
                      >
                        清除
                      </Button>
                    )}
                  </div>
                )}
              </div>
              {filesSubMode === "github" ? (
                <WorkspaceGithubPanel
                  key={`${workspace.nodeId}:${workspace.root}`}
                  root={workspace.root}
                  nodeId={workspace.nodeId}
                  onTasksChanged={() => void loadTasks()}
                  onOpenTerminal={() => setTab("terminal")}
                />
              ) : (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                  <div className="space-y-1 rounded-panel border border-border bg-surface p-2 md:col-span-1">
                    {filesLoading || searchingFiles ? (
                      <div className="py-6 text-center text-[12px] text-fg-3">
                        加载中…
                      </div>
                    ) : searchResults !== null ? (
                      searchResults.length === 0 ? (
                        <div className="py-6 text-center text-[12px] text-fg-3">
                          无匹配文件
                        </div>
                      ) : (
                        searchResults.map((m) => (
                          <button
                            key={m.path}
                            type="button"
                            disabled={savingFile}
                            onClick={() => {
                              void handleOpenFile({
                                name: m.name,
                                path: m.path,
                                isDir: false,
                                size: m.size,
                              });
                            }}
                            className="flex w-full flex-col rounded-md px-2 py-1.5 text-start text-[12px] hover:bg-subtle"
                          >
                            <span className="truncate text-fg-1">{m.name}</span>
                            <span className="truncate font-mono text-[10.5px] text-fg-3">
                              {m.path}
                            </span>
                          </button>
                        ))
                      )
                    ) : filesError ? (
                      <div className="py-6 text-center text-[12px] text-danger-text">
                        {filesError}
                      </div>
                    ) : entries.length === 0 ? (
                      <div className="py-6 text-center text-[12px] text-fg-3">
                        空目录
                      </div>
                    ) : (
                      entries.map((entry) => (
                        <button
                          key={entry.path}
                          type="button"
                          disabled={savingFile}
                          onClick={() => {
                            void handleOpenFile(entry);
                          }}
                          className={cn(
                            "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-[12.5px] transition-colors hover:bg-subtle",
                            previewFile?.path === entry.path &&
                              "bg-subtle font-medium text-fg-1",
                          )}
                        >
                          {entry.isDir ? (
                            <Folder className="h-3.5 w-3.5 shrink-0 text-action" />
                          ) : (
                            <FileText className="h-3.5 w-3.5 shrink-0 text-fg-3" />
                          )}
                          <span className="min-w-0 flex-1 truncate">
                            {entry.name}
                          </span>
                        </button>
                      ))
                    )}
                  </div>
                  <div className="rounded-panel border border-border bg-surface md:col-span-2">
                    {previewFile ? (
                      <>
                        <div className="flex items-center justify-between gap-2 border-b border-border bg-subtle px-3 py-1.5 text-[11px] text-fg-3">
                          <span className="truncate font-mono text-fg-2">
                            {previewFile.path}
                          </span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {!previewFile.isBinary &&
                              !previewFile.content.includes("\0") && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="h-6 border-action bg-action-soft px-2 text-[11px] text-action hover:text-action"
                                  onClick={() => {
                                    const sel =
                                      window
                                        .getSelection()
                                        ?.toString()
                                        .trim() ?? "";
                                    dispatchGoldenFinger({
                                      sourceKind: "code",
                                      sourceLabel: sel
                                        ? `${previewFile.path}（选区）`
                                        : previewFile.path,
                                      rawContent:
                                        sel ||
                                        (editingFile
                                          ? editContent
                                          : previewFile.content
                                        ).slice(0, 6000),
                                      trusted: true,
                                      workspaceRoot: workspace.root,
                                      nodeId: workspace.nodeId,
                                      fileAnchor: { path: previewFile.path },
                                      originTag: "from-code",
                                    });
                                  }}
                                >
                                  <GoldenFinger className="me-1 h-3 w-3" />
                                  金手指 · 转任务
                                </Button>
                              )}
                            {previewFile.truncated && (
                              <span>已截断（256KB）</span>
                            )}
                            {!previewFile.isBinary &&
                              !previewFile.truncated &&
                              (editingFile ? (
                                <>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    className="h-6 px-2 text-[11px]"
                                    onClick={() => setEditingFile(false)}
                                  >
                                    取消
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    disabled={savingFile}
                                    className="h-6 px-2 text-[11px]"
                                    onClick={() => {
                                      const targetWsKey = wsKey;
                                      const targetPath = previewFile.path;
                                      const contentToSave = editContent;
                                      setSavingFile(true);
                                      void netApi
                                        .peerCall(
                                          workspace.nodeId,
                                          "fs.write",
                                          {
                                            root: workspace.root,
                                            path: targetPath,
                                            content: contentToSave,
                                          },
                                        )
                                        .then(() => {
                                          if (
                                            wsKeyRef.current !== targetWsKey ||
                                            previewPathRef.current !==
                                              targetPath
                                          ) {
                                            toast.success(
                                              `已保存远端文件 ${targetPath}`,
                                            );
                                            return;
                                          }
                                          setPreviewFile((prev) =>
                                            prev && prev.path === targetPath
                                              ? {
                                                  ...prev,
                                                  content: contentToSave,
                                                }
                                              : prev,
                                          );
                                          setEditingFile(false);
                                          toast.success("已保存远端文件");
                                        })
                                        .catch((err) => {
                                          if (wsKeyRef.current !== targetWsKey)
                                            return;
                                          toast.error(
                                            formatRemotePeerError(
                                              err,
                                              "保存失败",
                                            ),
                                          );
                                        })
                                        .finally(() => {
                                          if (
                                            wsKeyRef.current === targetWsKey
                                          ) {
                                            setSavingFile(false);
                                          }
                                        });
                                    }}
                                  >
                                    <Save className="me-1 h-3 w-3" />
                                    保存
                                  </Button>
                                </>
                              ) : (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className="h-6 px-2 text-[11px]"
                                  onClick={() => {
                                    setEditContent(previewFile.content);
                                    setEditingFile(true);
                                  }}
                                >
                                  <Pencil className="me-1 h-3 w-3" />
                                  编辑
                                </Button>
                              ))}
                          </div>
                        </div>
                        {editingFile ? (
                          <textarea
                            data-gf-source="code"
                            data-gf-trusted="false"
                            data-gf-root={workspace.root}
                            data-gf-node-id={workspace.nodeId}
                            data-gf-file-path={previewFile.path}
                            data-gf-label={previewFile.path}
                            value={editContent}
                            onChange={(e) => setEditContent(e.target.value)}
                            className="h-[440px] w-full resize-none bg-transparent p-3 font-mono text-[11.5px] leading-relaxed text-fg-1 outline-none"
                          />
                        ) : (
                          <pre
                            data-gf-source="code"
                            data-gf-trusted="false"
                            data-gf-root={workspace.root}
                            data-gf-node-id={workspace.nodeId}
                            data-gf-file-path={previewFile.path}
                            data-gf-label={previewFile.path}
                            className="max-h-[460px] overflow-auto p-3 font-mono text-[11.5px] leading-relaxed text-fg-1"
                          >
                            {previewFile.isBinary ||
                            previewFile.content.includes("\0")
                              ? "（二进制文件，暂不支持文本预览）"
                              : previewFile.content || "（空文件）"}
                          </pre>
                        )}
                      </>
                    ) : (
                      <div className="py-20 text-center text-[12.5px] text-fg-3">
                        选择左侧文件查看或编辑
                      </div>
                    )}
                  </div>
                </div>
              )}
            </section>
          ) : tab === "diff" ? (
            <section className="space-y-3">
              {diffLoading && gitDiff === null ? (
                <div className="py-10 text-center text-[12px] text-fg-3">
                  加载中…
                </div>
              ) : (
                <>
                  {gitDiff?.status && (
                    <pre className="overflow-auto rounded-panel border border-border bg-surface p-3 font-mono text-[11.5px] leading-relaxed text-fg-2">
                      {gitDiff.status}
                    </pre>
                  )}
                  <div className="overflow-hidden rounded-panel border border-border bg-surface">
                    <div className="flex items-center justify-between border-b border-border bg-subtle px-3 py-1.5 text-[11px] text-fg-3">
                      <span>工作区改动</span>
                      <div className="flex items-center gap-2">
                        {(gitDiff?.truncated || diffLinesMemo.capped) && (
                          <span>已截断显示</span>
                        )}
                        {gitDiff?.diff && (
                          <button
                            type="button"
                            onClick={() =>
                              dispatchGoldenFinger({
                                sourceKind: "git-diff",
                                sourceLabel: `${workspace.name} · 工作区 Diff`,
                                rawContent: gitDiff.diff.slice(0, 18_000),
                                trusted: false,
                                workspaceRoot: workspace.root,
                                nodeId: workspace.nodeId,
                                originTag: "from-git-diff",
                              })
                            }
                            className="inline-flex items-center gap-1 rounded border border-action bg-action-soft px-1.5 py-0.5 text-[10.5px] font-medium text-action hover:opacity-90"
                          >
                            <GoldenFinger className="h-3 w-3" />
                            <span>金手指 · 转任务</span>
                          </button>
                        )}
                      </div>
                    </div>
                    {diffError ? (
                      <div className="py-10 text-center text-[12.5px] text-danger-text">
                        {diffError}
                      </div>
                    ) : gitDiff?.isRepo === false ? (
                      <div className="py-10 text-center text-[12.5px] text-fg-3">
                        当前目录不是 Git 仓库
                      </div>
                    ) : !gitDiff?.diff ? (
                      <div className="py-10 text-center text-[12.5px] text-fg-3">
                        工作区干净，无未提交 Diff
                      </div>
                    ) : (
                      <pre
                        data-gf-source="git-diff"
                        data-gf-trusted="false"
                        data-gf-root={workspace.root}
                        data-gf-node-id={workspace.nodeId}
                        data-gf-label={`${workspace.name} · 工作区 Diff`}
                        className="max-h-[500px] overflow-auto p-3 font-mono text-[11.5px] leading-relaxed"
                      >
                        {diffLinesMemo.lines.map((line, i) => (
                          <div
                            key={i}
                            className={cn(
                              line.startsWith("+") &&
                                !line.startsWith("+++") &&
                                "bg-success-soft text-success",
                              line.startsWith("-") &&
                                !line.startsWith("---") &&
                                "bg-danger-soft text-danger-text",
                              line.startsWith("@@") && "text-action",
                            )}
                          >
                            {line || " "}
                          </div>
                        ))}
                      </pre>
                    )}
                  </div>
                  {deliverTasks.length > 0 && (
                    <div className="space-y-2 rounded-panel border border-border bg-surface p-3">
                      <div className="flex items-center gap-1.5 text-[12px] font-medium text-fg-1">
                        <GitMerge className="h-3.5 w-3.5 text-action" />
                        <span>待合入主仓的工作树分支</span>
                      </div>
                      <div className="space-y-1.5">
                        {deliverTasks.map((dt) => (
                          <div
                            key={dt.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border bg-subtle px-3 py-2 text-[12px]"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="font-mono text-[11px] text-fg-3">
                                {dt.id}
                              </span>
                              <span className="truncate text-fg-1">
                                {dt.title}
                              </span>
                              <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-[10.5px] text-fg-3">
                                {dt.branch}
                              </span>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              {(["merge", "squash"] as const).map((mode) => (
                                <Button
                                  key={mode}
                                  type="button"
                                  size="sm"
                                  variant={
                                    mode === "merge" ? "default" : "outline"
                                  }
                                  disabled={deliveringId === dt.id}
                                  className="h-6 px-2 text-[11px]"
                                  onClick={() => {
                                    const keyAtStart = wsKey;
                                    setDeliveringId(dt.id);
                                    void netApi
                                      .peerCall(
                                        workspace.nodeId,
                                        "review.deliver",
                                        {
                                          root: workspace.root,
                                          taskId: dt.id,
                                          mode,
                                        },
                                        60_000,
                                      )
                                      .then(() => {
                                        if (wsKeyRef.current !== keyAtStart)
                                          return;
                                        toast.success(
                                          `已${mode === "squash" ? "压缩" : ""}合入 ${dt.branch}`,
                                        );
                                        setDeliverTasks((prev) =>
                                          prev.filter((x) => x.id !== dt.id),
                                        );
                                      })
                                      .catch((err) => {
                                        if (wsKeyRef.current !== keyAtStart)
                                          return;
                                        toast.error(
                                          formatRemotePeerError(
                                            err,
                                            "合并失败",
                                          ),
                                        );
                                      })
                                      .finally(() => {
                                        if (wsKeyRef.current === keyAtStart) {
                                          setDeliveringId(null);
                                        }
                                      });
                                  }}
                                >
                                  {mode === "merge" ? "合并" : "Squash"}
                                </Button>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
            </section>
          ) : (
            <section className="space-y-3">
              <div className="flex items-center gap-1 rounded-full border border-border bg-subtle p-0.5 w-fit">
                {(
                  [
                    { id: "stream", label: "命令行" },
                    { id: "pty", label: "交互 PTY" },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setTermMode(item.id)}
                    className={cn(
                      "rounded-full px-2.5 py-0.5 text-[11px] transition-colors",
                      termMode === item.id
                        ? "bg-surface font-medium text-fg-1 shadow-v7-xs"
                        : "text-fg-3 hover:text-fg-1",
                    )}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <div className={termMode === "pty" ? "space-y-2" : "hidden"}>
                <div className="flex flex-wrap items-center gap-1.5">
                  {ptyTabs.map((pt) => (
                    <div
                      key={pt.id}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-control border px-2.5 py-1 text-[11.5px] transition-colors",
                        activePtyTabId === pt.id
                          ? "border-border-strong bg-surface font-medium text-fg-1"
                          : "border-border bg-subtle text-fg-3 hover:text-fg-1",
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => setActivePtyTabId(pt.id)}
                      >
                        {pt.label}
                      </button>
                      {ptyTabs.length > 1 && (
                        <button
                          type="button"
                          aria-label={`关闭 ${pt.label}`}
                          onClick={() => {
                            const next = ptyTabs.filter((x) => x.id !== pt.id);
                            setPtyTabs(next);
                            if (activePtyTabId === pt.id && next[0]) {
                              setActivePtyTabId(next[0].id);
                            }
                          }}
                          className="rounded p-0.5 text-fg-3 hover:bg-subtle hover:text-fg-1"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  ))}
                  <button
                    type="button"
                    onClick={() => {
                      const nextId = `t-${Date.now()}`;
                      setPtyTabs((prev) => [
                        ...prev,
                        { id: nextId, label: `终端 ${prev.length + 1}` },
                      ]);
                      setActivePtyTabId(nextId);
                    }}
                    className="inline-flex h-7 items-center gap-1 rounded-control border border-dashed border-border px-2 text-[11px] text-fg-3 hover:text-fg-1"
                  >
                    <Plus className="h-3 w-3" />
                    新建
                  </button>
                </div>
                {ptyTabs.map((pt) => (
                  <div
                    key={`${wsKey}:${pt.id}`}
                    className={activePtyTabId === pt.id ? "block" : "hidden"}
                  >
                    <RemotePtyPanel
                      nodeId={workspace.nodeId}
                      cwd={workspace.root}
                      workspaceName={`${workspace.name} · ${pt.label}`}
                    />
                  </div>
                ))}
              </div>
              <div className={termMode === "stream" ? "space-y-3" : "hidden"}>
                <div className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <Terminal className="pointer-events-none absolute start-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3" />
                    <Input
                      value={cmd}
                      disabled={Boolean(runningStreamId)}
                      onChange={(e) => setCmd(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229)
                          return;
                        if (e.key === "Enter") void handleRunCmd();
                      }}
                      placeholder={`在 ${workspace.name} 实时执行命令…`}
                      className="h-9 ps-8 font-mono text-[12px]"
                    />
                  </div>
                  {runningStreamId ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={handleStopCmd}
                      className="h-9 px-3.5 text-[12px]"
                    >
                      <Square className="me-1 h-3 w-3 fill-current" />
                      停止
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      disabled={!cmd.trim()}
                      onClick={() => void handleRunCmd()}
                      className="h-9 px-3.5 text-[12px]"
                    >
                      运行
                    </Button>
                  )}
                </div>
                {(streamLines.length > 0 || streamMeta || runningStreamId) && (
                  <div className="overflow-hidden rounded-panel border border-border bg-surface">
                    <div className="flex items-center justify-between border-b border-border bg-subtle px-3 py-1.5 text-[11px] text-fg-3">
                      <span className="tabular-nums">
                        {runningStreamId
                          ? "实时输出中…"
                          : streamMeta?.cancelled
                            ? "已中止"
                            : `exit ${streamMeta?.exitCode ?? 0}${
                                streamMeta?.elapsedMs != null
                                  ? ` · ${(streamMeta.elapsedMs / 1000).toFixed(2)}s`
                                  : ""
                              }`}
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
                      {streamLines.map((line, i) => (
                        <div
                          key={i}
                          className={cn(
                            line.stream === "stderr" && "text-danger-text",
                          )}
                        >
                          {line.data || " "}
                        </div>
                      ))}
                      <div ref={termBottomRef} />
                    </pre>
                  </div>
                )}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
