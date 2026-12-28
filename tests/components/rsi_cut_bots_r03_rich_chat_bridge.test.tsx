import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { BotChatPage } from "@/components/bots/BotChatPage";
import { BotMarkdown } from "@/components/bots/BotMarkdown";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { botsApi, type BotGroup, type BotMessage, type BotThread } from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import type { TaskDetail, TaskWorkspace } from "@/lib/api/tasks";

const sampleBots: RouterAgent[] = [
  {
    id: "pm",
    name: "产品经理",
    avatar: "avatar-09",
    description: "需求收敛",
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
    description: "实现与测试",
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

const relayGroup: BotGroup = {
  id: "grp-relay",
  name: "需求到实现接力组",
  description: "PM 到工程师自动接力",
  avatar: "",
  mode: "relay",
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
    statuses: ["To Do", "In Progress", "Done"],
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

describe("RSI Cut R03: 富文本代码卡片、一键沉淀记忆、升格任务卡与 Relay 人工纠偏", () => {
  it("BotMarkdown 安全渲染标题、列表与代码块并提供复制按钮，且拒绝 HTML/XSS 注入", () => {
    const md = [
      "## 核心改动",
      "- 修复并发锁竞争",
      "",
      "```ts",
      "const safe = true;",
      "```",
      "",
      "<script>window.__xss = 1;</script>",
    ].join("\n");

    const { container } = render(<BotMarkdown content={md} />);
    expect(screen.getByText("核心改动")).toBeTruthy();
    expect(screen.getByText("修复并发锁竞争")).toBeTruthy();
    expect(screen.getByText("ts")).toBeTruthy();
    expect(screen.getByText("const safe = true;")).toBeTruthy();
    expect(container.querySelector("script")).toBeNull();
  });

  it("已挂载工作区的回复支持一键升格为任务卡、一键沉淀双层记忆，以及 Relay 纠偏续跑与结束", async () => {
    const mountedThread: BotThread = {
      id: "thr-mounted",
      targetKind: "group",
      targetId: "grp-relay",
      title: "接力开发",
      workspaceRoot: "/Users/dev/phi",
      createdAt: 1,
      updatedAt: 1,
    };

    const messages: BotMessage[] = [
      {
        id: "msg-1",
        threadId: "thr-mounted",
        senderKind: "bot",
        senderBotId: "pm",
        senderName: "产品经理",
        content: "## 建议方案\n- 增加双层记忆隔离\n- 补充边界测试",
        attachments: [
          {
            kind: "relay-handoff",
            fromBotId: "pm",
            toBotId: "eng",
            hop: 2,
            maxHops: 2,
            note: "交接给工程师落地",
            awaitingUser: true,
          },
        ],
        status: "awaiting-user",
        hopIndex: 2,
        durationMs: 650,
        createdAt: 2,
      },
    ];

    vi.spyOn(botsApi, "listThreads").mockResolvedValue([mountedThread]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue(messages);

    const promoteSpy = vi
      .spyOn(botsApi, "promoteToTask")
      .mockResolvedValue({
        task: {
          id: "TASK-9",
          title: "建议方案",
          status: "To Do",
          assignees: ["pm"],
          labels: ["from-bot"],
        },
      } as unknown as TaskDetail);

    const appendMemSpy = vi
      .spyOn(botsApi, "appendMemory")
      .mockResolvedValue({
        botId: "pm",
        globalPersona: "",
        globalMemory: "",
        globalDir: "",
        workspaceRoot: "/Users/dev/phi",
        workspacePersona: "",
        workspaceMemory: "ok",
        workspaceDir: "/Users/dev/phi/.phi/agents/pm",
      });

    const sendSpy = vi.spyOn(botsApi, "sendMessage").mockResolvedValue({
      thread: mountedThread,
      userMessage: null,
      replies: [],
      awaitingUser: false,
    });

    const dismissSpy = vi
      .spyOn(botsApi, "dismissRelayAwaiting")
      .mockResolvedValue(1);

    renderWithProviders(
      <BotChatPage
        targetKind="group"
        bot={null}
        group={relayGroup}
        allBots={sampleBots}
        workspaces={workspaces}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
        onOpenWorkspaceBoard={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("建议方案")).toBeTruthy();
    });

    // 1. 消息底部操作栏严格 3 项：复制 / 引用追问 / 提炼为任务（已移除手动记忆写入按钮）
    const distillBtn = screen.getByRole("button", { name: /提炼为任务/ });
    expect(distillBtn).toBeTruthy();
    expect(screen.queryByRole("button", { name: /写入工作区记忆/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /写入全局记忆/ })).toBeNull();
    await userEvent.click(distillBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /创建并执行/ })).toBeTruthy();
    });
    // suppress unused spies after v2.0.3 distill & auto-memory redesign
    void promoteSpy;
    void appendMemSpy;

    // 2. Relay 人工纠偏输入框 + 带着纠偏继续下一跳
    const steerInput = screen.getByPlaceholderText(/纠偏/);
    await userEvent.type(steerInput, "先补边界测试再改 UI");
    const continueBtn = screen.getByRole("button", { name: /继续下一跳/ });
    await userEvent.click(continueBtn);
    expect(sendSpy).toHaveBeenCalledWith(
      "thr-mounted",
      "先补边界测试再改 UI",
      true,
      { attachedPaths: [], maxHops: 2, mode: "relay" },
    );

    // 4. 手动结束本轮接力
    const dismissBtn = screen.getByRole("button", { name: /结束接力/ });
    await userEvent.click(dismissBtn);
    expect(dismissSpy).toHaveBeenCalledWith("thr-mounted");
  });
});
