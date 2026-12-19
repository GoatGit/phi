import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import zh from "@/i18n/locales/zh.json";
import { BotEditorDialog } from "@/components/bots/BotEditorDialog";
import { superAgentApi, type RouterAgent } from "@/lib/api/superAgent";

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
});

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("BotEditorDialog 极简四要素编辑体验", () => {
  it("仅保留头像、名称、底层引擎与提示词，模型严格跟随引擎且保存时清空独立 model 覆盖", async () => {
    vi.spyOn(superAgentApi, "agentModels").mockImplementation(async (appId) =>
      appId === "codex"
        ? { models: ["gpt-5.3-codex"], overridable: true }
        : { models: ["claude-sonnet-4-5"], overridable: true },
    );
    const onSave = vi.fn(async (bot: RouterAgent) => ({ ...bot, id: "saved-1" }));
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

    // 1. 不存在原生 <select>、系统 checkbox、或独立模型覆盖框
    expect(container.querySelector("select")).toBeNull();
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    expect(screen.queryByLabelText(/模型覆盖/)).toBeNull();
    expect(screen.queryByLabelText(/能力边界/)).toBeNull();

    // 2. 历史分散的 description + boundary 自动合并回填到提示词框，避免显示空白
    const promptBox = screen.getByLabelText("角色提示词") as HTMLTextAreaElement;
    expect(promptBox.value).toContain("调研网上信息");
    expect(promptBox.value).toContain("不臆造未核实事实");

    // 3. 切换底层引擎到 Codex，展示只读跟随模型提示
    const codexRadio = screen.getByRole("radio", { name: "Codex" });
    await userEvent.click(codexRadio);
    await waitFor(() => {
      expect(screen.getByText(/gpt-5\.3-codex/)).toBeTruthy();
    });

    // 4. 点击头像弹出选择器并切换新头像
    await userEvent.click(screen.getByRole("button", { name: "头像" }));
    await userEvent.click(screen.getByRole("option", { name: "avatar-12" }));

    // 5. 保存：模型清空跟随引擎，头像/引擎正确提交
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

  it("支持点击快捷模板一键填入提示词", async () => {
    vi.spyOn(superAgentApi, "agentModels").mockResolvedValue({
      models: [],
      overridable: false,
    });

    render(
      <BotEditorDialog
        open
        initialBot={null}
        onOpenChange={vi.fn()}
        onSave={vi.fn(async (b) => b)}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "代码审阅" }));
    const promptBox = screen.getByLabelText("角色提示词") as HTMLTextAreaElement;
    expect(promptBox.value).toContain("代码审阅官");
  });
});
