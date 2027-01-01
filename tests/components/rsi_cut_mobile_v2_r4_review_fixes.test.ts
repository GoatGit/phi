import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseGitStatusFiles, unquoteGitPath } from "../../mobile/src/lib/pairing";
import { parseInlineMarkdown } from "../../mobile/src/components/SimpleMarkdown";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("RSI Cut V2-R4: Tier 4 review fixes (permissions, attachments, races, git escapes)", () => {
  it("decodes Git octal UTF-8 escapes, escaped quotes, and rename lines accurately", () => {
    expect(unquoteGitPath('"docs/\\344\\270\\255\\346\\226\\207.md"')).toBe(
      "docs/中文.md",
    );
    expect(unquoteGitPath('"A20 LITE&A20-NEON.mp3"')).toBe(
      "A20 LITE&A20-NEON.mp3",
    );
    expect(unquoteGitPath('"old name.ts" -> "new \\"name\\".ts"')).toBe(
      'old name.ts -> new "name".ts',
    );
    expect(
      parseGitStatusFiles('## main\nR  "old name.ts" -> "new name.ts"\n?? "docs/\\344\\270\\255\\346\\226\\207.md"\n'),
    ).toEqual([
      { status: "R", path: "old name.ts -> new name.ts" },
      { status: "??", path: "docs/中文.md" },
    ]);
  });

  it("handles inline markdown cleanly on empty strings and mixed tokens", () => {
    expect(parseInlineMarkdown("")).toEqual([]);
    expect(parseInlineMarkdown("**加粗** and `code`")).toEqual([
      { kind: "bold", text: "加粗" },
      { kind: "text", text: " and " },
      { kind: "code", text: "code" },
    ]);
  });

  it("enforces peer_can_tasks and runs resolve_requested_workspace before idempotency without swallowing errors", () => {
    const transport = read("src-tauri/src/net/transport.rs");
    expect(transport).toContain("if !peer_can_tasks(db, remote_id)");
    expect(transport.replace(/\s+/g, " ")).toContain(
      '"-c", "core.quotePath=false", "status", "--short", "--branch"',
    );
    const botIdx = transport.indexOf("ops::BOT_INVOKE =>");
    const wsIdx = transport.indexOf("ops::WORKSPACE_LIST =>");
    const botBody = transport.slice(botIdx, wsIdx);
    expect(botBody.indexOf("resolve_requested_workspace")).toBeLessThan(
      botBody.indexOf("check_or_reserve_idempotency"),
    );
    expect(botBody).not.toContain(".ok()\n                    .flatten()");
  });

  it("restores attachments on failure, guards panel races, clears thread on target/ws switch, and keeps OTP clean", () => {
    const chat = read("mobile/src/components/ChatTab.tsx");
    const css = read("mobile/src/styles.css");
    const review = read("mobile/src/components/ReviewTab.tsx");

    expect(chat).toContain("sentAttachments");
    expect(chat).toContain("setAttachments(sentAttachments)");
    expect(chat).toContain("panelSeqRef");
    expect(chat).toContain("cachedOverride === null");
    expect(chat).toContain("selectionStart");
    expect(css).toContain("color-scheme: light;");
    expect(css).toContain("color-scheme: dark;");
    expect(css).toContain("-webkit-text-fill-color: transparent;");
    expect(css).toContain(".pm-otp-native::selection");
    expect(review).toContain('files.every((f) => f.status === "??")');
  });
});
