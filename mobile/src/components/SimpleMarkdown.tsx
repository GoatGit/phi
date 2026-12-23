import React from "react";

export interface InlineToken {
  kind: "text" | "bold" | "italic" | "code" | "link" | "image" | "mention";
  text: string;
  href?: string;
}

export type MarkdownBlock =
  | { kind: "heading"; level: 1 | 2 | 3; text: string }
  | { kind: "code"; lang?: string; code: string }
  | { kind: "quote"; lines: string[] }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; items: string[] }
  | { kind: "hr" }
  | { kind: "p"; text: string };

const MENTION_LEAD_RE = /[\s([（，。；：、！？"'“‘]/;
const MENTION_STOP_RE = /[\s@,.!:;?，。；：、！？)）\]】"'”’]/;

function isSafeHref(raw: string): boolean {
  const trimmed = raw.trim();
  return /^https?:\/\/[^\s\\]+$/i.test(trimmed) && !trimmed.includes("\\");
}

function pushText(tokens: InlineToken[], text: string) {
  if (!text) return;
  const prev = tokens[tokens.length - 1];
  if (prev && prev.kind === "text") prev.text += text;
  else tokens.push({ kind: "text", text });
}

function buildParenPairs(line: string): Int32Array {
  const pairs = new Int32Array(line.length).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "(") stack.push(i);
    else if (ch === ")" && stack.length > 0) pairs[stack.pop()!] = i;
  }
  return pairs;
}

