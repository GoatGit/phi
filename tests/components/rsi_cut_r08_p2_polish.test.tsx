import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import zh from "@/i18n/locales/zh.json";
import en from "@/i18n/locales/en.json";
import ja from "@/i18n/locales/ja.json";
import zhTw from "@/i18n/locales/zh-TW.json";
import { ReviewQueue } from "@/components/tasks/ReviewQueue";
import { WorkspacePage } from "@/components/workspace/WorkspacePage";
import type { DeliveryDraft, ReviewItem } from "@/lib/api/superAgent";
import type { TaskWorkspace } from "@/lib/api/tasks";

const items: ReviewItem[] = [
  {
    root: "/repo",
    taskId: "TASK-A",
    title: "任务 A",
    status: "Doing",
    state: "done",
    detail: null,
    agentName: "Claude",
    sessionId: "sa",
    fingerprint: "review-v1",
    updatedAt: 10,
    durationMs: 5_000,
    exitCode: 0,
    evidence: null,
    acceptance: [],
    files: 1,
    added: 5,
    deleted: 1,
    diffNote: null,
    notes: 0,
    unsentNotes: 0,
    branch: "phi/task-a",
  },
  {
    root: "/repo",
    taskId: "TASK-B",
    title: "任务 B",
    status: "Doing",
    state: "done",
    detail: null,
    agentName: "Codex",
    sessionId: "sb",
    fingerprint: "review-v1",
    updatedAt: 20,
    durationMs: 6_000,
    exitCode: 0,
    evidence: null,
    acceptance: [],
    files: 1,
    added: 8,
    deleted: 2,
    diffNote: null,
    notes: 0,
    unsentNotes: 0,
    branch: "phi/task-b",
  },
];

const api = vi.hoisted(() => ({
  reviewQueue: vi.fn(),
  pendingDeliveries: vi.fn(async (): Promise<[string, string, string][]> => []),
  retryWriteback: vi.fn(),
  reviewNotes: vi.fn(),
  sendReview: vi.fn(),
  deliverReview: vi.fn(),
  draftDelivery: vi.fn(),
  arenaCompare: vi.fn(),
  arenaPick: vi.fn(),
  forceEnd: vi.fn(),
  runDiff: vi.fn(),
  reviewFile: vi.fn(),
  deleteReviewNote: vi.fn(),
  addReviewNote: vi.fn(),
  resolveReview: vi.fn(),
}));

vi.mock("@/lib/api/superAgent", () => ({ superAgentApi: api }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/terminal/TerminalThemeMenu", () => ({
  TerminalThemeMenu: () => null,
}));
vi.mock("@/components/tasks/TaskBoardPage", () => ({
  TaskBoardPage: () => null,
}));
vi.mock("@/components/sessions/SessionManagerPage", () => ({
  SessionManagerPage: () => null,
}));

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
});

beforeEach(() => {
  api.reviewQueue.mockReset();
  api.reviewQueue.mockResolvedValue(items);
  api.reviewNotes.mockReset();
  api.reviewNotes.mockResolvedValue([]);
  api.arenaCompare.mockReset();
  api.arenaCompare.mockResolvedValue(null);
  api.runDiff.mockReset();
  api.runDiff.mockResolvedValue(null);
  api.draftDelivery.mockReset();
});

describe("Round 8 P2 Polish Cuts", () => {
  it("guards ReviewQueue openDraft against rapid A -> B -> A stale response overwrite", async () => {
    let resolveFirstA!: (d: DeliveryDraft) => void;
    let resolveSecondA!: (d: DeliveryDraft) => void;
    api.draftDelivery
      .mockImplementationOnce(
        () => new Promise<DeliveryDraft>((r) => (resolveFirstA = r)),
      )
      .mockImplementationOnce(
        () => new Promise<DeliveryDraft>((r) => (resolveSecondA = r)),
      );

    render(
      <ReviewQueue
        activeRoot="/repo"
        busy={false}
        onOpenTask={vi.fn()}
        refreshKey={0}
      />,
    );

    // 1st click on Card A
    await userEvent.click(
      await screen.findByRole("button", { name: /起草交付文案/ }),
    );
    // Switch A -> B -> A and trigger 2nd click on Card A
    await userEvent.click(screen.getByRole("button", { name: /任务 B/ }));
    await userEvent.click(screen.getByRole("button", { name: /任务 A/ }));
    await userEvent.click(screen.getByRole("button", { name: /起草交付文案/ }));

    // Resolve newer 2nd request first, then older 1st request
    resolveSecondA({
      commitMessage: "feat(task-a): 最新第2次草稿",
      prTitle: "feat(task-a): 最新标题",
      prBody: "最新正文",
      inferredType: "feat",
      filesChanged: 1,
      added: 5,
      deleted: 1,
    });

    const commitBox = (await screen.findByLabelText(
      /提交说明/,
    )) as HTMLTextAreaElement;
    expect(commitBox.value).toContain("最新第2次草稿");

    resolveFirstA({
      commitMessage: "feat(task-a): 过期的第1次草稿",
      prTitle: "feat(task-a): 过期标题",
      prBody: "过期正文",
      inferredType: "feat",
      filesChanged: 1,
      added: 5,
      deleted: 1,
    });

    await new Promise((r) => setTimeout(r, 30));
    expect(
      (screen.getByLabelText(/提交说明/) as HTMLTextAreaElement).value,
    ).toContain("最新第2次草稿");
  });

  it("renders WorkspacePage empty terminal state safely without supportedApps and aligns splitRight locales", async () => {
    expect(en.workspace.splitRight).toBe("Split right");
    expect(ja.workspace.splitRight).toBe("右に分割");
    expect(zhTw.workspace.splitRight).toBe("向右分屏");

    const ws: TaskWorkspace = {
      root: "/repo-empty",
      name: "repo-empty",
      projectName: "repo-empty",
      statuses: ["To Do"],
      defaultStatus: "To Do",
      taskPrefix: "TASK",
      valid: true,
      error: null,
      isGitRepo: true,
      missing: false,
    };
    const terminals = {
      sessions: [
        {
          id: "other-ws-session",
          appId: "claude",
          title: "other",
          launchCwd: "/other-repo",
          launchArgs: "",
          phase: "running",
          generation: 1,
          sequence: 1,
          errorCode: null,
        },
      ],
      launchSession: vi.fn(),
      requestClose: vi.fn(),
      restart: vi.fn(),
    } as unknown as import("@/components/terminal/useTerminalWorkspace").TerminalWorkspace;

    render(
      <WorkspacePage
        workspace={ws}
        tab="terminal"
        onTabChange={vi.fn()}
        terminals={terminals}
        activeWorkspaceTerminalId={null}
        onSelectWorkspaceTerminal={vi.fn()}
        onRevealWorkspace={vi.fn()}
        onRemoveWorkspace={vi.fn()}
        onWorkspacesChanged={vi.fn()}
        onOpenSettingsApps={vi.fn()}
        onStartSession={vi.fn().mockResolvedValue("s")}
        onOpenSession={vi.fn().mockResolvedValue(true)}
        onOpenWorker={vi.fn().mockResolvedValue(true)}
        liveSessionIds={[]}
      />,
    );

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Claude/ })).toBeTruthy(),
    );
  });
});
