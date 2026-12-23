import { memo, useMemo, useState } from "react";

import { cn } from "@/lib/utils";
import type { ToolCallBlock } from "@/types";
import { highlightText } from "../utils";

/**
 * 改动渲染：unified diff / apply_patch 文本 →
 * 行号 + `+` success-soft / `-` danger-soft，hunk 之间用 `⋮` 隔开，多文件各有小标题。
 */

export type DiffLine =
  | { type: "file"; path: string }
  | { type: "gap" }
  | { type: "meta"; text: string }
  | {
      type: "add" | "del" | "context";
      text: string;
      oldNo?: number;
      newNo?: number;
    };

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const PATCH_FILE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/;

/** 解析 unified diff（git diff、Codex FileChange）与 Codex apply_patch 文本 */
export const parseDiff = (text: string): DiffLine[] => {
  const lines: DiffLine[] = [];
  let oldNo: number | undefined;
  let newNo: number | undefined;
  let hunks = 0;
  const pushFile = (path: string) => {
    const last = lines[lines.length - 1];
    if (last?.type === "file" && last.path === path) return;
    lines.push({ type: "file", path });
    hunks = 0;
  };

  text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .forEach((raw, index, all) => {
      // `--- a` / `+++ b` 只在成对出现时算文件头，否则是内容以 `--`、`++` 开头的改动行
      const fileHeaderOld =
        raw.startsWith("--- ") && all[index + 1]?.startsWith("+++ ");
      const fileHeaderNew =
        raw.startsWith("+++ ") && all[index - 1]?.startsWith("--- ");
      if (raw.startsWith("diff --git ")) {
        hunks = 0;
        return;
      }
      if (
        (raw.startsWith("index ") && hunks === 0) ||
        fileHeaderOld ||
        raw.startsWith("*** Begin Patch") ||
        raw.startsWith("*** End Patch")
      ) {
        return;
      }
      if (raw.startsWith("\\ No newline")) {
        lines.push({
          type: "meta",
          text: "无文件尾换行符 (No newline at end of file)",
        });
        return;
      }
      if (fileHeaderNew) {
        const path = raw.slice(4).replace(/^b\//, "").trim();
        if (path && path !== "/dev/null") pushFile(path);
        return;
      }
      const patchFile = PATCH_FILE.exec(raw);
      if (patchFile) {
        pushFile(patchFile[1].trim());
        oldNo = undefined;
        newNo = undefined;
        return;
      }
      if (raw.startsWith("*** Move to: ")) {
        pushFile(raw.slice("*** Move to: ".length).trim());
        return;
      }
      if (raw.startsWith("@@")) {
        if (hunks > 0) lines.push({ type: "gap" });
        hunks += 1;
        const match = HUNK_HEADER.exec(raw);
        oldNo = match ? Number(match[1]) : undefined;
        newNo = match ? Number(match[2]) : undefined;
        return;
      }
      if (raw.startsWith("+")) {
        lines.push({ type: "add", text: raw.slice(1), newNo });
        if (newNo !== undefined) newNo += 1;
        return;
      }
      if (raw.startsWith("-")) {
        lines.push({ type: "del", text: raw.slice(1), oldNo });
        if (oldNo !== undefined) oldNo += 1;
        return;
      }
      if (raw === "" && lines.length === 0) return;
      lines.push({
        type: "context",
        text: raw.startsWith(" ") ? raw.slice(1) : raw,
        oldNo,
        newNo,
      });
      if (oldNo !== undefined) oldNo += 1;
      if (newNo !== undefined) newNo += 1;
    });

  // 末尾的空上下文行（文本以换行结尾）不显示
  while (lines.length > 0) {
    const last = lines[lines.length - 1];
    if (last.type === "context" && last.text === "") lines.pop();
    else break;
  }
  return lines;
};

const pickString = (input: Record<string, unknown>, keys: string[]) => {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string") return value;
  }
  return undefined;
};

const splitLines = (text: string) =>
  text === "" ? [] : text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");

/**
 * 没有 unified diff 全文时，从调用参数还原改动：Edit 类的 old/new 字符串、Write 类的 content。
 * 参数预览被截断（JSON 不完整）时返回 null。
 */
