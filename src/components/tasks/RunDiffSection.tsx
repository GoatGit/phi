import { firstDiffSeconds } from "@/lib/firstDiff";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ChevronDown,
  ChevronRight,
  Pencil,
  Trash2,
  X,
} from "@/components/icons/phiIconSet";

import {
  SessionDiff,
  type DiffLineTarget,
} from "@/components/sessions/reader/SessionDiff";
import { Button } from "@/components/ui/button";
import {
  superAgentApi,
  type ReviewNote,
  type RunDiff,
  type WorktreeFileView,
} from "@/lib/api/superAgent";
import { cn } from "@/lib/utils";
import {
  DIFF_NOTE_SUBMIT_HINT,
  isDiffNoteCancelShortcut,
  isDiffNoteSubmitShortcut,
} from "@/lib/diffShortcuts";

/** 只读文件上下文单次分页加载的行数。 */
const FILE_VIEW_PAGE_SIZE = 200;

/**
 * 这次运行改了什么（R-RV-1），以及人在上面留的批注（R-RV-3）。
 *
 * 只读一屏：相对基线提交，改了哪些文件、各增减多少、具体改了什么。基线由后端从
 * 卡片里读——工作区一直在被别人改，拿它当参照，同一次运行的 diff 每次刷新都不一样。
 *
 * 批注是**可选**的：不传 `onAddNote` 就是纯阅读（卡片抽屉里平时就是这个样子）。
 * 审阅队列才把它变成可批注的——那里本来就是「看改动、给反馈」的地方。
 */
export function RunDiffSection(props: Parameters<typeof TaskDiff>[0]) {
  return (
    <TaskDiff key={JSON.stringify([props.root, props.taskId])} {...props} />
  );
}

