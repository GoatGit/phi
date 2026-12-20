import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Check, ChevronLeft, Copy, FileText, Folder, RefreshCw, Save } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface FsEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
}

export function RepoFilesBrowser({ root }: { root: string }) {
  const [cwdRel, setCwdRel] = useState("");
  const [entries, setEntries] = useState<FsEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [preview, setPreview] = useState<{
    path: string;
    content: string;
    truncated: boolean;
    isBinary?: boolean;
  } | null>(null);
  const [editDraft, setEditDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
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
    setCwdRel("");
    void loadDir("");
  }, [loadDir]);

  const handleOpen = async (entry: FsEntry) => {
    if (entry.isDir) {
      readReqRef.current += 1;
      setPreview(null);
      setEditDraft(null);
      void loadDir(entry.path);
      return;
    }
    const seq = ++readReqRef.current;
    try {
      const res = await invoke<{
        path: string;
        content: string;
        truncated: boolean;
        isBinary?: boolean;
      }>("workspace_fs_read", { root, path: entry.path });
      if (seq !== readReqRef.current) return;
      setPreview(res);
      setEditDraft(null);
    } catch (e) {
      if (seq !== readReqRef.current) return;
      toast.error(e instanceof Error ? e.message : String(e));
    }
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

  const handleGoUp = () => {
    if (!cwdRel) return;
    readReqRef.current += 1;
    const parts = cwdRel.split("/").filter(Boolean);
    parts.pop();
    setPreview(null);
    void loadDir(parts.join("/"));
  };

  const handleCopy = async () => {
    if (!preview) return;
    try {
      await navigator.clipboard.writeText(preview.content);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("复制失败");
    }
  };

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
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={loading}
          onClick={() => void loadDir(cwdRel)}
          className="h-7 px-2 text-[12px]"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
      </div>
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
            <div className="space-y-0.5">
              {entries.map((entry) => (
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
                  {entry.isDir ? (
                    <Folder className="h-3.5 w-3.5 shrink-0 text-action" />
                  ) : (
                    <FileText className="h-3.5 w-3.5 shrink-0 text-fg-3" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="flex min-h-0 flex-col overflow-hidden rounded-panel border border-border bg-surface md:col-span-2">
          {preview ? (
            <>
              <div className="flex shrink-0 items-center justify-between border-b border-border bg-subtle px-3 py-1.5 text-[11px] text-fg-3">
                <span className="truncate font-mono text-fg-2">
                  {preview.path}
                </span>
                <div className="flex items-center gap-2">
                  {preview.truncated && <span>已截断（256KB）</span>}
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
                </div>
              </div>
              {editDraft !== null ? (
                <textarea
                  value={editDraft}
                  onChange={(e) => setEditDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                      e.preventDefault();
                      void handleSave();
                    }
                  }}
                  spellCheck={false}
                  className="min-h-0 flex-1 resize-none bg-surface p-3 font-mono text-[11.5px] leading-relaxed text-fg-1 focus:outline-none"
                />
              ) : (
                <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11.5px] leading-relaxed text-fg-1">
                  {preview.isBinary || preview.content.includes("\0")
                    ? "（二进制文件，暂不支持文本预览）"
                    : preview.content || "（空文件）"}
                </pre>
              )}
            </>
          ) : (
            <div className="py-20 text-center text-[12.5px] text-fg-3">
              选择左侧文件查看内容
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
