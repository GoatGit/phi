import { Unzip, UnzipInflate } from "fflate";

export type OfficeFormat = "docx" | "xlsx" | "pptx";
export type OfficeBlock =
  | { kind: "paragraph"; text: string; heading?: boolean }
  | { kind: "table"; rows: string[][] };

export interface OfficeSection {
  title: string;
  blocks: OfficeBlock[];
}

export interface OfficePreview {
  sections: OfficeSection[];
  text: string;
  truncated: boolean;
}

const MAX_XML_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 2048;
const MAX_BLOCKS = 600;
const MAX_TABLE_ROWS = 200;
const MAX_TABLE_COLS = 50;
const MAX_SHEETS = 20;
const MAX_SLIDES = 64;

/** 借鉴 semibot-v3 的流式有界解压：不信任 ZIP 头部声明的文件大小，严格防止 ZIP 炸弹。 */
function extractXml(
  bytes: Uint8Array,
  format: OfficeFormat,
): Map<string, string> {
  if (bytes.length > MAX_TOTAL_BYTES || bytes[0] !== 80 || bytes[1] !== 75) {
    throw new Error("无效的 Office 压缩包格式");
  }
  const files = new Map<string, string>();
  const names = new Set<string>();
  let total = 0;
  let pending = 0;
  let entries = 0;

  const archive = new Unzip((file) => {
    if (++entries > MAX_ENTRIES || names.has(file.name)) {
      throw new Error("Office 文件结构异常或条目过多");
    }
    names.add(file.name);
    const needed =
      format === "docx"
        ? file.name === "word/document.xml"
        : format === "xlsx"
          ? /^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/.test(
              file.name,
            )
          : /^ppt\/slides\/slide\d+\.xml$/.test(file.name);
    if (!needed) return;
    if ((file.originalSize ?? 0) > MAX_XML_BYTES) {
      throw new Error("Office 内容超过预览大小上限");
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    pending++;
    file.ondata = (error, data, final) => {
      if (error) throw error;
      size += data.byteLength;
      total += data.byteLength;
      if (size > MAX_XML_BYTES || total > MAX_TOTAL_BYTES) {
        throw new Error("Office 内容解压后超过预览上限");
      }
      chunks.push(data);
      if (final) {
        const joined = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          joined.set(chunk, offset);
          offset += chunk.byteLength;
        }
        files.set(file.name, new TextDecoder().decode(joined));
        pending--;
      }
    };
    file.start();
  });

  archive.register(UnzipInflate);
  for (let offset = 0; offset < bytes.length; offset += 1024) {
    archive.push(
      bytes.subarray(offset, offset + 1024),
      offset + 1024 >= bytes.length,
    );
  }
  if (pending || !files.size) {
    throw new Error("Office 文件不完整或缺少正文 XML");
  }
  return files;
}

function parseXml(value: string | undefined): Document {
  if (!value || /<!DOCTYPE|<!ENTITY/i.test(value)) {
    throw new Error("无效或不安全的 Office XML");
  }
  const doc = new DOMParser().parseFromString(value, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) {
    throw new Error("Office XML 解析失败");
  }
  return doc;
}

function elements(parent: Document | Element, name: string): Element[] {
  return [...parent.getElementsByTagNameNS("*", name)];
}

function textContentOf(parent: Element): string {
  return elements(parent, "t")
    .map((node) => node.textContent ?? "")
    .join("");
}

function isDocxHeading(p: Element): boolean {
  const pStyle = elements(p, "pStyle")[0];
  const val =
    pStyle?.getAttribute("w:val") ?? pStyle?.getAttribute("val") ?? "";
  return /^(heading\s*\d+|title|subtitle|标题)/i.test(val);
}

function columnIndex(reference: string): number {
  let value = 0;
  for (const letter of reference.match(/^[A-Z]+/)?.[0] ?? "") {
    value = value * 26 + letter.charCodeAt(0) - 64;
    if (value > MAX_TABLE_COLS) return MAX_TABLE_COLS;
  }
  return value - 1;
}

