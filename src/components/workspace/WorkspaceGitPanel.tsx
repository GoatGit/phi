import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Check,
  Copy,
  GitBranch,
  GoldenFinger,
  RefreshCw,
} from "@/components/icons/phiIconSet";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { dispatchGoldenFinger } from "@/lib/goldenFinger";
import { cn } from "@/lib/utils";

export interface LocalGitFile {
  status: string;
  path: string;
}

export interface LocalGitDiffResult {
  isRepo: boolean;
  branch: string;
  files: LocalGitFile[];
  diff: string;
  truncated: boolean;
}

function badgeClass(status: string): string {
  if (status.includes("?")) return "bg-success-soft text-success-text";
  if (status.includes("A")) return "bg-success-soft text-success-text";
  if (status.includes("D")) return "bg-danger-soft text-danger-text";
  return "bg-action-soft text-action";
}

function diffLineClass(line: string): string {
  if (line.startsWith("+++") || line.startsWith("---"))
    return "text-fg-2 font-semibold";
  if (line.startsWith("@@")) return "bg-subtle text-action";
  if (line.startsWith("+")) return "bg-success-soft text-success-text";
  if (line.startsWith("-")) return "bg-danger-soft text-danger-text";
  if (line.startsWith("diff --git") || line.startsWith("index "))
    return "text-fg-3";
  return "text-fg-1";
}

