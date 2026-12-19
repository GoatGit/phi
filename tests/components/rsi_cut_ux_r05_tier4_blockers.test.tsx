import fs from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { WorkspaceChatView } from "@/components/workspace/WorkspaceChatView";
import { WorkspacePage } from "@/components/workspace/WorkspacePage";
import { TaskBoardPage } from "@/components/tasks/TaskBoardPage";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { botsApi, LEAD_BOT_ID, type BotThread } from "@/lib/api/bots";
import { tasksApi, type TaskWorkspace } from "@/lib/api/tasks";
import { superAgentApi, type RouterAgent } from "@/lib/api/superAgent";
import type { TerminalWorkspace } from "@/components/terminal/useTerminalWorkspace";

vi.mock("@/components/terminal/TerminalPane", () => ({
  TerminalPane: () => <div data-testid="mock-terminal-pane" />,
}));
vi.mock("@/components/terminal/SplitTerminalArea", () => ({
  SplitTerminalArea: () => <div data-testid="mock-split-terminal" />,
}));

function renderWithProviders(ui: React.ReactNode) {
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

const botX: RouterAgent = {
  id: LEAD_BOT_ID,
  name: "Lead",
  avatar: "avatar-05",
  description: "",
  appId: "claude",
  prompt: "",
  model: "",
  arguments: [],
  outcome: "",
  boundary: "",
  askUserWhen: [],
  steps: [],
  constraints: [],
  completion: { result: "", evidence: [] },
  pinned: true,
  defaultWorkspace: null,
};

const botY: RouterAgent = {
  ...botX,
  id: "bot-y",
  name: "研究员",
  avatar: "avatar-09",
  appId: "codex",
};

const wsA: TaskWorkspace = {
  root: "/Users/dev/ws-a",
  name: "ws-a",
  projectName: "WS-A",
  statuses: ["Todo"],
  defaultStatus: "Todo",
  taskPrefix: "A",
  valid: true,
  error: null,
  isGitRepo: true,
};

const wsB: TaskWorkspace = {
  root: "/Users/dev/ws-b",
  name: "ws-b",
  projectName: "WS-B",
  statuses: ["Todo"],
  defaultStatus: "Todo",
  taskPrefix: "B",
  valid: true,
  error: null,
  isGitRepo: true,
};

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("RSI UX R05: Tier 4 阻断项闭环（B1 切工作区不误建线程 / B2 删线程无副作用 / B3 分屏原子关闭 / B4 放行 quit & 解除 activeApp 盲区 / P2 损坏配置识别）", () => {
  it("B1: 工作区从 A 切到 B 时绝不拿 A 残留的 Bot 在 B 下误建空线程", async () => {
    const thrA: BotThread = {
      id: "thr-a",
      targetKind: "bot",
      targetId: botX.id,
      title: "A 对话",
      workspaceRoot: wsA.root,
      createdAt: 1,
      updatedAt: 10,
    };
    const thrB: BotThread = {
      id: "thr-b",
      targetKind: "bot",
      targetId: botY.id,
      title: "B 对话",
      workspaceRoot: wsB.root,
      createdAt: 2,
      updatedAt: 20,
    };

    vi.spyOn(botsApi, "listThreadsForWorkspace").mockImplementation(
      async (root) => (root === wsA.root ? [thrA] : [thrB]),
    );
    vi.spyOn(botsApi, "listThreads").mockImplementation(async (_kind, id) =>
      id === botX.id ? [thrA] : [thrB],
    );
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([]);
    vi.spyOn(botsApi, "engineCatalog").mockResolvedValue([]);
    vi.spyOn(botsApi, "workspaceStatus").mockResolvedValue({
      isGitRepo: true,
      branch: "main",
      dirtyCount: 0,
      openTasks: 0,
    });
    const createThreadSpy = vi
      .spyOn(botsApi, "createThread")
      .mockResolvedValue({
        id: "thr-bogus",
        targetKind: "bot",
        targetId: botX.id,
        title: "",
        workspaceRoot: wsB.root,
        createdAt: 3,
        updatedAt: 30,
      });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <UpdateProvider>
          <TooltipProvider>
            <WorkspaceChatView
              workspace={wsA}
              workspaces={[wsA, wsB]}
              bots={[botX, botY]}
              groups={[]}
              onEditBot={vi.fn()}
              onEditGroup={vi.fn()}
              onOpenBoardTab={vi.fn()}
              onOpenTerminal={vi.fn()}
            />
          </TooltipProvider>
        </UpdateProvider>
      </QueryClientProvider>,
    );

    const picker = await screen.findByRole("button", {
      name: zh.workspace.chat.switchTarget,
    });
    expect(picker.textContent).toContain("Lead");

    // 切换到工作区 B（B 只挂载了 botY，从未挂载过 botX）
    rerender(
      <QueryClientProvider client={client}>
        <UpdateProvider>
          <TooltipProvider>
            <WorkspaceChatView
              workspace={wsB}
              workspaces={[wsA, wsB]}
              bots={[botX, botY]}
              groups={[]}
              onEditBot={vi.fn()}
              onEditGroup={vi.fn()}
              onOpenBoardTab={vi.fn()}
              onOpenTerminal={vi.fn()}
            />
          </TooltipProvider>
        </UpdateProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: zh.workspace.chat.switchTarget })
          .textContent,
      ).toContain("研究员");
    });
    // 绝不能把 A 的 Lead Bot 带进 B 并调用 createThread
    expect(createThreadSpy).not.toHaveBeenCalled();
  });

  it("B3 & B4: 工作区分屏根标签关闭单次原子传子窗格、quit 动作必须返回 false 放行且不受 activeApp 限制", async () => {
    const rootSession = {
      id: "ws-root",
      appId: "claude" as const,
      title: "Claude",
      launchCwd: wsA.root,
      phase: "running" as const,
      exitCode: null,
    };
    const childSession = {
      id: "ws-child",
      appId: "codex" as const,
      title: "Codex",
      launchCwd: wsA.root,
      phase: "running" as const,
      exitCode: null,
    };

    const requestClose = vi.fn();
    let sessionsState: Array<typeof rootSession | typeof childSession> = [
      rootSession,
    ];
    const terminals = {
      get sessions() {
        return sessionsState;
      },
      current: null,
      supportedApps: ["claude", "codex"],
      canSpawn: vi.fn(() => true),
      launchSession: vi.fn(async () => {
        sessionsState = [rootSession, childSession];
        return childSession;
      }),
      requestClose,
      restart: vi.fn(),
    } as unknown as TerminalWorkspace;

    let registered: ((action: string, id?: string) => boolean) | null = null;
    const { rerender } = render(
      <TooltipProvider>
        <WorkspacePage
          workspace={wsA}
          tab="terminal"
          onTabChange={vi.fn()}
          terminals={terminals}
          activeWorkspaceTerminalId="ws-root"
          onSelectWorkspaceTerminal={vi.fn()}
          onRegisterTerminalAction={(fn) => {
            registered = fn;
          }}
          onRevealWorkspace={vi.fn()}
          onRemoveWorkspace={vi.fn()}
          onWorkspacesChanged={vi.fn()}
          onOpenSettingsApps={vi.fn()}
          onStartSession={vi.fn(async () => "ws-new")}
          onOpenSession={vi.fn(async () => true)}
          onOpenWorker={vi.fn(async () => true)}
          liveSessionIds={["ws-root"]}
        />
      </TooltipProvider>,
    );

    // B4: quit 必须返回 false 交由宿主退出，绝不吞掉 ⌘Q
    expect(registered).toBeTypeOf("function");
    expect(registered!("quit")).toBe(false);

    // B3: 建立分屏后点击根标签关闭 ×，只能单次调用 requestClose(root, true, [child])
    await userEvent.click(
      screen.getByRole("button", { name: zh.workspace.splitRight }),
    );
    await userEvent.click(await screen.findByRole("menuitem", { name: /Codex/ }));
    rerender(
      <TooltipProvider>
        <WorkspacePage
          workspace={wsA}
          tab="terminal"
          onTabChange={vi.fn()}
          terminals={terminals}
          activeWorkspaceTerminalId="ws-child"
          onSelectWorkspaceTerminal={vi.fn()}
          onRegisterTerminalAction={(fn) => {
            registered = fn;
          }}
          onRevealWorkspace={vi.fn()}
          onRemoveWorkspace={vi.fn()}
          onWorkspacesChanged={vi.fn()}
          onOpenSettingsApps={vi.fn()}
          onStartSession={vi.fn(async () => "ws-new")}
          onOpenSession={vi.fn(async () => true)}
          onOpenWorker={vi.fn(async () => true)}
          liveSessionIds={["ws-root", "ws-child"]}
        />
      </TooltipProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: zh.common.close }));
    expect(requestClose).toHaveBeenCalledTimes(1);
    expect(requestClose).toHaveBeenCalledWith(rootSession, true, [childSession]);

    // B4: useTerminalWorkspace 键盘监听在 workspaceActionHandler 存在时不受 activeApp 限制
    const termHookSrc = fs.readFileSync(
      path.join(process.cwd(), "src/components/terminal/useTerminalWorkspace.ts"),
      "utf8",
    );
    expect(termHookSrc).toContain("handlers.current.workspaceActionHandler");
    expect(termHookSrc).not.toContain(
      "!supportedApps.includes(handlers.current.app)\n      )\n        return;",
    );
  });

  it("B2 & P2: BotChatPage 不再依赖 setState updater 外部副作用；真实 YAML 损坏仍显示错误提示；App.tsx 无失效 alpha 类", async () => {
    const chatSrc = fs.readFileSync(
      path.join(process.cwd(), "src/components/bots/BotChatPage.tsx"),
      "utf8",
    );
    expect(chatSrc).toContain("threadsRef.current");
    expect(chatSrc).not.toContain("let becameEmpty = false;");

    const appSrc = fs.readFileSync(
      path.join(process.cwd(), "src/App.tsx"),
      "utf8",
    );
    expect(appSrc).not.toContain("selection:bg-action/25");

    // 真实 YAML 配置损坏（非未初始化）仍必须提示 invalidWorkspace 错误而非伪装成未初始化
    vi.spyOn(tasksApi, "workspaces").mockResolvedValue([
      {
        root: "/Users/dev/corrupt",
        name: "corrupt",
        projectName: null,
        statuses: [],
        defaultStatus: null,
        taskPrefix: null,
        valid: false,
        error: "invalid yaml parse error in backlog/config.yml",
        isGitRepo: true,
        missing: false,
      },
    ]);
    vi.spyOn(tasksApi, "board").mockRejectedValue(new Error("yaml parse error"));
    vi.spyOn(superAgentApi, "status").mockResolvedValue({
      settings: {
        enabled: false,
        intervalSeconds: 60,
        maxConcurrent: 1,
        shadowMode: false,
        episodeModel: "",
        controlEnabled: false,
        controlPort: 0,
        controlToken: "",
        agents: [],
        workerApps: [],
      },
      runs: [],
      traces: [],
      today: { runs: 0, tokens: 0, costUsd: 0 },
    } as never);
    vi.spyOn(superAgentApi, "reviewQueue").mockResolvedValue([]);

    renderWithProviders(
      <TaskBoardPage
        embedded
        controlledRoot="/Users/dev/corrupt"
        defaultViewMode="board"
        hidePluginGuide
        terminalApps={["claude"]}
        onStartSession={vi.fn(async () => "s1")}
        onOpenSession={vi.fn(async () => true)}
        onOpenWorker={vi.fn(async () => true)}
        liveSessionIds={[]}
      />,
    );

    expect(
      await screen.findByText(zh.tasks.errors.invalidWorkspace),
    ).toBeTruthy();
  });
});
