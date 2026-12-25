import fs from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { BotChatPage } from "@/components/bots/BotChatPage";
import { BotMemoryDialog } from "@/components/bots/BotMemoryDialog";
import { AutoRouterPanel } from "@/components/tasks/AutoRouterPanel";
import { RoutingStatus } from "@/components/gateway/RoutingStatus";
import {
  AGENT_AVATAR_KEYS,
  AgentAvatar,
  agentAvatarSource,
} from "@/components/tasks/AgentAvatar";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { botsApi, type BotGroup, type BotThread } from "@/lib/api/bots";
import { gatewayApi } from "@/lib/api";
import type { RouterAgent, RouterStatus } from "@/lib/api/superAgent";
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

const sampleBots: RouterAgent[] = [
  {
    id: "lead",
    name: "Lead",
    avatar: "avatar-05",
    description: "",
    appId: "antigravity",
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
  },
  {
    id: "agent-uwyfe5",
    name: "文档调研员",
    avatar: "avatar-09",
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
  },
  {
    id: "reviewer",
    name: "文档审查员",
    avatar: "avatar-02",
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
  },
];

const sampleGroup: BotGroup = {
  id: "grp-cu",
  name: "架构评审团",
  description: "",
  avatar: "",
  mode: "mention",
  memberBotIds: ["lead", "agent-uwyfe5", "reviewer"],
  leadBotId: "lead",
  maxHops: 2,
  defaultWorkspace: "/Users/dev/phi",
  pinned: true,
  createdAt: 1,
  updatedAt: 1,
};

