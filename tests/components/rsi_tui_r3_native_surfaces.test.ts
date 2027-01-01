import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const css = readFileSync(path.join(root, "src/index.css"), "utf8");
const remoteBot = readFileSync(
  path.join(root, "src/components/net/RemoteBotChatView.tsx"),
  "utf8",
);
const remoteGroup = readFileSync(
  path.join(root, "src/components/net/RemoteGroupChatView.tsx"),
  "utf8",
);

const REQUIRED_TUI_CHAT_HOOKS = [
  "data-tui-stream",
  "data-tui-user-row",
  "data-tui-user-msg",
  "data-tui-bot-row",
  "data-tui-bot-body",
  "data-tui-dock",
  "data-tui-dock-inner",
];

describe("RSI TUI R3: native surface parity across CSS and remote chats", () => {
  it("strips plain Tailwind shadows and overrides .font-sans under html.tui", () => {
    const tuiBlock = css.slice(css.indexOf("html.tui {"));
    expect(tuiBlock).toMatch(/html\.tui[\s\S]*\.font-sans/);
    expect(tuiBlock).toMatch(/font-family:\s*var\(--tui-mono\)\s*!important/);
    expect(tuiBlock).toMatch(/\[class\*="shadow-"\]/);
    expect(tuiBlock).toMatch(/box-shadow:\s*none\s*!important/);
  });

  it("styles active tabs with high-contrast amber-on-obsidian under html.tui", () => {
    const tuiBlock = css.slice(css.indexOf("html.tui {"));
    expect(tuiBlock).toMatch(/\[role="tab"\]\[aria-selected="true"\]/);
    expect(tuiBlock).toMatch(/\[role="tab"\]\[data-state="active"\]/);
    expect(tuiBlock).toMatch(/background:\s*#f59e0b\s*!important/);
    expect(tuiBlock).toMatch(/color:\s*#0c0e11\s*!important/);
  });

  it("wires TUI stream, message row, and dock hooks into RemoteBotChatView", () => {
    for (const hook of REQUIRED_TUI_CHAT_HOOKS) {
      expect(remoteBot, `RemoteBotChatView missing ${hook}`).toContain(hook);
    }
  });

  it("wires TUI stream, message row, and dock hooks into RemoteGroupChatView", () => {
    for (const hook of REQUIRED_TUI_CHAT_HOOKS) {
      expect(remoteGroup, `RemoteGroupChatView missing ${hook}`).toContain(hook);
    }
  });
});
