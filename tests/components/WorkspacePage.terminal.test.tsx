import { beforeAll, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import zh from "@/i18n/locales/zh.json";
import { TooltipProvider } from "@/components/ui/tooltip";
import { WorkspacePage } from "@/components/workspace/WorkspacePage";
import type { TerminalWorkspace } from "@/components/terminal/useTerminalWorkspace";

vi.mock("@/components/terminal/TerminalPane", () => ({
  TerminalPane: () => <div data-testid="mock-terminal-pane" />,
}));
vi.mock("@/components/terminal/SplitTerminalArea", () => ({
  SplitTerminalArea: () => <div data-testid="mock-split-terminal" />,
}));

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
});

describe("WorkspacePage 终端页签回归防线", () => {
  it("切换到含活跃会话的工作区终端页时绝不因裸露 MenuSub 崩溃，且终端配色按钮可正常展开", async () => {
    const activeSession = {
      id: "term-1",
      appId: "claude" as const,
      title: "Claude Code",
      launchCwd: "/Users/dev/phi",
      alive: true,
      exitCode: null,
      status: "ready" as const,
    };

    const terminals = {
      sessions: [activeSession],
      current: activeSession,
      supported: true,
      canSpawn: vi.fn(() => true),
      select: vi.fn(),
      close: vi.fn(),
      restart: vi.fn(),
      open: vi.fn(async () => activeSession),
      openFresh: vi.fn(async () => activeSession),
    } as unknown as TerminalWorkspace;

    render(
      <TooltipProvider>
        <WorkspacePage
          workspace={{
            root: "/Users/dev/phi",
            name: "phi",
            projectName: "phi",
            statuses: ["Todo", "Done"],
            defaultStatus: "Todo",
            taskPrefix: "PHI",
            valid: true,
            error: null,
            isGitRepo: true,
          }}
          tab="terminal"
          onTabChange={vi.fn()}
          terminals={terminals}
          activeWorkspaceTerminalId="term-1"
          onSelectWorkspaceTerminal={vi.fn()}
          onRevealWorkspace={vi.fn()}
          onRemoveWorkspace={vi.fn()}
          onWorkspacesChanged={vi.fn()}
          onOpenSettingsApps={vi.fn()}
          onStartSession={vi.fn(async () => "term-2")}
          onOpenSession={vi.fn(async () => true)}
          onOpenWorker={vi.fn(async () => true)}
          liveSessionIds={["term-1"]}
        />
      </TooltipProvider>,
    );

    expect(screen.getByTestId("mock-terminal-pane")).toBeTruthy();

    const themeBtn = screen.getByRole("button", { name: "主题" });
    await userEvent.click(themeBtn);
    expect(await screen.findByText("跟随 PHI")).toBeTruthy();
  });
});
