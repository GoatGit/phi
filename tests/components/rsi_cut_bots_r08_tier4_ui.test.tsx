import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { BotMarkdown } from "@/components/bots/BotMarkdown";
import { BotChatPage } from "@/components/bots/BotChatPage";
import { WorkspaceBotsMenu } from "@/components/workspace/WorkspaceBotsMenu";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  botsApi,
  type BotGroup,
  type BotMessage,
  type BotThread,
} from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import type { TaskWorkspace } from "@/lib/api/tasks";

const bots: RouterAgent[] = [
  {
    id: "pm",
    name: "产品经理",
    avatar: "avatar-09",
    description: "需求",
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
    description: "代码",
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

const arenaGroup: BotGroup = {
  id: "grp-arena",
  name: "竞跑组",
  description: "",
  avatar: "",
  mode: "arena",
  memberBotIds: ["pm", "eng"],
  leadBotId: "pm",
  maxHops: 2,
  defaultWorkspace: null,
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

describe("RSI Cut R08 (Frontend): 锁定 Tier 4 发现的 4 项 P1 交互与并发缺陷", () => {
  it("P1 #3: BotMarkdown 处理含孤立 \\r / \\u2028 的标题行不陷入死循环且正常渲染", () => {
    const tricky = "# Status\rDone\n## Next\u2028Line\n- item\u2029ok";
    render(<BotMarkdown content={tricky} />);
    expect(screen.getByText("Status")).toBeTruthy();
    expect(screen.getByText("Done")).toBeTruthy();
    expect(screen.getByText("Next")).toBeTruthy();
  });

  it("P1 #2: 带 preferredThreadId 进入后点击「新建对话线程」不会被劫持弹回旧线程", async () => {
    const oldThread: BotThread = {
      id: "thr-old",
      targetKind: "bot",
      targetId: "eng",
      title: "旧线程",
      workspaceRoot: "/Users/dev/phi",
      createdAt: 1,
      updatedAt: 10,
    };
    const createdThread: BotThread = {
      id: "thr-new",
      targetKind: "bot",
      targetId: "eng",
      title: "全新线程",
      workspaceRoot: "/Users/dev/phi",
      createdAt: 2,
      updatedAt: 20,
    };

    vi.spyOn(botsApi, "listThreads").mockResolvedValue([oldThread]);
    vi.spyOn(botsApi, "createThread").mockResolvedValue(createdThread);
    // 旧线程要有消息：空话题会被直接复用（不新建），那是另一条有意为之的行为。
    const listMsgSpy = vi
      .spyOn(botsApi, "listMessages")
      .mockImplementation(async (threadId: string) =>
        threadId === "thr-old"
          ? [
              {
                id: "msg-old-1",
                threadId: "thr-old",
                senderKind: "user",
                senderBotId: null,
                senderName: "我",
                content: "旧线程里的一条消息",
                attachments: [],
                status: "done",
                hopIndex: 0,
                durationMs: null,
                createdAt: 5,
              } as BotMessage,
            ]
          : [],
      );

    renderWithProviders(
      <BotChatPage
        targetKind="bot"
        bot={bots[1]}
        group={null}
        allBots={bots}
        workspaces={workspaces}
        preferredThreadId="thr-old"
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(listMsgSpy).toHaveBeenCalledWith("thr-old");
    });

    // 打开线程菜单点击「新建对话线程」
    const threadsBtn = screen.getByRole("button", { name: zh.bots.threads });
    await userEvent.click(threadsBtn);
    const newThreadItem = await screen.findByText(zh.bots.newThread);
    await userEvent.click(newThreadItem);

    // 必须稳定切换到新线程 thr-new，绝不弹回 thr-old
    await waitFor(() => {
      expect(listMsgSpy).toHaveBeenCalledWith("thr-new");
    });
    expect(listMsgSpy.mock.calls.at(-1)?.[0]).toBe("thr-new");
  });

  it("P1 #4: WorkspaceBotsMenu 快速切换工作区 A→B 时，慢返回的 A 响应不得覆盖 B", async () => {
    let resolveA!: (val: BotThread[]) => void;
    const promiseA = new Promise<BotThread[]>((r) => {
      resolveA = r;
    });

    const threadA: BotThread = {
      id: "thr-a",
      targetKind: "bot",
      targetId: "pm",
      title: "A项目旧线程",
      workspaceRoot: "/ws/a",
      createdAt: 1,
      updatedAt: 1,
    };
    const threadB: BotThread = {
      id: "thr-b",
      targetKind: "bot",
      targetId: "eng",
      title: "B项目新线程",
      workspaceRoot: "/ws/b",
      createdAt: 2,
      updatedAt: 2,
    };

    vi.spyOn(botsApi, "listThreadsForWorkspace").mockImplementation((root) =>
      root === "/ws/a" ? promiseA : Promise.resolve([threadB]),
    );

    const { rerender } = renderWithProviders(
      <WorkspaceBotsMenu
        workspaceRoot="/ws/a"
        bots={bots}
        groups={[arenaGroup]}
        onOpenMountedThread={vi.fn()}
        onSummonForWorkspace={vi.fn()}
      />,
    );

    // 立即切到 /ws/b
    rerender(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <UpdateProvider>
          <TooltipProvider>
            <WorkspaceBotsMenu
              workspaceRoot="/ws/b"
              bots={bots}
              groups={[arenaGroup]}
              onOpenMountedThread={vi.fn()}
              onSummonForWorkspace={vi.fn()}
            />
          </TooltipProvider>
        </UpdateProvider>
      </QueryClientProvider>,
    );

    // 先等 B 加载完，再让迟到的 A 响应回来
    const trigger = await screen.findByRole("button", {
      name: /工作区关联的 Bots/,
    });
    await waitFor(() => expect(trigger.textContent).toContain("1"));

    resolveA([threadA, { ...threadA, id: "thr-a-2" }]);
    await new Promise((r) => setTimeout(r, 30));

    // 打开菜单必须是 B 的线程，绝不能被迟到的 A 覆盖（数量仍为 1）
    expect(trigger.textContent).toContain("1");
    await userEvent.click(trigger);
    expect(await screen.findByText("B项目新线程")).toBeTruthy();
    expect(screen.queryByText("A项目旧线程")).toBeNull();
  });

  it("P1 #7: Arena 全员失败（status=error + arena-compare）仍展示各候选真实报错与重试按钮", async () => {
    const thread: BotThread = {
      id: "thr-arena-err",
      targetKind: "group",
      targetId: "grp-arena",
      title: "竞跑失败测试",
      workspaceRoot: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const failedArenaMsg: BotMessage = {
      id: "msg-arena-err",
      threadId: thread.id,
      senderKind: "bot",
      senderBotId: null,
      senderName: "竞跑组 · Arena",
      content: "所有候选均失败：bot-model-missing / sidecar timeout",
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
              model: "claude",
              content: "",
              durationMs: 0,
              error: "bot-model-missing",
            },
            {
              botId: "eng",
              botName: "工程师",
              botAvatar: "avatar-13",
              model: "codex",
              content: "",
              durationMs: 0,
              error: "sidecar timeout",
            },
          ],
        },
      ],
      status: "error",
      hopIndex: 0,
      durationMs: null,
      createdAt: 2,
    };

    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thread]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([failedArenaMsg]);

    renderWithProviders(
      <BotChatPage
        targetKind="group"
        bot={null}
        group={arenaGroup}
        allBots={bots}
        workspaces={workspaces}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
      />,
    );

    expect(await screen.findByText("bot-model-missing")).toBeTruthy();
    expect(screen.getByText("sidecar timeout")).toBeTruthy();
    expect(screen.getByRole("button", { name: zh.bots.retry })).toBeTruthy();
  });
});
