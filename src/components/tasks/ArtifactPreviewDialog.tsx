import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Check,
  Copy,
  ExternalLink,
  FileText,
  FolderOpen,
  Loader2,
  RotateCcw,
  X,
} from "@/components/icons/phiIconSet";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { FilePreviewPane } from "@/components/workspace/FilePreviewPane";
import {
  detectPreviewCategory,
  isBinaryPreviewCategory,
} from "@/components/workspace/officePreview";
import { copyText } from "@/lib/clipboard";
import { tasksApi, type TaskArtifactPreview } from "@/lib/api/tasks";
import { cn } from "@/lib/utils";

export interface PreviewableArtifact {
  label: string;
  path: string;
  url?: string | null;
  size?: number | null;
}

export interface ArtifactPreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  root: string | null;
  taskId?: string | null;
  artifact: PreviewableArtifact | null;
  onReveal?: (path: string) => void;
}

function formatBytes(size: number | null | undefined): string | null {
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) {
    return null;
  }
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function supportsPreviewToggle(cat: ReturnType<typeof detectPreviewCategory>) {
  return (
    cat === "markdown" ||
    cat === "html" ||
    cat === "csv" ||
    cat === "tsv" ||
    cat === "json"
  );
}

/**
 * 通用任务产物预览弹窗：复用工作区文件页的 `FilePreviewPane`，
 * 支持 Markdown / 代码 / 图片 / PDF / Office / CSV 等格式及独立工作树回退读取。
 */
export function ArtifactPreviewDialog({
  open,
  onOpenChange,
  root,
  taskId,
  artifact,
  onReveal,
}: ArtifactPreviewDialogProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<TaskArtifactPreview | null>(null);
  const [viewMode, setViewMode] = useState<"preview" | "source">("preview");
  const [copied, setCopied] = useState(false);
  const reqSeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const path = (artifact?.path ?? "").trim();
  const category = detectPreviewCategory(path);
  const wantBinary = isBinaryPreviewCategory(category);
  const canToggleMode = supportsPreviewToggle(category) && !wantBinary;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const load = useCallback(async () => {
    if (!open || !artifact || !root || artifact.url) return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    setData(null);
    try {
      const res = await tasksApi.readArtifact(root, path, {
        taskId: taskId ?? undefined,
        binary: wantBinary,
      });
      if (seq !== reqSeqRef.current) return;
      setData(res);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setData(null);
      setError(
        msg === "artifact-not-found"
          ? "文件不存在（可能已被移动或清理）"
          : msg === "invalid-artifact"
            ? "无法预览仓库目录外的路径"
            : msg,
      );
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [artifact, open, path, root, taskId, wantBinary]);

  useEffect(() => {
    reqSeqRef.current++;
    setError(null);
    setData(null);
    setCopied(false);
    setLoading(false);
    if (!open) return;
    setViewMode("preview");
    void load();
  }, [load, open, path]);

  const handleCopy = async () => {
    if (!artifact) return;
    try {
      await copyText(path);
      setCopied(true);
      toast.success("已复制路径");
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1500);
    } catch {
      toast.error("复制失败");
    }
  };

  const handleReveal = () => {
    if (!artifact) return;
    if (onReveal) {
      onReveal(path);
      return;
    }
    if (!root) return;
    void tasksApi
      .revealArtifact(root, path, taskId ?? undefined)
      .catch((err) =>
        toast.error(err instanceof Error ? err.message : String(err)),
      );
  };

  const displaySize = formatBytes(data?.size ?? artifact?.size);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        zIndex="alert"
        className="h-[82vh] max-h-[82vh] w-[calc(100vw-3rem)] max-w-4xl overflow-hidden p-0"
      >
        <div className="flex shrink-0 items-center gap-2.5 border-b border-border px-4 py-3">
          <FileText
            aria-hidden="true"
            className="size-4 shrink-0 text-action-text"
            strokeWidth={1.5}
          />
          <div className="min-w-0 flex-1">
            <DialogTitle className="truncate text-body font-medium text-fg-1">
              {artifact?.label || path}
            </DialogTitle>
            <DialogDescription className="truncate font-mono text-[11px] text-fg-3">
              {path}
            </DialogDescription>
          </div>
          {displaySize ? (
            <span className="shrink-0 text-[11px] tabular-nums text-fg-3">
              {displaySize}
            </span>
          ) : null}
          {canToggleMode ? (
            <div className="flex shrink-0 items-center rounded-control border border-border bg-subtle p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setViewMode("preview")}
                className={cn(
                  "rounded-[5px] px-2 py-0.5 transition-colors",
                  viewMode === "preview"
                    ? "bg-surface font-medium text-fg-1 shadow-v7-xs"
                    : "text-fg-3 hover:text-fg-1",
                )}
              >
                预览
              </button>
              <button
                type="button"
                onClick={() => setViewMode("source")}
                className={cn(
                  "rounded-[5px] px-2 py-0.5 transition-colors",
                  viewMode === "source"
                    ? "bg-surface font-medium text-fg-1 shadow-v7-xs"
                    : "text-fg-3 hover:text-fg-1",
                )}
              >
                源码
              </button>
            </div>
          ) : null}
          {artifact && !artifact.url ? (
            <>
              <Button
                variant="ghost"
                size="compact"
                onClick={() => void handleCopy()}
                title="复制路径"
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5 text-success-text" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </Button>
              {root ? (
                <Button
                  variant="ghost"
                  size="compact"
                  onClick={handleReveal}
                  title="在文件夹中显示"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  在文件夹中显示
                </Button>
              ) : null}
            </>
          ) : artifact?.url && /^https?:\/\//i.test(artifact.url) ? (
            <Button
              variant="outline"
              size="compact"
              onClick={() =>
                window.open(artifact.url!, "_blank", "noopener,noreferrer")
              }
            >
              <ExternalLink className="h-3.5 w-3.5" />
              打开链接
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="compact"
            onClick={() => onOpenChange(false)}
            aria-label="关闭预览"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        {data?.truncated ? (
          <div className="shrink-0 border-b border-border bg-subtle px-4 py-1.5 text-[11.5px] text-warning-text">
            文件较大，已截断显示前 256 KB
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-auto bg-surface p-4">
          {loading ? (
            <div className="flex h-full min-h-[200px] items-center justify-center gap-2 text-caption text-fg-3">
              <Loader2 className="h-4 w-4 animate-spin" />
              正在加载预览…
            </div>
          ) : error ? (
            <div className="flex h-full min-h-[200px] flex-col items-center justify-center gap-3 text-center">
              <p className="m-0 max-w-md text-caption text-danger-text">
                {error}
              </p>
              <Button
                variant="outline"
                size="compact"
                onClick={() => void load()}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                重试
              </Button>
            </div>
          ) : !root ? (
            <div className="flex h-full min-h-[200px] items-center justify-center text-caption text-fg-3">
              未关联本地工作区，无法读取该产物
            </div>
          ) : data?.isBinary && !wantBinary ? (
            <div className="flex h-full min-h-[200px] flex-col items-center justify-center gap-3 text-center text-caption text-fg-3">
              <p className="m-0">该文件为二进制格式，暂不支持文本预览</p>
              <Button variant="outline" size="compact" onClick={handleReveal}>
                <FolderOpen className="h-3.5 w-3.5" />
                在文件夹中显示
              </Button>
            </div>
          ) : data ? (
            <FilePreviewPane
              path={data.path}
              category={category}
              textContent={data.isBinary ? undefined : data.content}
              binaryBase64={data.base64}
              mimeType={data.mimeType}
              viewMode={viewMode}
            />
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
