import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseInlineMarkdown,
  parseMarkdownBlocks,
} from "../../mobile/src/components/SimpleMarkdown";
import { splitUserMessageAttachments } from "../../mobile/src/lib/pairing";

const WT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(WT, rel), "utf8");

describe("RSI Cut V3-R4: Tier 4 review fixes (ReDoS, code fence, portal, workspace guard, conflicts)", () => {
  it("parses single-line code fences cleanly without swallowing following paragraphs", () => {
    const blocks = parseMarkdownBlocks("```ts const x = 1; ```\n\n后续正文");
    expect(blocks.length).toBe(2);
    expect(blocks[0]).toMatchObject({ kind: "code", lang: "ts", code: "const x = 1;" });
    expect(blocks[1]).toMatchObject({ kind: "p", text: "后续正文" });
  });

  it("handles pathological brackets linearly with zero lookbehind and fixes URL/mention/link edges", () => {
    const mdSrc = read("mobile/src/components/SimpleMarkdown.tsx");
    expect(mdSrc).not.toContain("(?<=");

    const t0 = Date.now();
    parseInlineMarkdown("[a](x".repeat(16000));
    parseInlineMarkdown("[".repeat(16000));
    expect(Date.now() - t0).toBeLessThan(150);

    const urlTokens = parseInlineMarkdown("见 [Wiki](https://en.wikipedia.org/wiki/Foo_(bar))。");
    expect(urlTokens).toContainEqual({
      kind: "link",
      text: "Wiki",
      href: "https://en.wikipedia.org/wiki/Foo_(bar)",
    });

    const badLink = parseInlineMarkdown("[bad](javascript:alert(1)) ok");
    expect(badLink.some((t) => t.kind === "link")).toBe(false);
    expect(badLink.map((t) => t.text).join("")).not.toContain("alert(1)");
    expect(badLink.map((t) => t.text).join("")).not.toContain(")");

    const backslash = parseInlineMarkdown("[evil](https://\\\\evil.com)");
    expect(backslash.some((t) => t.kind === "link")).toBe(false);

    const mention = parseInlineMarkdown("Ask @lead, or @bob.");
    expect(mention.filter((t) => t.kind === "mention").map((t) => t.text)).toEqual([
      "@lead",
      "@bob",
    ]);
  });

  it("trims and ignores whitespace-only [引用文件:  ] prefixes", () => {
    expect(splitUserMessageAttachments("[引用文件:  ]\n正文")).toEqual({
      attachments: [],
      body: "[引用文件:  ]\n正文",
    });
    expect(splitUserMessageAttachments("[引用文件:  a.md  ]\n\n正文")).toEqual({
      attachments: [{ kind: "file", label: "a.md" }],
      body: "正文",
    });
  });

  it("portals BottomSheet to document.body and guards no-op workspace/status selection", () => {
    const sheet = read("mobile/src/components/BottomSheet.tsx");
    const chat = read("mobile/src/components/ChatTab.tsx");
    const tasks = read("mobile/src/components/TasksTab.tsx");
    const review = read("mobile/src/components/ReviewTab.tsx");
    const devices = read("mobile/src/components/DevicesTab.tsx");

    expect(sheet).toContain("createPortal");
    expect(chat).toMatch(/handleWorkspaceChange[\s\S]{0,160}if\s*\(root\s*===\s*selectedWs\)/);
    expect(chat).toContain("panelError");
    expect(tasks).toContain("if (next === normalizeTaskStatus(statusTask.status)) return;");
    expect(review).toContain('f.status === "UU"');
    expect(devices).toContain('effectiveMode === "code"');
  });
});
