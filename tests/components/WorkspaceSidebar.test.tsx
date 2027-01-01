import { describe, expect, it, vi, beforeAll } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { Sidebar } from "@/components/shell/Sidebar";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  cwdBelongsToWorkspace,
  matchWorkspaceRootForCwd,
} from "@/hooks/useWorkspaces";
import type { TaskWorkspace } from "@/lib/api/tasks";
import {
  DEFAULT_WORKSPACE_TAB,
  parseView,
  workspaceTabFromView,
  workspaceView,
} from "@/lib/navigation";

vi.mock("@/hooks/useSidebarStatus", () => ({
  useSidebarStatus: () => ({
    todayCost: 0.42,
    serviceRunning: true,
    appStatus: () => ({ mode: "direct", mapping: false, alert: false }),
  }),
}));

vi.mock("@/hooks/usePluginCatalog", () => ({
  usePluginCenterEntries: () => [],
}));

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
});

const sampleWorkspaces: TaskWorkspace[] = [
  {
    root: "/Users/dev/phi",
    name: "phi",
    projectName: "PHI",
    statuses: ["To Do", "Doing", "Done"],
    defaultStatus: "To Do",
    taskPrefix: "TASK",
    valid: true,
    error: null,
    isGitRepo: true,
    missing: false,
  },
  {
    root: "/Users/dev/docs",
    name: "docs",
    projectName: null,
    statuses: [],
    defaultStatus: null,
    taskPrefix: null,
    valid: false,
    error: "no-backlog",
    isGitRepo: false,
    missing: true,
  },
];

function renderSidebar(ui: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <UpdateProvider>
        <TooltipProvider>{ui}</TooltipProvider>
      </UpdateProvider>
    </QueryClientProvider>,
  );
}

describe("Workspace-centric Sidebar & Navigation", () => {
  it("工作区路径归属匹配支持 .worktrees 子目录和最长前缀优先", () => {
    expect(
      cwdBelongsToWorkspace(
        "/Users/dev/phi/.worktrees/task-1",
        "/Users/dev/phi",
      ),
    ).toBe(true);
    expect(
      cwdBelongsToWorkspace("/Users/dev/phi-other", "/Users/dev/phi"),
    ).toBe(false);

    const nested: TaskWorkspace[] = [
      { ...sampleWorkspaces[0], root: "/Users/dev" },
      { ...sampleWorkspaces[0], root: "/Users/dev/phi" },
    ];
    expect(matchWorkspaceRootForCwd("/Users/dev/phi/src", nested)).toBe(
      "/Users/dev/phi",
    );
  });

  it("工作区视图编码默认落对话且可往返解析", () => {
    expect(DEFAULT_WORKSPACE_TAB).toBe("chat");
    expect(workspaceView("chat")).toBe("workspace:chat");
    expect(workspaceView("board")).toBe("workspace:board");
    expect(parseView("workspace:chat")).toBe("workspace:chat");
    expect(parseView("workspace:review")).toBe("workspace:review");
    expect(workspaceTabFromView("workspace:terminal")).toBe("terminal");
    expect(workspaceTabFromView("workspace")).toBeNull();
  });

  it("侧栏空态展示工作区引导和添加入口", async () => {
    const onAdd = vi.fn();
    renderSidebar(
      <Sidebar
        view="routingOverview"
        workspaces={[]}
        activeWorkspaceRoot={null}
        onSelectWorkspace={vi.fn()}
        onAddWorkspace={onAdd}
        onRemoveWorkspace={vi.fn()}
        onSelectPage={vi.fn()}
      />,
    );

    expect(screen.getByText(zh.nav.workspacesEmptyHint)).toBeTruthy();
    const addButtons = screen.getAllByRole("button", {
      name: zh.nav.addWorkspace,
    });
    expect(addButtons.length).toBeGreaterThan(0);
    await userEvent.click(addButtons[0]);
    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  it("侧栏展示工作区目录列表、运行与审阅徽标，点击可切换工作区", async () => {
    const onSelect = vi.fn();
    renderSidebar(
      <Sidebar
        view="workspace:board"
        workspaces={sampleWorkspaces}
        activeWorkspaceRoot="/Users/dev/phi"
        workspaceBadges={{
          "/Users/dev/phi": { running: 2, review: 3, failed: 0, needsYou: 0, terminals: 1 },
        }}
        onSelectWorkspace={onSelect}
        onAddWorkspace={vi.fn()}
        onRemoveWorkspace={vi.fn()}
        onSelectPage={vi.fn()}
      />,
    );

    const phiButton = screen.getByTitle("/Users/dev/phi");
    expect(phiButton.getAttribute("aria-current")).toBe("page");
    expect(screen.getByText("2")).toBeTruthy();
    expect(screen.getByText("3")).toBeTruthy();

    const docsButton = screen.getByTitle("/Users/dev/docs");
    await userEvent.click(docsButton);
    expect(onSelect).toHaveBeenCalledWith("/Users/dev/docs");
  });
});
