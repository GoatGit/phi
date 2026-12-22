import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as pairing from "../../mobile/src/lib/pairing";
import * as md from "../../mobile/src/components/SimpleMarkdown";

const WT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(WT, rel), "utf8");

describe("RSI Cut V3-R1: rich conversation parsing, @mention resolution & attachment pills", () => {
  it("resolves raw bot IDs like @agent-uwyfe5 to readable @BotName without corrupting emails or longer IDs", () => {
    const resolve = (pairing as Record<string, unknown>).resolveBotMentions as (
      text: string,
      bots: Array<{ id: string; name: string }>,
    ) => string;
    expect(typeof resolve).toBe("function");
    const bots = [
      { id: "agent-uwyfe5", name: "文档调研员" },
      { id: "agent-lead", name: "Lead" },
    ];
    expect(resolve("@agent-uwyfe5 你好", bots)).toBe("@文档调研员 你好");
    expect(resolve("请 @agent-uwyfe5 和 @agent-lead 一起看", bots)).toBe(
      "请 @文档调研员 和 @Lead 一起看",
    );
    expect(resolve("联系 user@agent-uwyfe5.com 或 @agent-uwyfe50", bots)).toBe(
      "联系 user@agent-uwyfe5.com 或 @agent-uwyfe50",
    );
    expect(resolve("你好，@lead！", bots)).toBe("你好，@lead！");
  });

  it("extracts leading [引用文件]/[引用技能] attachment prefixes from user messages", () => {
    const split = (pairing as Record<string, unknown>).splitUserMessageAttachments as (
      text: string,
    ) => { attachments: Array<{ kind: "file" | "skill"; label: string }>; body: string };
    expect(typeof split).toBe("function");
    expect(split("[引用文件: docs/plan.md]\n[引用技能: ui-pro]\n\n帮我评审")).toEqual({
      attachments: [
        { kind: "file", label: "docs/plan.md" },
        { kind: "skill", label: "ui-pro" },
      ],
      body: "帮我评审",
    });
    expect(split("普通消息")).toEqual({ attachments: [], body: "普通消息" });
  });

  it("parses inline @mentions, italics, safe links (blocking javascript:), and markdown blocks", () => {
    const tokens = md.parseInlineMarkdown("你好，@lead！看 *重点* 和 [文档](https://example.com) 及 [坏](javascript:alert(1))");
    expect(tokens.some((t) => t.kind === "mention" && t.text === "@lead")).toBe(true);
    expect(tokens.some((t) => t.kind === "italic" && t.text === "重点")).toBe(true);
    expect(tokens.some((t) => t.kind === "link" && t.text === "文档" && t.href === "https://example.com")).toBe(true);
    expect(tokens.some((t) => t.kind === "link" && t.href?.startsWith("javascript:"))).toBe(false);

    const parseBlocks = (md as Record<string, unknown>).parseMarkdownBlocks as (
      text: string,
    ) => Array<{ kind: string; level?: number; lang?: string }>;
    expect(typeof parseBlocks).toBe("function");
    const blocks = parseBlocks("# 标题\n\n> 引用\n\n1. 第一项\n2. 第二项\n\n```ts\nconst x = 1;\n```\n\n---");
    expect(blocks.map((b) => b.kind)).toEqual(["heading", "quote", "ol", "code", "hr"]);
    expect(blocks[0].level).toBe(1);
    expect(blocks[3].lang).toBe("ts");
  });

  it("fixes unquoteGitPath when a quoted filename itself contains ' -> '", () => {
    expect(pairing.unquoteGitPath('"docs/a -> b.md"')).toBe("docs/a -> b.md");
    expect(pairing.unquoteGitPath('"old -> 1.ts" -> "new -> 2.ts"')).toBe(
      "old -> 1.ts -> new -> 2.ts",
    );
  });

  it("wires mention resolution and mid-sentence @ trigger into ChatTab", () => {
    const chat = read("mobile/src/components/ChatTab.tsx");
    expect(chat).toContain("resolveBotMentions");
    expect(chat).toContain("splitUserMessageAttachments");
    expect(chat).not.toContain("val.endsWith(\"@\")");
  });
});
