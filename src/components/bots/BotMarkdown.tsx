import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Copy } from "@/components/icons/phiIconSet";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";

function RemoteMarkdownImage({ src, alt }: { src: string; alt: string }) {
  const { t } = useTranslation();
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const label =
    alt || t("sessionManager.remoteImage", { defaultValue: "远程图片" });

  if (failedSrc === src) {
    return (
      <a
        href={src}
        target="_blank"
        rel="noopener noreferrer"
        className="text-action underline decoration-action/40 underline-offset-2 hover:decoration-action break-all"
      >
        {label}
      </a>
    );
  }

  if (loadedSrc === src) {
    return (
      <img
        src={src}
        alt={alt}
        title={src}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setFailedSrc(src)}
        className="my-1.5 block max-h-96 max-w-full rounded-control border border-border object-contain"
      />
    );
  }

  const loadLabel = t("sessionManager.reader.image.loadRemote", {
    defaultValue: "加载远程图片",
  });
  return (
    <button
      type="button"
      title={src}
      aria-label={`${loadLabel}: ${label}`}
      onClick={() => setLoadedSrc(src)}
      className="my-1.5 flex max-w-full flex-col items-start gap-0.5 rounded-control border border-dashed border-border-strong bg-subtle px-3 py-2 text-left text-xs text-fg-2 transition-colors hover:text-fg-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="max-w-full break-all font-medium">{label}</span>
      <span className="max-w-full break-all font-mono text-[11px] text-fg-3">
        {src}
      </span>
      <span className="text-fg-3">{loadLabel}</span>
    </button>
  );
}

