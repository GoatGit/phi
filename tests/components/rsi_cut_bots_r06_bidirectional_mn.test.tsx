import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { WorkspaceBotsMenu } from "@/components/workspace/WorkspaceBotsMenu";
import { BotChatPage } from "@/components/bots/BotChatPage";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { botsApi, type BotGroup, type BotThread } from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import type { TaskWorkspace } from "@/lib/api/tasks";

const bots: RouterAgent[] = [
  {
    id: "pm",
    name: "产品经理",
    avatar: "avatar-09",
    description: "需求收敛",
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
    description: "实现与测试",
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
    id: "grp-arena",
    name: "双模型竞跑团",
    description: "同题竞跑对比方案",
    avatar: "",
    mode: "arena",
    memberBotIds: ["pm", "eng"],
    leadBotId: "pm",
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
    projectName: "PHI",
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

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("RSI Cut R06: 工作区 ↔ 全局 Bots & 群组 双向 M:N 协同与精准线程直达", () => {
  it("WorkspaceBotsMenu 展示已挂载到本工作区的线程计数，支持直达已有线程或召唤全局 Bot/群组挂载本工作区", async () => {
    const mountedThread: BotThread = {
      id: "thr-mounted-1",
      targetKind: "group",
      targetId: "grp-arena",
      title: "重构缓存架构",
      workspaceRoot: "/Users/dev/phi",
      createdAt: 1,
      updatedAt: 10,
    };

    vi.spyOn(botsApi, "listThreadsForWorkspace").mockResolvedValue([
      mountedThread,
    ]);

    const onOpenThread = vi.fn();
    const onSummon = vi.fn();

    renderWithProviders(
      <WorkspaceBotsMenu
        workspaceRoot="/Users/dev/phi"
        bots={bots}
        groups={groups}
        onOpenMountedThread={onOpenThread}
        onSummonForWorkspace={onSummon}
      />,
    );

    const trigger = await screen.findByRole("button", {
      name: /工作区关联的 Bots|Bots/,
    });
    await waitFor(() => {
      expect(trigger.textContent).toContain("1");
    });

    await userEvent.click(trigger);

    // 1. 点击已挂载线程直达
    const existingItem = await screen.findByText(/重构缓存架构/);
    await userEvent.click(existingItem);
    expect(onOpenThread).toHaveBeenCalledWith(
      "group",
      "grp-arena",
      "thr-mounted-1",
    );

    // 2. 再次打开菜单，召唤全局 Bot「工程师」挂载到当前工作区
    await userEvent.click(trigger);
    const summonEng = await screen.findByText("工程师");
    await userEvent.click(summonEng);
    expect(onSummon).toHaveBeenCalledWith("bot", "eng", "/Users/dev/phi");
  });

  it("BotChatPage 接收 preferredThreadId 时精准聚焦指定挂载线程而非总是落在首条", async () => {
    const t1: BotThread = {
      id: "thr-global",
      targetKind: "bot",
      targetId: "eng",
      title: "全局对话",
      workspaceRoot: null,
      createdAt: 1,
      updatedAt: 20,
    };
    const t2: BotThread = {
      id: "thr-phi",
      targetKind: "bot",
      targetId: "eng",
      title: "PHI 专项",
      workspaceRoot: "/Users/dev/phi",
      createdAt: 1,
      updatedAt: 10,
    };

    vi.spyOn(botsApi, "listThreads").mockResolvedValue([t1, t2]);
    const listMsgSpy = vi.spyOn(botsApi, "listMessages").mockResolvedValue([]);

    renderWithProviders(
      <BotChatPage
        targetKind="bot"
        bot={bots[1]}
        group={null}
        allBots={bots}
        workspaces={workspaces}
        preferredThreadId="thr-phi"
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(listMsgSpy).toHaveBeenCalledWith("thr-phi");
    });
    expect(screen.getByText("PHI")).toBeTruthy();
  });
});