const sampleWorkspaces: TaskWorkspace[] = [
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

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("Super RSI CU Audit R01: P0 崩溃防护、极简顶栏、无双线侧栏与圆角方形卡通 Bot 头像", () => {
  it("P0-1: BotMemoryDialog 收到缺省/undefined 记忆字段时不崩溃", async () => {
    vi.spyOn(botsApi, "getMemory").mockResolvedValue({
      botId: "lead",
      globalPersona: undefined as unknown as string,
      globalMemory: undefined as unknown as string,
      globalDir: "/tmp/global",
      workspaceRoot: null,
      workspacePersona: undefined as unknown as string,
      workspaceMemory: undefined as unknown as string,
      workspaceDir: null,
      injectLimit: 4000,
    });

    renderWithProviders(
      <BotMemoryDialog
        open
        botId="lead"
        botName="Lead"
        workspaceRoot={null}
        onOpenChange={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("dialog")).toBeTruthy();
    });
  });

  it("P0-2: AutoRouterPanel 收到缺少 today 字段的 status 对象时不崩溃", async () => {
    const partialStatus = {
      running: false,
      paused: false,
    } as unknown as RouterStatus;

    renderWithProviders(
      <AutoRouterPanel
        status={partialStatus}
        statuses={["To Do", "Done"]}
        roots={["/Users/dev/phi"]}
        terminalApps={["claude"]}
        onSave={vi.fn().mockResolvedValue(undefined)}
        onRunNow={vi.fn().mockResolvedValue({
          dispatched: 0,
          skipped: 0,
          errors: [],
        })}
      />,
    );

    const trigger = screen.getByRole("button");
    await userEvent.click(trigger);
    expect(
      await screen.findByRole("heading", { name: zh.tasks.router.title }),
    ).toBeTruthy();
  });

  it("P0-3: RoutingStatus 在 getTracePage 返回 null 时不崩溃（不抛出读取 summary 错误）", async () => {
    vi.spyOn(gatewayApi, "getTracePage").mockResolvedValue(null as never);

    renderWithProviders(
      <RoutingStatus
        catalog={{ revision: 1, suppliers: [], policies: [], groups: [] }}
      />,
    );

    await waitFor(() => {
      expect(gatewayApi.getTracePage).toHaveBeenCalled();
    });
    expect(document.body.textContent).not.toContain("界面遇到了问题");
  });

  it("P0-4: TaskBoardPage 源码中 task.assignees 访问必须具备空安全防护", () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/tasks/TaskBoardPage.tsx"),
      "utf8",
    );
    expect(src).not.toMatch(/\btask\.assignees\.length\b/);
  });

  it("P1-1: 群聊移除重复的「群成员（点击插入 @）」横条，点击顶栏成员徽标直接唤起 @点名 弹层，并消除「对话/双层记忆/智能体」命名冲突与陈旧术语", async () => {
    const thread: BotThread = {
      id: "thr-cu-1",
      targetKind: "group",
      targetId: "grp-cu",
      title: "极简顶栏测试",
      workspaceRoot: "/Users/dev/phi",
      createdAt: 1,
      updatedAt: 1,
    };
    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thread]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([]);
    vi.spyOn(botsApi, "workspaceStatus").mockResolvedValue({
      isGitRepo: true,
      branch: "main",
      dirtyCount: 2,
      openTasks: 2,
    });

    renderWithProviders(
      <BotChatPage
        targetKind="group"
        bot={null}
        group={sampleGroup}
        allBots={sampleBots}
        workspaces={sampleWorkspaces}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("main")).toBeTruthy();
    });
    expect(screen.queryByText(zh.bots.groupMembersLabel)).toBeNull();

    const memberTrigger = screen.getByRole("button", {
      name: zh.bots.groupMembersLabel,
    });
    await userEvent.click(memberTrigger);
    expect(
      await screen.findByRole("dialog", {
        name: zh.bots.mentionPickerTitle,
      }),
    ).toBeTruthy();

    expect(zh.bots.threads).not.toBe("对话");
    expect(zh.bots.memory.button).toBe("记忆");
    expect(zh.nav.workspacesEmptyHint).not.toContain("智能体");
  });

  it("P1-2: 液态玻璃弹层 --glass-popover-bg 不透明度 >= 0.90 且侧栏 --glass-sidebar-bg 透明以消除左右双线", () => {
    const css = fs.readFileSync(
      path.resolve(process.cwd(), "src/index.css"),
      "utf8",
    );
    const popoverMatches = [
      ...css.matchAll(
        /--glass-popover-bg:\s*rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\)/g,
      ),
    ];
    expect(popoverMatches.length).toBeGreaterThanOrEqual(2);
    for (const m of popoverMatches) {
      expect(Number(m[1])).toBeGreaterThanOrEqual(0.9);
    }

    const glassCss = css.split("html.tui")[0];
    const sidebarMatches = [
      ...glassCss.matchAll(/--glass-sidebar-bg:\s*([^;]+);/g),
    ];
    expect(sidebarMatches.length).toBeGreaterThanOrEqual(2);
    for (const m of sidebarMatches) {
      expect(m[1].trim()).toBe("transparent");
    }
  });

  it("P1-3: 25 套原版 Bot 头像完整可用，AgentAvatar 默认呈现圆角方形（rounded-[24%]），群组堆叠显式传入 rounded-full 时呈圆形", () => {
    expect(AGENT_AVATAR_KEYS).toHaveLength(25);
    const uniqueSources = new Set<string>();
    for (const key of AGENT_AVATAR_KEYS) {
      const src = agentAvatarSource(key);
      expect(src.length).toBeGreaterThan(0);
      uniqueSources.add(src);
    }
    expect(uniqueSources.size).toBe(25);

    const { container: botBox } = render(
      <AgentAvatar agentId="lead" avatar="avatar-05" size={34} />,
    );
    const botImg = botBox.querySelector("img");
    expect(botImg?.className).toContain("rounded-[24%]");
    expect(botImg?.className).not.toContain("rounded-full");

    const { container: groupBox } = render(
      <AgentAvatar
        agentId="lead"
        avatar="avatar-05"
        size={28}
        className="rounded-full"
      />,
    );
    const groupImg = groupBox.querySelector("img");
    expect(groupImg?.className).toContain("rounded-full");
  });
});
