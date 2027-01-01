import { beforeAll, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import i18n from "i18next";
import zh from "@/i18n/locales/zh.json";
import { WorkspacePage } from "@/components/workspace/WorkspacePage";
import type { TaskWorkspace } from "@/lib/api/tasks";

vi.mock("@/components/terminal/SplitTerminalArea", () => ({
  SplitTerminalArea: () => null,
}));

vi.mock("@/components/terminal/TerminalPane", () => ({
  TerminalPane: () => null,
}));

vi.mock("@/components/terminal/TerminalThemeMenu", () => ({
  TerminalThemeMenu: () => null,
  TerminalThemeButton: () => null,
}));

vi.mock("@/components/tasks/TaskBoardPage", () => ({
  TaskBoardPage: () => null,
}));

vi.mock("@/components/sessions/SessionManagerPage", () => ({
  SessionManagerPage: () => null,
}));

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
});

const ws: TaskWorkspace = {
  root: "/repo-a",
  name: "repo-a",
  projectName: "repo-a",
  statuses: ["To Do", "Doing", "Done"],
  defaultStatus: "To Do",
  taskPrefix: "TASK",
  valid: true,
  error: null,
  isGitRepo: true,
  missing: false,
};

describe("Super RSI Boutique R03: WorkspacePage terminal shortcut null-safety", () => {
  it("R3-1: supportedApps 未就绪（undefined）且无活跃终端时，触发 new / split 快捷键不抛 TypeError", () => {
    let handler: ((action: string, id?: string) => boolean) | null = null;
    const terminals = {
      sessions: [],
      supportedApps: undefined,
      launchSession: vi.fn(),
      requestClose: vi.fn(),
      restart: vi.fn(),
    } as unknown as import("@/components/terminal/useTerminalWorkspace").TerminalWorkspace;

    render(
      <WorkspacePage
        workspace={ws}
        tab="terminal"
        onTabChange={vi.fn()}
        terminals={terminals}
        activeWorkspaceTerminalId={null}
        onSelectWorkspaceTerminal={vi.fn()}
        onRegisterTerminalAction={(fn) => {
          handler = fn;
        }}
        onRevealWorkspace={vi.fn()}
        onRemoveWorkspace={vi.fn()}
        onWorkspacesChanged={vi.fn()}
        onOpenSettingsApps={vi.fn()}
        onStartSession={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenWorker={vi.fn()}
        liveSessionIds={[]}
      />,
    );

    expect(handler).toBeTypeOf("function");
    expect(() => handler!("new")).not.toThrow();
    expect(() => handler!("split:right")).not.toThrow();
  });
});
