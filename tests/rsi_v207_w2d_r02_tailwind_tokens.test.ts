import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) =>
  fs.readFileSync(path.resolve(__dirname, "..", rel), "utf8");

describe("RSI v2.0.7 W2D-R02: Eliminate dead Tailwind classes and silent var()/opacity", () => {
  it("removes undefined bg-surface-alt classes across bot and task components", () => {
    for (const file of [
      "src/components/tasks/TaskBoardPage.tsx",
      "src/components/bots/ComposerPlusMenu.tsx",
      "src/components/bots/SlashCommandMenu.tsx",
      "src/components/bots/TaskConfirmCard.tsx",
      "src/components/bots/TaskRulesSheet.tsx",
    ]) {
      expect(read(file), file).not.toContain("bg-surface-alt");
    }
  });

  it("removes silent var()-based opacity modifiers across gateway, task, and net views", () => {
    const pattern =
      /\b(bg-subtle|bg-surface|bg-warning-soft|border-danger|border-warning|border-action)\/\d+/;
    for (const file of [
      "src/components/net/RemoteWorkspaceView.tsx",
      "src/components/net/RemoteGroupChatView.tsx",
      "src/components/net/RemoteBotChatView.tsx",
      "src/components/tasks/AutoRouterSection.tsx",
      "src/components/tasks/AutoRouterPanel.tsx",
      "src/components/gateway/RoutingStatus.tsx",
      "src/components/gateway/AppRouteSettingsDialog.tsx",
    ]) {
      expect(read(file), file).not.toMatch(pattern);
    }
  });
});
