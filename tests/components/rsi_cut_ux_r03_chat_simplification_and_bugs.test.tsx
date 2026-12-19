import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { BotChatPage } from "@/components/bots/BotChatPage";
import { GroupEditorDialog } from "@/components/bots/GroupEditorDialog";
import { WorkspaceChatView } from "@/components/workspace/WorkspaceChatView";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  botsApi,
  LEAD_BOT_ID,
  type BotGroup,
  type BotThread,
} from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import type { TaskWorkspace } from "@/lib/api/tasks";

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

const engBot: RouterAgent = {
  ...leadBot,
  id: "eng",
  name: "工程师",
  avatar: "avatar-13",
  appId: "codex",
};

const group: BotGroup = {
  id: "grp-1",
  name: "架构评审",
  avatar: "",
  description: "",
  memberBotIds: [LEAD_BOT_ID, "eng"],
  leadBotId: LEAD_BOT_ID,
  mode: "mention",
  maxHops: 2,
  pinned: false,
  defaultWorkspace: null,
  createdAt: 1,
  updatedAt: 1,
};

const ws: TaskWorkspace = {
  root: "/Users/dev/phi",
  name: "phi",
  projectName: "PHI",
  statuses: ["Todo", "Done"],
  defaultStatus: "Todo",
  taskPrefix: "PHI",
  valid: true,
  error: null,
  isGitRepo: true,
};

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("RSI UX R03: 对话工作台极致减法与 IME / 切线程串态 / 防踢回 / 群表单稳定性", () => {
  it("P0-4: 中文 IME 组词期间按 Enter 绝不误发消息", async () => {
    const thread: BotThread = {
      id: "thr-ime",
      targetKind: "bot",
      targetId: LEAD_BOT_ID,
      title: "",
      workspaceRoot: null,
      createdAt: 1,
      updatedAt: 1,
    };
    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thread]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([]);
    vi.spyOn(botsApi, "engineCatalog").mockResolvedValue([]);
    const sendSpy = vi.spyOn(botsApi, "sendMessage").mockResolvedValue({
      thread,
      userMessage: null,
      replies: [],
      awaitingUser: false,
    });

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

    const textarea = await screen.findByRole("textbox");
    await userEvent.type(textarea, "nihao");

    // 模拟 IME 组词按 Enter 上屏（isComposing = true / keyCode = 229）
    fireEvent.keyDown(textarea, {
      key: "Enter",
      keyCode: 229,
      isComposing: true,
    });
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("P1-2: 线程 A 发送等待期间切到线程 B，线程 B 不串显思考态且输入框保持可用", async () => {
    const thrA: BotThread = {
      id: "thr-a",
      targetKind: "bot",
      targetId: LEAD_BOT_ID,
      title: "线程 A",
      workspaceRoot: null,
      createdAt: 1,
      updatedAt: 20,
    };
    const thrB: BotThread = {
      id: "thr-b",
      targetKind: "bot",
      targetId: LEAD_BOT_ID,
      title: "线程 B",
      workspaceRoot: null,
      createdAt: 1,
      updatedAt: 10,
    };
    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thrA, thrB]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([]);
    vi.spyOn(botsApi, "engineCatalog").mockResolvedValue([]);
    vi.spyOn(botsApi, "sendMessage").mockImplementation(
      () => new Promise(() => {}),
    );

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

    const textarea = await screen.findByRole("textbox");
    await userEvent.type(textarea, "在线程 A 提问");
    await userEvent.click(screen.getByRole("button", { name: zh.bots.send }));

    // 线程 A 发送中，切换到线程 B
    await userEvent.click(
      screen.getByRole("button", { name: zh.bots.threads }),
    );
    await userEvent.click(await screen.findByRole("menuitem", { name: /线程 B/ }));

    await waitFor(() => {
      const box = screen.getByRole("textbox") as HTMLTextAreaElement;
      expect(box.disabled).toBe(false);
      expect(screen.queryByText(zh.bots.thinking)).toBeNull();
    });
  });

  it("P1-1 & Orca 减法: 工作区切 Bot 后更新 bots 数组绝不踢回旧对象，且嵌入态去除冗余「切到终端」按钮", async () => {
    const grpThread: BotThread = {
      id: "thr-grp",
      targetKind: "group",
      targetId: group.id,
      title: "历史群聊",
      workspaceRoot: ws.root,
      createdAt: 1,
      updatedAt: 50,
    };
    const engThread: BotThread = {
      id: "thr-eng",
      targetKind: "bot",
      targetId: engBot.id,
      title: "",
      workspaceRoot: ws.root,
      createdAt: 2,
      updatedAt: 60,
    };
    vi.spyOn(botsApi, "listThreadsForWorkspace").mockResolvedValue([grpThread]);
    vi.spyOn(botsApi, "listThreads").mockImplementation(async (kind, id) =>
      kind === "group" ? [grpThread] : id === "eng" ? [engThread] : [],
    );
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([]);
    vi.spyOn(botsApi, "engineCatalog").mockResolvedValue([]);
    vi.spyOn(botsApi, "workspaceStatus").mockResolvedValue({
      isGitRepo: true,
      branch: "main",
      dirtyCount: 1,
      openTasks: 2,
    });

    const { rerender } = renderWithProviders(
      <WorkspaceChatView
        workspace={ws}
        workspaces={[ws]}
        bots={[leadBot, engBot]}
        groups={[group]}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
        onOpenBoardTab={vi.fn()}
        onOpenTerminal={vi.fn()}
      />,
    );

    const picker = await screen.findByRole("button", {
      name: zh.workspace.chat.switchTarget,
    });
    // 嵌入态顶栏绝不重复渲染「切到终端」按钮（工作区页签已有终端入口）
    expect(
      screen.queryByRole("button", { name: zh.bots.openTerminal }),
    ).toBeNull();

    // 手动切换到「工程师」
    await userEvent.click(picker);
    await userEvent.click(await screen.findByRole("menuitem", { name: "工程师" }));
    await waitFor(() => {
      expect(picker.textContent).toContain("工程师");
    });

    // 模拟切换底层引擎导致 bots 列表引用更新：绝不能把用户踢回「架构评审」群组
    const updatedEng = { ...engBot, appId: "gemini" };
    rerender(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <UpdateProvider>
          <TooltipProvider>
            <WorkspaceChatView
              workspace={ws}
              workspaces={[ws]}
              bots={[leadBot, updatedEng]}
              groups={[group]}
              onEditBot={vi.fn()}
              onEditGroup={vi.fn()}
              onOpenBoardTab={vi.fn()}
              onOpenTerminal={vi.fn()}
            />
          </TooltipProvider>
        </UpdateProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: zh.workspace.chat.switchTarget })
          .textContent,
      ).toContain("工程师");
    });
  });

  it("P1-3: GroupEditorDialog 打开状态下 bots 数组刷新绝不清空已输入的群组名", async () => {
    const { rerender } = render(
      <GroupEditorDialog
        open
        initialGroup={null}
        bots={[leadBot, engBot]}
        onOpenChange={vi.fn()}
        onSave={vi.fn(async (g) => g)}
      />,
    );

    const nameInput = screen.getByLabelText(
      zh.bots.groupEditor.name,
    ) as HTMLInputElement;
    await userEvent.type(nameInput, "核心研发小组");
    expect(nameInput.value).toBe("核心研发小组");

    // 模拟后台 bots 列表刷新传入新数组引用
    rerender(
      <GroupEditorDialog
        open
        initialGroup={null}
        bots={[{ ...leadBot }, { ...engBot }]}
        onOpenChange={vi.fn()}
        onSave={vi.fn(async (g) => g)}
      />,
    );

    expect(
      (screen.getByLabelText(zh.bots.groupEditor.name) as HTMLInputElement)
        .value,
    ).toBe("核心研发小组");
  });
});
