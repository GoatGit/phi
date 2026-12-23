import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Check,
  ChevronLeft,
  Copy,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Film,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  Music,
  Presentation,
  RefreshCw,
  Save,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { cn } from "@/lib/utils";
import { CodeFileEditor } from "./CodeFileEditor";
import { FilePreviewPane } from "./FilePreviewPane";
import { hasLanguageSupport } from "./codeLanguage";
import {
  detectPreviewCategory,
  isBinaryPreviewCategory,
  type PreviewCategory,
} from "./officePreview";

interface FsEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
}

interface WorkspaceSearchHit {
  path: string;
  line: number;
  snippet: string;
}

interface PreviewState {
  path: string;
  category: PreviewCategory;
  content: string;
  truncated: boolean;
  isBinary: boolean;
  binaryBase64?: string;
  mimeType?: string;
}

function fileIconFor(path: string) {
  const cat = detectPreviewCategory(path);
  switch (cat) {
    case "office-xlsx":
    case "csv":
    case "tsv":
      return FileSpreadsheet;
    case "office-pptx":
      return Presentation;
    case "image":
      return ImageIcon;
    case "audio":
      return Music;
    case "video":
      return Film;
    case "json":
    case "html":
      return FileCode2;
    case "markdown":
      return FileText;
    default:
      return hasLanguageSupport(path) ? FileCode2 : FileText;
  }
}