/** 线性时间 O(n)、无后行断言、无回溯的行内 Markdown 解析器（支持加粗、斜体、行内代码、安全链接与 @提及）。 */
export function parseInlineMarkdown(line: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  const n = line.length;
  // 预计算末尾闭合符位置，确保缺失闭合符的对抗输入严格 O(n)
  const lastTick = line.lastIndexOf("`");
  const lastStar = line.lastIndexOf("*");
  const lastDoubleStar = line.lastIndexOf("**");
  const lastCloseBracket = line.lastIndexOf("]");
  const lastCloseParen = line.lastIndexOf(")");
  let parenPairs: Int32Array | null = null;
  let i = 0;

  while (i < n) {
    const ch = line[i];

    // 行内代码 `...`
    if (ch === "`" && i < lastTick) {
      const end = line.indexOf("`", i + 1);
      if (end > i + 1) {
        tokens.push({ kind: "code", text: line.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // 加粗 **...**
    if (ch === "*" && line[i + 1] === "*" && i + 1 < lastDoubleStar) {
      const end = line.indexOf("**", i + 2);
      if (end > i + 2) {
        tokens.push({ kind: "bold", text: line.slice(i + 2, end) });
        i = end + 2;
        continue;
      }
    }

    // 斜体 *...*（避免吞掉空白开头）
    if (ch === "*" && i + 1 < lastStar && !/\s/.test(line[i + 1])) {
      const end = line.indexOf("*", i + 1);
      if (end > i + 1) {
        tokens.push({ kind: "italic", text: line.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // 图片 ![alt](url)（严格白名单 http/https，自适应手机视口宽度）
    if (
      ch === "!" &&
      line[i + 1] === "[" &&
      i + 2 < lastCloseBracket &&
      lastCloseBracket + 1 < lastCloseParen
    ) {
      const closeBracket = line.indexOf("]", i + 2);
      if (
        closeBracket > i + 1 &&
        line[closeBracket + 1] === "(" &&
        closeBracket + 2 <= lastCloseParen
      ) {
        if (!parenPairs) parenPairs = buildParenPairs(line);
        const closeParen = parenPairs[closeBracket + 1];
        if (closeParen > closeBracket + 1) {
          const alt = line.slice(i + 2, closeBracket);
          const href = line.slice(closeBracket + 2, closeParen).trim();
          if (isSafeHref(href)) {
            tokens.push({ kind: "image", text: alt, href });
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // 链接 [label](url)（支持 URL 内成对括号，且严格 O(n)）
    if (ch === "[" && i + 1 < lastCloseBracket && lastCloseBracket + 1 < lastCloseParen) {
      const closeBracket = line.indexOf("]", i + 1);
      if (closeBracket > i + 1 && line[closeBracket + 1] === "(" && closeBracket + 2 <= lastCloseParen) {
        if (!parenPairs) parenPairs = buildParenPairs(line);
        const closeParen = parenPairs[closeBracket + 1];
        if (closeParen > closeBracket + 1) {
          const label = line.slice(i + 1, closeBracket);
          const href = line.slice(closeBracket + 2, closeParen).trim();
          if (isSafeHref(href)) {
            tokens.push({ kind: "link", text: label, href });
          } else {
            pushText(tokens, label);
          }
          i = closeParen + 1;
          continue;
        }
      }
      // 无匹配链接结构时直接推进单字符，杜绝 O(n^2)
      pushText(tokens, ch);
      i++;
      continue;
    }

    // @提及（检查前导边界，避免邮箱；排除英文与中文尾随标点）
    if (ch === "@" && (i === 0 || MENTION_LEAD_RE.test(line[i - 1]))) {
      let j = i + 1;
      while (j < n && !MENTION_STOP_RE.test(line[j])) j++;
      if (j > i + 1) {
        tokens.push({ kind: "mention", text: line.slice(i, j) });
        i = j;
        continue;
      }
    }

    pushText(tokens, ch);
    i++;
  }
  return tokens;
}

export function parseMarkdownBlocks(text: string): MarkdownBlock[] {
  const lines = text.split(/\r?\n/);
  const blocks: MarkdownBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) { i++; continue; }

    const startTrimmed = line.trimStart();
    if (startTrimmed.startsWith("```")) {
      // 单行代码围栏：```lang code ```
      const single = startTrimmed.match(/^```([A-Za-z0-9_+-]*)\s+(.+?)\s*```$/);
      if (single) {
        blocks.push({ kind: "code", lang: single[1] || undefined, code: single[2] });
        i++;
        continue;
      }
      const openFence = startTrimmed.match(/^```([A-Za-z0-9_+-]*)\s*$/);
      if (openFence) {
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !lines[i].trimStart().startsWith("```")) codeLines.push(lines[i++]);
        i++;
        blocks.push({ kind: "code", lang: openFence[1] || undefined, code: codeLines.join("\n") });
        continue;
      }
    }

    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1].length as 1 | 2 | 3, text: heading[2].trim() });
      i++;
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) { blocks.push({ kind: "hr" }); i++; continue; }
    if (/^\s*>\s?/.test(line)) {
      const qLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) qLines.push(lines[i++].replace(/^\s*>\s?/, ""));
      blocks.push({ kind: "quote", lines: qLines });
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*[-*]\s+/, ""));
      blocks.push({ kind: "ul", items });
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*\d+\.\s+/, ""));
      blocks.push({ kind: "ol", items });
      continue;
    }
    blocks.push({ kind: "p", text: line });
    i++;
  }
  return blocks;
}

export function renderInlineNodes(
  line: string,
  keyPrefix: string,
  transformText?: (text: string) => string,
): React.ReactNode[] {
  return parseInlineMarkdown(line).map((tok, i) => {
    const key = `${keyPrefix}-${i}`;
    if (tok.kind === "bold") return <strong key={key}>{renderInlineNodes(tok.text, `${key}-b`, transformText)}</strong>;
    if (tok.kind === "italic") return <em key={key}>{renderInlineNodes(tok.text, `${key}-i`, transformText)}</em>;
    if (tok.kind === "code") return <code key={key} className="pm-inline-code">{tok.text}</code>;
    if (tok.kind === "mention") {
      return <span key={key} className="pm-mention-chip">{transformText ? transformText(tok.text) : tok.text}</span>;
    }
    if (tok.kind === "image" && tok.href) {
      return (
        <img
          key={key}
          src={tok.href}
          alt={tok.text}
          loading="lazy"
          style={{
            display: "block",
            maxWidth: "100%",
            maxHeight: 360,
            objectFit: "contain",
            borderRadius: 8,
            margin: "6px 0",
          }}
        />
      );
    }
    if (tok.kind === "link" && tok.href) {
      return (
        <a key={key} className="pm-md-link" href={tok.href} target="_blank" rel="noreferrer noopener">
          {tok.text}
        </a>
      );
    }
    return <React.Fragment key={key}>{tok.text}</React.Fragment>;
  });
}

export const SimpleMarkdown = React.memo(function SimpleMarkdown({
  text,
  transformText,
}: {
  text: string;
  transformText?: (text: string) => string;
}) {
  const blocks = React.useMemo(() => parseMarkdownBlocks(text), [text]);
  return (
    <div
      className="pm-md"
      style={{ maxWidth: "100%", width: "100%", boxSizing: "border-box" }}
    >
      {blocks.map((block, i) => {
        if (block.kind === "code") {
          return (
            <pre key={`code-${i}`} className="pm-md-pre">
              {block.lang && <div className="pm-md-lang">{block.lang}</div>}
              <code>{block.code}</code>
            </pre>
          );
        }
        if (block.kind === "heading") {
          const Tag = block.level === 1 ? "h2" : block.level === 2 ? "h3" : "h4";
          return <Tag key={`h-${i}`} className={`pm-md-h pm-md-h${block.level}`}>{renderInlineNodes(block.text, `h-${i}`, transformText)}</Tag>;
        }
        if (block.kind === "hr") return <hr key={`hr-${i}`} className="pm-md-hr" />;
        if (block.kind === "quote") {
          return (
            <blockquote key={`q-${i}`} className="pm-md-quote">
              {block.lines.map((l, idx) => <div key={idx}>{renderInlineNodes(l, `q-${i}-${idx}`, transformText)}</div>)}
            </blockquote>
          );
        }
        if (block.kind === "ul") {
          return <ul key={`ul-${i}`} className="pm-md-list">{block.items.map((item, idx) => <li key={idx}>{renderInlineNodes(item, `ul-${i}-${idx}`, transformText)}</li>)}</ul>;
        }
        if (block.kind === "ol") {
          return <ol key={`ol-${i}`} className="pm-md-list pm-md-ol">{block.items.map((item, idx) => <li key={idx}>{renderInlineNodes(item, `ol-${i}-${idx}`, transformText)}</li>)}</ol>;
        }
        return <p key={`p-${i}`} className="pm-md-p">{renderInlineNodes(block.text, `p-${i}`, transformText)}</p>;
      })}
    </div>
  );
});
