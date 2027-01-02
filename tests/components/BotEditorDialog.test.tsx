import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { BotEditorDialog } from "@/components/bots/BotEditorDialog";
import { BOT_PROMPT_TEMPLATES } from "@/components/bots/botPromptTemplates";
import { GroupEditorDialog } from "@/components/bots/GroupEditorDialog";
import { BotChatPage } from "@/components/bots/BotChatPage";
import { Sidebar } from "@/components/shell/Sidebar";
import {
  agentAvatarKey,
  agentAvatarSource,
  isAgentAvatarKey,
} from "@/components/tasks/AgentAvatar";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  botsApi,
  LEAD_BOT_ID,
  type BotGroup,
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

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("BotEditorDialog 极简四要素编辑与输入框交互式底层引擎切换", () => {
  it("仅保留头像、名称、底层引擎与提示词，模型严格跟随引擎且保存时清空独立 model 覆盖", async () => {
    vi.spyOn(superAgentApi, "agentModels").mockImplementation(async (appId) =>
      appId === "codex"
        ? { models: ["gpt-5.3-codex"], overridable: true }
        : { models: ["claude-sonnet-4-5"], overridable: true },
    );
    const onSave = vi.fn(async (bot: RouterAgent) => ({
      ...bot,
      id: "saved-1",
    }));
    const onOpenChange = vi.fn();

    const legacyBot: RouterAgent = {
      id: "doc-researcher",
      name: "文档调研员",
      avatar: "avatar-03",
      description: "调研网上信息",
      appId: "claude",
      prompt: "",
      model: "GLM-5.3-Flash",
      arguments: [],
      outcome: "",
      boundary: "不臆造未核实事实",
      askUserWhen: [],
      steps: [],
      constraints: [],
      completion: { result: "", evidence: [] },
      pinned: true,
      defaultWorkspace: "/ws/old",
    };

    const { container } = render(
      <BotEditorDialog
        open
        initialBot={legacyBot}
        onOpenChange={onOpenChange}
        onSave={onSave}
      />,
    );

    expect(container.querySelector("select")).toBeNull();
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    expect(screen.queryByLabelText(/模型覆盖/)).toBeNull();
    expect(screen.queryByLabelText(/能力边界/)).toBeNull();

    const promptBox = screen.getByLabelText(
      "角色提示词",
    ) as HTMLTextAreaElement;
    expect(promptBox.value).toContain("调研网上信息");
    expect(promptBox.value).toContain("不臆造未核实事实");

    await userEvent.click(screen.getByRole("radio", { name: "Codex" }));
    await waitFor(() => {
      expect(screen.getByText(/gpt-5\.3-codex/)).toBeTruthy();
    });

    await userEvent.click(screen.getByRole("button", { name: "头像" }));
    await userEvent.click(screen.getByRole("option", { name: "avatar-12" }));
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1);
    });
    const savedArg = onSave.mock.calls[0][0];
    expect(savedArg.appId).toBe("codex");
    expect(savedArg.avatar).toBe("avatar-12");
    expect(savedArg.model).toBe("");
    expect(savedArg.boundary).toBe("");
  });

  it("单聊输入框左下角引擎胶囊可点击切换当前 Bot 底层引擎并持久化", async () => {
    const bot: RouterAgent = {
      id: "doc-1",
      name: "文档调研员",
      avatar: "avatar-03",
      description: "",
      appId: "codex",
      prompt: "调研专家",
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
    const thread: BotThread = {
      id: "thr-engine-bot",
      targetKind: "bot",
      targetId: bot.id,
      title: "引擎切换",
      workspaceRoot: null,
      createdAt: 1,
      updatedAt: 1,
    };
    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thread]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([]);
    vi.spyOn(botsApi, "engineCatalog").mockResolvedValue([
      {
        id: "codex",
        label: "Codex",
        activeModel: "gpt-5.3-codex",
        availableModels: [],
        configured: true,
        nodeId: "local",
      },
      {
        id: "gemini",
        label: "Gemini CLI",
        activeModel: "gemini-2.5-pro",
        availableModels: [],
        configured: true,
        nodeId: "local",
      },
    ]);
    vi.spyOn(superAgentApi, "agentModels").mockImplementation(async (appId) =>
      appId === "gemini"
        ? { models: ["gemini-2.5-pro"], overridable: true }
        : { models: ["GLM-5.3-Flash"], overridable: true },
    );
    const onUpdateBotEngine = vi.fn(async () => undefined);

    renderWithProviders(
      <BotChatPage
        targetKind="bot"
        bot={bot}
        group={null}
        allBots={[bot]}
        workspaces={[]}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
        onUpdateBotEngine={onUpdateBotEngine}
      />,
    );

    const trigger = await screen.findByRole("button", {
      name: "切换当前 Bot 底层引擎",
    });
    expect(trigger.textContent).toContain("Codex");

    await userEvent.click(trigger);
    expect(
      await screen.findByRole("menuitem", { name: "Claude Code" }),
    ).toBeDisabled();
    const geminiItem = await screen.findByRole("menuitemradio", {
      name: "Gemini CLI",
    });
    await userEvent.click(geminiItem);

    await waitFor(() => {
      expect(onUpdateBotEngine).toHaveBeenCalledWith(
        { ...bot, reasoningEffort: null },
        "gemini",
        null,
      );
    });
    expect(trigger.textContent).toContain("Gemini CLI");
  });

  it("引擎存在多个可用模型时，可通过二级菜单直接切换底层引擎与具体模型", async () => {
    const bot: RouterAgent = {
      id: "bot-submenu",
      name: "架构师",
      avatar: "avatar-01",
      description: "",
      appId: "codex",
      prompt: "",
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
    const thread: BotThread = {
      id: "thr-submenu",
      targetKind: "bot",
      targetId: bot.id,
      title: "二级菜单切换模型",
      workspaceRoot: null,
      createdAt: 1,
      updatedAt: 1,
    };
    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thread]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([]);
    vi.spyOn(botsApi, "engineCatalog").mockResolvedValue([
      {
        id: "claude",
        label: "Claude Code",
        activeModel: "claude-opus-4-6",
        availableModels: ["claude-opus-4-6", "claude-sonnet-4-6"],
        configured: true,
        nodeId: "local",
      },
      {
        id: "codex",
        label: "Codex",
        activeModel: "gpt-5.3-codex",
        availableModels: [],
        configured: true,
        nodeId: "local",
      },
    ]);
    vi.spyOn(superAgentApi, "agentModels").mockResolvedValue({
      models: ["gpt-5.3-codex"],
      overridable: true,
    });
    const onUpdateBotEngine = vi.fn(async () => undefined);

    renderWithProviders(
      <BotChatPage
        targetKind="bot"
        bot={bot}
        group={null}
        allBots={[bot]}
        workspaces={[]}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
        onUpdateBotEngine={onUpdateBotEngine}
      />,
    );

    const trigger = await screen.findByRole("button", {
      name: "切换当前 Bot 底层引擎",
    });
    await userEvent.click(trigger);

    const claudeItem = await screen.findByRole("menuitemradio", {
      name: "Claude Code",
    });
    await userEvent.click(claudeItem);

    const sonnetItem = await screen.findByRole("menuitemradio", {
      name: "claude-sonnet-4-6",
    });
    await userEvent.click(sonnetItem);

    await waitFor(() => {
      expect(onUpdateBotEngine).toHaveBeenCalledWith(
        { ...bot, reasoningEffort: null },
        "claude",
        "claude-sonnet-4-6",
      );
    });
    expect(trigger.textContent).toContain("Claude Code");
    expect(trigger.textContent).toContain("claude-sonnet-4-6");
  });

  it("群组未显式指定 Bot 时，输入框引擎选择器默认指向群组 Lead Bot 且可直接切换底层引擎", async () => {
    const leadBot: RouterAgent = {
      id: "lead-1",
      name: "架构师",
      avatar: "avatar-05",
      description: "",
      appId: "claude",
      prompt: "",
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
    const memberBot: RouterAgent = {
      ...leadBot,
      id: "eng-2",
      name: "工程师",
      appId: "codex",
    };
    const group: BotGroup = {
      id: "grp-lead-engine",
      name: "方案评审团",
      description: "",
      avatar: "",
      mode: "mention",
      memberBotIds: [leadBot.id, memberBot.id],
      leadBotId: null, // 未显式指定时默认首成员作为 Lead Bot
      maxHops: 2,
      defaultWorkspace: null,
      pinned: true,
      createdAt: 1,
      updatedAt: 1,
    };
    const thread: BotThread = {
      id: "thr-engine-grp",
      targetKind: "group",
      targetId: group.id,
      title: "群组引擎切换",
      workspaceRoot: null,
      createdAt: 1,
      updatedAt: 1,
    };
    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thread]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([]);
    vi.spyOn(botsApi, "engineCatalog").mockResolvedValue([
      {
        id: "claude",
        label: "Claude Code",
        activeModel: "claude-opus-4-6",
        availableModels: ["claude-opus-4-6"],
        configured: true,
        nodeId: "local",
      },
      {
        id: "codex",
        label: "Codex",
        activeModel: "gpt-5.3-codex",
        availableModels: [],
        configured: true,
        nodeId: "local",
      },
    ]);
    vi.spyOn(superAgentApi, "agentModels").mockResolvedValue({
      models: ["gpt-5.3-codex"],
      overridable: true,
    });
    const onUpdateBotEngine = vi.fn(async () => undefined);

    renderWithProviders(
      <BotChatPage
        targetKind="group"
        bot={null}
        group={group}
        allBots={[leadBot, memberBot]}
        workspaces={[]}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
        onUpdateBotEngine={onUpdateBotEngine}
      />,
    );

    const trigger = await screen.findByRole("button", {
      name: "切换当前 Bot 底层引擎",
    });
    await waitFor(() => {
      expect(trigger.textContent).toContain("架构师");
      expect(trigger.textContent).toContain("Claude Code");
    });

    await userEvent.click(trigger);
    const codexItem = await screen.findByRole("menuitemradio", {
      name: "Codex",
    });
    await userEvent.click(codexItem);

    await waitFor(() => {
      expect(onUpdateBotEngine).toHaveBeenCalledWith(
        { ...leadBot, reasoningEffort: null },
        "codex",
        null,
      );
    });
    expect(trigger.textContent).toContain("Codex");
  });

  it("未显式存过 avatar 的旧 Bot 点开编辑弹窗时，头像与侧栏/对话页按 id 派生的头像完全一致", () => {
    vi.spyOn(superAgentApi, "agentModels").mockResolvedValue({
      models: [],
      overridable: true,
    });
    const botWithDerivedAvatar: RouterAgent = {
      id: "doc-researcher-derived",
      name: "文档调研员",
      avatar: "",
      description: "调研网上信息",
      appId: "codex",
      prompt: "",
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

    render(
      <BotEditorDialog
        open
        initialBot={botWithDerivedAvatar}
        onOpenChange={vi.fn()}
        onSave={vi.fn(async (b) => b)}
      />,
    );

    const expectedKey = agentAvatarKey(botWithDerivedAvatar.id, "");
    const avatarBtn = screen.getByRole("button", { name: "头像" });
    const img = avatarBtn.querySelector("img");
    expect(img?.getAttribute("src")).toBe(agentAvatarSource(expectedKey));
  });

  it("内置 Lead Bot 始终置顶于侧栏 Bots & 群组顶部，且新建群组自动由 Lead 担任群主", async () => {
    const leadBot: RouterAgent = {
      id: LEAD_BOT_ID,
      name: "Lead",
      avatar: "avatar-05",
      description: "",
      appId: "claude",
      prompt: "",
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
    const specialist: RouterAgent = {
      ...leadBot,
      id: "doc",
      name: "文档调研员",
      avatar: "avatar-03",
    };
    const group: BotGroup = {
      id: "grp-1",
      name: "方案评审",
      description: "",
      avatar: "",
      mode: "mention",
      memberBotIds: [LEAD_BOT_ID, "doc"],
      leadBotId: LEAD_BOT_ID,
      maxHops: 2,
      defaultWorkspace: null,
      pinned: true,
      createdAt: 1,
      updatedAt: 1,
    };

    const { unmount } = renderWithProviders(
      <Sidebar
        view="routingOverview"
        workspaces={[]}
        activeWorkspaceRoot={null}
        onSelectWorkspace={vi.fn()}
        onAddWorkspace={vi.fn()}
        onRemoveWorkspace={vi.fn()}
        onSelectPage={vi.fn()}
        bots={[specialist, leadBot]}
        botGroups={[group]}
        onDeleteBot={vi.fn()}
      />,
    );

    // 群组排在最前且默认展开，Lead（群主）紧贴群组下面常驻，其余单 Bot 默认折叠
    const botsGroup = screen.getByRole("group", { name: "群组与 Bots" });
    const rowButtons = Array.from(botsGroup.querySelectorAll("button")).filter(
      (b) => !b.getAttribute("aria-label")?.includes("更多操作"),
    );
    expect(rowButtons[0]?.textContent).toContain("方案评审");
    expect(rowButtons[1]?.textContent).toContain("Lead");
    expect(rowButtons[1]?.textContent).toContain("群主");
    expect(rowButtons.some((b) => b.textContent?.includes("文档调研员"))).toBe(
      false,
    );
    expect(rowButtons[2]?.textContent).toContain("展开 Bots（1 个）");
    unmount();

    // 新建群组时自动固定 Lead 为群主并写入首位成员
    const onSaveGroup = vi.fn(async (g: BotGroup) => ({ ...g, id: "grp-new" }));
    render(
      <GroupEditorDialog
        open
        initialGroup={null}
        bots={[leadBot, specialist]}
        onOpenChange={vi.fn()}
        onSave={onSaveGroup}
      />,
    );
    await userEvent.type(screen.getByLabelText("群组名称"), "研发攻坚组");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(onSaveGroup).toHaveBeenCalledTimes(1);
    });
    const saved = onSaveGroup.mock.calls[0][0];
    expect(saved.leadBotId).toBe(LEAD_BOT_ID);
    expect(saved.memberBotIds[0]).toBe(LEAD_BOT_ID);
    expect(saved.memberBotIds).toContain("doc");
  });

  it("内置 32 个真实人类岗位提示词模版，去除生硬 AI 套话，支持按部门筛选、搜索与一键填充", async () => {
    expect(BOT_PROMPT_TEMPLATES.length).toBeGreaterThanOrEqual(30);
    const ids = new Set<string>();
    for (const tpl of BOT_PROMPT_TEMPLATES) {
      expect(ids.has(tpl.id)).toBe(false);
      ids.add(tpl.id);
      expect(isAgentAvatarKey(tpl.avatar)).toBe(true);
      expect(Array.from(tpl.nameZh).length).toBeLessThanOrEqual(5);
      expect(tpl.promptZh.trim().length).toBeGreaterThan(80);
      expect(tpl.promptZh).not.toContain("【角色定位】");
      expect(tpl.promptZh).not.toContain("【边界红线】");
      expect(tpl.promptEn.trim().length).toBeGreaterThan(40);
    }

    render(
      <BotEditorDialog
        open
        initialBot={null}
        onOpenChange={vi.fn()}
        onSave={vi.fn(async (b) => b)}
      />,
    );

    const libraryBtn = screen.getByRole("button", {
      name: new RegExp(`岗位模版 \\(${BOT_PROMPT_TEMPLATES.length}\\)`),
    });
    await userEvent.click(libraryBtn);

    const searchInput = screen.getByPlaceholderText(
      new RegExp(`搜索 ${BOT_PROMPT_TEMPLATES.length}`),
    );
    await userEvent.type(searchInput, "法务");

    const legalBtn = await screen.findByRole("button", {
      name: /法务顾问/,
    });
    await userEvent.click(legalBtn);

    const nameInput = screen.getByLabelText("名称") as HTMLInputElement;
    const promptBox = screen.getByLabelText(
      "角色提示词",
    ) as HTMLTextAreaElement;
    expect(nameInput.value).toBe("法务顾问");
    expect(promptBox.value).toContain("开源软件许可证");
    expect(promptBox.value).not.toContain("【角色定位】");
  });
});
