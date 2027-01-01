import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { BotMarkdown } from "@/components/bots/BotMarkdown";
import { BotChatPage } from "@/components/bots/BotChatPage";
import { CommandPalette } from "@/components/shell/CommandPalette";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  botsApi,
  type BotGroup,
  type BotMessage,
  type BotThread,
  type SendMessageResult,
  type WorkspaceLiveStatus,
} from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import type { TaskWorkspace } from "@/lib/api/tasks";

const botA: RouterAgent = {
  id: "eng",
  name: "工程师",
  avatar: "avatar-13",
  description: "实现",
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
};

const botB: RouterAgent = {
  ...botA,
  id: "rev",
  name: "审查员",
  avatar: "avatar-14",
};

const wsA: TaskWorkspace = {
  root: "/ws/a",
  name: "alpha",
  projectName: "Alpha",
  statuses: ["To Do", "Done"],
  defaultStatus: "To Do",
  taskPrefix: "TASK",
  valid: true,
  error: null,
  isGitRepo: true,
  missing: false,
};

const wsB: TaskWorkspace = {
  root: "/ws/b",
  name: "beta",
  projectName: "Beta",
  statuses: ["To Do", "Done"],
  defaultStatus: "To Do",
  taskPrefix: "TASK",
  valid: true,
  error: null,
  isGitRepo: true,
  missing: false,
};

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

describe("RSI Polish Tier 4 对抗审查 5 项 P1 修复回归防线", () => {
  it("P1-1: 挂载工作区从 A 切到 B 时立即清空旧 liveStatus，绝不张冠李戴", async () => {
    const thread: BotThread = {
      id: "thr-switch",
      targetKind: "bot",
      targetId: "eng",
      title: "切换工作区测试",
      workspaceRoot: "/ws/a",
      createdAt: 1,
      updatedAt: 1,
    };
    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thread]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([]);
    vi.spyOn(botsApi, "mountWorkspace").mockResolvedValue({
      ...thread,
      workspaceRoot: "/ws/b",
    });

    let resolveB!: (v: WorkspaceLiveStatus) => void;
    const pendingB = new Promise<WorkspaceLiveStatus>((r) => {
      resolveB = r;
    });
    vi.spyOn(botsApi, "workspaceStatus").mockImplementation((root) => {
      if (root === "/ws/a") {
        return Promise.resolve({
          isGitRepo: true,
          branch: "feat/alpha-only",
          dirtyCount: 3,
          openTasks: 2,
        });
      }
      return pendingB;
    });

    renderWithProviders(
      <BotChatPage
        targetKind="bot"
        bot={botA}
        group={null}
        allBots={[botA]}
        workspaces={[wsA, wsB]}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("feat/alpha-only")).toBeTruthy();
    });

    const mountBtn = screen.getByRole("button", {
      name: "切换当前对话挂载的工作区",
    });
    await userEvent.click(mountBtn);
    const betaItem = await screen.findByRole("menuitem", { name: /beta/i });
    await userEvent.click(betaItem);

    // B 尚未返回前，A 的分支胶囊必须立即清空
    await waitFor(() => {
      expect(screen.queryByText("feat/alpha-only")).toBeNull();
    });

    resolveB({
      isGitRepo: true,
      branch: "feat/beta-fresh",
      dirtyCount: 0,
      openTasks: 1,
    });
    await waitFor(() => {
      expect(screen.getByText("feat/beta-fresh")).toBeTruthy();
    });
  });

  it("P1-2: CommandPalette 忽略 IME 组词阶段 Enter，绝不误触发跳转", () => {
    const onOpenChange = vi.fn();
    const onSelectWorkspace = vi.fn();

    render(
      <CommandPalette
        open
        onOpenChange={onOpenChange}
        bots={[botA]}
        groups={[]}
        workspaces={[wsA]}
        onSelectBot={vi.fn()}
        onSelectGroup={vi.fn()}
        onSelectWorkspace={onSelectWorkspace}
        onCreateBot={vi.fn()}
        onCreateGroup={vi.fn()}
        onAddWorkspace={vi.fn()}
        onSelectPage={vi.fn()}
      />,
    );

    const input = screen.getByRole("combobox");
    // 模拟 macOS WKWebView 中文输入法组词按 Enter（keyCode=229）
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(onSelectWorkspace).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("P1-4a: BotMarkdown 面对 20000 次未闭合 [a]( 保持线性复杂度，耗时 < 250ms", () => {
    const hostile = "[a](".repeat(20000);
    const start = performance.now();
    const { container } = render(<BotMarkdown content={hostile} />);
    const elapsed = performance.now() - start;

    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(elapsed).toBeLessThan(250);
  });

  it("P1-4b: 含 | 的代码说明行紧跟 --- 水平分割线绝不被误解析为空表格", () => {
    const md = ["type Result = Ok | Err", "---", "下一段说明"].join("\n");
    const { container } = render(<BotMarkdown content={md} />);

    expect(container.querySelector("table")).toBeNull();
    expect(screen.getByText(/type Result = Ok \| Err/)).toBeTruthy();
  });

  it("P1-5: 群组处于 Arena 模式时点击 Relay 卡片「继续下一跳」，思考态正确显示接力态而非 Arena", async () => {
    const group: BotGroup = {
      id: "grp-relay",
      name: "评审团",
      description: "",
      avatar: "",
      mode: "arena",
      memberBotIds: ["eng", "rev"],
      leadBotId: "eng",
      maxHops: 3,
      defaultWorkspace: null,
      pinned: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const thread: BotThread = {
      id: "thr-relay",
      targetKind: "group",
      targetId: "grp-relay",
      title: "接力恢复",
      workspaceRoot: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const relayMsg: BotMessage = {
      id: "msg-r1",
      threadId: thread.id,
      senderKind: "bot",
      senderBotId: "eng",
      senderName: "工程师",
      content: "第一棒已完成",
      attachments: [
        {
          kind: "relay-handoff",
          fromBotId: "eng",
          toBotId: "rev",
          hop: 1,
          maxHops: 3,
          note: "交棒给审查员",
          awaitingUser: true,
        },
      ],
      status: "awaiting-user",
      hopIndex: 1,
      durationMs: 200,
      createdAt: 2,
    };

    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thread]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([relayMsg]);
    let resolveSend!: (v: SendMessageResult) => void;
    vi.spyOn(botsApi, "sendMessage").mockImplementation(
      () =>
        new Promise<SendMessageResult>((r) => {
          resolveSend = r;
        }),
    );

    renderWithProviders(
      <BotChatPage
        targetKind="group"
        bot={null}
        group={group}
        allBots={[botA, botB]}
        workspaces={[]}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("第一棒已完成")).toBeTruthy();
    });

    const continueBtn = screen.getByRole("button", { name: /继续下一跳/ });
    await userEvent.click(continueBtn);

    await waitFor(() => {
      expect(screen.getByText(/自动接力链路/)).toBeTruthy();
    });
    expect(screen.queryByText(/并行竞跑/)).toBeNull();

    resolveSend({ thread, userMessage: null, replies: [], awaitingUser: false });
  });
});
