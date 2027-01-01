import { useState } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { beforeAll, describe, expect, it, vi } from "vitest";
import zh from "@/i18n/locales/zh.json";
import { paneIds } from "@/components/terminal/splitTree";
import {
  pruneWorkspaceSplitState,
  splitWorkspacePane,
  type WorkspaceSplitState,
} from "@/components/workspace/workspaceSplitState";
import { WorkspacePage } from "@/components/workspace/WorkspacePage";
import type { TerminalSession } from "@/lib/api/terminal";
import type { TaskWorkspace } from "@/lib/api/tasks";

vi.mock("@/components/terminal/SplitTerminalArea", () => ({
  SplitTerminalArea: ({
    tree,
    activePaneId,
    onFocusPane,
  }: {
    tree: import("@/components/terminal/splitTree").SplitNode;
    activePaneId: string | null;
    onFocusPane: (id: string) => void;
  }) => (
    <div data-testid="split-area" data-active-pane={activePaneId ?? ""}>
      {paneIds(tree).map((id) => (
        <button key={id} type="button" onClick={() => onFocusPane(id)}>
          focus-{id}
        </button>
      ))}
    </div>
  ),
}));

vi.mock("@/components/terminal/TerminalPane", () => ({
  TerminalPane: ({ session }: { session: TerminalSession }) => (
    <div data-testid="single-pane">{session.id}</div>
  ),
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

const makeSession = (
  id: string,
  launchCwd: string,
  appId: TerminalSession["appId"] = "claude",
): TerminalSession => ({
  id,
  appId,
  title: id,
  launchCwd,
  launchArgs: "",
  phase: "running",
  generation: 1,
  sequence: 1,
  errorCode: null,
});

const wsA: TaskWorkspace = {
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

const wsB: TaskWorkspace = {
  root: "/repo-b",
  name: "repo-b",
  projectName: "repo-b",
  statuses: ["To Do", "Doing", "Done"],
  defaultStatus: "To Do",
  taskPrefix: "TASK",
  valid: true,
  error: null,
  isGitRepo: true,
  missing: false,
};

describe("Round 7 Tier 4 Regression Cuts: Split focus & multi-workspace pruning", () => {
  it("prunes simultaneous missing prefix panes [s1, s2] from a 4-pane tree cleanly", () => {
    let state: WorkspaceSplitState = { trees: {}, activePaneByRoot: {} };
    state = splitWorkspacePane(state, "s1", "s1", "right", "s2");
    state = splitWorkspacePane(state, "s1", "s2", "down", "s3");
    state = splitWorkspacePane(state, "s1", "s3", "right", "s4");

    const pruned = pruneWorkspaceSplitState(state, new Set(["s3", "s4"]));
    expect(pruned.trees.s1).toBeUndefined();
    expect(pruned.trees.s2).toBeUndefined();
    expect(pruned.trees.s3).toBeTruthy();
    expect(paneIds(pruned.trees.s3)).toEqual(["s3", "s4"]);
  });

  it("keeps split focus switchable and preserves split tree across workspace switches", async () => {
    const Harness = () => {
      const [workspace, setWorkspace] = useState<TaskWorkspace>(wsA);
      const [sessions, setSessions] = useState<TerminalSession[]>([
        makeSession("s1", "/repo-a", "claude"),
        makeSession("sb1", "/repo-b", "codex"),
      ]);
      const [activeId, setActiveId] = useState<string | null>("s1");

      const terminals = {
        sessions,
        launchSession: async (
          appId: TerminalSession["appId"],
          cwd?: string,
        ) => {
          const created = makeSession("s2", cwd ?? workspace.root, appId);
          setSessions((prev) => [...prev, created]);
          return created;
        },
        requestClose: vi.fn(),
        restart: vi.fn(),
      } as unknown as import("@/components/terminal/useTerminalWorkspace").TerminalWorkspace;

      return (
        <div>
          <button type="button" onClick={() => setWorkspace(wsB)}>
            switch-b
          </button>
          <button type="button" onClick={() => setWorkspace(wsA)}>
            switch-a
          </button>
          <WorkspacePage
            workspace={workspace}
            tab="terminal"
            onTabChange={vi.fn()}
            terminals={terminals}
            activeWorkspaceTerminalId={activeId}
            onSelectWorkspaceTerminal={setActiveId}
            onRevealWorkspace={vi.fn()}
            onRemoveWorkspace={vi.fn()}
            onWorkspacesChanged={vi.fn()}
            onOpenSettingsApps={vi.fn()}
            onStartSession={vi.fn().mockResolvedValue("s")}
            onOpenSession={vi.fn().mockResolvedValue(true)}
            onOpenWorker={vi.fn().mockResolvedValue(true)}
            liveSessionIds={sessions.map((s) => s.id)}
          />
        </div>
      );
    };

    render(<Harness />);
    expect(await screen.findByTestId("single-pane")).toBeTruthy();

    // Split right with Codex -> must focus new pane s2 (not bounce back to s1)
    await userEvent.click(screen.getByRole("button", { name: /向右分屏/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /Codex/ }));

    await waitFor(() =>
      expect(
        screen.getByTestId("split-area").getAttribute("data-active-pane"),
      ).toBe("s2"),
    );

    // Click focus-s1 -> must switch focus to s1 (not bounce back to s2)
    await userEvent.click(screen.getByRole("button", { name: "focus-s1" }));
    await waitFor(() =>
      expect(
        screen.getByTestId("split-area").getAttribute("data-active-pane"),
      ).toBe("s1"),
    );

    // Switch to Workspace B and back to Workspace A -> split tree must still be intact
    await userEvent.click(screen.getByRole("button", { name: "switch-b" }));
    await waitFor(() =>
      expect(screen.getByTestId("single-pane").textContent).toBe("sb1"),
    );

    await userEvent.click(screen.getByRole("button", { name: "switch-a" }));
    await waitFor(() => expect(screen.getByTestId("split-area")).toBeTruthy());
  });
});
