import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import zh from "@/i18n/locales/zh.json";
import { BotChatPage } from "@/components/bots/BotChatPage";
import { TooltipProvider } from "@/components/ui/tooltip";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { botsApi, LEAD_BOT_ID } from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";

const baseBot: RouterAgent = {
  id: LEAD_BOT_ID,
  name: "Lead",
  avatar: "avatar-01",
  description: "默认群主",
  appId: "claude",
  prompt: "统筹协调",
  model: "",
  chatModel: "claude-sonnet-4-5",
  reasoningEffort: "medium",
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

function renderPage(bot: RouterAgent, onUpdateBotEngine?: any) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <UpdateProvider>
        <TooltipProvider>
          <BotChatPage
            targetKind="bot"
            bot={bot}
            group={null}
            allBots={[bot]}
            workspaces={[]}
            onEditBot={vi.fn()}
            onEditGroup={vi.fn()}
            onUpdateBotEngine={onUpdateBotEngine}
          />
        </TooltipProvider>
      </UpdateProvider>
    </QueryClientProvider>,
  );
}

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
  void i18n.changeLanguage("zh");
});

describe("Composer engine, model, and reasoning picker fixes", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(botsApi, "listThreads").mockResolvedValue([]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([]);
  });

  it("disables unconfigured engines and does not save when clicked", async () => {
    const saveSpy = vi.spyOn(botsApi, "saveBot").mockResolvedValue(baseBot);
    vi.spyOn(botsApi, "engineCatalog").mockResolvedValue([
      {
        id: "claude",
        label: "Claude Code",
        activeModel: "claude-sonnet-4-5",
        availableModels: ["claude-sonnet-4-5"],
        configured: true,
        nodeId: "n1",
        isRouted: true,
        routeLabel: "默认路由",
      },
      {
        id: "gemini",
        label: "Gemini CLI",
        activeModel: null,
        availableModels: [],
        configured: false,
        nodeId: "n1",
      },
    ]);

    renderPage(baseBot);
    await userEvent.click(
      screen.getByRole("button", { name: "切换当前 Bot 底层引擎" }),
    );
    expect(await screen.findByText("未配置引擎")).toBeTruthy();
    const geminiItem = screen.getByRole("menuitem", { name: /Gemini CLI/ });
    expect(geminiItem.getAttribute("data-disabled")).not.toBeNull();
    expect(geminiItem.textContent).toContain("未配置");
    expect(screen.getByText(/已接路由：默认路由/)).toBeTruthy();
    expect(saveSpy).not.toHaveBeenCalled();
  });

  it("disables reasoning buttons when agy model has a fixed effort suffix", async () => {
    const agyBot: RouterAgent = {
      ...baseBot,
      appId: "antigravity",
      chatModel: "Gemini Neon (High)",
      reasoningEffort: "low",
    };
    vi.spyOn(botsApi, "engineCatalog").mockResolvedValue([
      {
        id: "antigravity",
        label: "Antigravity CLI",
        activeModel: "Gemini Neon (High)",
        availableModels: ["Gemini Neon (High)"],
        configured: true,
        nodeId: "n1",
        isRouted: false,
      },
    ]);

    renderPage(agyBot);
    await userEvent.click(
      screen.getByRole("button", { name: "切换当前 Bot 底层引擎" }),
    );
    expect(
      await screen.findByText("当前模型已固定推理档位，无需额外设置"),
    ).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Low" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "High" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("optimistically updates reasoning effort and rolls back on save failure", async () => {
    const saveSpy = vi
      .spyOn(botsApi, "saveBot")
      .mockRejectedValueOnce(new Error("boom"));
    vi.spyOn(botsApi, "engineCatalog").mockResolvedValue([
      {
        id: "claude",
        label: "Claude Code",
        activeModel: "claude-sonnet-4-5",
        availableModels: ["claude-sonnet-4-5"],
        configured: true,
        nodeId: "n1",
      },
    ]);

    renderPage(baseBot);
    const trigger = screen.getByRole("button", {
      name: "切换当前 Bot 底层引擎",
    });
    await userEvent.click(trigger);
    await userEvent.click(await screen.findByRole("button", { name: "High" }));

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          appId: "claude",
          chatModel: "claude-sonnet-4-5",
          reasoningEffort: "high",
        }),
      );
    });
    await waitFor(() => {
      expect(trigger.textContent?.toLowerCase()).toContain("medium");
    });
  });

  it("supports continuous single-panel engine -> model -> reasoning selection without closing", async () => {
    const onUpdate = vi.fn().mockResolvedValue(undefined);
    const saveSpy = vi.spyOn(botsApi, "saveBot").mockResolvedValue({
      ...baseBot,
      appId: "codex",
      chatModel: "gpt-5.5-mini",
      reasoningEffort: "high",
    });
    vi.spyOn(botsApi, "engineCatalog").mockResolvedValue([
      {
        id: "claude",
        label: "Claude Code",
        activeModel: "claude-sonnet-4-5",
        availableModels: ["claude-sonnet-4-5"],
        configured: true,
        nodeId: "n1",
      },
      {
        id: "codex",
        label: "Codex",
        activeModel: "gpt-5.5",
        availableModels: ["gpt-5.5", "gpt-5.5-mini"],
        configured: true,
        nodeId: "n1",
      },
    ]);

    renderPage(baseBot, onUpdate);
    await userEvent.click(
      screen.getByRole("button", { name: "切换当前 Bot 底层引擎" }),
    );
    // 第 1 步：点选引擎后弹层不关闭，第 2 步模型列表原地切换为 Codex 模型
    await userEvent.click(
      await screen.findByRole("menuitemradio", { name: /Codex/ }),
    );
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ id: LEAD_BOT_ID }),
      "codex",
      null,
    );
    const miniModel = await screen.findByRole("menuitemradio", {
      name: "gpt-5.5-mini",
    });
    // 第 2 步：继续原地选择模型
    await userEvent.click(miniModel);
    await waitFor(() => {
      expect(onUpdate).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: LEAD_BOT_ID }),
        "codex",
        "gpt-5.5-mini",
      );
    });
    // 第 3 步：紧接着原地选择推理级别，全程无需跨浮层重开
    await userEvent.click(screen.getByRole("button", { name: "High" }));
    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          appId: "codex",
          chatModel: "gpt-5.5-mini",
          reasoningEffort: "high",
        }),
      );
    });
  });

  it("hides conflicting stale effort badge on trigger when model has fixed effort suffix", async () => {
    const agyBot: RouterAgent = {
      ...baseBot,
      appId: "antigravity",
      chatModel: "Gemini Neon (High)",
      reasoningEffort: "medium",
    };
    vi.spyOn(botsApi, "engineCatalog").mockResolvedValue([
      {
        id: "antigravity",
        label: "Antigravity CLI",
        activeModel: "Gemini Neon (High)",
        availableModels: ["Gemini Neon (High)"],
        configured: true,
        nodeId: "n1",
      },
    ]);

    renderPage(agyBot);
    const trigger = screen.getByRole("button", {
      name: "切换当前 Bot 底层引擎",
    });
    expect(trigger.textContent).toContain("Gemini Neon (High)");
    expect(trigger.textContent?.toUpperCase()).not.toContain("MEDIUM");
  });
});
