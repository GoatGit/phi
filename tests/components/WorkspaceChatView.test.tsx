import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { WorkspaceChatView } from "@/components/workspace/WorkspaceChatView";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { botsApi, type BotGroup, type BotThread } from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import type { TaskWorkspace } from "@/lib/api/tasks";

const workspace: TaskWorkspace = {
  root: "/Users/dev/phi",
  name: "phi",
  projectName: "PHI",
  statuses: ["To Do", "Done"],
  defaultStatus: "To Do",
  taskPrefix: "TASK",
  valid: true,
  error: null,
  isGitRepo: true,
  missing: false,
};

const bots: RouterAgent[] = [
  {
    id: "doc",
    name: "文档调研员",
    avatar: "avatar-05",
    description: "查资料",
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
    name: "工程师",
    avatar: "avatar-13",
    description: "改代码",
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
    id: "grp-review",
    name: "方案评审",
    description: "",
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

describe("WorkspaceChatView: 工作区默认 Chat 入口与万能选人切换", () => {
  it("优先续接当前工作区挂载的最近线程，切换对话对象时自动锁定挂载当前工作区", async () => {
    const mountedGroupThread: BotThread = {
      id: "thr-grp-phi",
      targetKind: "group",
      targetId: "grp-review",
      title: "PHI 评审",
      workspaceRoot: "/Users/dev/phi",
      createdAt: 1,
      updatedAt: 20,
    };
    const newBotThread: BotThread = {
      id: "thr-eng-phi",
      targetKind: "bot",
      targetId: "eng",
      title: "",
      workspaceRoot: "/Users/dev/phi",
      createdAt: 2,
      updatedAt: 30,
    };

    vi.spyOn(botsApi, "listThreadsForWorkspace").mockResolvedValue([
      mountedGroupThread,
    ]);
    vi.spyOn(botsApi, "listThreads").mockImplementation((kind, id) => {
      if (kind === "group" && id === "grp-review") {
        return Promise.resolve([mountedGroupThread]);
      }
      // 模拟工程师只有全局线程、尚无 /Users/dev/phi 线程 -> 必须自动新建挂载到 /Users/dev/phi 的线程
      return Promise.resolve([
        {
          id: "thr-eng-global",
          targetKind: "bot",
          targetId: "eng",
          title: "全局闲聊",
          workspaceRoot: null,
          createdAt: 1,
          updatedAt: 10,
        },
      ]);
    });
    const createThreadSpy = vi
      .spyOn(botsApi, "createThread")
      .mockResolvedValue(newBotThread);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([]);

    renderWithProviders(
      <WorkspaceChatView
        workspace={workspace}
        workspaces={[workspace]}
        bots={bots}
        groups={groups}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
        onOpenBoardTab={vi.fn()}
        onOpenTerminal={vi.fn()}
      />,
    );

    // 默认选中已挂载的群组「方案评审」，并且群聊输入框展示按次模式切换条
    const picker = await screen.findByRole("button", {
      name: zh.workspace.chat.switchTarget,
    });
    expect(picker.textContent).toContain("方案评审");
    expect(
      screen.getByRole("radiogroup", { name: zh.bots.composerModeLabel }),
    ).toBeTruthy();

    // 切换对话对象到全局 Bot「工程师」-> 自动为当前工作区 /Users/dev/phi 创建隔离线程
    await userEvent.click(picker);
    const engItem = await screen.findByRole("menuitem", { name: "工程师" });
    await userEvent.click(engItem);

    await waitFor(() => {
      expect(createThreadSpy).toHaveBeenCalledWith(
        "bot",
        "eng",
        "",
        "/Users/dev/phi",
      );
    });
  });
});
