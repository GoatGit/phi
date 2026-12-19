import fs from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import i18n from "i18next";
import zh from "@/i18n/locales/zh.json";
import { TaskBoardPage } from "@/components/tasks/TaskBoardPage";
import { tasksApi } from "@/lib/api/tasks";
import { superAgentApi } from "@/lib/api/superAgent";

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
});

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("RSI UX R04: 普通目录温和引导、冷启动防闪屏与终端口播报错", () => {
  it("P2-4: 普通目录尚未初始化 backlog 时展示温和引导卡，绝不弹出红色「配置读不出来」报错框", async () => {
    vi.spyOn(tasksApi, "workspaces").mockResolvedValue([
      {
        root: "/Users/dev/notes",
        name: "notes",
        projectName: null,
        statuses: [],
        defaultStatus: null,
        taskPrefix: null,
        valid: false,
        error: "no-backlog",
        isGitRepo: false,
        missing: false,
      },
    ]);
    vi.spyOn(tasksApi, "board").mockRejectedValue(
      new Error("backlog not initialized"),
    );
    vi.spyOn(superAgentApi, "status").mockResolvedValue({
      settings: {
        enabled: false,
        intervalSeconds: 60,
        maxConcurrent: 1,
        shadowMode: false,
        episodeModel: "",
        controlEnabled: false,
        controlPort: 0,
        controlToken: "",
        agents: [],
      },
      runs: [],
      traces: [],
      today: { runs: 0, tokens: 0, costUsd: 0 },
    } as never);
    vi.spyOn(superAgentApi, "reviewQueue").mockResolvedValue([]);

    render(
      <TaskBoardPage
        embedded
        controlledRoot="/Users/dev/notes"
        defaultViewMode="board"
        hidePluginGuide
        terminalApps={["claude"]}
        onStartSession={vi.fn(async () => "s1")}
        onOpenSession={vi.fn(async () => true)}
        onOpenWorker={vi.fn(async () => true)}
        liveSessionIds={[]}
      />,
    );

    // 必须展示温和的初始化按钮与引导，不得出现吓人的「这个仓库的 backlog 配置读不出来」红色报错
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: zh.tasks.initWorkspace }),
      ).toBeTruthy();
    });
    expect(screen.queryByText(zh.tasks.errors.invalidWorkspace)).toBeNull();
  });

  it("P1-5 & P1-4: App.tsx 冷启动加载态不误闪「Bot 不存在 / 路由页」，终端启动失败不再静默吞错", () => {
    const appSrc = fs.readFileSync(
      path.join(process.cwd(), "src/App.tsx"),
      "utf8",
    );
    // 冷启动防闪屏：botsStore.loading / workspaceStore.loading 期间先渲染加载态
    expect(appSrc).toContain("botsStore.loading && !targetBot");
    expect(appSrc).toContain("botsStore.loading && !targetGroup");
    expect(appSrc).toContain("workspaceStore.loading && !activeWs");
    // 终端跳转失败必须显式 toast.error 提示，不能空 catch {}
    expect(appSrc).not.toMatch(
      /setActiveWorkspaceTerminalId\(session\.id\);[\s\S]{0,120}\}\s*catch\s*\{\s*setCurrentView\(workspaceView\("terminal"\)\);\s*\}/,
    );
  });
});