export function WorkspaceGitPanel({
  root,
  onCountChange,
}: {
  root: string;
  onCountChange?: (count: number) => void;
}) {
  const [data, setData] = useState<LocalGitDiffResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [stagedOnly, setStagedOnly] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showFullDiff, setShowFullDiff] = useState(false);
  const [diffSelection, setDiffSelection] = useState("");
  const MAX_INITIAL_DIFF_LINES = 400;
  const onCountChangeRef = useRef(onCountChange);
  onCountChangeRef.current = onCountChange;
  const loadSeqRef = useRef(0);

  const load = useCallback(
    async (path: string | null, staged: boolean) => {
      const seq = ++loadSeqRef.current;
      setLoading(true);
      try {
        const res = await invoke<LocalGitDiffResult>("workspace_git_diff", {
          root,
          path,
          staged,
        });
        if (seq !== loadSeqRef.current) return;
        setData(res);
        onCountChangeRef.current?.(
          Array.isArray(res.files) ? res.files.length : 0,
        );
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === loadSeqRef.current) setLoading(false);
      }
    },
    [root],
  );

  useEffect(() => {
    setSelectedPath(null);
    setShowFullDiff(false);
    void load(null, stagedOnly);
    return () => {
      loadSeqRef.current += 1;
    };
  }, [root, stagedOnly, load]);

  const handleSelectFile = (path: string | null) => {
    setSelectedPath(path);
    setShowFullDiff(false);
    void load(path, stagedOnly);
  };

  const handleCopy = async () => {
    if (!data?.diff) return;
    try {
      await navigator.clipboard.writeText(data.diff);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("复制失败");
    }
  };

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 md:grid-cols-3">
      <div className="flex min-h-0 flex-col overflow-hidden rounded-panel border border-border bg-surface md:col-span-1">
        <div className="flex items-center justify-between gap-2 border-b border-border bg-subtle px-2.5 py-1.5 text-[11px] text-fg-2">
          <span className="flex min-w-0 items-center gap-1.5 truncate font-mono">
            <GitBranch className="h-3.5 w-3.5 shrink-0 text-fg-3" />
            {data?.isRepo ? data.branch || "HEAD" : "非 Git 仓库"}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => setStagedOnly((prev) => !prev)}
              className={cn(
                "rounded border px-1.5 py-0.5 text-[10.5px] transition-colors",
                stagedOnly
                  ? "border-action bg-action-soft text-action"
                  : "border-border bg-surface text-fg-3 hover:text-fg-1",
              )}
            >
              {stagedOnly ? "仅暂存" : "全部"}
            </button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 w-6 p-0"
              aria-label="刷新 Git 变更"
              disabled={loading}
              onClick={() => void load(selectedPath, stagedOnly)}
            >
              <RefreshCw className={cn("h-3 w-3", loading && "animate-spin")} />
            </Button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {loading && !data ? (
            <div className="py-8 text-center text-[12px] text-fg-3">
              加载中…
            </div>
          ) : !data?.isRepo ? (
            <div className="py-8 text-center text-[12px] text-fg-3">
              当前工作区不是 Git 仓库
            </div>
          ) : data.files.length === 0 ? (
            <div className="py-8 text-center text-[12px] text-fg-3">
              工作区干净，没有未提交改动
            </div>
          ) : (
            <div className="space-y-0.5">
              <button
                type="button"
                onClick={() => handleSelectFile(null)}
                className={cn(
                  "flex w-full items-center justify-between rounded-md px-2 py-1.5 text-start text-[12px] transition-colors hover:bg-subtle",
                  selectedPath === null && "bg-subtle font-medium text-fg-1",
                )}
              >
                <span>全部改动</span>
                <span className="font-mono text-[11px] text-fg-3">
                  {data.files.length}
                </span>
              </button>
              {data.files.map((file) => (
                <button
                  key={file.path}
                  type="button"
                  onClick={() => handleSelectFile(file.path)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-[12px] transition-colors hover:bg-subtle",
                    selectedPath === file.path &&
                      "bg-subtle font-medium text-fg-1",
                  )}
                >
                  <span
                    className={cn(
                      "w-6 shrink-0 rounded px-1 text-center font-mono text-[10px] font-semibold",
                      badgeClass(file.status),
                    )}
                  >
                    {file.status}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">
                    {file.path}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="flex min-h-0 flex-col overflow-hidden rounded-panel border border-border bg-surface md:col-span-2">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-subtle px-3 py-1.5 text-[11px] text-fg-3">
          <span className="min-w-0 truncate font-mono text-fg-2">
            {selectedPath ?? (stagedOnly ? "暂存区 Diff" : "工作区 Diff")}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            {data?.truncated && <span>已截断（256KB）</span>}
            {data?.diff && (
              <button
                type="button"
                onClick={() =>
                  dispatchGoldenFinger({
                    sourceKind: "git-diff",
                    sourceLabel: selectedPath
                      ? `${selectedPath}${diffSelection ? "（选中 Diff）" : ""}`
                      : diffSelection
                        ? "工作区选中 Diff"
                        : "工作区未提交 Diff",
                    rawContent: diffSelection || data.diff.slice(0, 8000),
                    trusted: true,
                    workspaceRoot: root,
                    fileAnchor: selectedPath ? { path: selectedPath } : null,
                    originTag: "from-git-diff",
                  })
                }
                className="inline-flex items-center gap-1 rounded border border-action bg-action-soft px-2 py-0.5 text-[11px] font-medium text-action hover:opacity-90"
                title="从选中 Diff 片段（或当前文件改动）一键提炼跟进任务"
              >
                <GoldenFinger className="h-3 w-3" />
                <span>
                  {diffSelection ? "金手指 · 提炼选区" : "金手指 · 转任务"}
                </span>
              </button>
            )}
            {data?.diff && (
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-surface hover:text-fg-1"
              >
                {copied ? (
                  <>
                    <Check className="h-3 w-3" />
                    已复制
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    复制 Diff
                  </>
                )}
              </button>
            )}
          </div>
        </div>
        <div
          className="min-h-0 flex-1 overflow-auto font-mono text-[11.5px] leading-relaxed"
          data-gf-source="git-diff"
          data-gf-root={root}
          data-gf-file-path={selectedPath ?? undefined}
          data-gf-label={selectedPath ?? "工作区 Git Diff"}
          onMouseUp={() => {
            const sel = window.getSelection()?.toString().trim() ?? "";
            setDiffSelection(sel.length >= 4 ? sel : "");
          }}
        >
          {!data?.isRepo ? (
            <div className="py-20 text-center text-[12.5px] text-fg-3">
              当前工作区没有 Git 变更记录
            </div>
          ) : !data.diff ? (
            <div className="py-20 text-center text-[12.5px] text-fg-3">
              {data.files.length === 0
                ? "没有可显示的 Diff"
                : stagedOnly
                  ? "暂存区为空"
                  : "当前筛选下无文本 Diff（点击未跟踪文件可查看新增内容）"}
            </div>
          ) : (
            (() => {
              const allLines = data.diff.split("\n");
              const limited =
                !showFullDiff && allLines.length > MAX_INITIAL_DIFF_LINES;
              const visibleLines = limited
                ? allLines.slice(0, MAX_INITIAL_DIFF_LINES)
                : allLines;
              return (
                <div className="min-w-max py-2">
                  {visibleLines.map((line, idx) => (
                    <div
                      key={idx}
                      className={cn("whitespace-pre px-3", diffLineClass(line))}
                    >
                      {line || " "}
                    </div>
                  ))}
                  {limited && (
                    <div className="px-3 pt-2">
                      <button
                        type="button"
                        onClick={() => setShowFullDiff(true)}
                        className="rounded-control border border-border bg-subtle px-2.5 py-1 text-[11px] text-fg-2 hover:border-border-strong hover:text-fg-1"
                      >
                        显示其余 {allLines.length - MAX_INITIAL_DIFF_LINES} 行
                        Diff
                      </button>
                    </div>
                  )}
                </div>
              );
            })()
          )}
        </div>
      </div>
    </div>
  );
}
