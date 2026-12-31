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
  const reader = vi.fn();
  const load = vi.fn(async () => [
    {
      providerId: "codex",
      title: "Saved alpha",
      sessionId: "a",
      sourcePath: "/demo/a",
      projectDir: "/demo",
    },
  ]);
  const page = vi.fn();
  const guide = vi.fn();
  const go = vi.fn();
  const select = vi.fn();
  render(
    <CommandPalette
      open
      loadHistory={load}
      onOpenHistory={reader}
      bots={[]}
      groups={[]}
      destinations={[
        {
          id: "remote:sam",
          title: "Test Project",
          detail: "remote · desk-01",
          run: go,
        },
        {
          id: "remote:other",
          title: "Test Project",
          detail: "remote · desk-02",
          run: () => go("second"),
        },
      ]}
      workspaces={[]}
      onOpenChange={vi.fn()}
      onSelectBot={vi.fn()}
      onSelectGroup={vi.fn()}
      onSelectWorkspace={vi.fn()}
      onSelectMessageHit={select}
      onCreateBot={vi.fn()}
      onCreateGroup={vi.fn()}
      onAddWorkspace={vi.fn()}
      onOpenGuide={guide}
      onSelectPage={page}
    />,
  );
  const input = screen.getByRole("combobox");
  const search = (value: string) =>
    fireEvent.change(input, { target: { value } });
  return { select, input, search, page, guide, go, reader, load };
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

it("从命令面板重新打开功能引导", () => {
  const { guide, search, input } = setup();
  search("功能引导");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(guide).toHaveBeenCalledOnce();
});

it("matches project and host in the same command", () => {
  const { search, input, go } = setup();
  search("desk-01 project");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(go).toHaveBeenCalledOnce();
});

it("opens the matching host when project names collide", () => {
  const { search, input, go } = setup();
  search("project desk-02");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(go).toHaveBeenCalledWith("second");
});
it("loads saved CLI sessions only on demand and opens the exact transcript", async () => {
  vi.spyOn(botsApi, "searchMessages").mockResolvedValue([]);
  const { search, reader, load } = setup();
  expect(load).not.toHaveBeenCalled();
  search("alpha codex demo");
  fireEvent.click(await screen.findByText("Saved alpha"));
  expect(reader).toHaveBeenCalledWith("codex:a:/demo/a");
});
