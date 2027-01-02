import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { Sidebar } from "@/components/shell/Sidebar";
import { BotChatPage } from "@/components/bots/BotChatPage";
import { GroupEditorDialog } from "@/components/bots/GroupEditorDialog";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  botIdFromView,
  botView,
  groupIdFromView,
  groupView,
  isBotChatView,
  parseView,
} from "@/lib/navigation";
import {
  botsApi,
  type BotGroup,
  type BotMessage,
  type BotThread,
} from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import type { TaskWorkspace } from "@/lib/api/tasks";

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

const sampleBots: RouterAgent[] = [
  {
    id: "pm",
    name: "产品经理",
    avatar: "avatar-09",
    description: "需求收敛与范围定义",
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

const sampleGroup: BotGroup = {
  id: "grp-review",
  name: "架构评审团",
  description: "多视角评审技术方案",
  avatar: "",
  mode: "mention",
  memberBotIds: ["pm", "eng"],
  leadBotId: "pm",
  maxHops: 2,
  defaultWorkspace: null,
  pinned: true,
  createdAt: 1,
  updatedAt: 1,
};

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
  // jsdom 没有实现 scrollIntoView
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("Global Bots & Groups Navigation + 3-Zone Sidebar + Workbench", () => {
  it("支持 bot:<id> 与 group:<id> 路由编解码往返", () => {
    expect(botView("eng")).toBe("bot:eng");
    expect(groupView("grp-review")).toBe("group:grp-review");
    expect(parseView("bot:eng")).toBe("bot:eng");
    expect(parseView("group:grp-review")).toBe("group:grp-review");
    expect(botIdFromView("bot:eng")).toBe("eng");
    expect(groupIdFromView("group:grp-review")).toBe("grp-review");
    expect(isBotChatView("bot:eng")).toBe(true);
    expect(isBotChatView("workspace:board")).toBe(false);
  });

  it("三段式侧栏在上方展示全局 Bots & 群组，点击可切换对话", async () => {
    const onSelectBot = vi.fn();
    const onSelectGroup = vi.fn();

    renderWithProviders(
      <Sidebar
        view="bot:eng"
        bots={sampleBots}
        botGroups={[sampleGroup]}
        onSelectBot={onSelectBot}
        onSelectGroup={onSelectGroup}
        workspaces={sampleWorkspaces}
        activeWorkspaceRoot={null}
        onSelectWorkspace={vi.fn()}
        onAddWorkspace={vi.fn()}
        onRemoveWorkspace={vi.fn()}
        onSelectPage={vi.fn()}
      />,
    );

    expect(screen.getByText(zh.nav.botsGroup)).toBeTruthy();
    expect(screen.getByText("架构评审团")).toBeTruthy();
    expect(screen.getByText("工程师")).toBeTruthy();

    await userEvent.click(screen.getByText("架构评审团"));
    expect(onSelectGroup).toHaveBeenCalledWith("grp-review");

    await userEvent.click(screen.getByRole("button", { name: /展开 Bots/ }));
    await userEvent.click(screen.getByText("产品经理"));
    expect(onSelectBot).toHaveBeenCalledWith("pm");
  });

  it("群组对话支持 @点名自动补全、Arena 采纳胜出方案与 Relay 人工继续下一跳", async () => {
    const thread: BotThread = {
      id: "thr-1",
      targetKind: "group",
      targetId: "grp-review",
      title: "方案评审",
      workspaceRoot: null,
      createdAt: 1,
      updatedAt: 1,
    };

    const initialMessages: BotMessage[] = [
      {
        id: "msg-arena",
        threadId: "thr-1",
        senderKind: "bot",
        senderBotId: null,
        senderName: "架构评审团 · Arena",
        content: "同题竞跑已完成",
        attachments: [
          {
            kind: "arena-compare",
            winnerBotId: null,
            worktreeArenaTaskId: null,
            candidates: [
              {
                botId: "pm",
                botName: "产品经理",
                botAvatar: "avatar-09",
                model: "claude-sonnet",
                content: "方案 A：渐进迁移",
                durationMs: 1200,
                error: null,
              },
              {
                botId: "eng",
                botName: "工程师",
                botAvatar: "avatar-13",
                model: "gpt-5",
                content: "方案 B：双轨并行",
                durationMs: 900,
                error: null,
              },
            ],
          },
        ],
        status: "done",
        hopIndex: 0,
        durationMs: null,
        createdAt: 2,
      },
      {
        id: "msg-relay",
        threadId: "thr-1",
        senderKind: "bot",
        senderBotId: "pm",
        senderName: "产品经理",
        content: "已完成第一跳需求拆解",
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
        durationMs: 500,
        createdAt: 3,
      },
    ];

    const replyHop3: BotMessage = {
      id: "msg-hop-3",
      threadId: "thr-1",
      senderKind: "bot",
      senderBotId: "eng",
      senderName: "工程师",
      content: "已承接并完成实现",
      attachments: [],
      status: "done",
      hopIndex: 1,
      durationMs: 400,
      createdAt: 4,
    };
    let persistedMessages: BotMessage[] = [...initialMessages];
    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thread]);
    vi.spyOn(botsApi, "listMessages").mockImplementation(async () => [
      ...persistedMessages,
    ]);
    const winnerSpy = vi.spyOn(botsApi, "selectArenaWinner").mockResolvedValue({
      ...initialMessages[0],
      senderBotId: "eng",
      senderName: "工程师",
      content: "方案 B：双轨并行",
      attachments: [
        {
          kind: "arena-compare",
          winnerBotId: "eng",
          worktreeArenaTaskId: null,
          candidates: (
            initialMessages[0].attachments[0] as Extract<
              BotMessage["attachments"][number],
              { kind: "arena-compare" }
            >
          ).candidates,
        },
      ],
    });
    const sendSpy = vi
      .spyOn(botsApi, "sendMessage")
      .mockImplementation(async () => {
        persistedMessages = [...persistedMessages, replyHop3];
        return {
          thread,
          userMessage: null,
          replies: [replyHop3],
          awaitingUser: false,
        };
      });

    renderWithProviders(
      <BotChatPage
        targetKind="group"
        bot={null}
        group={sampleGroup}
        allBots={sampleBots}
        workspaces={sampleWorkspaces}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("方案 B：双轨并行")).toBeTruthy();
    });

    // 1. 采纳 Arena 胜出方案（点击第二个「采纳为主线」按钮 -> 工程师）
    const adoptButtons = screen.getAllByRole("button", {
      name: zh.bots.arena.adopt,
    });
    expect(adoptButtons).toHaveLength(2);
    await userEvent.click(adoptButtons[1]);
    expect(winnerSpy).toHaveBeenCalledWith("msg-arena", "eng");
    await waitFor(() => {
      expect(screen.getByText(zh.bots.arena.adopted)).toBeTruthy();
    });

    // 2. 点击 Relay 人工接管闸门「继续下一跳」
    const continueBtn = screen.getByRole("button", {
      name: zh.bots.relay.continue,
    });
    await userEvent.click(continueBtn);
    expect(sendSpy).toHaveBeenCalledWith("thr-1", null, true, {
      attachedPaths: [],
      maxHops: 2,
      mode: "relay",
    });
    await waitFor(() => {
      expect(screen.getByText("已承接并完成实现")).toBeTruthy();
    });

    // 3. 输入 @ 唤出群成员自动补全并选中 @eng
    const composer = screen.getByPlaceholderText(
      zh.bots.composerPlaceholderMention,
    );
    await userEvent.type(composer, "@en");
    const listbox = await screen.findByRole("listbox", {
      name: zh.bots.mentionSuggestions,
    });
    expect(listbox).toBeTruthy();
    const engOption = screen.getByRole("option", { name: /工程师/ });
    await userEvent.click(engOption);
    expect((composer as HTMLTextAreaElement).value).toContain("@eng ");
  });

  it("新建群组弹窗不再要求预设协作模式，改由群聊输入框按次动态切换模式与接力跳数", async () => {
    // 1. 新建群组弹窗不应出现「协作模式」选择区
    const { unmount } = renderWithProviders(
      <GroupEditorDialog
        open
        initialGroup={null}
        bots={sampleBots}
        workspaces={sampleWorkspaces}
        onOpenChange={vi.fn()}
        onSave={vi.fn()}
      />,
    );
    expect(screen.queryByText(zh.bots.groupEditor.mode)).toBeNull();
    unmount();

    // 2. 群聊输入框可按次动态切换为同题竞跑或自动接力 3x
    const thread: BotThread = {
      id: "thr-dynamic",
      targetKind: "group",
      targetId: "grp-review",
      title: "动态模式",
      workspaceRoot: null,
      createdAt: 1,
      updatedAt: 1,
    };
    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thread]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([]);
    const sendSpy = vi.spyOn(botsApi, "sendMessage").mockResolvedValue({
      thread,
      userMessage: null,
      replies: [],
      awaitingUser: false,
    });

    renderWithProviders(
      <BotChatPage
        targetKind="group"
        bot={null}
        group={sampleGroup}
        allBots={sampleBots}
        workspaces={sampleWorkspaces}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
      />,
    );

    const arenaRadio = await screen.findByRole("radio", {
      name: zh.bots.modes.arena,
    });
    await userEvent.click(arenaRadio);
    const composer = screen.getByPlaceholderText(
      zh.bots.composerPlaceholderArena,
    );
    await userEvent.type(composer, "对比两种缓存策略");
    await userEvent.click(screen.getByRole("button", { name: zh.bots.send }));
    expect(sendSpy).toHaveBeenCalledWith(
      "thr-dynamic",
      "对比两种缓存策略",
      false,
      {
        attachedPaths: [],
        mode: "arena",
        maxHops: undefined,
      },
    );

    // 再切到自动接力并把跳数调成 3x
    const relayRadio = screen.getByRole("radio", {
      name: zh.bots.modes.relay,
    });
    await userEvent.click(relayRadio);
    const hopSelect = screen.getByLabelText(zh.bots.composerMaxHopsLabel);
    await userEvent.selectOptions(hopSelect, "3");
    await userEvent.type(composer, "按方案落地");
    await userEvent.click(screen.getByRole("button", { name: zh.bots.send }));
    expect(sendSpy).toHaveBeenLastCalledWith(
      "thr-dynamic",
      "按方案落地",
      false,
      {
        attachedPaths: [],
        mode: "relay",
        maxHops: 3,
      },
    );
  });

  it("点击「@点名」直接弹出成员选择框，点击「同题竞跑」弹出多选 Bot 框并透传 contenderBotIds", async () => {
    const threeBots: RouterAgent[] = [
      ...sampleBots,
      {
        ...sampleBots[1],
        id: "agent-uwyfe5",
        name: "文档调研员",
        avatar: "avatar-07",
        appId: "antigravity",
      },
    ];
    const threeGroup: BotGroup = {
      ...sampleGroup,
      id: "grp-three",
      memberBotIds: ["pm", "eng", "agent-uwyfe5"],
      leadBotId: "pm",
    };
    const thread: BotThread = {
      id: "thr-pickers",
      targetKind: "group",
      targetId: "grp-three",
      title: "选人弹层测试",
      workspaceRoot: null,
      createdAt: 1,
      updatedAt: 1,
    };

    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thread]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([]);
    const sendSpy = vi.spyOn(botsApi, "sendMessage").mockResolvedValue({
      thread,
      userMessage: null,
      replies: [],
      awaitingUser: false,
    });

    renderWithProviders(
      <BotChatPage
        targetKind="group"
        bot={null}
        group={threeGroup}
        allBots={threeBots}
        workspaces={sampleWorkspaces}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
      />,
    );

    // 1. 点击「@点名」直接弹出成员选择框；旧随机 id（agent-uwyfe5）对外展示并插入可读名称 @文档调研员
    const mentionRadio = await screen.findByRole("radio", {
      name: zh.bots.modes.mention,
    });
    await userEvent.click(mentionRadio);
    const mentionDialog = await screen.findByRole("dialog", {
      name: zh.bots.mentionPickerTitle,
    });
    expect(mentionDialog).toBeTruthy();
    expect(within(mentionDialog).queryByText("@agent-uwyfe5")).toBeNull();
    expect(within(mentionDialog).getByText("@文档调研员")).toBeTruthy();

    const qaBtn = within(mentionDialog).getByRole("button", {
      name: /文档调研员/,
    });
    await userEvent.click(qaBtn);
    const composer = screen.getByPlaceholderText(
      zh.bots.composerPlaceholderMention,
    ) as HTMLTextAreaElement;
    expect(composer.value).toContain("@文档调研员 ");

    // 2. 点击「同题竞跑」直接弹出多选 Bot 框，取消勾选「工程师」仅让 pm + agent-uwyfe5 竞跑
    const arenaRadio = screen.getByRole("radio", {
      name: zh.bots.modes.arena,
    });
    await userEvent.click(arenaRadio);
    const arenaDialog = await screen.findByRole("dialog", {
      name: zh.bots.arenaPickerTitle,
    });
    expect(arenaDialog).toBeTruthy();

    const engCheckbox = screen.getByRole("checkbox", { name: /工程师/ });
    expect(engCheckbox.getAttribute("aria-checked")).toBe("true");
    await userEvent.click(engCheckbox);
    expect(engCheckbox.getAttribute("aria-checked")).toBe("false");

    // 剩余 2 位时受最小 2 人保护（不可继续取消勾选）
    const pmCheckbox = screen.getByRole("checkbox", { name: /产品经理/ });
    expect((pmCheckbox as HTMLButtonElement).disabled).toBe(true);

    await userEvent.click(
      screen.getByRole("button", { name: zh.bots.arenaPickerDone }),
    );
    expect(
      screen.queryByRole("dialog", { name: zh.bots.arenaPickerTitle }),
    ).toBeNull();

    // 发送时应携带自定义 contenderBotIds: ["pm", "agent-uwyfe5"]
    await userEvent.clear(composer);
    await userEvent.type(composer, "对比架构方案");
    await userEvent.click(screen.getByRole("button", { name: zh.bots.send }));
    expect(sendSpy).toHaveBeenLastCalledWith(
      "thr-pickers",
      "对比架构方案",
      false,
      {
        attachedPaths: [],
        mode: "arena",
        maxHops: undefined,
        contenderBotIds: ["pm", "agent-uwyfe5"],
      },
    );
  });
});
