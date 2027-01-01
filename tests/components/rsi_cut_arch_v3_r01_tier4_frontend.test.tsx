import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { BotMemoryDialog } from "@/components/bots/BotMemoryDialog";
import { BotEditorDialog } from "@/components/bots/BotEditorDialog";
import { BotChatPage } from "@/components/bots/BotChatPage";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  botsApi,
  LEAD_BOT_ID,
  type BotDualMemory,
  type BotMessage,
  type BotThread,
} from "@/lib/api/bots";
import { superAgentApi, type RouterAgent } from "@/lib/api/superAgent";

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

const sampleBot: RouterAgent = {
  id: LEAD_BOT_ID,
  name: "Lead",
  avatar: "avatar-05",
  description: "默认群主",
  appId: "codex",
  prompt: "统筹协调",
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

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("RSI Architecture v3 R01 (Tier 4 Frontend Hardening)", () => {
  it("P1-3: 局部保存失败时（全局成功、工作区失败）仅清除全局脏状态并保留工作区草稿，避免重复写与状态失真", async () => {
    const initial: BotDualMemory = {
      botId: "bot-a",
      workspaceRoot: "/repo/phi",
      globalDir: "/home/.phi/bots/bot-a",
      workspaceDir: "/repo/phi/.phi/bots/bot-a",
      globalPersona: "",
      globalMemory: "旧全局经验",
      workspacePersona: "",
      workspaceMemory: "旧工作区规范",
      injectLimit: 4000,
    };
    vi.spyOn(botsApi, "getMemory").mockResolvedValue(initial);
    const saveSpy = vi
      .spyOn(botsApi, "saveMemory")
      .mockImplementationOnce(async (_id, _scope, _ws, persona, memory) => ({
        ...initial,
        globalPersona: persona.trim(),
        globalMemory: memory.trim(),
      }))
      .mockRejectedValueOnce(new Error("workspace-readonly"));

    render(
      <BotMemoryDialog
        open
        botId="bot-a"
        botName="架构师"
        workspaceRoot="/repo/phi"
        onOpenChange={vi.fn()}
      />,
    );

    const textarea = await screen.findByLabelText("长期经验（memory.md）");
    await userEvent.clear(textarea);
    await userEvent.type(textarea, "  新全局规范  ");

    const wsTab = screen.getByRole("tab", { name: /工作区叠加记忆/ });
    await userEvent.click(wsTab);
    const wsTextarea = screen.getByLabelText("长期经验（memory.md）");
    await userEvent.clear(wsTextarea);
    await userEvent.type(wsTextarea, "新工作区规则");

    const saveBtn = screen.getByRole("button", { name: "保存" });
    await userEvent.click(saveBtn);

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledTimes(2);
    });

    // 全局已成功保存，再次点击保存时绝不重复提交 global，仅重试 workspace
    saveSpy.mockResolvedValueOnce({
      ...initial,
      globalMemory: "新全局规范",
      workspaceMemory: "新工作区规则",
    });

    expect(saveBtn).not.toBeDisabled();
    await userEvent.click(saveBtn);

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledTimes(3);
    });
    expect(saveSpy).toHaveBeenNthCalledWith(
      3,
      "bot-a",
      "workspace",
      "/repo/phi",
      "",
      "新工作区规则",
    );
  });

  it("P1-3: 切换 Bot 且新 Bot 加载失败时必须清空上一个 Bot 记忆并禁用保存，严防跨 Bot 串写", async () => {
    const botAMemory: BotDualMemory = {
      botId: "bot-a",
      workspaceRoot: null,
      globalDir: "/home/.phi/bots/bot-a",
      workspaceDir: null,
      globalPersona: "",
      globalMemory: "BOT_A_SECRET_MEMORY",
      workspacePersona: "",
      workspaceMemory: "",
      injectLimit: 4000,
    };
    vi.spyOn(botsApi, "getMemory")
      .mockResolvedValueOnce(botAMemory)
      .mockRejectedValueOnce(new Error("disk-io-error"));

    const { rerender } = render(
      <BotMemoryDialog
        open
        botId="bot-a"
        botName="Bot A"
        workspaceRoot={null}
        onOpenChange={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(
        (screen.getByLabelText("长期经验（memory.md）") as HTMLTextAreaElement)
          .value,
      ).toBe("BOT_A_SECRET_MEMORY");
    });

    // 关闭再切换到 Bot B，Bot B 加载失败
    rerender(
      <BotMemoryDialog
        open={false}
        botId="bot-a"
        botName="Bot A"
        workspaceRoot={null}
        onOpenChange={vi.fn()}
      />,
    );
    rerender(
      <BotMemoryDialog
        open
        botId="bot-b"
        botName="Bot B"
        workspaceRoot={null}
        onOpenChange={vi.fn()}
      />,
    );

    // 等待第二次加载完成（不再显示加载中）后，绝不能回显 Bot A 的残留记忆，且保存按钮保持禁用
    await waitFor(() => {
      expect(screen.queryByText("加载中...")).toBeNull();
      expect(screen.queryByText(/loading/i)).toBeNull();
    });
    expect(screen.queryByDisplayValue("BOT_A_SECRET_MEMORY")).toBeNull();
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
  });

  it("P2-4: BotEditorDialog 消费 engineCatalog SSOT，BotChatPage 空白 model 不渲染孤立分隔符且 nodeName 缺失回退 nodeId", async () => {
    // 1. BotEditorDialog 当 agentModels 返回空列表时仍从 engineCatalog 读取有效模型（与 Chat 页一致）
    vi.spyOn(superAgentApi, "agentModels").mockResolvedValue({
      models: [],
      overridable: false,
    });
    const catalogSpy = vi.spyOn(botsApi, "engineCatalog").mockResolvedValue([
      {
        id: "codex",
        label: "Codex",
        activeModel: "GLM-5.3-Flash",
        availableModels: [],
        configured: true,
        nodeId: "node-local-1",
      },
    ]);

    render(
      <BotEditorDialog
        open
        initialBot={sampleBot}
        onOpenChange={vi.fn()}
        onSave={vi.fn(async (b) => b)}
      />,
    );

    await waitFor(() => {
      expect(catalogSpy).toHaveBeenCalled();
      expect(screen.getByText(/GLM-5\.3-Flash/)).toBeTruthy();
    });

    // 2. BotChatPage ExecutionMeta：model 为空白串时不渲染孤立 "·"，nodeName 为空时回退 nodeId
    const thread: BotThread = {
      id: "thr-empty-model",
      targetKind: "bot",
      targetId: LEAD_BOT_ID,
      title: "边界验证",
      workspaceRoot: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const msg: BotMessage = {
      id: "msg-empty-model",
      threadId: thread.id,
      senderKind: "bot",
      senderBotId: LEAD_BOT_ID,
      senderName: "Lead",
      content: "回复内容",
      attachments: [
        {
          kind: "execution-meta",
          nodeId: "node-fallback-99",
          nodeName: "   ",
          engineId: "codex",
          model: "   ",
          workspaceKey: null,
        },
      ],
      status: "done",
      hopIndex: 0,
      durationMs: 300,
      createdAt: 2,
    };
    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thread]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([msg]);

    renderWithProviders(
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

    await waitFor(() => {
      const badge = screen.getByTitle(/node-fallback-99/);
      expect(badge.textContent).toContain("Codex");
      expect(badge.textContent).not.toContain("·");
    });
  });
});
