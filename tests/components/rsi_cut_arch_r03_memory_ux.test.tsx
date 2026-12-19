import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import zh from "@/i18n/locales/zh.json";
import { BotMemoryDialog } from "@/components/bots/BotMemoryDialog";
import { botsApi, type BotDualMemory } from "@/lib/api/bots";

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
});

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("RSI Architecture R03: 双层记忆草稿防丢失、配额可视化与极简三层心智", () => {
  it("切换全局/工作区记忆页签时保留双方未保存草稿，且一次保存同时落盘双层变更", async () => {
    const initial: BotDualMemory = {
      botId: "lead",
      globalPersona: "",
      globalMemory: "已有全局经验",
      globalDir: "/home/u/.phi/bots/lead",
      workspaceRoot: "/ws/phi",
      workspacePersona: "",
      workspaceMemory: "已有项目经验",
      workspaceDir: "/ws/phi/.phi/agents/lead",
    };

    vi.spyOn(botsApi, "getMemory").mockResolvedValue(initial);
    const saveSpy = vi
      .spyOn(botsApi, "saveMemory")
      .mockImplementation(async (_id, scope, _ws, persona, memory) => ({
        ...initial,
        ...(scope === "global"
          ? { globalPersona: persona, globalMemory: memory }
          : { workspacePersona: persona, workspaceMemory: memory }),
      }));

    render(
      <BotMemoryDialog
        open
        botId="lead"
        botName="Lead"
        workspaceRoot="/ws/phi"
        onOpenChange={vi.fn()}
      />,
    );

    const globalBox = (await screen.findByDisplayValue(
      "已有全局经验",
    )) as HTMLTextAreaElement;

    // 1. 展示注入配额计数（/ 4000）
    expect(screen.getByText(/\/\s*4000/)).toBeTruthy();

    // 2. 编辑全局记忆后，直接切到工作区页签（不先保存）
    await userEvent.type(globalBox, "\n新增全局原则");
    await userEvent.click(screen.getByRole("tab", { name: /工作区叠加记忆/ }));

    const wsBox = (await screen.findByDisplayValue(
      "已有项目经验",
    )) as HTMLTextAreaElement;
    await userEvent.type(wsBox, "\n新增仓库规范");

    // 3. 切回全局页签：刚才未保存的全局编辑必须完整保留，绝不静默丢失
    await userEvent.click(screen.getByRole("tab", { name: /全局记忆/ }));
    expect(
      (screen.getByDisplayValue(/新增全局原则/) as HTMLTextAreaElement).value,
    ).toContain("新增全局原则");

    // 4. 点击保存：两层脏草稿都必须落盘
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledTimes(2);
    });
    expect(saveSpy).toHaveBeenCalledWith(
      "lead",
      "global",
      "/ws/phi",
      "",
      expect.stringContaining("新增全局原则"),
    );
    expect(saveSpy).toHaveBeenCalledWith(
      "lead",
      "workspace",
      "/ws/phi",
      "",
      expect.stringContaining("新增仓库规范"),
    );
  });
});
