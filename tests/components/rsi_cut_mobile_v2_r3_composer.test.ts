import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseInlineMarkdown } from "../../mobile/src/components/SimpleMarkdown";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("RSI Cut V2-R3: desktop-parity composer, workspace selector & safe Markdown", () => {
  it("parses bold and inline code safely without dangerouslySetInnerHTML", () => {
    const md = read("mobile/src/components/SimpleMarkdown.tsx");
    expect(md).not.toContain("dangerouslySetInnerHTML");
    const tokens = parseInlineMarkdown("请看 **TASK-15** 和 `plan.md`");
    expect(tokens).toEqual([
      { kind: "text", text: "请看 " },
      { kind: "bold", text: "TASK-15" },
      { kind: "text", text: " 和 " },
      { kind: "code", text: "plan.md" },
    ]);
  });

  it("adds workspace selector, + menu (files/skills), @mention picker, group modes & maxHops to ChatTab", () => {
    const chat = read("mobile/src/components/ChatTab.tsx");
    expect(chat).toContain("remoteWorkspaces");
    expect(chat).toContain("workspaceRoot");
    expect(chat).toContain("remoteSkills");
    expect(chat).toContain("remoteFsList");
    expect(chat).toContain("mentionOpen");
    expect(chat).toContain("@点名");
    expect(chat).toContain("同题竞跑");
    expect(chat).toContain("自动接力");
    expect(chat).toContain("maxHops");
    expect(chat).toContain("SimpleMarkdown");
    expect(chat).toContain("onConnected");
  });

  it("wires onConnected into ChatTab in App.tsx", () => {
    const app = read("mobile/src/App.tsx");
    expect(app).toMatch(
      /<ChatTab[^>]*key=\{JSON\.stringify\(\[activeNode\.nodeId, wakeAttempt\]\)\}[^>]*node=\{activeNode\}[^>]*onConnected=\{markConnected\}/,
    );
  });
});