type Block =
  | { kind: "code"; lang: string; code: string }
  | { kind: "heading"; level: 1 | 2 | 3; text: string }
  | { kind: "quote"; lines: string[] }
  | { kind: "table"; headers: string[]; rows: string[][] }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; items: string[] }
  | { kind: "paragraph"; lines: string[] };

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparator(headerLine: string, sepLine: string): boolean {
  const sepTrimmed = sepLine.trim();
  // 必须显式包含 `|`，避免普通水平分割线 `---` 吞掉含 `|` 的代码说明行
  if (!sepTrimmed.includes("|")) return false;
  const headerCells = splitTableRow(headerLine);
  const sepCells = splitTableRow(sepTrimmed);
  if (sepCells.length === 0 || sepCells.length !== headerCells.length) {
    return false;
  }
  if (
    sepCells.length === 1 &&
    !(sepTrimmed.startsWith("|") && sepTrimmed.endsWith("|"))
  ) {
    return false;
  }
  return sepCells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

function isBlockStarter(lines: string[], idx: number): boolean {
  const trimmed = lines[idx]?.trim() ?? "";
  if (!trimmed) return true;
  if (trimmed.startsWith("```")) return true;
  if (/^#{1,3}\s+/.test(trimmed)) return true;
  if (/^>\s?/.test(trimmed)) return true;
  if (/^[-*]\s+/.test(trimmed)) return true;
  if (/^\d+\.\s+/.test(trimmed)) return true;
  if (
    trimmed.includes("|") &&
    idx + 1 < lines.length &&
    isTableSeparator(lines[idx], lines[idx + 1])
  ) {
    return true;
  }
  return false;
}

function parseBlocks(source: string): Block[] {
  const blocks: Block[] = [];
  // 规范化 CRLF、孤立 CR 与 Unicode 行分隔符，避免正则 `.` 不匹配导致循环不前进
  const lines = source.replace(/\r\n?|\u2028|\u2029/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    const fence = trimmed.match(/^```([A-Za-z0-9_+-]*)/);
    if (fence) {
      const lang = fence[1] || "text";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ kind: "code", lang, code: codeLines.join("\n") });
      continue;
    }

    const heading = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      blocks.push({
        kind: "heading",
        level: heading[1].length as 1 | 2 | 3,
        text: heading[2].trim(),
      });
      i += 1;
      continue;
    }

    // Markdown 表格（表头行 + 分隔行 + 数据行）
    if (
      trimmed.includes("|") &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i], lines[i + 1])
    ) {
      const headers = splitTableRow(lines[i]);
      const rows: string[][] = [];
      i += 2;
      while (
        i < lines.length &&
        lines[i].trim() !== "" &&
        lines[i].includes("|")
      ) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      blocks.push({ kind: "table", headers, rows });
      continue;
    }

    // 引用块
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ kind: "quote", lines: quoteLines });
      continue;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*]\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "ul", items });
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "ol", items });
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length && !isBlockStarter(lines, i)) {
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ kind: "paragraph", lines: paraLines });
    } else {
      // 兜底强制推进，保证任意异常输入都不会陷入死循环
      blocks.push({ kind: "paragraph", lines: [lines[i]] });
      i += 1;
    }
  }

  return blocks;
}

function parseSafeHttpUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.href
      : null;
  } catch {
    return null;
  }
}

/** 单遍 O(N) 栈预计算每行 `(` 到对应闭合 `)` 的索引映射，杜绝未闭合括号导致 O(N²) 退化。 */
function buildParenMatchMap(text: string): Map<number, number> | null {
  if (!text.includes("[") || !text.includes("(")) return null;
  const map = new Map<number, number>();
  const stack: number[] = [];
  for (let idx = 0; idx < text.length; idx += 1) {
    const ch = text[idx];
    if (ch === "\n") {
      stack.length = 0;
    } else if (ch === "(") {
      stack.push(idx);
    } else if (ch === ")" && stack.length > 0) {
      map.set(stack.pop()!, idx);
    }
  }
  return map;
}

/** 严格 O(1) 括号查询的 `[label](url)` 解析器，支持嵌套平衡括号（如 `alert(1)`、维基百科链接）。 */
function parseMarkdownLink(
  text: string,
  start: number,
  closeBracket: number,
  parenMap: Map<number, number>,
): { label: string; href: string; end: number } | null {
  if (text[start] !== "[" || closeBracket <= start + 1) return null;
  const openParen = closeBracket + 1;
  if (text[openParen] !== "(") return null;
  const closeParen = parenMap.get(openParen);
  if (closeParen === undefined) return null;

  const label = text.slice(start + 1, closeBracket);
  if (label.includes("\n")) return null;
  const href = text.slice(openParen + 1, closeParen);
  if (!href.trim()) return null;
  return { label, href, end: closeParen + 1 };
}

/** 行内格式化（纯 React 节点，严格 O(N) 扫描，杜绝 dangerouslySetInnerHTML / 恶意协议链接）。 */
function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const parenMap = buildParenMatchMap(text);
  let key = 0;
  let i = 0;
  let plainStart = 0;
  let noMoreBacktick = false;
  let noMoreBold = false;
  let noMoreCloseBracket = !parenMap || parenMap.size === 0;
  let nextCloseBracket = -1;

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      nodes.push(text.slice(plainStart, end));
    }
  };

  while (i < text.length) {
    const ch = text[i];

    // 行内代码 `code`
    if (ch === "`" && !noMoreBacktick) {
      const close = text.indexOf("`", i + 1);
      if (close === -1) {
        noMoreBacktick = true;
      } else if (close > i + 1) {
        flushPlain(i);
        nodes.push(
          <code
            key={key++}
            className="rounded bg-subtle px-1 py-px font-mono text-[0.9em] text-fg-1"
          >
            {text.slice(i + 1, close)}
          </code>,
        );
        i = close + 1;
        plainStart = i;
        continue;
      }
    }

    // 粗体 **bold**
    if (ch === "*" && text[i + 1] === "*" && !noMoreBold) {
      const close = text.indexOf("**", i + 2);
      if (close === -1) {
        noMoreBold = true;
      } else if (close > i + 2) {
        flushPlain(i);
        nodes.push(
          <strong key={key++} className="font-semibold text-fg-1">
            {text.slice(i + 2, close)}
          </strong>,
        );
        i = close + 2;
        plainStart = i;
        continue;
      }
    }

    // 图片 ![alt](url)（严格白名单 http/https，防恶意协议与超大图片撑爆布局）
    if (ch === "!" && text[i + 1] === "[" && !noMoreCloseBracket && parenMap) {
      if (nextCloseBracket <= i + 1) {
        nextCloseBracket = text.indexOf("]", i + 2);
        if (nextCloseBracket === -1) {
          noMoreCloseBracket = true;
        }
      }
      if (!noMoreCloseBracket) {
        const imgLink = parseMarkdownLink(
          text,
          i + 1,
          nextCloseBracket,
          parenMap,
        );
        if (imgLink) {
          const safeSrc = parseSafeHttpUrl(imgLink.href);
          if (safeSrc) {
            flushPlain(i);
            nodes.push(
              <RemoteMarkdownImage
                key={key++}
                src={safeSrc}
                alt={imgLink.label}
              />,
            );
            i = imgLink.end;
            plainStart = i;
            continue;
          }
        }
      }
    }

    // 链接 [label](url)（单调推进 `nextCloseBracket` + O(1) 括号查表，严格白名单 http/https）
    if (ch === "[" && !noMoreCloseBracket && parenMap) {
      if (nextCloseBracket <= i) {
        nextCloseBracket = text.indexOf("]", i + 1);
        if (nextCloseBracket === -1) {
          noMoreCloseBracket = true;
        }
      }
      if (!noMoreCloseBracket) {
        const link = parseMarkdownLink(text, i, nextCloseBracket, parenMap);
        if (link) {
          flushPlain(i);
          const safeHref = parseSafeHttpUrl(link.href);
          if (safeHref) {
            nodes.push(
              <a
                key={key++}
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer"
                className="text-action underline decoration-action/40 underline-offset-2 hover:decoration-action"
              >
                {link.label}
              </a>,
            );
          } else {
            // 拦截 javascript:/data:/vbscript: 等不安全协议，降级为无交互纯文本节点
            nodes.push(
              <span key={key++} className="text-fg-2">
                {link.label}
              </span>,
            );
          }
          i = link.end;
          plainStart = i;
          continue;
        }
      }
    }

    i += 1;
  }

  flushPlain(text.length);
  return nodes;
}

function CodeCard({ lang, code }: { lang: string; code: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lowerLang = lang.toLowerCase();
  const isDiff = lowerLang === "diff" || lowerLang === "patch";
  const canSandboxPreview =
    lowerLang === "html" || lowerLang === "htm" || lowerLang === "svg";

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code).catch(() => undefined);
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 1500);
  };

  return (
    <div className="my-2 overflow-hidden rounded-control border border-border bg-subtle">
      <div className="flex items-center justify-between border-b border-border/70 px-3 py-1 text-[11px] text-fg-3">
        <span className="font-mono">{lang}</span>
        <div className="flex items-center gap-1.5">
          {canSandboxPreview && (
            <button
              type="button"
              onClick={() => setPreviewing((v) => !v)}
              className={cn(
                "rounded px-1.5 py-0.5 text-[11px] transition-colors",
                previewing
                  ? "bg-action-soft font-medium text-action"
                  : "text-fg-2 hover:bg-subtle hover:text-fg-1",
              )}
            >
              {previewing ? "源码" : "预览"}
            </button>
          )}
          <button
            type="button"
            onClick={handleCopy}
            aria-label={t("bots.actions.copyCode")}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-fg-2 transition-colors hover:bg-subtle hover:text-fg-1"
          >
            {copied ? (
              <Check className="h-3 w-3 text-success-text" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
            <span>
              {copied ? t("bots.actions.copied") : t("bots.actions.copyCode")}
            </span>
          </button>
        </div>
      </div>
      {previewing && canSandboxPreview ? (
        <iframe
          title={`${lang}-sandbox-preview`}
          sandbox=""
          srcDoc={`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">${code}`}
          className="h-72 w-full border-0 bg-white"
        />
      ) : isDiff ? (
        <pre className="overflow-x-auto py-2 font-mono text-[12px] leading-relaxed">
          <code>
            {code.split("\n").map((line, idx) => {
              const cls = line.startsWith("@@")
                ? "block px-3 text-action font-medium bg-subtle"
                : line.startsWith("+") && !line.startsWith("+++")
                  ? "block px-3 bg-success-soft text-success-text"
                  : line.startsWith("-") && !line.startsWith("---")
                    ? "block px-3 bg-danger-soft text-danger-text"
                    : "block px-3 text-fg-2";
              return (
                <span key={idx} className={cls}>
                  {line || " "}
                </span>
              );
            })}
          </code>
        </pre>
      ) : (
        <pre className="overflow-x-auto p-3 font-mono text-[12px] leading-relaxed text-fg-1">
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
}

export function BotMarkdown({
  content,
  className,
}: {
  content: string;
  className?: string;
}) {
  const blocks = useMemo(() => parseBlocks(content), [content]);
  if (blocks.length === 0) {
    return (
      <div className={cn("whitespace-pre-wrap", className)}>{content}</div>
    );
  }

  return (
    <div
      className={cn("space-y-2 text-body leading-relaxed text-fg-1", className)}
    >
      {blocks.map((block, index) => {
        switch (block.kind) {
          case "code":
            return <CodeCard key={index} lang={block.lang} code={block.code} />;
          case "heading":
            return block.level === 1 ? (
              <h3 key={index} className="text-[15px] font-semibold text-fg-1">
                {renderInline(block.text)}
              </h3>
            ) : block.level === 2 ? (
              <h4 key={index} className="text-[14px] font-semibold text-fg-1">
                {renderInline(block.text)}
              </h4>
            ) : (
              <h5 key={index} className="text-[13px] font-semibold text-fg-2">
                {renderInline(block.text)}
              </h5>
            );
          case "quote":
            return (
              <blockquote
                key={index}
                className="whitespace-pre-wrap rounded-e-control border-s-2 border-action bg-subtle px-3 py-1.5 text-caption text-fg-2"
              >
                {renderInline(block.lines.join("\n"))}
              </blockquote>
            );
          case "table":
            return (
              <div
                key={index}
                className="my-2 overflow-x-auto rounded-control border border-border"
              >
                <table className="w-full border-collapse text-left text-caption">
                  <thead className="bg-subtle text-fg-2">
                    <tr>
                      {block.headers.map((header, idx) => (
                        <th
                          key={idx}
                          className="border-b border-border px-3 py-1.5 font-semibold"
                        >
                          {renderInline(header)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr
                        key={rIdx}
                        className="border-b border-border/50 last:border-b-0"
                      >
                        {block.headers.map((_, cIdx) => (
                          <td key={cIdx} className="px-3 py-1.5 text-fg-1">
                            {renderInline(row[cIdx] ?? "")}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case "ul":
            return (
              <ul key={index} className="list-disc space-y-1 ps-5">
                {block.items.map((item, idx) => (
                  <li key={idx}>{renderInline(item)}</li>
                ))}
              </ul>
            );
          case "ol":
            return (
              <ol key={index} className="list-decimal space-y-1 ps-5">
                {block.items.map((item, idx) => (
                  <li key={idx}>{renderInline(item)}</li>
                ))}
              </ol>
            );
          case "paragraph":
            return (
              <p key={index} className="whitespace-pre-wrap">
                {renderInline(block.lines.join("\n"))}
              </p>
            );
        }
      })}
    </div>
  );
}
