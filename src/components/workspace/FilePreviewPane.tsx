import { useEffect, useMemo, useRef, useState } from "react";
import { BotMarkdown } from "@/components/bots/BotMarkdown";
import { cn } from "@/lib/utils";
import { CodeFileEditor, type CodeSelectionRange } from "./CodeFileEditor";
import {
  base64ToBytes,
  detectPreviewCategory,
  parseDelimitedTable,
  parseOfficePreview,
  type OfficeBlock,
  type OfficeFormat,
  type PreviewCategory,
} from "./officePreview";
import { hasLanguageSupport } from "./codeLanguage";

function DataTable({ rows }: { rows: string[][] }) {
  if (rows.length === 0) {
    return <p className="text-caption text-fg-3">空表格</p>;
  }
  const [header, ...body] = rows;
  const colCount = Math.max(...rows.map((r) => r.length));
  return (
    <div className="overflow-auto rounded-control border border-border">
      <table className="w-full border-collapse text-left text-[12px]">
        <thead className="sticky top-0 bg-subtle text-fg-2">
          <tr>
            {Array.from({ length: colCount }, (_, i) => (
              <th
                key={i}
                className="whitespace-nowrap border-b border-r border-border px-2.5 py-1.5 font-medium last:border-r-0"
              >
                {header[i] ?? ""}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border/70">
          {body.map((row, rIdx) => (
            <tr key={rIdx} className="hover:bg-subtle">
              {Array.from({ length: colCount }, (_, cIdx) => (
                <td
                  key={cIdx}
                  className="max-w-[320px] whitespace-pre-wrap break-words border-r border-border/60 px-2.5 py-1.5 text-fg-1 last:border-r-0"
                >
                  {row[cIdx] ?? ""}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function OfficeBlocks({ blocks }: { blocks: OfficeBlock[] }) {
  return (
    <div className="space-y-3">
      {blocks.map((block, idx) =>
        block.kind === "table" ? (
          <DataTable key={idx} rows={block.rows} />
        ) : block.heading ? (
          <h3
            key={idx}
            className="m-0 pt-2 text-[14px] font-semibold text-fg-1"
          >
            {block.text}
          </h3>
        ) : (
          <p
            key={idx}
            className="m-0 whitespace-pre-wrap text-[13px] leading-relaxed text-fg-1"
          >
            {block.text}
          </p>
        ),
      )}
    </div>
  );
}

export function FilePreviewPane({
  path,
  category,
  textContent,
  binaryBase64,
  mimeType,
  viewMode,
  onExtractedText,
  onSelectionChange,
  onContextMenuSelection,
}: {
  path: string;
  category: PreviewCategory;
  textContent?: string;
  binaryBase64?: string;
  mimeType?: string;
  viewMode: "preview" | "source";
  onExtractedText?: (text: string) => void;
  onSelectionChange?: (selection: CodeSelectionRange | null) => void;
  onContextMenuSelection?: (
    selection: CodeSelectionRange & { x: number; y: number },
  ) => void;
}) {
  const [sheetIndex, setSheetIndex] = useState(0);

  useEffect(() => {
    setSheetIndex(0);
  }, [path]);

  // PDF 使用原生 Blob URL 交由 WKWebView 内置 PDFKit 渲染（零额外包体积）
  const blobUrl = useMemo(() => {
    if (!binaryBase64 || category !== "pdf") return null;
    try {
      const bytes = base64ToBytes(binaryBase64);
      const blob = new Blob([bytes.buffer as ArrayBuffer], {
        type: mimeType || "application/pdf",
      });
      return URL.createObjectURL(blob);
    } catch {
      return null;
    }
  }, [binaryBase64, category, mimeType]);

  useEffect(() => {
    return () => {
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [blobUrl]);

  const officeParsed = useMemo(() => {
    if (
      !binaryBase64 ||
      (category !== "office-docx" &&
        category !== "office-xlsx" &&
        category !== "office-pptx")
    ) {
      return null;
    }
    const format: OfficeFormat =
      category === "office-docx"
        ? "docx"
        : category === "office-xlsx"
          ? "xlsx"
          : "pptx";
    try {
      return {
        data: parseOfficePreview(base64ToBytes(binaryBase64), format),
        error: null,
      };
    } catch (e) {
      return {
        data: null,
        error: e instanceof Error ? e.message : String(e),
      };
    }
  }, [binaryBase64, category]);

  const onExtractedTextRef = useRef(onExtractedText);
  onExtractedTextRef.current = onExtractedText;

  useEffect(() => {
    if (officeParsed?.data?.text && onExtractedTextRef.current) {
      onExtractedTextRef.current(officeParsed.data.text);
    }
  }, [officeParsed]);

  const delimited = useMemo(() => {
    if (
      textContent === undefined ||
      (category !== "csv" && category !== "tsv")
    ) {
      return null;
    }
    return parseDelimitedTable(textContent, category === "tsv" ? "\t" : ",");
  }, [textContent, category]);

  const prettyJson = useMemo(() => {
    if (textContent === undefined || category !== "json") return null;
    try {
      return JSON.stringify(JSON.parse(textContent), null, 2);
    } catch {
      return textContent;
    }
  }, [textContent, category]);

  // 源码模式：只读 + 语法高亮
  if (viewMode === "source" && textContent !== undefined) {
    return (
      <CodeFileEditor
        path={path}
        value={category === "json" ? (prettyJson ?? textContent) : textContent}
        readOnly
        onSelectionChange={onSelectionChange}
        onContextMenuSelection={onContextMenuSelection}
      />
    );
  }

  // Markdown 富文本预览
  if (category === "markdown" && textContent !== undefined) {
    return (
      <div
        className="min-h-0 flex-1 overflow-auto px-5 py-4"
        onMouseUp={() => {
          const sel = window.getSelection()?.toString().trim() ?? "";
          onSelectionChange?.(
            sel.length >= 3 ? { text: sel, startLine: 0, endLine: 0 } : null,
          );
        }}
        onContextMenu={(e) => {
          const sel = window.getSelection()?.toString().trim() ?? "";
          if (sel.length >= 3 && onContextMenuSelection) {
            e.preventDefault();
            onContextMenuSelection({
              text: sel,
              startLine: 0,
              endLine: 0,
              x: e.clientX,
              y: e.clientY,
            });
          }
        }}
      >
        <BotMarkdown content={textContent} />
      </div>
    );
  }

  // HTML 沙箱实时预览（叠加 CSP 阻止外链请求，并保留前置 DOCTYPE 避免 quirks mode）
  if (category === "html" && textContent !== undefined) {
    const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">`;
    const doctypeMatch = textContent.match(/^\s*<!DOCTYPE[^>]*>/i);
    const safeHtml = doctypeMatch
      ? `${doctypeMatch[0]}${cspMeta}${textContent.slice(doctypeMatch[0].length)}`
      : `${cspMeta}${textContent}`;
    return (
      <iframe
        title={path}
        sandbox=""
        srcDoc={safeHtml}
        className="min-h-0 w-full flex-1 border-0 bg-white"
      />
    );
  }

  // CSV / TSV 表格预览
  if ((category === "csv" || category === "tsv") && delimited) {
    return (
      <div className="min-h-0 flex-1 space-y-2 overflow-auto p-4">
        <DataTable rows={delimited.rows} />
        {delimited.truncated && (
          <p className="text-[11px] text-fg-3">仅预览前 200 行 × 50 列</p>
        )}
      </div>
    );
  }

  // JSON 格式化 + 高亮预览
  if (category === "json" && prettyJson !== null) {
    return (
      <CodeFileEditor
        path={path}
        value={prettyJson}
        readOnly
        onSelectionChange={onSelectionChange}
        onContextMenuSelection={onContextMenuSelection}
      />
    );
  }

  // Office DOCX / XLSX / PPTX
  if (
    category === "office-docx" ||
    category === "office-xlsx" ||
    category === "office-pptx"
  ) {
    if (!officeParsed) {
      return <p className="p-4 text-caption text-fg-3">解析中…</p>;
    }
    if (officeParsed.error || !officeParsed.data) {
      return (
        <p className="p-4 text-caption text-danger-text">
          解析失败：{officeParsed.error ?? "未知错误"}
        </p>
      );
    }
    const { sections, truncated } = officeParsed.data;

    if (category === "office-xlsx") {
      const current = sections[sheetIndex] ?? sections[0];
      return (
        <div className="flex min-h-0 flex-1 flex-col">
          {sections.length > 1 && (
            <div className="flex shrink-0 gap-1 overflow-x-auto border-b border-border px-3 py-1.5">
              {sections.map((s, idx) => (
                <button
                  key={s.title + idx}
                  type="button"
                  onClick={() => setSheetIndex(idx)}
                  className={cn(
                    "whitespace-nowrap rounded-control px-2.5 py-1 text-[11.5px] transition-colors",
                    idx === sheetIndex
                      ? "bg-action-soft font-medium text-action"
                      : "text-fg-2 hover:bg-subtle hover:text-fg-1",
                  )}
                >
                  {s.title}
                </button>
              ))}
            </div>
          )}
          <div className="min-h-0 flex-1 space-y-2 overflow-auto p-4">
            {current && <OfficeBlocks blocks={current.blocks} />}
            {truncated && (
              <p className="text-[11px] text-fg-3">内容已按安全上限截断</p>
            )}
          </div>
        </div>
      );
    }

    if (category === "office-pptx") {
      return (
        <div className="min-h-0 flex-1 space-y-3 overflow-auto p-4">
          {sections.map((slide, idx) => (
            <section
              key={idx}
              className="space-y-2 rounded-panel border border-border bg-subtle p-4"
            >
              <div className="text-[11px] font-medium text-fg-3">
                {slide.title}
              </div>
              <OfficeBlocks blocks={slide.blocks} />
            </section>
          ))}
          {truncated && (
            <p className="text-[11px] text-fg-3">幻灯片已按安全上限截断</p>
          )}
        </div>
      );
    }

    return (
      <div className="min-h-0 flex-1 space-y-3 overflow-auto px-5 py-4">
        {sections.map((section, idx) => (
          <OfficeBlocks key={idx} blocks={section.blocks} />
        ))}
        {truncated && (
          <p className="text-[11px] text-fg-3">文档已按安全上限截断</p>
        )}
      </div>
    );
  }

  // 图片预览
  if (category === "image" && binaryBase64) {
    const dataUrl = `data:${mimeType || "image/png"};base64,${binaryBase64}`;
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
        <img
          src={dataUrl}
          alt={path}
          className="max-h-full max-w-full rounded-control object-contain"
        />
      </div>
    );
  }

  // 音频播放
  if (category === "audio" && binaryBase64) {
    const dataUrl = `data:${mimeType || "audio/mpeg"};base64,${binaryBase64}`;
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6">
        <p className="font-mono text-[12px] text-fg-2">{path}</p>
        <audio controls src={dataUrl} className="w-full max-w-md" />
      </div>
    );
  }

  // 视频播放
  if (category === "video" && binaryBase64) {
    const dataUrl = `data:${mimeType || "video/mp4"};base64,${binaryBase64}`;
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
        <video
          controls
          src={dataUrl}
          className="max-h-full max-w-full rounded-control"
        />
      </div>
    );
  }

  // PDF 原生预览
  if (category === "pdf" && blobUrl) {
    return (
      <iframe
        title={path}
        src={blobUrl}
        className="min-h-0 w-full flex-1 border-0"
      />
    );
  }

  // 代码 / 文本：只读 CodeMirror，按扩展名懒加载语法高亮；纯文本自动换行
  return (
    <CodeFileEditor
      path={path}
      value={textContent ?? ""}
      readOnly
      wrap={category === "text" && !hasLanguageSupport(path)}
      onSelectionChange={onSelectionChange}
      onContextMenuSelection={onContextMenuSelection}
    />
  );
}

export { detectPreviewCategory };
