import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { BotChatPage } from "@/components/bots/BotChatPage";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { botsApi, type BotGroup, type BotThread } from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import type { TaskWorkspace } from "@/lib/api/tasks";

const bots: RouterAgent[] = [
  {
    id: "pm",
    name: "产品经理",
    avatar: "avatar-09",
    description: "",
    appId: "claude",
    prompt: "",
    model: "claude-sonnet",
    arguments: [],
    outcome: "",
    boundary: "",
    askUserWhen: [],
    steps: [],
    constraints: [],
    completion: { result: "", evidence: [] },
    pinned: true,
    defaultWorkspace: null,
  },
  {
    id: "eng",
    name: "工程师",
    avatar: "avatar-13",
    description: "",
    appId: "codex",
    prompt: "",
    model: "gpt-5",
    arguments: [],
    outcome: "",
    boundary: "",
    askUserWhen: [],
    steps: [],
    constraints: [],
    completion: { result: "", evidence: [] },
    pinned: true,
    defaultWorkspace: null,
  },
];

const group: BotGroup = {
  id: "grp-arena",
  name: "架构评审团",
  description: "",
  avatar: "",
  mode: "arena",
  memberBotIds: ["pm", "eng"],
  leadBotId: "pm",
  maxHops: 2,
  defaultWorkspace: "/Users/dev/phi",
  pinned: true,
  createdAt: 1,
  updatedAt: 1,
};

const workspaces: TaskWorkspace[] = [
  {
    root: "/Users/dev/phi",
    name: "phi",
    projectName: "PHI",
    statuses: ["To Do", "Done"],
    defaultStatus: "To Do",
    taskPrefix: "TASK",
    valid: true,
    error: null,
    isGitRepo: true,
    missing: false,
  },
];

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

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("RSI Polish R02b: 工作区实时状态胶囊与 Arena 并行思考进度条", () => {
  it("挂载工作区时展示实时 Git 分支/变更数/待办任务胶囊并可点击跳转看板，Arena 发送中显示成员并行进度", async () => {
    const thread: BotThread = {
      id: "thr-live",
      targetKind: "group",
      targetId: "grp-arena",
      title: "实时状态测试",
      workspaceRoot: "/Users/dev/phi",
      createdAt: 1,
      updatedAt: 1,
    };

    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thread]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([]);
    vi.spyOn(botsApi, "workspaceStatus").mockResolvedValue({
      isGitRepo: true,
      branch: "feat/ui-polish",
      dirtyCount: 3,
      openTasks: 2,
    });

    // 挂起 sendMessage 验证发送中的并行跑道 UI
    vi.spyOn(botsApi, "sendMessage").mockImplementation(
      () => new Promise(() => {}),
    );

    const onOpenBoard = vi.fn();

    renderWithProviders(
      <BotChatPage
        targetKind="group"
        bot={null}
        group={group}
        allBots={bots}
        workspaces={workspaces}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
        onOpenWorkspaceBoard={onOpenBoard}
      />,
    );

    // 1. 实时状态胶囊可见：分支 + 脏文件 + 待办数
    expect(await screen.findByText("feat/ui-polish")).toBeTruthy();
    expect(screen.getByText(/3\s*处变更/)).toBeTruthy();
    const tasksBtn = screen.getByRole("button", { name: /2\s*待办/ });
    await userEvent.click(tasksBtn);
    expect(onOpenBoard).toHaveBeenCalledWith("/Users/dev/phi");

    // 2. Arena 模式发消息时，展示多 Bot 并行竞跑进度态
    const composer = screen.getByPlaceholderText(
      zh.bots.composerPlaceholderArena,
    );
    await userEvent.type(composer, "请对比缓存策略");
    await userEvent.click(screen.getByRole("button", { name: zh.bots.send }));

    await waitFor(() => {
      expect(screen.getByText(/并行竞跑/)).toBeTruthy();
    });
  });
});
