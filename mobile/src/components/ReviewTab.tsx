import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronDown, RefreshCw, RotateCcw } from "./icons/phiIconSet";
import { OptionSheet } from "./BottomSheet";
import {
  mobileApi,
  readMobileCache,
  writeMobileCache,
  type RemoteTask,
  type RemoteWorkspace,
  type TrustedNode,
} from "../lib/api";
import { formatMobileError, normalizeTaskStatus, parseGitStatusFiles, parseUnifiedDiff } from "../lib/pairing";

const MAX_INITIAL_DIFF_LINES = 250;

export function ReviewTab({
  node,
  onConnected,
}: {
  node: TrustedNode;
  onConnected?: () => void;
}) {
  const wsListCacheKey = `workspaces:${node.nodeId}`;
  const [workspaces, setWorkspaces] = useState<RemoteWorkspace[]>(
    () => readMobileCache<RemoteWorkspace[]>(wsListCacheKey) ?? [],
  );
  const [activeRoot, setActiveRoot] = useState(
    () => readMobileCache<RemoteWorkspace[]>(wsListCacheKey)?.[0]?.root ?? "",
  );
  const [wsLoading, setWsLoading] = useState(false);
  const [isRepo, setIsRepo] = useState(true);
  const [statusRaw, setStatusRaw] = useState("");
  const [rawDiff, setRawDiff] = useState("");
  const [reviewTasks, setReviewTasks] = useState<RemoteTask[]>([]);
  const [wsPickerOpen, setWsPickerOpen] = useState(false);
  const [showFullDiff, setShowFullDiff] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busyTaskIds, setBusyTaskIds] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const diffSeqRef = useRef(0);
  const activeRootRef = useRef(activeRoot);
  activeRootRef.current = activeRoot;

  const loadWorkspaces = useCallback(async () => {
    setWsLoading(true);
    setError(null);
    try {
      const res = await mobileApi.remoteWorkspaces(node.nodeId);
      const list = res.workspaces ?? [];
      setWorkspaces(list);
      writeMobileCache(wsListCacheKey, list);
      setActiveRoot((prev) => (prev && list.some((w) => w.root === prev) ? prev : list[0]?.root || ""));
    } catch (e) {
      setError(formatMobileError(e));
    } finally {
      setWsLoading(false);
    }
  }, [node.nodeId, wsListCacheKey]);

  useEffect(() => {
    void loadWorkspaces();
  }, [loadWorkspaces]);

  const loadDiff = useCallback(async () => {
    if (!activeRoot) return;
    const seq = ++diffSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [dRes, tRes] = await Promise.all([
        mobileApi.remoteGitDiff(node.nodeId, activeRoot),
        mobileApi.remoteTasks(node.nodeId, activeRoot),
      ]);
      if (seq !== diffSeqRef.current) return;
      setIsRepo(dRes.isRepo !== false);
      setStatusRaw(dRes.status ?? "");
      setRawDiff(dRes.diff ?? "");
      setReviewTasks(
        (tRes.tasks ?? []).filter((t) => normalizeTaskStatus(t.status) === "In Review"),
      );
      onConnected?.();
    } catch (e) {
      if (seq === diffSeqRef.current) setError(formatMobileError(e));
    } finally {
      if (seq === diffSeqRef.current) setLoading(false);
    }
  }, [node.nodeId, activeRoot, onConnected]);

  useEffect(() => {
    setShowFullDiff(false);
    setIsRepo(true);
    setStatusRaw("");
    setRawDiff("");
    setReviewTasks([]);
    void loadDiff();
  }, [loadDiff]);

  const files = parseGitStatusFiles(statusRaw);
  const diffLines = parseUnifiedDiff(rawDiff);

  const decideTask = async (taskId: string, nextStatus: "Done" | "In Progress") => {
    if (busyTaskIds[taskId]) return;
    const rootAtStart = activeRoot;
    setBusyTaskIds((prev) => ({ ...prev, [taskId]: true }));
    try {
      await mobileApi.updateTaskStatus(node.nodeId, rootAtStart, taskId, nextStatus);
      if (activeRootRef.current === rootAtStart) await loadDiff();
    } catch (e) {
      if (activeRootRef.current === rootAtStart) setError(formatMobileError(e));
    } finally {
      setBusyTaskIds((prev) => {
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
    }
  };

  const activeWs = workspaces.find((w) => w.root === activeRoot);

  return (
    <div className="pm-stack">
      <div className="pm-row-between">
        <button
          type="button"
          className="pm-picker-btn"
          aria-label="选择审阅工作区"
          onClick={() => {
            setWsPickerOpen(true);
            if (workspaces.length === 0 && !wsLoading) void loadWorkspaces();
          }}
        >
          <span className="pm-truncate">{activeWs ? activeWs.name : wsLoading ? "加载中…" : "暂无工作区"}</span>
          <ChevronDown size={16} className="pm-row-icon" />
        </button>
        <button
          type="button"
          className="pm-icon-btn"
          aria-label="刷新变更"
          disabled={loading || wsLoading}
          onClick={() => void (activeRoot ? loadDiff() : loadWorkspaces())}
        >
          <RefreshCw size={18} strokeWidth={1.9} />
        </button>
      </div>

      {error && (
        <div className="pm-card" role="alert" style={{ borderColor: "var(--danger)" }}>
          <span style={{ color: "var(--danger-text)", fontSize: 12 }}>{error}</span>
        </div>
      )}

      {reviewTasks.length > 0 && (
        <div className="pm-section-block">
          <div className="pm-section-label">待审阅 · {reviewTasks.length}</div>
          <div className="pm-group">
            {reviewTasks.map((task) => (
              <div key={task.id} className="pm-group-row pm-task-row">
                <div className="pm-task-main">
                  <div className="pm-task-title">{task.title}</div>
                </div>
                <div className="pm-row" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="pm-btn pm-btn-sm pm-btn-primary"
                    disabled={Boolean(busyTaskIds[task.id])}
                    onClick={() => void decideTask(task.id, "Done")}
                  >
                    <Check size={16} strokeWidth={2.1} />
                    通过
                  </button>
                  <button
                    type="button"
                    className="pm-btn pm-btn-sm pm-btn-danger"
                    disabled={Boolean(busyTaskIds[task.id])}
                    onClick={() => void decideTask(task.id, "In Progress")}
                  >
                    <RotateCcw size={15} strokeWidth={2} />
                    退回
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {files.length > 0 && (
        <div className="pm-section-block">
          <div className="pm-row-between">
            <div className="pm-section-label">变更文件 · {files.length}</div>
            {files.some((f) => f.status === "UU" || f.status === "AA" || f.status === "DD") && (
              <button
                type="button"
                className="pm-btn pm-btn-sm pm-btn-primary"
                disabled={Boolean(busyTaskIds["__resolve_conflict__"])}
                onClick={() => {
                  const conflictFiles = files
                    .filter((f) => f.status === "UU" || f.status === "AA" || f.status === "DD")
                    .map((f) => f.path);
                  const rootAtStart = activeRoot;
                  setBusyTaskIds((prev) => ({ ...prev, __resolve_conflict__: true }));
                  void mobileApi
                    .createTask(
                      node.nodeId,
                      rootAtStart,
                      `解决合并冲突（${conflictFiles.length} 个文件）`,
                      `请通过结构化任务排查并解决以下冲突文件：\n${conflictFiles.map((p) => `- ${p}`).join("\n")}`,
                    )
                    .then(() => {
                      if (activeRootRef.current === rootAtStart) return loadDiff();
                    })
                    .catch((e) => {
                      if (activeRootRef.current === rootAtStart) setError(formatMobileError(e));
                    })
                    .finally(() => {
                      setBusyTaskIds((prev) => {
                        const next = { ...prev };
                        delete next.__resolve_conflict__;
                        return next;
                      });
                    });
                }}
              >
                {busyTaskIds["__resolve_conflict__"] ? "创建中…" : "AI 解冲突"}
              </button>
            )}
          </div>
          <div className="pm-group">
            {files.map((f) => {
              const isConflict = f.status === "UU" || f.status === "AA" || f.status === "DD";
              const shortTag = isConflict ? "!" : f.status === "??" ? "U" : f.status.slice(0, 1);
              const tagTone = isConflict || shortTag === "D"
                ? "pm-file-tag-del"
                : shortTag === "A" || shortTag === "U"
                  ? "pm-file-tag-add"
                  : "pm-file-tag-mod";
              return (
                <div key={`${f.status}:${f.path}`} className="pm-group-row pm-file-row">
                  <span className={`pm-file-tag ${tagTone}`}>{shortTag}</span>
                  <span className="pm-file-path pm-mono">{f.path}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {isRepo === false ? (
        <div className="pm-empty">当前工作区不是 Git 仓库</div>
      ) : diffLines.length === 0 ? (
        <div className="pm-note">
          {files.length > 0 && files.every((f) => f.status === "??")
            ? "仅有未跟踪文件变更，暂无 diff 内容"
            : files.length > 0
              ? "暂无可展示的 diff 内容"
              : "没有未提交的变更"}
        </div>
      ) : (
        <>
          <pre
            className="pm-diff"
            aria-label="代码变更 diff"
            style={{ maxWidth: "100%", width: "100%", boxSizing: "border-box" }}
          >
            {(showFullDiff ? diffLines : diffLines.slice(0, MAX_INITIAL_DIFF_LINES)).map((line, i) => (
              <span
                key={i}
                className={`pm-diff-line ${
                  line.kind === "add"
                    ? "pm-diff-add"
                    : line.kind === "del"
                      ? "pm-diff-del"
                      : line.kind === "hunk"
                        ? "pm-diff-hunk"
                        : ""
                }`}
              >
                {line.text || " "}
              </span>
            ))}
          </pre>
          {diffLines.length > MAX_INITIAL_DIFF_LINES && (
            <button
              type="button"
              className="pm-btn pm-btn-sm"
              style={{ alignSelf: "center" }}
              onClick={() => setShowFullDiff((prev) => !prev)}
            >
              {showFullDiff
                ? "收起 diff"
                : `展开其余 ${diffLines.length - MAX_INITIAL_DIFF_LINES} 行 diff`}
            </button>
          )}
        </>
      )}
      <OptionSheet
        open={wsPickerOpen}
        title="选择工作区"
        value={activeRoot}
        options={workspaces.map((ws) => ({ value: ws.root, label: ws.name }))}
        onSelect={setActiveRoot}
        onClose={() => setWsPickerOpen(false)}
        emptyText={wsLoading ? "加载工作区中…" : error ? error : "暂无工作区，请确认 PC 端 PHI 已启动"}
      />
    </div>
  );
}
