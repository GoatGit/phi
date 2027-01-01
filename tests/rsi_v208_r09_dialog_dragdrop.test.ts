import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("macOS menu/dialog beachball guards, single-flight pickers, and safe drag-drop (r09)", () => {
  it("defers native dialogs after Radix DropdownMenu closes across all 4 menu call sites", () => {
    const taskCmd = read("src/components/bots/taskCommands.ts");
    expect(taskCmd).toContain("export function deferAfterMenuClose(");
    expect(taskCmd).toContain("export function isImagePath(");
    expect(taskCmd).toContain("export function pathsToComposerAttachments(");
    expect(taskCmd).toContain("export function registerComposerFileDropHandler(");

    const plus = read("src/components/bots/ComposerPlusMenu.tsx");
    expect(plus).toContain("deferAfterMenuClose");
    expect(plus).toContain("pickingRef");
    expect(plus).toContain('"heif"');
    expect(plus).toContain("disabled={disabled || Boolean(nodeId)}");

    const card = read("src/components/providers/ProviderCardActions.tsx");
    expect(card).toContain("deferAfterMenuClose");

    const board = read("src/components/tasks/TaskBoardPage.tsx");
    expect(board).toContain("deferAfterMenuClose");
    expect(board).toContain("pickingWorkspaceRef");

    const skills = read("src/components/skills/UnifiedSkillsPanel.tsx");
    expect(skills).toContain("deferAfterMenuClose");
  });

  it("guards single-flight pickers and routes drag-drop safely across local and remote chats", () => {
    expect(read("src/components/terminal/TerminalLaunchDialog.tsx")).toContain(
      "pickingRef",
    );
    expect(read("src/hooks/useImportExport.ts")).toContain("selectingRef");
    expect(read("src/hooks/useWorkspaces.ts")).toContain("pickingRef");

    const app = read("src/App.tsx");
    expect(app).toContain("[data-bot-chat-pane]");
    expect(app).toContain('[role="dialog"][data-state="open"]');
    expect(app).toContain("dispatchComposerFileDrop(paths)");
    expect(app).toContain("invalid-directory");

    const botChat = read("src/components/bots/BotChatPage.tsx");
    expect(botChat).toContain("data-bot-chat-pane");
    expect(botChat).toContain("registerComposerFileDropHandler");
    expect(botChat).toContain("10 * 1024 * 1024");

    for (const rel of [
      "src/components/net/RemoteBotChatView.tsx",
      "src/components/net/RemoteGroupChatView.tsx",
    ]) {
      const src = read(rel);
      expect(src).toContain("data-bot-chat-pane");
      expect(src).toContain("registerComposerFileDropHandler");
    }
  });
});
