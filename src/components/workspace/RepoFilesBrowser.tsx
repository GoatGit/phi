import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Film,
  Folder,
  FolderOpen,
  GitBranch,
  GitPullRequest,
  GoldenFinger,
  Image as ImageIcon,
  Music,
  Presentation,
  RefreshCw,
  Save,
  X,
} from "@/components/icons/phiIconSet";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { copyText } from "@/lib/clipboard";
import {
  dispatchGoldenFinger,
  formatFileAnchorLabel,
} from "@/lib/goldenFinger";
import { cn } from "@/lib/utils";
import { CodeFileEditor, type CodeSelectionRange } from "./CodeFileEditor";
import { FilePreviewPane } from "./FilePreviewPane";
import { WorkspaceGithubPanel } from "./WorkspaceGithubPanel";
import { WorkspaceGitPanel } from "./WorkspaceGitPanel";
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

const MAX_OPEN_TABS = 12;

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

function baseName(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(idx + 1) : path;
}

type PendingAction =
  | { kind: "open"; entry: FsEntry }
  | { kind: "up" }
  | { kind: "switchTab"; path: string }
  | { kind: "closeTab"; path: string };

export function RepoFilesBrowser({
  root,
  onRevealWorkspace,
  bots,
  onWorkspacesChanged,
  onOpenTerminal,
}: {
  root: string;
  onRevealWorkspace?: (root: string) => void;
  bots?: Array<{ id: string; name: string }>;
  onWorkspacesChanged?: () => void;
  onOpenTerminal?: () => void;
}) {
  const { t } = useTranslation();
  const [panelMode, setPanelMode] = useState<"files" | "git" | "github">(
    "files",
  );
  const [gitChangeCount, setGitChangeCount] = useState<number | null>(null);
  const [cwdRel, setCwdRel] = useState("");
  const [entries, setEntries] = useState<FsEntry[]>([]);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(
    () => new Set(),
  );
  const [dirChildren, setDirChildren] = useState<Record<string, FsEntry[]>>({});
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [openTabs, setOpenTabs] = useState<PreviewState[]>([]);
  const [activeTabPath, setActiveTabPath] = useState<string | null>(null);
  const [extractedText, setExtractedText] = useState("");
  const [viewMode, setViewMode] = useState<"preview" | "source">("preview");
  const [editDraft, setEditDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [fileQuery, setFileQuery] = useState("");
  const [contentHits, setContentHits] = useState<WorkspaceSearchHit[]>([]);
  const [contentSearching, setContentSearching] = useState(false);
  const [pendingNav, setPendingNav] = useState<PendingAction | null>(null);
  const [codeSelection, setCodeSelection] = useState<CodeSelectionRange | null>(
    null,
  );
  const [codeContextMenu, setCodeContextMenu] = useState<
    (CodeSelectionRange & { x: number; y: number }) | null
  >(null);

  const preview =
    activeTabPath !== null
      ? (openTabs.find((tab) => tab.path === activeTabPath) ?? null)
      : null;

  useEffect(() => {
    setCodeSelection(null);
    setCodeContextMenu(null);
  }, [activeTabPath, editDraft]);

  useEffect(() => {
    if (!codeContextMenu) return;
    const close = () => setCodeContextMenu(null);
    window.addEventListener("mousedown", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [codeContextMenu]);

  const launchCodeGoldenFinger = useCallback(
    (sel: CodeSelectionRange) => {
      if (!preview) return;
      const fileAnchor = {
        path: preview.path,
        startLine: sel.startLine > 0 ? sel.startLine : undefined,
        endLine: sel.endLine > 0 ? sel.endLine : undefined,
      };
      dispatchGoldenFinger({
        sourceKind: "code",
        sourceLabel: formatFileAnchorLabel(fileAnchor) || preview.path,
        rawContent: sel.text,
        trusted: true,
        workspaceRoot: root,
        fileAnchor,
        originTag: "from-code",
      });
    },
    [preview, root],
  );
  const isDirty =
    preview !== null && editDraft !== null && editDraft !== preview.content;
  const reqRef = useRef(0);
  const rootRef = useRef(root);
  rootRef.current = root;
  const activeTabPathRef = useRef<string | null>(activeTabPath);
  activeTabPathRef.current = activeTabPath;
  const gitCountSeqRef = useRef(0);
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

  const refreshGitCount = useCallback(async () => {
    const seq = ++gitCountSeqRef.current;
    const rootAtStart = root;
    try {
      const res = await invoke<{ isRepo?: boolean; files?: unknown[] }>(
        "workspace_git_diff",
        { root, path: null, staged: false },
      );
      if (seq !== gitCountSeqRef.current || rootRef.current !== rootAtStart) {
        return;
      }
      setGitChangeCount(
        res?.isRepo && Array.isArray(res.files) ? res.files.length : 0,
      );
    } catch {
      // ignore background count errors
    }
  }, [root]);

  useEffect(() => {
    readReqRef.current += 1;
    setPreviewLoading(false);
    setOpenTabs([]);
    setActiveTabPath(null);
    setEditDraft(null);
    setExtractedText("");
    setCwdRel("");
    setExpandedDirs(new Set());
    setDirChildren({});
    setContentHits([]);
    setGitChangeCount(null);
    setSaving(false);
    setLoadingDirs(new Set());
    void loadDir("");
    void refreshGitCount();
  }, [loadDir, refreshGitCount]);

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

  const toggleExpandDir = async (dirPath: string) => {
    if (expandedDirs.has(dirPath)) {
      setExpandedDirs((prev) => {
        const next = new Set(prev);
        next.delete(dirPath);
        return next;
      });
      return;
    }
    setExpandedDirs((prev) => new Set(prev).add(dirPath));
    if (dirChildren[dirPath]) return;
    const rootAtStart = root;
    setLoadingDirs((prev) => new Set(prev).add(dirPath));
    try {
      const list = await invoke<FsEntry[]>("workspace_fs_list", {
        root,
        path: dirPath,
      });
      if (rootRef.current !== rootAtStart) return;
      setDirChildren((prev) => ({
        ...prev,
        [dirPath]: Array.isArray(list) ? list : [],
      }));
    } catch (e) {
      if (rootRef.current !== rootAtStart) return;
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      if (rootRef.current === rootAtStart) {
        setLoadingDirs((prev) => {
          const next = new Set(prev);
          next.delete(dirPath);
          return next;
        });
      }
    }
  };

  const upsertAndFocusTab = (tab: PreviewState) => {
    setOpenTabs((prev) => {
      const idx = prev.findIndex((item) => item.path === tab.path);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = tab;
        return next;
      }
      const next = [...prev, tab];
      return next.length > MAX_OPEN_TABS ? next.slice(-MAX_OPEN_TABS) : next;
    });
    setActiveTabPath(tab.path);
  };

  const executeOpen = async (entry: FsEntry) => {
    if (entry.isDir) {
      await toggleExpandDir(entry.path);
      return;
    }
    const existing = openTabs.find((tab) => tab.path === entry.path);
    if (existing) {
      setEditDraft(null);
      setExtractedText("");
      setViewMode("preview");
      setActiveTabPath(existing.path);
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
        upsertAndFocusTab({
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
        upsertAndFocusTab({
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
    if (entry.isDir) {
      void toggleExpandDir(entry.path);
      return;
    }
    if (isDirty && entry.path !== activeTabPath) {
      setPendingNav({ kind: "open", entry });
      return;
    }
    void executeOpen(entry);
  };

  const executeSwitchTab = (path: string) => {
    setEditDraft(null);
    setExtractedText("");
    setViewMode("preview");
    setActiveTabPath(path);
  };

  const handleSwitchTab = (path: string) => {
    if (path === activeTabPath) return;
    if (isDirty) {
      setPendingNav({ kind: "switchTab", path });
      return;
    }
    executeSwitchTab(path);
  };

  const executeCloseTab = (path: string) => {
    const idx = openTabs.findIndex((item) => item.path === path);
    if (idx < 0) return;
    const fallback =
      openTabs.filter((item) => item.path !== path)[
        Math.min(idx, openTabs.length - 2)
      ]?.path ?? null;
    setOpenTabs((prev) => {
      return prev.filter((item) => item.path !== path);
    });
    if (activeTabPath === path) {
      setActiveTabPath(fallback);
      setEditDraft(null);
      setExtractedText("");
    }
  };

  const handleCloseTab = (path: string) => {
    if (path === activeTabPath && isDirty) {
      setPendingNav({ kind: "closeTab", path });
      return;
    }
    executeCloseTab(path);
  };

  const handleSave = async () => {
    if (!preview || editDraft === null || saving) return;
    const rootAtStart = root;
    const savedPath = preview.path;
    const savedContent = editDraft;
    setSaving(true);
    try {
      await invoke("workspace_fs_write", {
        root,
        path: savedPath,
        content: savedContent,
      });
      if (rootRef.current !== rootAtStart) return;
      setOpenTabs((prev) =>
        prev.map((tab) =>
          tab.path === savedPath ? { ...tab, content: savedContent } : tab,
        ),
      );
      if (activeTabPathRef.current === savedPath) {
        setEditDraft((prev) => (prev === savedContent ? null : prev));
      }
      void refreshGitCount();
      toast.success("已保存");
    } catch (e) {
      if (rootRef.current !== rootAtStart) return;
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      if (rootRef.current === rootAtStart) setSaving(false);
    }
  };

  const executeGoUp = () => {
    if (!cwdRel) return;
    const parts = cwdRel.split("/").filter(Boolean);
    parts.pop();
    setExpandedDirs(new Set());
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

  const renderTree = (items: FsEntry[], depth: number): React.ReactNode => {
    const visible =
      depth === 0 && normalizedQuery
        ? items.filter((entry) =>
            entry.name.normalize("NFC").toLowerCase().includes(normalizedQuery),
          )
        : items;
    return visible.map((entry) => {
      const Icon = entry.isDir ? Folder : fileIconFor(entry.path);
      const isExpanded = entry.isDir && expandedDirs.has(entry.path);
      const isDirLoading = entry.isDir && loadingDirs.has(entry.path);
      const children = entry.isDir ? (dirChildren[entry.path] ?? []) : [];
      return (
        <div key={entry.path}>
          <button
            type="button"
            onClick={() => void handleOpen(entry)}
            onDoubleClick={() => {
              if (entry.isDir) {
                setExpandedDirs(new Set());
                void loadDir(entry.path);
              }
            }}
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            className={cn(
              "flex w-full items-center gap-1.5 rounded-md pe-2 py-1.5 text-start text-[12.5px] transition-colors hover:bg-subtle",
              !entry.isDir &&
                activeTabPath === entry.path &&
                "bg-subtle font-medium text-fg-1",
            )}
          >
            {entry.isDir ? (
              isExpanded ? (
                <ChevronDown className="h-3 w-3 shrink-0 text-fg-3" />
              ) : (
                <ChevronRight className="h-3 w-3 shrink-0 text-fg-3" />
              )
            ) : (
              <span className="h-3 w-3 shrink-0" />
            )}
            <Icon
              className={cn(
                "h-3.5 w-3.5 shrink-0",
                entry.isDir ? "text-action" : "text-fg-3",
              )}
            />
            <span className="min-w-0 flex-1 truncate">{entry.name}</span>
          </button>
          {isExpanded && (
            <div>
              {isDirLoading ? (
                <div
                  style={{ paddingLeft: `${28 + depth * 14}px` }}
                  className="py-1 text-[11px] text-fg-3"
                >
                  展开中…
                </div>
              ) : children.length === 0 ? (
                <div
                  style={{ paddingLeft: `${28 + depth * 14}px` }}
                  className="py-1 text-[11px] text-fg-3"
                >
                  （空）
                </div>
              ) : (
                renderTree(children, depth + 1)
              )}
            </div>
          )}
        </div>
      );
    });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-6 py-4">
      <div className="flex flex-wrap items-center gap-2 text-[12px] text-fg-3">
        <div className="inline-flex rounded-control border border-border bg-subtle p-0.5">
          <button
            type="button"
            onClick={() => setPanelMode("files")}
            className={cn(
              "rounded px-2.5 py-1 text-[11.5px] transition-colors",
              panelMode === "files"
                ? "bg-surface font-medium text-fg-1"
                : "text-fg-3 hover:text-fg-1",
            )}
          >
            文件
          </button>
          <button
            type="button"
            onClick={() => setPanelMode("git")}
            className={cn(
              "inline-flex items-center gap-1 rounded px-2.5 py-1 text-[11.5px] transition-colors",
              panelMode === "git"
                ? "bg-surface font-medium text-fg-1"
                : "text-fg-3 hover:text-fg-1",
            )}
          >
            <GitBranch className="h-3 w-3" />
            Git 变更
            {gitChangeCount !== null && gitChangeCount > 0 && (
              <span className="rounded bg-action-soft px-1 font-mono text-[10px] text-action">
                {gitChangeCount}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setPanelMode("github")}
            className={cn(
              "inline-flex items-center gap-1 rounded px-2.5 py-1 text-[11.5px] transition-colors",
              panelMode === "github"
                ? "bg-surface font-medium text-fg-1"
                : "text-fg-3 hover:text-fg-1",
            )}
          >
            <GitPullRequest className="h-3 w-3" />
            Issues / PR / CI
          </button>
        </div>

        {panelMode === "files" ? (
          <>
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
              className="h-7 w-44 rounded-control border border-border bg-surface px-2 text-[12px] text-fg-1 placeholder:text-fg-3 focus:border-border-strong focus:outline-none"
            />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={loading}
              onClick={() => {
                setDirChildren({});
                setExpandedDirs(new Set());
                void loadDir(cwdRel);
                void refreshGitCount();
              }}
              className="h-7 px-2 text-[12px]"
              aria-label={t("tasks.refresh")}
              title={t("tasks.refresh")}
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
          </>
        ) : (
          <span className="min-w-0 flex-1 truncate font-mono text-fg-2">
            {root}
          </span>
        )}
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

      {panelMode === "git" ? (
        <WorkspaceGitPanel root={root} onCountChange={setGitChangeCount} />
      ) : panelMode === "github" ? (
        <WorkspaceGithubPanel
          key={root}
          root={root}
          bots={bots}
          onTasksChanged={onWorkspacesChanged}
          onOpenTerminal={onOpenTerminal}
        />
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 md:grid-cols-3">
          <div className="overflow-y-auto rounded-panel border border-border bg-surface p-2 md:col-span-1">
            {loading ? (
              <div className="py-8 text-center text-[12px] text-fg-3">
                加载中…
              </div>
            ) : entries.length === 0 ? (
              <div className="py-8 text-center text-[12px] text-fg-3">
                空目录
              </div>
            ) : (
              <div className="space-y-0.5">{renderTree(entries, 0)}</div>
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
            {openTabs.length > 0 && (
              <div className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border bg-subtle px-1.5 pt-1">
                {openTabs.map((tab) => {
                  const active = tab.path === activeTabPath;
                  const dirtyDot = active && isDirty;
                  return (
                    <div
                      key={tab.path}
                      className={cn(
                        "group flex max-w-[180px] shrink-0 items-center gap-1 rounded-t-md border border-b-0 px-2 py-1 text-[11px] transition-colors",
                        active
                          ? "border-border bg-surface font-medium text-fg-1"
                          : "border-transparent text-fg-3 hover:text-fg-1",
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => handleSwitchTab(tab.path)}
                        title={tab.path}
                        className="min-w-0 truncate"
                      >
                        {baseName(tab.path)}
                        {dirtyDot ? " •" : ""}
                      </button>
                      <button
                        type="button"
                        aria-label={`关闭 ${baseName(tab.path)}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleCloseTab(tab.path);
                        }}
                        className="rounded p-0.5 text-fg-3 hover:bg-subtle hover:text-fg-1"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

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
                    {codeSelection && (
                      <button
                        type="button"
                        onClick={() => launchCodeGoldenFinger(codeSelection)}
                        className="inline-flex items-center gap-1 rounded border border-action bg-action-soft px-2 py-0.5 text-[11px] font-medium text-action transition-colors hover:opacity-90"
                        title="把选中的代码片段与精确文件行号一键转为独立工作树任务"
                      >
                        <GoldenFinger className="h-3 w-3" />
                        <span>
                          金手指 · 转任务
                          {codeSelection.startLine > 0
                            ? codeSelection.endLine > codeSelection.startLine
                              ? ` (L${codeSelection.startLine}–L${codeSelection.endLine})`
                              : ` (L${codeSelection.startLine})`
                            : ""}
                        </span>
                      </button>
                    )}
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
                <div
                  className="flex min-h-0 flex-1 flex-col"
                  data-gf-source="code"
                  data-gf-root={root}
                  data-gf-file-path={preview.path}
                  data-gf-start-line={
                    codeSelection?.startLine
                      ? String(codeSelection.startLine)
                      : undefined
                  }
                  data-gf-end-line={
                    codeSelection?.endLine
                      ? String(codeSelection.endLine)
                      : undefined
                  }
                  data-gf-label={
                    codeSelection
                      ? formatFileAnchorLabel({
                          path: preview.path,
                          startLine: codeSelection.startLine,
                          endLine: codeSelection.endLine,
                        })
                      : preview.path
                  }
                >
                  {editDraft !== null ? (
                    <CodeFileEditor
                      path={preview.path}
                      value={editDraft}
                      onChange={setEditDraft}
                      onSave={() => void handleSave()}
                      onSelectionChange={setCodeSelection}
                      onContextMenuSelection={setCodeContextMenu}
                    />
                  ) : !preview.isBinary && preview.content.includes("\0") ? (
                    <div className="p-4 text-[12px] text-fg-3">
                      （二进制文件，暂不支持预览）
                    </div>
                  ) : (
                    <FilePreviewPane
                      path={preview.path}
                      category={preview.category}
                      textContent={
                        preview.isBinary ? undefined : preview.content
                      }
                      binaryBase64={preview.binaryBase64}
                      mimeType={preview.mimeType}
                      viewMode={viewMode}
                      onExtractedText={setExtractedText}
                      onSelectionChange={setCodeSelection}
                      onContextMenuSelection={setCodeContextMenu}
                    />
                  )}
                </div>
              </>
            ) : (
              <div className="py-20 text-center text-[12.5px] text-fg-3">
                选择左侧文件查看内容
              </div>
            )}
          </div>
        </div>
      )}
      {codeContextMenu && preview && (
        <div
          role="menu"
          aria-label="代码选区操作"
          style={{
            position: "fixed",
            left: Math.min(codeContextMenu.x, window.innerWidth - 196),
            top: Math.min(codeContextMenu.y, window.innerHeight - 96),
            zIndex: 60,
          }}
          onMouseDown={(e) => e.stopPropagation()}
          className="phi-glass-popover min-w-[176px] rounded-control border border-border bg-surface p-1 shadow-v7-md"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const header = formatFileAnchorLabel({
                path: preview.path,
                startLine:
                  codeContextMenu.startLine > 0
                    ? codeContextMenu.startLine
                    : undefined,
                endLine:
                  codeContextMenu.endLine > 0
                    ? codeContextMenu.endLine
                    : undefined,
              });
              const snippet = `// ${header || preview.path}\n${codeContextMenu.text}`;
              void copyText(snippet)
                .then(() => toast.success("已复制代码引用"))
                .catch(() => toast.error("复制失败"));
              setCodeContextMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-[12px] text-fg-1 hover:bg-subtle"
          >
            <Copy className="h-3.5 w-3.5 text-fg-3" />
            复制代码引用
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const sel = codeContextMenu;
              setCodeContextMenu(null);
              launchCodeGoldenFinger(sel);
            }}
            className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-[12px] text-fg-1 hover:bg-subtle"
          >
            <GoldenFinger className="h-3.5 w-3.5 text-action" />
            金手指：提炼为任务
          </button>
        </div>
      )}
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
          } else if (target.kind === "switchTab") {
            executeSwitchTab(target.path);
          } else if (target.kind === "closeTab") {
            executeCloseTab(target.path);
          } else {
            void executeOpen(target.entry);
          }
        }}
        onCancel={() => setPendingNav(null)}
      />
    </div>
  );
}
