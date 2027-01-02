import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { BotChatPage } from "@/components/bots/BotChatPage";
import { BotEditorDialog } from "@/components/bots/BotEditorDialog";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  botsApi,
  LEAD_BOT_ID,
  type BotMessage,
  type BotThread,
} from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";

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

const leadBot: RouterAgent = {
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

describe("RSI Architecture R04: 五位一体工作台（引擎目录状态 + 执行溯源 + Lead 群主标识）", () => {
  it("输入框引擎下拉展示各引擎实时模型与未配置状态，消息头展示执行溯源（引擎/模型/节点）", async () => {
    const thread: BotThread = {
      id: "thr-prov",
      targetKind: "bot",
      targetId: LEAD_BOT_ID,
      title: "溯源验证",
      workspaceRoot: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const msg: BotMessage = {
      id: "msg-prov-1",
      threadId: thread.id,
      senderKind: "bot",
      senderBotId: LEAD_BOT_ID,
      senderName: "Lead",
      content: "已完成跨机架构梳理。",
      attachments: [
        {
          kind: "execution-meta",
          nodeId: "node-abc123",
          nodeName: "MacBook-Pro-M4",
          engineId: "codex",
          model: "GLM-5.3-Flash",
          workspaceKey: "git:github.com/acme/phi",
        },
      ],
      status: "done",
      hopIndex: 0,
      durationMs: 1200,
      createdAt: 2,
    };

    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thread]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([msg]);
    vi.spyOn(botsApi, "engineCatalog").mockResolvedValue([
      {
        id: "claude",
        label: "Claude Code",
        activeModel: "claude-sonnet-4-5",
        availableModels: ["claude-sonnet-4-5"],
        configured: true,
        nodeId: "node-abc123",
      },
      {
        id: "codex",
        label: "Codex",
        activeModel: "GLM-5.3-Flash",
        availableModels: ["GLM-5.3-Flash"],
        configured: true,
        nodeId: "node-abc123",
      },
      {
        id: "gemini",
        label: "Gemini CLI",
        activeModel: null,
        availableModels: [],
        configured: false,
        nodeId: "node-abc123",
      },
      {
        id: "antigravity",
        label: "Antigravity",
        activeModel: null,
        availableModels: [],
        configured: false,
        nodeId: "node-abc123",
      },
      {
        id: "opencode",
        label: "OpenCode",
        activeModel: null,
        availableModels: [],
        configured: false,
        nodeId: "node-abc123",
      },
    ]);

    renderWithProviders(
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

    // 1. 消息头展示执行溯源胶囊（Codex · GLM-5.3-Flash + 节点 tooltip）
    await waitFor(() => {
      const badge = screen.getByTitle(/MacBook-Pro-M4/);
      expect(badge.textContent).toContain("Codex");
      expect(badge.textContent).toContain("GLM-5.3-Flash");
    });

    // 2. 点击输入框引擎胶囊，下拉项直接显示每个引擎当前跟随模型或「未配置」
    const trigger = screen.getByRole("button", {
      name: "切换当前 Bot 底层引擎",
    });
    await userEvent.click(trigger);

    const claudeItem = await screen.findByRole("menuitemradio", {
      name: /Claude Code/,
    });
    expect(claudeItem.textContent).toContain("未接路由");
    const codexModelItem = screen.getByRole("menuitemradio", {
      name: "GLM-5.3-Flash",
    });
    expect(codexModelItem).toBeTruthy();
    const geminiItem = screen.getByRole("menuitem", { name: /Gemini CLI/ });
    expect(geminiItem).toBeDisabled();
    expect(geminiItem.textContent).toContain("未配置");
  });

  it("BotEditorDialog 编辑内置 Lead Bot 时展示群主身份徽标", () => {
    vi.spyOn(botsApi, "engineCatalog").mockResolvedValue([]);
    render(
      <BotEditorDialog
        open
        initialBot={leadBot}
        onOpenChange={vi.fn()}
        onSave={vi.fn(async (b) => b)}
      />,
    );
    expect(screen.getByText("群主")).toBeTruthy();
  });
});
