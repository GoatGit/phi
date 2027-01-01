import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { CommandPalette } from "@/components/shell/CommandPalette";
import { botsApi } from "@/lib/api/bots";
import i18n from "i18next";
import zh from "@/i18n/locales/zh.json";

beforeAll(async () => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
  await i18n.changeLanguage("zh");
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  vi.restoreAllMocks();
});

function setup() {
  const page = vi.fn();
  const select = vi.fn();
  render(
    <CommandPalette
      open
      bots={[]}
      groups={[]}
      workspaces={[]}
      onOpenChange={vi.fn()}
      onSelectBot={vi.fn()}
      onSelectGroup={vi.fn()}
      onSelectWorkspace={vi.fn()}
      onSelectMessageHit={select}
      onCreateBot={vi.fn()}
      onCreateGroup={vi.fn()}
      onAddWorkspace={vi.fn()}
      onSelectPage={page}
    />,
  );
  const input = screen.getByRole("combobox");
  const search = (value: string) =>
    fireEvent.change(input, { target: { value } });
  return { select, input, search, page };
}

it("换词后立即回车不会打开之前的消息", async () => {
  vi.spyOn(botsApi, "searchMessages").mockResolvedValue([
    {
      messageId: "1",
      threadId: "t",
      targetKind: "bot",
      targetId: "b",
      threadTitle: "旧对话",
      workspaceRoot: null,
      senderName: "",
      snippet: "旧内容",
      createdAt: 1,
    },
  ]);
  const { select, input, search } = setup();
  search("旧内容");
  await screen.findByText("旧对话");
  search("新内容");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(select).not.toHaveBeenCalled();
  expect(screen.queryByText("旧对话")).toBeNull();
});

it("区分搜索中、失败和重试后无结果", async () => {
  vi.spyOn(botsApi, "searchMessages")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue([]);
  const { search } = setup();
  search("无此消息");
  expect(screen.getByRole("status").textContent).toContain("正在搜索");
  fireEvent.click(await screen.findByRole("button", { name: "重试" }));
  await screen.findByText(zh.commandPalette.empty);
});

it.each([
  ["mcp", "toolbox:mcp"],
  ["提示词", "toolbox:prompts"],
  ["skills", "toolbox:skills"],
  ["连接器", "toolbox:connectors"],
  ["sessions", "toolbox:sessions"],
  ["视觉工作台", "plugin:visual-studio"],
])("按名称直达 %s", (term, destination) => {
  const { page, input, search } = setup();
  search(term);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(page).toHaveBeenCalledWith(destination);
});
