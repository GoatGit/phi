import { describe, expect, it, vi, beforeAll } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { Sidebar } from "@/components/shell/Sidebar";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { TaskWorkspace } from "@/lib/api/tasks";
import type { TerminalSession } from "@/lib/api/terminal";
import {
  splitWorkspacePane,
  closeWorkspacePane,
  resizeWorkspaceDivider,
  workspaceRootSessions,
  type WorkspaceSplitState,
} from "@/components/workspace/workspaceSplitState";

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

const wsPhi: TaskWorkspace = {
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
};

function makeSession(id: string, appId: TerminalSession["appId"]): TerminalSession {
  return {
    id,
    appId,
    title: `${appId}-${id}`,
    launchCwd: "/Users/dev/phi",
    launchArgs: "",
    phase: "running",
    generation: 1,
    sequence: 1,
    errorCode: null,
  };
}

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

describe("RSI Cut R01: 工作区跨 CLI 分屏状态与侧栏活跃子项展开", () => {
  it("支持同一工作区内跨 CLI 嵌套分屏、比例边界保护、关闭子窗格折叠与根会话过滤", () => {
    const s1 = makeSession("s1", "claude");
    const s2 = makeSession("s2", "codex");
    const s3 = makeSession("s3", "gemini");
    let state: WorkspaceSplitState = { trees: {}, activePaneByRoot: {} };

    // 1. s1 向右分屏出 s2（跨 CLI）
    state = splitWorkspacePane(state, "s1", "s1", "right", "s2");
    expect(state.trees["s1"]).toBeTruthy();
    expect(state.activePaneByRoot["s1"]).toBe("s2");

    // 2. s2 向下再分屏出 s3（嵌套分屏）
    state = splitWorkspacePane(state, "s1", "s2", "down", "s3");
    const roots = workspaceRootSessions([s1, s2, s3], state.trees);
    expect(roots.map((s) => s.id)).toEqual(["s1"]);

    // 3. 比例调整对极端值钳位在合法区间，不产生负宽或零宽窗格
    state = resizeWorkspaceDivider(state, "s1", [], 0.99);
    const topNode = state.trees["s1"];
    expect(topNode?.kind).toBe("split");
    if (topNode?.kind === "split") {
      expect(topNode.ratio).toBeLessThanOrEqual(0.85);
      expect(topNode.ratio).toBeGreaterThanOrEqual(0.15);
    }

    // 4. 关闭 s2 与 s3 后自动折叠回单窗格（移除分屏树键）
    state = closeWorkspacePane(state, "s1", "s3");
    expect(state.trees["s1"]?.kind).toBe("split");
    state = closeWorkspacePane(state, "s1", "s2");
    expect(state.trees["s1"]).toBeUndefined();
  });

  it("关闭分屏树中的根窗格 s1 时，剩余窗格 s2 提升为新根且保留会话", () => {
    let state: WorkspaceSplitState = { trees: {}, activePaneByRoot: {} };
    state = splitWorkspacePane(state, "s1", "s1", "right", "s2");
    state = splitWorkspacePane(state, "s1", "s2", "down", "s3");

    state = closeWorkspacePane(state, "s1", "s1");
    expect(state.trees["s1"]).toBeUndefined();
    expect(state.trees["s2"]?.kind).toBe("split");
    expect(state.activePaneByRoot["s2"]).toBeTruthy();
  });

  it("侧栏工作区可展开查看活跃运行、待审阅与活跃终端子项，点击直达对应目标", async () => {
    const onSelectActivity = vi.fn();
    renderSidebar(
      <Sidebar
        view="workspace:board"
        workspaces={[wsPhi]}
        activeWorkspaceRoot="/Users/dev/phi"
        workspaceBadges={{
          "/Users/dev/phi": { running: 1, review: 1, terminals: 1 },
        }}
        workspaceActivities={{
          "/Users/dev/phi": [
            {
              id: "run:TASK-1",
              kind: "run",
              label: "TASK-1 修复并发锁",
              sublabel: "工程师",
              taskId: "TASK-1",
            },
            {
              id: "review:TASK-2",
              kind: "review",
              label: "TASK-2 新增交付闭环",
              sublabel: "+42 −8",
              taskId: "TASK-2",
            },
            {
              id: "terminal:term-9",
              kind: "terminal",
              label: "codex",
              sublabel: "phi",
              appId: "codex",
              sessionId: "term-9",
            },
          ],
        }}
        onSelectWorkspace={vi.fn()}
        onSelectWorkspaceActivity={onSelectActivity}
        onAddWorkspace={vi.fn()}
        onRemoveWorkspace={vi.fn()}
        onSelectPage={vi.fn()}
      />,
    );

    const expandBtn = screen.getByRole("button", { name: /展开.*PHI|PHI.*展开/ });
    await userEvent.click(expandBtn);

    expect(screen.getByText("TASK-1 修复并发锁")).toBeTruthy();
    expect(screen.getByText("TASK-2 新增交付闭环")).toBeTruthy();

    const termItem = screen.getByRole("button", { name: /codex/ });
    await userEvent.click(termItem);
    expect(onSelectActivity).toHaveBeenCalledWith(
      "/Users/dev/phi",
      expect.objectContaining({ kind: "terminal", sessionId: "term-9" }),
    );
  });
});
