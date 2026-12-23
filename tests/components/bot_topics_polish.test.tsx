import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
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

const leadBot: RouterAgent = {
  id: "lead",
  name: "Lead",
  avatar: "avatar-07",
  description: "主持人",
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

const now = Date.now();
const thread1: BotThread = {
  id: "thr-1",
  targetKind: "bot",
  targetId: "lead",
  title: "",
  workspaceRoot: "/Users/dev/semibot-v3",
  createdAt: now - 120_000,
  updatedAt: now - 120_000,
};
const thread2: BotThread = {
  id: "thr-2",
  targetKind: "bot",
  targetId: "lead",
  title: "你好",
  workspaceRoot: null,
  createdAt: now - 3_600_000,
  updatedAt: now - 3_600_000,
};

const msg1: BotMessage = {
  id: "m1",
  threadId: "thr-2",
  senderKind: "user",
  senderBotId: null,
  senderName: "你",
  content: "你好",
  attachments: [],
  status: "done",
  hopIndex: 0,
  durationMs: null,
  createdAt: now - 3_600_000,
};

describe("BotChatPage topic management polish", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thread1, thread2]);
    vi.spyOn(botsApi, "listMessages").mockImplementation(async (id) =>
      id === "thr-2" ? [msg1] : [],
    );
  });

  it("统一术语为「新建话题 / 新话题」，展示工作区徽标与相对时间，且空话题复用不重复新建", async () => {
    const user = userEvent.setup();
    const createSpy = vi.spyOn(botsApi, "createThread");

    renderWithQuery(
      <BotChatPage
        targetKind="bot"
        bot={leadBot}
        group={null}
        allBots={[leadBot]}
        workspaces={[]}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
      />,
    );

    await user.click(await screen.findByRole("button", { name: zh.bots.threads }));
    expect(await screen.findByText("新建话题")).toBeTruthy();
    expect(screen.getByText("新话题")).toBeTruthy();
    expect(screen.queryByText("新建对话线程")).toBeNull();
    expect(screen.queryByText("未命名对话")).toBeNull();
    expect(screen.getAllByText("semibot-v3").length).toBeGreaterThanOrEqual(2);

    await user.click(screen.getByText("新建话题"));
    expect(createSpy).not.toHaveBeenCalled();
  });

  it("支持行内重命名话题与两步确认删除（首次点击不直接硬删）", async () => {
    const user = userEvent.setup();
    const renameSpy = vi
      .spyOn(botsApi, "renameThread")
      .mockResolvedValue({ ...thread2, title: "Gmail 汇总" });
    const deleteSpy = vi.spyOn(botsApi, "deleteThread").mockResolvedValue();

    renderWithQuery(
      <BotChatPage
        targetKind="bot"
        bot={leadBot}
        group={null}
        allBots={[leadBot]}
        workspaces={[]}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
      />,
    );

    await user.click(await screen.findByRole("button", { name: zh.bots.threads }));
    const renameButtons = await screen.findAllByRole("button", {
      name: zh.bots.renameThread,
    });
    await user.click(renameButtons[1]);

    const input = await screen.findByDisplayValue("你好");
    await user.clear(input);
    await user.type(input, "Gmail 汇总{Enter}");

    await waitFor(() => {
      expect(renameSpy).toHaveBeenCalledWith("thr-2", "Gmail 汇总");
    });
    expect(await screen.findByText("Gmail 汇总")).toBeTruthy();

    const deleteButtons = screen.getAllByRole("button", {
      name: zh.common.delete,
    });
    await user.click(deleteButtons[1]);
    expect(deleteSpy).not.toHaveBeenCalled();

    const confirmBtn = await screen.findByRole("button", {
      name: zh.bots.deleteThreadConfirm,
    });
    await user.click(confirmBtn);
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith("thr-2");
    });
  });
});