export const buildInputDiff = (call: ToolCallBlock): string | null => {
  if (call.kind !== "edit" && call.kind !== "write") return null;
  if (call.inputPreview.length < call.inputTotalLen) return null;
  let input: unknown;
  try {
    input = JSON.parse(call.inputPreview);
  } catch {
    return null;
  }
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  const pairs: { old: string; next: string }[] = [];
  const edits = Array.isArray(record.edits) ? record.edits : [record];
  edits.forEach((edit) => {
    if (!edit || typeof edit !== "object") return;
    const item = edit as Record<string, unknown>;
    const oldText = pickString(item, [
      "old_string",
      "oldString",
      "oldText",
      "old_str",
    ]);
    const newText = pickString(item, [
      "new_string",
      "newString",
      "newText",
      "new_str",
    ]);
    if (oldText !== undefined || newText !== undefined) {
      pairs.push({ old: oldText ?? "", next: newText ?? "" });
    }
  });
  if (pairs.length === 0) {
    const content = pickString(record, ["content", "file_text", "text"]);
    if (content === undefined) return null;
    pairs.push({ old: "", next: content });
  }
  return pairs
    .map(
      ({ old, next }) =>
        `@@\n${[
          ...splitLines(old).map((line) => `-${line}`),
          ...splitLines(next).map((line) => `+${line}`),
        ].join("\n")}`,
    )
    .join("\n");
};

const ROW_TONE = {
  add: "bg-diff-add",
  del: "bg-diff-del",
  context: "",
} as const;

const SIGN = { add: "+", del: "−", context: " " } as const;

/** 点中某一行时给出去的坐标：这是批注唯一需要的东西（R-RV-3）。 */
export interface DiffLineTarget {
  /** 相对仓库根的文件路径，与补丁里的路径一致。 */
  path: string;
  /** 行号：`new` 侧是新文件行号，`old` 侧是旧文件（被删掉的那行）。 */
  line: number;
  side: "new" | "old";
}

export interface SessionDiffProps {
  /** unified diff / apply_patch 文本 */
  text: string;
  searchQuery?: string;
  /** 文件小标题显示用（相对路径） */
  formatPath?: (path: string) => string;
  className?: string;
  /**
   * 点行回调。给了它，行才可点——只读阅读（会话里的 diff）不该被动改成可点。
   */
  onLineClick?: (target: DiffLineTarget) => void;
  /** 已有批注的行：`${path}:${side}:${line}`。命中的行会标出来。 */
  annotatedLines?: Set<string>;
}

const annotationKey = (path: string, side: string, line: number) =>
  `${path}:${side}:${line}`;

const DIFF_VIEW_MODE_KEY = "phi-diff-view-mode";

export type DiffViewMode = "unified" | "split";

export type SplitDiffRow =
  | { type: "file"; path: string }
  | { type: "gap" }
  | { type: "meta"; text: string }
  | {
      type: "pair";
      path: string;
      left?: { type: "del" | "context"; text: string; lineNo?: number };
      right?: { type: "add" | "context"; text: string; lineNo?: number };
    };

/** 将 unified diff 行配对为分栏视图行：连续的 del/add 块按顺序左右对齐。 */
export function pairSplitRows(lines: DiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let currentPath = "";
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.type === "file") {
      currentPath = line.path;
      rows.push({ type: "file", path: line.path });
      i += 1;
      continue;
    }
    if (line.type === "gap") {
      rows.push({ type: "gap" });
      i += 1;
      continue;
    }
    if (line.type === "meta") {
      rows.push({ type: "meta", text: line.text });
      i += 1;
      continue;
    }
    if (line.type === "context") {
      rows.push({
        type: "pair",
        path: currentPath,
        left: { type: "context", text: line.text, lineNo: line.oldNo },
        right: { type: "context", text: line.text, lineNo: line.newNo },
      });
      i += 1;
      continue;
    }
    const dels: Array<{ type: "del"; text: string; oldNo?: number }> = [];
    const adds: Array<{ type: "add"; text: string; newNo?: number }> = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (cur.type !== "del") break;
      dels.push({ type: "del", text: cur.text, oldNo: cur.oldNo });
      i += 1;
    }
    while (i < lines.length) {
      const cur = lines[i];
      if (cur.type !== "add") break;
      adds.push({ type: "add", text: cur.text, newNo: cur.newNo });
      i += 1;
    }
    const max = Math.max(dels.length, adds.length);
    for (let k = 0; k < max; k += 1) {
      const d = dels[k];
      const a = adds[k];
      rows.push({
        type: "pair",
        path: currentPath,
        left: d ? { type: "del", text: d.text, lineNo: d.oldNo } : undefined,
        right: a ? { type: "add", text: a.text, lineNo: a.newNo } : undefined,
      });
    }
  }
  return rows;
}