export function parseOfficePreview(
  bytes: Uint8Array,
  format: OfficeFormat,
): OfficePreview {
  const files = extractXml(bytes, format);
  const result: OfficePreview = { sections: [], text: "", truncated: false };

  if (format === "docx") {
    const body = elements(parseXml(files.get("word/document.xml")), "body")[0];
    if (!body) throw new Error("缺少 Word 文档正文");
    const blocks: OfficeBlock[] = [];
    for (const node of body.children) {
      if (blocks.length >= MAX_BLOCKS) {
        result.truncated = true;
        break;
      }
      if (node.localName === "p") {
        const t = textContentOf(node);
        if (t.trim()) {
          blocks.push({
            kind: "paragraph",
            text: t,
            heading: isDocxHeading(node),
          });
        }
      } else if (node.localName === "tbl") {
        const rows = elements(node, "tr");
        if (rows.length > MAX_TABLE_ROWS) result.truncated = true;
        blocks.push({
          kind: "table",
          rows: rows.slice(0, MAX_TABLE_ROWS).map((row) => {
            const cells = elements(row, "tc");
            if (cells.length > MAX_TABLE_COLS) result.truncated = true;
            return cells
              .slice(0, MAX_TABLE_COLS)
              .map((cell) => elements(cell, "p").map(textContentOf).join("\n"));
          }),
        });
      }
    }
    result.sections.push({ title: "", blocks });
  } else if (format === "pptx") {
    const slides = [...files]
      .filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort(
        ([a], [b]) =>
          Number(a.match(/slide(\d+)/)?.[1]) -
          Number(b.match(/slide(\d+)/)?.[1]),
      );
    if (slides.length > MAX_SLIDES) result.truncated = true;
    for (const [name, value] of slides.slice(0, MAX_SLIDES)) {
      const paragraphs = elements(parseXml(value), "p");
      if (paragraphs.length > MAX_BLOCKS) result.truncated = true;
      const blocks: OfficeBlock[] = paragraphs
        .slice(0, MAX_BLOCKS)
        .map((node) => textContentOf(node))
        .filter((t) => t.trim().length > 0)
        .map((t, idx) => ({ kind: "paragraph", text: t, heading: idx === 0 }));
      result.sections.push({
        title: `第 ${name.match(/slide(\d+)/)?.[1] ?? "?"} 页`,
        blocks,
      });
    }
  } else {
    const strings = files.has("xl/sharedStrings.xml")
      ? elements(parseXml(files.get("xl/sharedStrings.xml")), "si").map(
          textContentOf,
        )
      : [];
    const relations = new Map(
      elements(
        parseXml(files.get("xl/_rels/workbook.xml.rels")),
        "Relationship",
      )
        .filter((node) => node.getAttribute("TargetMode") !== "External")
        .map((node) => [
          node.getAttribute("Id"),
          node.getAttribute("Target") ?? "",
        ]),
    );
    const sheets = elements(parseXml(files.get("xl/workbook.xml")), "sheet");
    if (sheets.length > MAX_SHEETS) result.truncated = true;
    for (const sheet of sheets.slice(0, MAX_SHEETS)) {
      const relId =
        sheet.getAttribute("r:id") ??
        sheet.getAttributeNS(
          "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
          "id",
        );
      const target = relations.get(relId);
      const path = target?.startsWith("/xl/")
        ? target.slice(1)
        : `xl/${target}`;
      if (!/^xl\/worksheets\/sheet\d+\.xml$/.test(path) || !files.has(path)) {
        continue;
      }
      const rows = elements(parseXml(files.get(path)), "row");
      if (rows.length > MAX_TABLE_ROWS) result.truncated = true;
      const rendered = rows.slice(0, MAX_TABLE_ROWS).map((row) => {
        const cells: string[] = [];
        for (const cell of elements(row, "c")) {
          const idx = columnIndex(cell.getAttribute("r") ?? "");
          if (idx < 0 || idx >= MAX_TABLE_COLS) {
            result.truncated = true;
            continue;
          }
          const value = elements(cell, "v")[0]?.textContent ?? "";
          const type = cell.getAttribute("t");
          cells[idx] =
            type === "s"
              ? (strings[Number(value)] ?? "")
              : type === "inlineStr"
                ? textContentOf(cell)
                : type === "b"
                  ? value === "1"
                    ? "TRUE"
                    : "FALSE"
                  : value;
        }
        return Array.from({ length: cells.length }, (_, i) => cells[i] ?? "");
      });
      result.sections.push({
        title: sheet.getAttribute("name") ?? "工作表",
        blocks: [{ kind: "table", rows: rendered }],
      });
    }
  }

  if (!result.sections.length) {
    throw new Error("未解析出可预览的 Office 内容");
  }
  result.text = result.sections
    .map((section) =>
      [
        section.title,
        ...section.blocks.map((block) =>
          block.kind === "paragraph"
            ? block.text
            : block.rows.map((r) => r.join("\t")).join("\n"),
        ),
      ]
        .filter(Boolean)
        .join("\n\n"),
    )
    .join("\n\n");
  return result;
}

