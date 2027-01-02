import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18n from "i18next";
import zh from "@/i18n/locales/zh.json";
import { BotChatPage } from "@/components/bots/BotChatPage";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { botsApi, type BotMessage, type BotThread } from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";

const botA: RouterAgent = {
  id: "bot-a",
  name: "Bot A",
  avatar: "avatar-09",
  description: "A",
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
};

const botB: RouterAgent = {
  ...botA,
  id: "bot-b",
  name: "Bot B",
};

const threadA1: BotThread = {
  id: "th-a1",
  targetKind: "bot",
  targetId: "bot-a",
  title: "A 的旧话题",
  workspaceRoot: null,
  createdAt: 1,
  updatedAt: 1,
};

const threadACreated: BotThread = {
  id: "th-a-new",
  targetKind: "bot",
  targetId: "bot-a",
  title: "A 的新话题-串台",
  workspaceRoot: null,
  createdAt: 2,
  updatedAt: 2,
};

const threadB1: BotThread = {
  id: "th-b1",
  targetKind: "bot",
  targetId: "bot-b",
  title: "B 的当前话题",
  workspaceRoot: null,
  createdAt: 3,
  updatedAt: 3,
};

const msgA: BotMessage = {
  id: "m-a1",
  threadId: "th-a1",
  senderKind: "user",
  senderBotId: null,
  senderName: "你",
  content: "A 的历史消息",
  attachments: [],
  status: "done",
  hopIndex: 0,
  durationMs: null,
  createdAt: 1,
};

const msgB: BotMessage = {
  id: "m-b1",
  threadId: "th-b1",
  senderKind: "user",
  senderBotId: null,
  senderName: "你",
  content: "B 的重要消息",
  attachments: [],
  status: "done",
  hopIndex: 0,
  durationMs: null,
  createdAt: 3,
};

function wrap(ui: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return (
    <QueryClientProvider client={client}>
      <UpdateProvider>
        <TooltipProvider>{ui}</TooltipProvider>
      </UpdateProvider>
    </QueryClientProvider>
  );
}

describe("BotChatPage cross-target thread race", () => {
  beforeAll(() => {
    i18n.addResourceBundle("zh", "translation", zh, true, true);
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("ignores stale createThread result after switching from Bot A to Bot B", async () => {
    const user = userEvent.setup();
    vi.spyOn(botsApi, "listThreads").mockImplementation(async (_kind, id) => {
      return id === "bot-a" ? [threadA1] : [threadB1];
    });
    vi.spyOn(botsApi, "listMessages").mockImplementation(async (threadId) => {
      if (threadId === "th-a1") return [msgA];
      if (threadId === "th-b1") return [msgB];
      return [];
    });

    let resolveCreateA!: (value: BotThread) => void;
    vi.spyOn(botsApi, "createThread").mockImplementation(
      () =>
        new Promise<BotThread>((resolve) => {
          resolveCreateA = resolve;
        }),
    );

    const { rerender } = render(
      wrap(
        <BotChatPage
          targetKind="bot"
          bot={botA}
          group={null}
          allBots={[botA, botB]}
          workspaces={[]}
          onEditBot={vi.fn()}
          onEditGroup={vi.fn()}
        />,
      ),
    );

    await waitFor(() => {
      expect(screen.getByText("A 的历史消息")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "话题" }));
    await user.click(await screen.findByText("新建话题"));
    await waitFor(() => {
      expect(botsApi.createThread).toHaveBeenCalledTimes(1);
    });

    // 在 createThread 尚未 resolve 前切换到 Bot B
    rerender(
      wrap(
        <BotChatPage
          targetKind="bot"
          bot={botB}
          group={null}
          allBots={[botA, botB]}
          workspaces={[]}
          onEditBot={vi.fn()}
          onEditGroup={vi.fn()}
        />,
      ),
    );
    await waitFor(() => {
      expect(screen.getByText("B 的重要消息")).toBeInTheDocument();
    });

    // Bot A 的 createThread 现在才返回：不得清空 Bot B 的消息或污染 Bot B 的话题列表
    await act(async () => {
      resolveCreateA(threadACreated);
      await Promise.resolve();
    });

    expect(screen.getByText("B 的重要消息")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "话题" }));
    expect(screen.queryByText("A 的新话题-串台")).not.toBeInTheDocument();
  });

  it("ignores stale deleteThreads result after switching from Bot A to Bot B", async () => {
    const user = userEvent.setup();
    const threadA2: BotThread = {
      id: "th-a2",
      targetKind: "bot",
      targetId: "bot-a",
      title: "A 的第二话题",
      workspaceRoot: null,
      createdAt: 0,
      updatedAt: 0,
    };
    const threadA3: BotThread = {
      id: "th-a3",
      targetKind: "bot",
      targetId: "bot-a",
      title: "A 的第三话题",
      workspaceRoot: null,
      createdAt: -1,
      updatedAt: -1,
    };
    const threadB2: BotThread = {
      id: "th-b2",
      targetKind: "bot",
      targetId: "bot-b",
      title: "B 的第二个话题",
      workspaceRoot: null,
      createdAt: 2,
      updatedAt: 2,
    };

    vi.spyOn(botsApi, "listThreads").mockImplementation(async (_kind, id) => {
      return id === "bot-a"
        ? [threadA1, threadA2, threadA3]
        : [threadB1, threadB2];
    });
    vi.spyOn(botsApi, "listMessages").mockImplementation(async (threadId) => {
      if (threadId === "th-a1") return [msgA];
      if (threadId === "th-b1") return [msgB];
      return [];
    });

    let resolveDelete!: (value: number) => void;
    vi.spyOn(botsApi, "deleteThreads").mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          resolveDelete = resolve;
        }),
    );

    const { rerender } = render(
      wrap(
        <BotChatPage
          targetKind="bot"
          bot={botA}
          group={null}
          allBots={[botA, botB]}
          workspaces={[]}
          onEditBot={vi.fn()}
          onEditGroup={vi.fn()}
        />,
      ),
    );

    await waitFor(() => {
      expect(screen.getByText("A 的历史消息")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "话题" }));
    await user.click(await screen.findByText("清理其余 2 个话题"));
    await user.click(await screen.findByText("确认清理其余 2 个话题？"));
    await waitFor(() => {
      expect(botsApi.deleteThreads).toHaveBeenCalledWith(["th-a2", "th-a3"]);
    });

    // 在 deleteThreads 返回前切换到 Bot B（拥有 2 个话题）
    rerender(
      wrap(
        <BotChatPage
          targetKind="bot"
          bot={botB}
          group={null}
          allBots={[botA, botB]}
          workspaces={[]}
          onEditBot={vi.fn()}
          onEditGroup={vi.fn()}
        />,
      ),
    );
    await waitFor(() => {
      expect(screen.getByText("B 的重要消息")).toBeInTheDocument();
    });

    // Bot A 的 deleteThreads 迟到返回：不得清空 Bot B 的话题列表
    await act(async () => {
      resolveDelete(1);
      await Promise.resolve();
    });

    expect(await screen.findByText("B 的当前话题")).toBeInTheDocument();
    expect(screen.getByText("B 的第二个话题")).toBeInTheDocument();
  });
});
