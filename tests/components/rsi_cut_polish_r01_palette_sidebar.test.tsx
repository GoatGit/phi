import { beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { CommandPalette } from "@/components/shell/CommandPalette";
import { Sidebar } from "@/components/shell/Sidebar";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { BotGroup } from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import type { TaskWorkspace } from "@/lib/api/tasks";

vi.mock("@/hooks/useSidebarStatus", () => ({
  useSidebarStatus: () => ({
    todayCost: 0.42,
    serviceRunning: true,
    appStatus: () => ({ mode: "direct", mapping: false, alert: false }),
  }),
}));

vi.mock("@/hooks/usePluginCatalog", () => ({
  usePluginCenterEntries: () => [],
}));

const bots: RouterAgent[] = [
  {
    id: "doc",
    name: "文档调研员",
    avatar: "avatar-05",
    description: "查资料与写作",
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
  },
  {
    id: "eng",
    name: "架构工程师",
    avatar: "avatar-13",
    description: "写代码与重构",
    appId: "codex",
    prompt: "",
    model: "gpt-5",
    arguments: [],
    outcome: "",
    boundary: "",
    askUserWhen: [],
    steps: [],
    constraints: [],
    completion: { result: "", evidence: [] },
    pinned: true,
    defaultWorkspace: null,
  },
];

const groups: BotGroup[] = [
  {
    id: "grp-design",
    name: "方案评审团",
    description: "多视角架构评审",
    avatar: "",
    mode: "mention",
    memberBotIds: ["doc", "eng"],
    leadBotId: "doc",
    maxHops: 2,
    defaultWorkspace: null,
    pinned: true,
    createdAt: 1,
    updatedAt: 1,
  },
];

const workspaces: TaskWorkspace[] = [
  {
    root: "/Users/dev/phi",
    name: "phi",
    projectName: "PHI Workbench",
    statuses: ["To Do", "Done"],
    defaultStatus: "To Do",
    taskPrefix: "TASK",
    valid: true,
    error: null,
    isGitRepo: true,
    missing: false,
  },
];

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

describe("RSI Polish R01: 全局 Cmd+K 命令面板与侧栏叠放群头像", () => {
  it("CommandPalette 支持模糊搜索 Bots/群组/工作区/快捷动作、特殊字符安全过滤与全键盘执行", async () => {
    const onSelectBot = vi.fn();
    const onSelectGroup = vi.fn();
    const onSelectWorkspace = vi.fn();
    const onOpenChange = vi.fn();

    renderWithProviders(
      <CommandPalette
        open
        onOpenChange={onOpenChange}
        bots={bots}
        groups={groups}
        workspaces={workspaces}
        onSelectBot={onSelectBot}
        onSelectGroup={onSelectGroup}
        onSelectWorkspace={onSelectWorkspace}
        onCreateBot={vi.fn()}
        onCreateGroup={vi.fn()}
        onAddWorkspace={vi.fn()}
        onSelectPage={vi.fn()}
      />,
    );

    const input = screen.getByRole("combobox");
    // 1. 特殊正则字符不能导致崩溃，且显示空态提示
    fireEvent.change(input, { target: { value: "[.*+?(" } });
    expect(screen.getByText(/未找到|没有匹配/)).toBeTruthy();

    // 2. 清空后模糊匹配工作区并用 Enter 键盘直达
    fireEvent.change(input, { target: { value: "Workbench" } });
    await userEvent.keyboard("{Enter}");
    expect(onSelectWorkspace).toHaveBeenCalledWith("/Users/dev/phi");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("Sidebar 提供紧凑 ⌘K 命令面板入口，并为群组渲染成员叠放头像栈", async () => {
    const onOpenPalette = vi.fn();

    const { container } = renderWithProviders(
      <Sidebar
        view="workspace:chat"
        bots={bots}
        botGroups={groups}
        workspaces={workspaces}
        activeWorkspaceRoot="/Users/dev/phi"
        onOpenCommandPalette={onOpenPalette}
        onSelectWorkspace={vi.fn()}
        onAddWorkspace={vi.fn()}
        onRemoveWorkspace={vi.fn()}
        onSelectPage={vi.fn()}
      />,
    );

    // F-028 要求侧栏提供可发现的 ⌘K 入口按钮，点击即打开命令面板
    const paletteBtn = screen.getByRole("button", { name: /搜索或执行命令/ });
    await userEvent.click(paletteBtn);
    expect(onOpenPalette).toHaveBeenCalledTimes(1);

    // 群组行渲染叠放的成员头像
    const groupRow = screen.getByText("方案评审团").closest("button");
    expect(groupRow?.querySelectorAll("img").length).toBe(2);
    expect(container.querySelectorAll("img").length).toBeGreaterThanOrEqual(4);
  });
});
