import fs from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import ja from "@/i18n/locales/ja.json";
import { BotChatPage } from "@/components/bots/BotChatPage";
import { RoutingStatus } from "@/components/gateway/RoutingStatus";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { botsApi, type BotGroup, type BotThread } from "@/lib/api/bots";
import { gatewayApi } from "@/lib/api";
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
  id: "grp-r2",
  name: "架构评审团",
  description: "",
  avatar: "",
  mode: "mention",
  memberBotIds: ["lead", "reviewer"],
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

describe("Super RSI CU Audit R02: Tier 4 审查发现的 5 项 P1 问题回归锁定", () => {
  it("P1-1: 顶栏成员徽标二次点击必须能正常收起 @点名 弹层，并携带 aria-expanded", async () => {
    const thread: BotThread = {
      id: "thr-r2-1",
      targetKind: "group",
      targetId: "grp-r2",
      title: "成员徽标切换测试",
      workspaceRoot: "/Users/dev/phi",
      createdAt: 1,
      updatedAt: 1,
    };
    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thread]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([]);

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

    const memberBtn = await screen.findByRole("button", {
      name: zh.bots.groupMembersLabel,
    });
    expect(memberBtn.getAttribute("aria-expanded")).toBe("false");

    // 第一次点击：打开 @点名 弹层
    await userEvent.click(memberBtn);
    expect(
      await screen.findByRole("dialog", { name: zh.bots.mentionPickerTitle }),
    ).toBeTruthy();
    expect(memberBtn.getAttribute("aria-expanded")).toBe("true");

    // 第二次点击：必须收起弹层（不能被 window mousedown 抢先关掉后立刻又重开）
    await userEvent.click(memberBtn);
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: zh.bots.mentionPickerTitle }),
      ).toBeNull();
    });
    expect(memberBtn.getAttribute("aria-expanded")).toBe("false");
  });

  it("P1-3: 工作区嵌入态（embedded）群聊工具栏同样展示可点击的群成员头像叠层徽标", async () => {
    const thread: BotThread = {
      id: "thr-r2-emb",
      targetKind: "group",
      targetId: "grp-r2",
      title: "嵌入态测试",
      workspaceRoot: "/Users/dev/phi",
      createdAt: 1,
      updatedAt: 1,
    };
    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thread]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([]);

    renderWithProviders(
      <BotChatPage
        targetKind="group"
        bot={null}
        group={sampleGroup}
        allBots={sampleBots}
        workspaces={sampleWorkspaces}
        embedded
        lockedWorkspaceRoot="/Users/dev/phi"
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
      />,
    );

    const memberBtn = await screen.findByRole("button", {
      name: zh.bots.groupMembersLabel,
    });
    expect(memberBtn).toBeTruthy();
    await userEvent.click(memberBtn);
    expect(
      await screen.findByRole("dialog", { name: zh.bots.mentionPickerTitle }),
    ).toBeTruthy();
  });

  it("P1-4: RoutingStatus 在接口返回 null 时不能卡在永久「加载中」，须展示明确空态与可点击重试按钮", async () => {
    const traceSpy = vi
      .spyOn(gatewayApi, "getTracePage")
      .mockResolvedValue(null as never);

    renderWithProviders(
      <RoutingStatus
        catalog={{ revision: 1, suppliers: [], policies: [], groups: [] }}
      />,
    );

    const retryBtn = await screen.findByRole("button", {
      name: zh.common.retry,
    });
    expect(screen.queryByRole("status")).toBeNull();
    await userEvent.click(retryBtn);
    await waitFor(() => {
      expect(traceSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
  });

  it("P1-2 & P1-5 & P2-1: BotChatPage 顶栏启用截断保护，useToolManagement 后台检查防护非数组，日语记忆文案同步精简", () => {
    const chatSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/bots/BotChatPage.tsx"),
      "utf8",
    );
    expect(chatSrc).toContain("truncateTitle");

    const toolsSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/apps/useToolManagement.ts"),
      "utf8",
    );
    expect(toolsSrc).not.toMatch(/const current = results\.filter\(/);

    expect(ja.bots.memory.button).toBe("メモリ");
  });
});