/** 安全解析 CSV / TSV 为二维表格（支持双引号转义与行内逗号/换行）。 */
export function parseDelimitedTable(
  content: string,
  delimiter: "," | "\t" = ",",
): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let truncated = false;

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      if (row.length < MAX_TABLE_COLS) row.push(cell);
      else truncated = true;
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && content[i + 1] === "\n") i++;
      if (row.length < MAX_TABLE_COLS) row.push(cell);
      else truncated = true;
      cell = "";
      if (row.some((c) => c.length > 0)) {
        rows.push(row);
        if (rows.length >= MAX_TABLE_ROWS) {
          truncated = true;
          row = [];
          break;
        }
      }
      row = [];
    } else {
      cell += ch;
    }
  }
  if ((cell.length > 0 || row.length > 0) && rows.length < MAX_TABLE_ROWS) {
    if (row.length < MAX_TABLE_COLS) row.push(cell);
    rows.push(row);
  }
  return { rows, truncated };
}

export function base64ToBytes(base64: string): Uint8Array {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export type PreviewCategory =
  | "markdown"
  | "html"
  | "csv"
  | "tsv"
  | "json"
  | "office-docx"
  | "office-xlsx"
  | "office-pptx"
  | "pdf"
  | "image"
  | "audio"
  | "video"
  | "text";

export function detectPreviewCategory(path: string): PreviewCategory {
  const lower = path.toLowerCase();
  if (/\.(md|markdown|mdx)$/.test(lower)) return "markdown";
  if (/\.(html|htm)$/.test(lower)) return "html";
  if (lower.endsWith(".csv")) return "csv";
  if (lower.endsWith(".tsv")) return "tsv";
  if (/\.(json|jsonc)$/.test(lower)) return "json";
  if (lower.endsWith(".docx")) return "office-docx";
  if (lower.endsWith(".xlsx")) return "office-xlsx";
  if (lower.endsWith(".pptx")) return "office-pptx";
  if (lower.endsWith(".pdf")) return "pdf";
  if (/\.(png|jpg|jpeg|webp|gif|svg|bmp|ico)$/.test(lower)) return "image";
  if (/\.(mp3|wav|m4a|aac|ogg|flac)$/.test(lower)) return "audio";
  if (/\.(mp4|webm|mov)$/.test(lower)) return "video";
  return "text";
}

export function isBinaryPreviewCategory(cat: PreviewCategory): boolean {
  return (
    cat === "office-docx" ||
    cat === "office-xlsx" ||
    cat === "office-pptx" ||
    cat === "pdf" ||
    cat === "image" ||
    cat === "audio" ||
    cat === "video"
  );
}
