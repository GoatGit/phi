import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import zh from "@/i18n/locales/zh.json";
import { BotChatPage } from "@/components/bots/BotChatPage";
import { botsApi, type BotMessage, type BotThread } from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";

const renderWithQuery = (ui: React.ReactElement) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {ui}
    </QueryClientProvider>,
  );

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
});

const sampleBot: RouterAgent = {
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
};

const sampleThread: BotThread = {
  id: "thr-1",
  targetKind: "bot",
  targetId: "pm",
  title: "测试会话",
  workspaceRoot: null,
  createdAt: 1,
  updatedAt: 1,
};

const makeMsg = (over: Partial<BotMessage> & { id: string }): BotMessage => ({
  threadId: "thr-1",
  senderKind: "bot",
  senderBotId: "pm",
  senderName: "产品经理",
  content: "reply",
  attachments: [],
  status: "done",
  hopIndex: 0,
  durationMs: null,
  createdAt: 1,
  ...over,
});

describe("Super RSI Boutique R02: BotChatPage retry, scroll pinning, and clipboard honesty", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(botsApi, "listThreads").mockResolvedValue([sampleThread]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([]);
    vi.spyOn(botsApi, "sendMessage").mockResolvedValue({
      thread: sampleThread,
      userMessage: makeMsg({ id: "u-new", senderKind: "user", senderBotId: null, content: "ok" }),
      replies: [makeMsg({ id: "b-new", content: "done" })],
      awaitingUser: false,
    });
  });

  it("R2-1: 点击失败消息气泡的「重试」必须重发该失败回复之前的用户提问（Prompt A），而非线程末尾的 Prompt B", async () => {
    const user = userEvent.setup();
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([
      makeMsg({ id: "u1", senderKind: "user", senderBotId: null, content: "Prompt A" }),
      makeMsg({ id: "b1", status: "error", content: "上游超时" }),
      makeMsg({ id: "u2", senderKind: "user", senderBotId: null, content: "Prompt B" }),
      makeMsg({ id: "b2", status: "done", content: "好的，已处理 B" }),
    ]);
    const sendSpy = vi.spyOn(botsApi, "sendMessage");

    renderWithQuery(
      <BotChatPage
        targetKind="bot"
        bot={sampleBot}
        group={null}
        allBots={[sampleBot]}
        workspaces={[]}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
      />,
    );

    const retryBtn = await screen.findByRole("button", { name: zh.common.retry });
    await user.click(retryBtn);

    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });
    expect(sendSpy.mock.calls[0]?.[0]).toBe("thr-1");
    expect(sendSpy.mock.calls[0]?.[1]).toBe("Prompt A");
  });

  it("R2-2: 用户向上滚动浏览历史消息时，显示可点击的回到底部按钮并仅在点击时滚动到底部", async () => {
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;

    const { container } = renderWithQuery(
      <BotChatPage
        targetKind="bot"
        bot={sampleBot}
        group={null}
        allBots={[sampleBot]}
        workspaces={[]}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
      />,
    );

    await screen.findByPlaceholderText(/产品经理/);
    scrollIntoViewSpy.mockClear();

    const scroller = container.querySelector(".overflow-y-auto");
    expect(scroller).toBeTruthy();
    Object.defineProperty(scroller!, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(scroller!, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(scroller!, "scrollTop", { value: 100, writable: true, configurable: true });

    fireEvent.scroll(scroller!);

    const jumpBtn = await screen.findByRole("button", { name: /到底部|bottom/i });
    expect(jumpBtn).toBeTruthy();

    fireEvent.click(jumpBtn);
    expect(scrollIntoViewSpy).toHaveBeenCalled();
  });

  it("R2-3: 剪贴板写入失败时，不误报「已复制」状态", async () => {
    const user = userEvent.setup();
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([
      makeMsg({ id: "u1", senderKind: "user", senderBotId: null, content: "Hi" }),
      makeMsg({ id: "b1", status: "done", content: "Hello world" }),
    ]);

    const writeText = vi.fn().mockRejectedValue(new Error("permission denied"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    renderWithQuery(
      <BotChatPage
        targetKind="bot"
        bot={sampleBot}
        group={null}
        allBots={[sampleBot]}
        workspaces={[]}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
      />,
    );

    const copyBtn = await screen.findByRole("button", { name: zh.bots.actions.copy });
    await user.click(copyBtn);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("Hello world");
    });
    expect(screen.queryByText(zh.bots.actions.copied)).toBeNull();
  });
});
