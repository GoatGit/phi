import { useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";

type Block =
  | { kind: "code"; lang: string; code: string }
  | { kind: "heading"; level: 1 | 2 | 3; text: string }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; items: string[] }
  | { kind: "paragraph"; lines: string[] };

function parseBlocks(source: string): Block[] {
  const blocks: Block[] = [];
  // 规范化 CRLF、孤立 CR 与 Unicode 行分隔符，避免正则 `.` 不匹配导致循环不前进
  const lines = source.replace(/\r\n?|\u2028|\u2029/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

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
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].trim().startsWith("```") &&
      !/^#{1,3}\s+/.test(lines[i].trim()) &&
      !/^[-*]\s+/.test(lines[i].trim()) &&
      !/^\d+\.\s+/.test(lines[i].trim())
    ) {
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

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={key++}
          className="rounded bg-subtle px-1 py-px font-mono text-[0.9em] text-fg-1"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key++} className="font-semibold text-fg-1">
          {token.slice(2, -2)}
        </strong>,
      );
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function CodeCard({ lang, code }: { lang: string; code: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="my-2 overflow-hidden rounded-control border border-border bg-subtle/70">
      <div className="flex items-center justify-between border-b border-border/70 px-3 py-1 text-[11px] text-fg-3">
        <span className="font-mono">{lang}</span>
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
      <pre className="overflow-x-auto p-3 font-mono text-[12px] leading-relaxed text-fg-1">
        <code>{code}</code>
      </pre>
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
  const blocks = parseBlocks(content);
  if (blocks.length === 0) {
    return (
      <div className={cn("whitespace-pre-wrap", className)}>{content}</div>
    );
  }

  return (
    <div className={cn("space-y-2 text-body leading-relaxed text-fg-1", className)}>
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