export function RepoFilesBrowser({
  root,
  onRevealWorkspace,
}: {
  root: string;
  onRevealWorkspace?: (root: string) => void;
}) {
  const { t } = useTranslation();
  const [cwdRel, setCwdRel] = useState("");
  const [entries, setEntries] = useState<FsEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [extractedText, setExtractedText] = useState("");
  const [viewMode, setViewMode] = useState<"preview" | "source">("preview");
  const [editDraft, setEditDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [fileQuery, setFileQuery] = useState("");
  const [contentHits, setContentHits] = useState<WorkspaceSearchHit[]>([]);
  const [contentSearching, setContentSearching] = useState(false);
  const [pendingNav, setPendingNav] = useState<
    { kind: "open"; entry: FsEntry } | { kind: "up" } | null
  >(null);
  const isDirty = preview !== null && editDraft !== null && editDraft !== preview.content;
  const reqRef = useRef(0);
  const readReqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const loadDir = useCallback(
    async (rel: string) => {
      const seq = ++reqRef.current;
      setLoading(true);
      try {
        const list = await invoke<FsEntry[]>("workspace_fs_list", {
          root,
          path: rel,
        });
        if (seq !== reqRef.current) return;
        setCwdRel(rel);
        setEntries(Array.isArray(list) ? list : []);
      } catch (e) {
        if (seq !== reqRef.current) return;
        toast.error(e instanceof Error ? e.message : String(e));
      } finally {
        if (seq === reqRef.current) setLoading(false);
      }
    },
    [root],
  );

  useEffect(() => {
    readReqRef.current += 1;
    setPreview(null);
    setEditDraft(null);
    setExtractedText("");
    setCwdRel("");
    setContentHits([]);
    void loadDir("");
  }, [loadDir]);

  // 工作区文件内容全文搜索（I-006）：输入 >= 2 字符时防抖检索
  useEffect(() => {
    const q = fileQuery.trim();
    if (q.length < 2) {
      setContentHits([]);
      setContentSearching(false);
      return;
    }
    let alive = true;
    setContentSearching(true);
    const timer = setTimeout(() => {
      void invoke<WorkspaceSearchHit[]>("workspace_fs_search", {
        root,
        query: q,
        limit: 30,
      })
        .then((hits) => {
          if (alive) setContentHits(Array.isArray(hits) ? hits : []);
        })
        .catch(() => {
          if (alive) setContentHits([]);
        })
        .finally(() => {
          if (alive) setContentSearching(false);
        });
    }, 220);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [root, fileQuery]);

  const executeOpen = async (entry: FsEntry) => {
    if (entry.isDir) {
      readReqRef.current += 1;
      setPreview(null);
      setEditDraft(null);
      setExtractedText("");
      void loadDir(entry.path);
      return;
    }
    const seq = ++readReqRef.current;
    const category = detectPreviewCategory(entry.path);
    setPreviewLoading(true);
    setEditDraft(null);
    setExtractedText("");
    setViewMode("preview");
    try {
      if (isBinaryPreviewCategory(category)) {
        const res = await invoke<{
          path: string;
          mimeType: string;
          base64: string;
          size: number;
        }>("workspace_fs_read_binary", { root, path: entry.path });
        if (seq !== readReqRef.current) return;
        setPreview({
          path: res.path,
          category,
          content: "",
          truncated: false,
          isBinary: true,
          binaryBase64: res.base64,
          mimeType: res.mimeType,
        });
      } else {
        const res = await invoke<{
          path: string;
          content: string;
          truncated: boolean;
          isBinary?: boolean;
        }>("workspace_fs_read", { root, path: entry.path });
        if (seq !== readReqRef.current) return;
        setPreview({
          path: res.path,
          category,
          content: res.content,
          truncated: res.truncated,
          isBinary: Boolean(res.isBinary),
        });
      }
    } catch (e) {
      if (seq !== readReqRef.current) return;
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === readReqRef.current) setPreviewLoading(false);
    }
  };

  const handleOpen = (entry: FsEntry) => {
    if (isDirty) {
      setPendingNav({ kind: "open", entry });
      return;
    }
    void executeOpen(entry);
  };

  const handleSave = async () => {
    if (!preview || editDraft === null || saving) return;
    setSaving(true);
    try {
      await invoke("workspace_fs_write", {
        root,
        path: preview.path,
        content: editDraft,
      });
      setPreview({ ...preview, content: editDraft });
      setEditDraft(null);
      toast.success("已保存");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const executeGoUp = () => {
    if (!cwdRel) return;
    readReqRef.current += 1;
    const parts = cwdRel.split("/").filter(Boolean);
    parts.pop();
    setPreview(null);
    setEditDraft(null);
    setExtractedText("");
    void loadDir(parts.join("/"));
  };

  const handleGoUp = () => {
    if (!cwdRel) return;
    if (isDirty) {
      setPendingNav({ kind: "up" });
      return;
    }
    executeGoUp();
  };

  const copyPayload = preview
    ? preview.isBinary
      ? extractedText
      : preview.content
    : "";

  const handleCopy = async () => {
    if (!copyPayload) return;
    try {
      await navigator.clipboard.writeText(copyPayload);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("复制失败");
    }
  };

  const hasPreviewToggle =
    preview !== null &&
    !preview.isBinary &&
    (preview.category === "markdown" ||
      preview.category === "html" ||
      preview.category === "csv" ||
      preview.category === "tsv");

  // Unicode NFC 归一化匹配（I-068），兼容 macOS NFD 分解式重音/韩文文件名
  const normalizedQuery = fileQuery.trim().normalize("NFC").toLowerCase();
  const filteredEntries = normalizedQuery
    ? entries.filter((entry) =>
        entry.name.normalize("NFC").toLowerCase().includes(normalizedQuery),
      )
    : entries;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-6 py-4">
      <div className="flex items-center gap-2 text-[12px] text-fg-3">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={!cwdRel || loading}
          onClick={handleGoUp}
          className="h-7 px-2 text-[12px]"
        >
          <ChevronLeft className="me-0.5 h-3.5 w-3.5" />
          上级
        </Button>
        <span className="min-w-0 flex-1 truncate font-mono text-fg-2">
          /{cwdRel || "."}
        </span>
        <input
          type="search"
          value={fileQuery}
          onChange={(e) => setFileQuery(e.target.value)}
          placeholder="筛选当前目录文件…"
          aria-label="筛选当前目录文件"
          className="h-7 w-40 rounded-control border border-border bg-surface px-2 text-[12px] text-fg-1 placeholder:text-fg-3 focus:border-border-strong focus:outline-none"
        />
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={loading}
          onClick={() => void loadDir(cwdRel)}
          className="h-7 px-2 text-[12px]"
          aria-label={t("tasks.refresh")}
          title={t("tasks.refresh")}
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
        {onRevealWorkspace && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => onRevealWorkspace(root)}
            className="h-7 px-2 text-[12px]"
            aria-label={`${t("tasks.worktree.reveal")} · ${root}`}
            title={`${t("tasks.worktree.reveal")} · ${root}`}
          >
            <FolderOpen className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 md:grid-cols-3">
        <div className="overflow-y-auto rounded-panel border border-border bg-surface p-2 md:col-span-1">
          {loading ? (
            <div className="py-8 text-center text-[12px] text-fg-3">
              加载中…
            </div>
          ) : entries.length === 0 ? (
            <div className="py-8 text-center text-[12px] text-fg-3">空目录</div>
          ) : (
            <div className="space-y-0.5">
              {filteredEntries.map((entry) => {
                const Icon = entry.isDir ? Folder : fileIconFor(entry.path);
                return (
                  <button
                    key={entry.path}
                    type="button"
                    onClick={() => void handleOpen(entry)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-[12.5px] transition-colors hover:bg-subtle",
                      preview?.path === entry.path &&
                        "bg-subtle font-medium text-fg-1",
                    )}
                  >
                    <Icon
                      className={cn(
                        "h-3.5 w-3.5 shrink-0",
                        entry.isDir ? "text-action" : "text-fg-3",
                      )}
                    />
                    <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                  </button>
                );
              })}
            </div>
          )}
          {fileQuery.trim().length >= 2 && (
            <div className="mt-3 border-t border-border pt-2">
              <div className="px-2 pb-1 text-[10.5px] font-medium text-fg-3">
                {contentSearching
                  ? "正在搜索文件内容…"
                  : `文件内容匹配（${contentHits.length}）`}
              </div>
              {contentHits.length > 0 && (
                <div className="space-y-0.5">
                  {contentHits.map((hit) => (
                    <button
                      key={`${hit.path}:${hit.line}`}
                      type="button"
                      onClick={() =>
                        void handleOpen({
                          name: hit.path.split("/").pop() || hit.path,
                          path: hit.path,
                          isDir: false,
                          size: 0,
                        })
                      }
                      className="flex w-full flex-col gap-0.5 rounded-md px-2 py-1 text-start transition-colors hover:bg-subtle"
                    >
                      <span className="truncate font-mono text-[11px] text-fg-2">
                        {hit.path}:{hit.line}
                      </span>
                      <span className="truncate text-[10.5px] text-fg-3">
                        {hit.snippet}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
        <div className="flex min-h-0 flex-col overflow-hidden rounded-panel border border-border bg-surface md:col-span-2">
          {previewLoading ? (
            <div className="py-20 text-center text-[12.5px] text-fg-3">
              加载预览中…
            </div>
          ) : preview ? (
            <>
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-subtle px-3 py-1.5 text-[11px] text-fg-3">
                <span className="min-w-0 truncate font-mono text-fg-2">
                  {preview.path}
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  {preview.truncated && <span>已截断（256KB）</span>}
                  {hasPreviewToggle && editDraft === null && (
                    <div className="inline-flex rounded border border-border bg-surface p-0.5">
                      <button
                        type="button"
                        onClick={() => setViewMode("preview")}
                        className={cn(
                          "rounded px-1.5 py-0.5 text-[10.5px]",
                          viewMode === "preview"
                            ? "bg-subtle font-medium text-fg-1"
                            : "text-fg-3 hover:text-fg-1",
                        )}
                      >
                        预览
                      </button>
                      <button
                        type="button"
                        onClick={() => setViewMode("source")}
                        className={cn(
                          "rounded px-1.5 py-0.5 text-[10.5px]",
                          viewMode === "source"
                            ? "bg-subtle font-medium text-fg-1"
                            : "text-fg-3 hover:text-fg-1",
                        )}
                      >
                        源码
                      </button>
                    </div>
                  )}
                  {!preview.isBinary &&
                    !preview.truncated &&
                    !preview.content.includes("\0") &&
                    (editDraft !== null ? (
                      <>
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => void handleSave()}
                          className="inline-flex items-center gap-1 rounded bg-action px-2 py-0.5 text-action-fg hover:opacity-90 disabled:opacity-50"
                        >
                          <Save className="h-3 w-3" />
                          {saving ? "保存中…" : "保存"}
                        </button>
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => setEditDraft(null)}
                          className="rounded px-1.5 py-0.5 hover:bg-surface hover:text-fg-1"
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setEditDraft(preview.content)}
                        className="rounded px-1.5 py-0.5 hover:bg-surface hover:text-fg-1"
                      >
                        编辑
                      </button>
                    ))}
                  {copyPayload && (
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
                          复制
                        </>
                      )}
                    </button>
                  )}
                </div>
              </div>
              {editDraft !== null ? (
                <CodeFileEditor
                  path={preview.path}
                  value={editDraft}
                  onChange={setEditDraft}
                  onSave={() => void handleSave()}
                />
              ) : !preview.isBinary && preview.content.includes("\0") ? (
                <div className="p-4 text-[12px] text-fg-3">
                  （二进制文件，暂不支持预览）
                </div>
              ) : (
                <FilePreviewPane
                  path={preview.path}
                  category={preview.category}
                  textContent={preview.isBinary ? undefined : preview.content}
                  binaryBase64={preview.binaryBase64}
                  mimeType={preview.mimeType}
                  viewMode={viewMode}
                  onExtractedText={setExtractedText}
                />
              )}
            </>
          ) : (
            <div className="py-20 text-center text-[12.5px] text-fg-3">
              选择左侧文件查看内容
            </div>
          )}
        </div>
      </div>
      <ConfirmDialog
        isOpen={pendingNav !== null}
        title="放弃未保存的修改？"
        message={
          preview
            ? `文件「${preview.path}」还有未保存的编辑内容。继续切换将丢失这些修改。`
            : "当前文件还有未保存的编辑内容。继续切换将丢失这些修改。"
        }
        confirmText="放弃修改"
        cancelText="继续编辑"
        onConfirm={() => {
          const target = pendingNav;
          setPendingNav(null);
          if (!target) return;
          if (target.kind === "up") {
            executeGoUp();
          } else {
            void executeOpen(target.entry);
          }
        }}
        onCancel={() => setPendingNav(null)}
      />
    </div>
  );
}