function readStoredDiffMode(): DiffViewMode {
  try {
    return localStorage.getItem(DIFF_VIEW_MODE_KEY) === "split"
      ? "split"
      : "unified";
  } catch {
    return "unified";
  }
}

/** unified / split diff 渲染：支持行号、批注点击与「统一 / 分栏」切换 */
export const SessionDiff = memo(function SessionDiff({
  text,
  searchQuery,
  formatPath,
  className,
  onLineClick,
  annotatedLines,
}: SessionDiffProps) {
  const [viewMode, setViewMode] = useState<DiffViewMode>(readStoredDiffMode);
  const lines = useMemo(() => parseDiff(text), [text]);
  const splitRows = useMemo(
    () => (viewMode === "split" ? pairSplitRows(lines) : []),
    [lines, viewMode],
  );
  const hasNumbers = lines.some(
    (line) =>
      (line.type === "add" || line.type === "del" || line.type === "context") &&
      (line.oldNo !== undefined || line.newNo !== undefined),
  );

  const switchMode = (next: DiffViewMode) => {
    setViewMode(next);
    try {
      localStorage.setItem(DIFF_VIEW_MODE_KEY, next);
    } catch {
      // ignore
    }
  };

  return (
    <div
      className={cn(
        "flex max-h-[480px] flex-col overflow-hidden rounded-[8px] border border-border bg-surface font-mono text-caption",
        className,
      )}
    >
      <div className="flex shrink-0 items-center justify-end gap-1 border-b border-border bg-subtle px-2 py-1 font-sans">
        {(
          [
            { id: "unified", label: "统一" },
            { id: "split", label: "分栏" },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => switchMode(item.id)}
            className={cn(
              "rounded px-2 py-0.5 text-[11px] transition-colors",
              viewMode === item.id
                ? "bg-surface font-medium text-fg-1 shadow-v7-xs"
                : "text-fg-3 hover:text-fg-1",
            )}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div
        tabIndex={0}
        className="min-h-0 flex-1 overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {viewMode === "split" ? (
          <div className="min-w-[680px] py-1">
            {splitRows.map((row, index) => {
              if (row.type === "file") {
                return (
                  <div
                    key={index}
                    className="sticky left-0 border-b border-border bg-subtle px-3 py-1 text-fg-2 [&:not(:first-child)]:mt-1 [&:not(:first-child)]:border-t"
                  >
                    {formatPath ? formatPath(row.path) : row.path}
                  </div>
                );
              }
              if (row.type === "gap") {
                return (
                  <div
                    key={index}
                    aria-hidden
                    className="select-none px-3 leading-5 text-fg-3"
                  >
                    ⋮
                  </div>
                );
              }
              if (row.type === "meta") {
                return (
                  <div
                    key={index}
                    className="select-none bg-subtle px-3 py-0.5 text-[10.5px] italic text-fg-3"
                  >
                    {row.text}
                  </div>
                );
              }
              const renderCell = (
                cell:
                  | {
                      type: "del" | "add" | "context";
                      text: string;
                      lineNo?: number;
                    }
                  | undefined,
                side: "old" | "new",
              ) => {
                const clickable =
                  Boolean(onLineClick) &&
                  Boolean(cell) &&
                  row.path !== "" &&
                  cell?.lineNo !== undefined;
                const annotated =
                  annotatedLines !== undefined &&
                  cell?.lineNo !== undefined &&
                  annotatedLines.has(
                    annotationKey(row.path, side, cell.lineNo),
                  );
                return (
                  <div
                    role={clickable ? "button" : undefined}
                    tabIndex={clickable ? 0 : undefined}
                    onClick={
                      clickable && cell?.lineNo !== undefined
                        ? () =>
                            onLineClick?.({
                              path: row.path,
                              line: cell.lineNo!,
                              side,
                            })
                        : undefined
                    }
                    onKeyDown={
                      clickable && cell?.lineNo !== undefined
                        ? (event) => {
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              onLineClick?.({
                                path: row.path,
                                line: cell.lineNo!,
                                side,
                              });
                            }
                          }
                        : undefined
                    }
                    className={cn(
                      "flex min-w-0 flex-1 leading-5",
                      cell ? ROW_TONE[cell.type] : "bg-subtle",
                      side === "old" && "border-e border-border/60",
                      clickable && "cursor-pointer hover:bg-subtle",
                      annotated && "ring-1 ring-inset ring-ring",
                    )}
                  >
                    {hasNumbers && (
                      <span className="w-9 shrink-0 select-none pe-1.5 text-right tabular-nums text-fg-3">
                        {cell?.lineNo ?? ""}
                      </span>
                    )}
                    <span
                      aria-hidden
                      className={cn(
                        "w-4 shrink-0 select-none text-center",
                        cell?.type === "add" && "text-success-text",
                        cell?.type === "del" && "text-danger-text",
                      )}
                    >
                      {cell ? SIGN[cell.type] : ""}
                    </span>
                    <span className="min-w-0 flex-1 overflow-x-auto whitespace-pre pe-2 text-fg-1">
                      {cell
                        ? searchQuery
                          ? highlightText(cell.text, searchQuery)
                          : cell.text
                        : ""}
                    </span>
                  </div>
                );
              };
              return (
                <div key={index} className="grid grid-cols-2">
                  {renderCell(row.left, "old")}
                  {renderCell(row.right, "new")}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="min-w-max py-1">
            {lines.map((line, index, all) => {
              if (line.type === "file") {
                return (
                  <div
                    key={index}
                    className="sticky left-0 border-b border-border bg-subtle px-3 py-1 text-fg-2 [&:not(:first-child)]:mt-1 [&:not(:first-child)]:border-t"
                  >
                    {formatPath ? formatPath(line.path) : line.path}
                  </div>
                );
              }
              if (line.type === "gap") {
                return (
                  <div
                    key={index}
                    aria-hidden
                    className="select-none px-3 leading-5 text-fg-3"
                  >
                    ⋮
                  </div>
                );
              }
              if (line.type === "meta") {
                return (
                  <div
                    key={index}
                    className="select-none bg-subtle px-3 py-0.5 text-[10.5px] italic text-fg-3"
                  >
                    {line.text}
                  </div>
                );
              }
              // 行号跟着补丁里的文件小节走：补丁是多个文件拼起来的，
              // 只认「最近一个文件标题」才知道这一行属于哪个文件。
              const path = (() => {
                for (let cursor = index; cursor >= 0; cursor -= 1) {
                  const candidate = all[cursor];
                  if (candidate?.type === "file") return candidate.path;
                }
                return "";
              })();
              const side = line.type === "del" ? "old" : "new";
              const number = side === "old" ? line.oldNo : line.newNo;
              const clickable =
                Boolean(onLineClick) && path !== "" && number !== undefined;
              const annotated =
                annotatedLines !== undefined &&
                number !== undefined &&
                annotatedLines.has(annotationKey(path, side, number));
              return (
                <div
                  key={index}
                  role={clickable ? "button" : undefined}
                  tabIndex={clickable ? 0 : undefined}
                  onClick={
                    clickable
                      ? () => onLineClick?.({ path, line: number!, side })
                      : undefined
                  }
                  onKeyDown={
                    clickable
                      ? (event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            onLineClick?.({ path, line: number!, side });
                          }
                        }
                      : undefined
                  }
                  className={cn(
                    "flex leading-5",
                    ROW_TONE[line.type],
                    clickable && "cursor-pointer hover:bg-subtle",
                    annotated && "ring-1 ring-inset ring-ring",
                  )}
                >
                  {hasNumbers && (
                    <>
                      <span className="w-10 shrink-0 select-none pe-2 text-right tabular-nums text-fg-3">
                        {line.type === "add" ? "" : (line.oldNo ?? "")}
                      </span>
                      <span className="w-10 shrink-0 select-none pe-2 text-right tabular-nums text-fg-3">
                        {line.type === "del" ? "" : (line.newNo ?? "")}
                      </span>
                    </>
                  )}
                  <span
                    aria-hidden
                    className={cn(
                      "w-5 shrink-0 select-none text-center",
                      line.type === "add" && "text-success-text",
                      line.type === "del" && "text-danger-text",
                    )}
                  >
                    {SIGN[line.type]}
                  </span>
                  <span className="sr-only">
                    {line.type === "add" ? "+" : line.type === "del" ? "-" : ""}
                  </span>
                  <span className="whitespace-pre pe-3 text-fg-1">
                    {searchQuery
                      ? highlightText(line.text, searchQuery)
                      : line.text}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
});