function TaskDiff({
  root,
  taskId,
  fingerprint,
  notes,
  onAddNote,
  onDeleteNote,
  onEditNote,
}: {
  root: string | null;
  taskId: string;
  /** 卡片指纹：worker 并回结论后它才会变，用它当重新计算的信号。 */
  fingerprint: string;
  /** 已有的批注。不传就是不批注模式。 */
  notes?: ReviewNote[];
  onAddNote?: (target: DiffLineTarget, text: string) => Promise<void> | void;
  onDeleteNote?: (id: string) => Promise<void> | void;
  onEditNote?: (id: string, text: string) => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const [diff, setDiff] = useState<RunDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [seconds, setSeconds] = useState<number>();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<DiffLineTarget | null>(null);
  const [draft, setDraft] = useState("");
  // 正在改的那条批注：改了就得让人看见改的是哪一条，不然容易改错行。
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(
    null,
  );
  // 工作树只读文件上下文预览（G4）。
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileView, setFileView] = useState<WorktreeFileView | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const fileReqSeqRef = useRef(0);

  const clearFilePreview = () => {
    fileReqSeqRef.current += 1;
    setSelectedFile(null);
    setFileView(null);
    setFileError(null);
    setFileLoading(false);
  };

  useEffect(() => {
    clearFilePreview();
  }, [root, taskId, fingerprint]);

  const openFileContext = async (path: string, append = false) => {
    if (!root) return;
    const reqSeq = ++fileReqSeqRef.current;
    const nextStart =
      append && fileView && fileView.path === path
        ? fileView.startLine + fileView.lines.length
        : 1;
    setSelectedFile(path);
    setFileLoading(true);
    setFileError(null);
    try {
      const chunk = await superAgentApi.reviewFile(
        root,
        taskId,
        path,
        nextStart,
        FILE_VIEW_PAGE_SIZE,
      );
      if (fileReqSeqRef.current !== reqSeq) return;
      setFileView((prev) =>
        append && prev && prev.path === path
          ? {
              ...chunk,
              startLine: prev.startLine,
              lines: [...prev.lines, ...chunk.lines],
            }
          : chunk,
      );
    } catch (reason: unknown) {
      if (fileReqSeqRef.current !== reqSeq) return;
      setFileError(String(reason));
    } finally {
      if (fileReqSeqRef.current === reqSeq) {
        setFileLoading(false);
      }
    }
  };

  useEffect(() => {
    if (!root) return;
    let alive = true;
    setDiff(null);
    setError(null);
    superAgentApi
      .runDiff(root, taskId)
      .then((value) => {
        if (alive) setDiff(value);
      })
      .catch((reason: unknown) => {
        if (alive) setError(String(reason));
      });
    return () => {
      alive = false;
    };
  }, [root, taskId, fingerprint]);

  const annotated = useMemo(() => {
    const set = new Set<string>();
    for (const note of notes ?? []) {
      set.add(`${note.file}:${note.side}:${note.line}`);
    }
    return set;
  }, [notes]);

  // 没有仓库根目录就无从读卡片：不摆一个永远转圈的「正在算」。
  if (!root) return null;

  const note = diff?.note ?? null;
  const noteText =
    note === null
      ? null
      : note === "no-worktree"
        ? t("tasks.diff.noWorktree")
        : note === "no-base"
          ? t("tasks.diff.noBase")
          : note === "empty"
            ? t("tasks.diff.empty")
            : t("tasks.diff.failed", { error: note });

  const submit = async () => {
    if (!pending || !onAddNote || draft.trim() === "") return;
    try {
      await onAddNote(pending, draft.trim());
      setDraft("");
      setPending(null);
    } catch {
      // 保存失败时保留输入草稿，由上层提示错误原因。
    }
  };

  return (
    <section aria-label={t("tasks.diff.title")} className="space-y-2">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="m-0 text-body font-medium text-fg-1">
          {t("tasks.diff.title")}
        </h3>
        {diff && note === null ? (
          <span className="text-caption tabular-nums text-fg-3">
            <span className="text-success-text">+{diff.added}</span>{" "}
            <span className="text-danger-text">−{diff.deleted}</span> ·{" "}
            {t("tasks.diff.files", { count: diff.files.length })}
          </span>
        ) : null}
      </div>

      {error ? (
        <p className="m-0 text-caption leading-relaxed text-warning-text">
          {t("tasks.diff.failed", { error })}
        </p>
      ) : diff === null ? (
        <p className="m-0 text-caption text-fg-3">{t("tasks.diff.loading")}</p>
      ) : noteText ? (
        <p className="m-0 text-caption leading-relaxed text-fg-3">{noteText}</p>
      ) : (
        <>
          <ul className="m-0 flex list-none flex-col gap-1 p-0 text-caption">
            {diff.files.map((file) => {
              const isSelected = selectedFile === file.path;
              return (
                <li
                  key={file.path}
                  className="flex min-w-0 items-center justify-between gap-2"
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (isSelected) {
                        clearFilePreview();
                      } else {
                        void openFileContext(file.path, false);
                      }
                    }}
                    className={cn(
                      "min-w-0 truncate bg-transparent p-0 text-left font-mono hover:text-fg-1 hover:underline",
                      isSelected
                        ? "font-medium text-fg-1 underline"
                        : "text-fg-2",
                    )}
                    title={file.path}
                  >
                    {file.path}
                  </button>
                  <span className="shrink-0 tabular-nums text-fg-3">
                    {file.untracked ? (
                      <span className="mr-1.5 text-fg-3">
                        {t("tasks.diff.untracked")}
                      </span>
                    ) : null}
                    <span className="text-success-text">+{file.added}</span>{" "}
                    <span className="text-danger-text">−{file.deleted}</span>
                  </span>
                </li>
              );
            })}
          </ul>

          {selectedFile ? (
            <div className="space-y-1.5 rounded-[8px] border border-border bg-surface p-2">
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate font-mono text-caption text-fg-1">
                  {selectedFile}
                  {fileView && !fileView.binary && fileView.totalLines > 0 ? (
                    <span className="ml-2 font-sans text-fg-3">
                      {t("tasks.diff.fileLines", {
                        start: fileView.startLine,
                        end: fileView.startLine + fileView.lines.length - 1,
                        total: fileView.totalLines,
                      })}
                    </span>
                  ) : null}
                </span>
                <button
                  type="button"
                  aria-label={t("tasks.diff.fileClose")}
                  onClick={() => {
                    clearFilePreview();
                  }}
                  className="rounded p-1 text-fg-3 hover:text-fg-1"
                >
                  <X data-icon className="h-3.5 w-3.5" strokeWidth={1.5} />
                </button>
              </div>
              {fileError ? (
                <p className="m-0 text-caption text-warning-text">
                  {t("tasks.diff.fileFailed", { error: fileError })}
                </p>
              ) : fileLoading && !fileView ? (
                <p className="m-0 text-caption text-fg-3">
                  {t("tasks.diff.fileLoading")}
                </p>
              ) : fileView?.binary ? (
                <p className="m-0 text-caption text-fg-3">
                  {t("tasks.diff.fileBinary")}
                </p>
              ) : fileView ? (
                <>
                  <div className="max-h-[320px] overflow-auto rounded-[6px] border border-border bg-canvas font-mono text-caption">
                    {fileView.lines.map((lineText, idx) => {
                      const lineNo = fileView.startLine + idx;
                      const isAnnotated = annotated.has(
                        `${fileView.path}:new:${lineNo}`,
                      );
                      return (
                        <div
                          key={lineNo}
                          onClick={
                            onAddNote
                              ? () =>
                                  setPending({
                                    path: fileView.path,
                                    line: lineNo,
                                    side: "new",
                                  })
                              : undefined
                          }
                          className={cn(
                            "flex gap-2 px-2 py-0.5 leading-5",
                            onAddNote ? "cursor-pointer hover:bg-subtle" : "",
                            isAnnotated ? "bg-selected" : "",
                          )}
                        >
                          <span className="w-10 shrink-0 select-none text-right tabular-nums text-fg-3">
                            {lineNo}
                          </span>
                          <span className="min-w-0 whitespace-pre text-fg-1">
                            {lineText}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                  {fileView.truncated &&
                  fileView.startLine + fileView.lines.length - 1 <
                    fileView.totalLines ? (
                    <Button
                      variant="ghost"
                      size="compact"
                      disabled={fileLoading}
                      onClick={() => void openFileContext(fileView.path, true)}
                    >
                      {t("tasks.diff.fileLoadMore")}
                    </Button>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}

          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="compact"
              aria-expanded={open}
              onClick={() => {
                if (!open && root && diff.patch.trim())
                  setSeconds(firstDiffSeconds(root, taskId));
                setOpen(!open);
              }}
            >
              {open ? (
                <ChevronDown
                  data-icon
                  className="h-3.5 w-3.5"
                  strokeWidth={1.5}
                />
              ) : (
                <ChevronRight
                  data-icon
                  className="h-3.5 w-3.5"
                  strokeWidth={1.5}
                />
              )}
              {open ? t("tasks.diff.hide") : t("tasks.diff.show")}
            </Button>
            {diff.truncated ? (
              <span className="text-caption text-warning-text">
                {t("tasks.diff.truncated")}
              </span>
            ) : null}
          </div>

          {open ? (
            <>
              {seconds !== undefined && diff.patch.trim() && (
                <p className="m-0 text-caption text-fg-2">
                  {t("featureGuide.firstDiff", { n: seconds })}
                </p>
              )}
              <SessionDiff
                text={diff.patch}
                className={cn("max-h-[420px]")}
                onLineClick={
                  onAddNote ? (target) => setPending(target) : undefined
                }
                annotatedLines={onAddNote ? annotated : undefined}
              />
              {onAddNote ? (
                <p className="m-0 text-caption text-fg-3">
                  {t("tasks.review.clickLineHint")}
                </p>
              ) : null}
            </>
          ) : null}

          {pending ? (
            <div className="space-y-1.5 rounded-[8px] border border-border bg-surface p-2">
              <p className="m-0 font-mono text-caption text-fg-2">
                {pending.path}:{pending.line}
                {pending.side === "old" ? t("tasks.review.oldSide") : ""}
              </p>
              <textarea
                autoFocus
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (isDiffNoteSubmitShortcut(event)) {
                    event.preventDefault();
                    void submit();
                  } else if (isDiffNoteCancelShortcut(event)) {
                    event.preventDefault();
                    setPending(null);
                    setDraft("");
                  }
                }}
                placeholder={t("tasks.review.notePlaceholder")}
                rows={2}
                className="w-full resize-y rounded-[6px] border border-border bg-canvas px-2 py-1 text-caption text-fg-1 outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              <div className="flex items-center gap-2">
                <Button
                  size="compact"
                  onClick={() => void submit()}
                  disabled={draft.trim() === ""}
                >
                  {t("tasks.review.noteSave")}
                </Button>
                <Button
                  variant="ghost"
                  size="compact"
                  onClick={() => {
                    setPending(null);
                    setDraft("");
                  }}
                >
                  {t("tasks.review.cancel")}
                </Button>
                <span className="ms-auto text-[10.5px] text-fg-3">
                  {DIFF_NOTE_SUBMIT_HINT}
                </span>
              </div>
            </div>
          ) : null}

          {notes && notes.length > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
              {notes.map((item) => (
                <li
                  key={item.id}
                  className="flex min-w-0 items-start justify-between gap-2 rounded-[6px] border border-border bg-subtle px-2 py-1.5"
                >
                  <div className="min-w-0">
                    <p className="m-0 truncate font-mono text-caption text-fg-3">
                      {item.file}:{item.line}
                      {item.side === "old" ? t("tasks.review.oldSide") : ""}
                      {item.sent ? ` · ${t("tasks.review.sent")}` : ""}
                    </p>
                    {editing?.id === item.id ? (
                      <div className="space-y-1">
                        <textarea
                          autoFocus
                          rows={2}
                          value={editing.text}
                          onChange={(event) =>
                            setEditing({
                              id: item.id,
                              text: event.target.value,
                            })
                          }
                          className="w-full resize-y rounded-[6px] border border-border bg-canvas px-2 py-1 text-caption text-fg-1 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        />
                        <div className="flex items-center gap-2">
                          <Button
                            size="compact"
                            disabled={editing.text.trim() === ""}
                            onClick={() => {
                              const text = editing.text.trim();
                              void Promise.resolve()
                                .then(() => onEditNote?.(item.id, text))
                                .then(() => setEditing(null))
                                .catch(() => {
                                  // 保存失败时保留编辑框与草稿内容。
                                });
                            }}
                          >
                            {t("tasks.review.noteSave")}
                          </Button>
                          <Button
                            variant="ghost"
                            size="compact"
                            onClick={() => setEditing(null)}
                          >
                            {t("tasks.review.cancel")}
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <p className="m-0 whitespace-pre-wrap break-words text-caption text-fg-1">
                        {item.text}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {onEditNote ? (
                      <button
                        type="button"
                        aria-label={t("tasks.review.noteEdit")}
                        onClick={() =>
                          setEditing({ id: item.id, text: item.text })
                        }
                        className="rounded p-1 text-fg-3 hover:text-fg-1"
                      >
                        <Pencil
                          data-icon
                          className="h-3.5 w-3.5"
                          strokeWidth={1.5}
                        />
                      </button>
                    ) : null}
                    {onDeleteNote ? (
                      <button
                        type="button"
                        aria-label={t("tasks.review.noteDelete")}
                        onClick={() => {
                          void Promise.resolve()
                            .then(() => onDeleteNote(item.id))
                            .catch(() => {
                              // 删除失败由上层提示，避免未处理 Promise 拒绝。
                            });
                        }}
                        className="rounded p-1 text-fg-3 hover:text-danger-text"
                      >
                        <Trash2
                          data-icon
                          className="h-3.5 w-3.5"
                          strokeWidth={1.5}
                        />
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </>
      )}
    </section>
  );
}
