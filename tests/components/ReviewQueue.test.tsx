import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import zh from "@/i18n/locales/zh.json";
import { ReviewQueue } from "@/components/tasks/ReviewQueue";
import type { ReviewItem, ReviewNote } from "@/lib/api/superAgent";

const queue: ReviewItem[] = [
  {
    root: "/repo",
    taskId: "TASK-1",
    title: "把导出重写成流式",
    status: "Doing",
    state: "needs-you",
    detail: "要跑起来得先在 CI 上装 ffmpeg",
    agentName: "文档写手",
    sessionId: "s1",
    updatedAt: 20,
    durationMs: 61_000,
    exitCode: 0,
    evidence: {
      reported: true,
      commands: [{ command: "cargo test", status: "pass", note: "" }],
    },
    acceptance: [{ text: "导出不再落盘", done: false }],
    files: 2,
    added: 12,
    deleted: 3,
    diffNote: null,
    notes: 1,
    unsentNotes: 1,
    branch: "phi/task-1",
  },
];

const notes: ReviewNote[] = [
  {
    id: "n1",
    root: "/repo",
    taskId: "TASK-1",
    file: "src/export.rs",
    line: 30,
    side: "new",
    text: "这里要保留分页",
    createdAt: 1,
    updatedAt: 1,
    sent: false,
  },
];

// `vi.mock` 的工厂会被提到文件最前面，所以这份替身也得跟着提前建。
const api = vi.hoisted(() => ({
  reviewQueue: vi.fn(),
  reviewNotes: vi.fn(),
  sendReview: vi.fn(),
  deliverReview: vi.fn(),
  forceEnd: vi.fn(),
  runDiff: vi.fn(),
  reviewFile: vi.fn(),
  deleteReviewNote: vi.fn(),
  addReviewNote: vi.fn(),
}));

vi.mock("@/lib/api/superAgent", () => ({ superAgentApi: api }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
});

beforeEach(() => {
  api.reviewQueue.mockReset();
  api.reviewQueue.mockResolvedValue(queue);
  api.reviewNotes.mockReset();
  api.reviewNotes.mockResolvedValue(notes);
  api.sendReview.mockReset();
  api.sendReview.mockResolvedValue(1);
  api.deliverReview.mockReset();
  api.deliverReview.mockResolvedValue({
    mode: "squash",
    branch: "phi/task-1",
    targetBranch: "main",
    commit: "abc1234",
    prUrl: null,
    worktreeCleaned: true,
  });
  api.forceEnd.mockReset();
  api.forceEnd.mockResolvedValue(undefined);
  api.runDiff.mockReset();
  api.runDiff.mockResolvedValue(null);
  api.reviewFile.mockReset();
  api.deleteReviewNote.mockReset();
  api.deleteReviewNote.mockResolvedValue(undefined);
  api.addReviewNote.mockReset();
  api.addReviewNote.mockResolvedValue(notes[0]);
});

describe("ReviewQueue", () => {
  it("把未发出的批注数写进按钮，并把意见发回后重新取队列", async () => {
    render(
      <ReviewQueue
        activeRoot="/repo"
        busy={false}
        onOpenTask={vi.fn()}
        refreshKey={0}
      />,
    );

    // 一屏要能看见「要你决定什么」与「验了什么」，而不是只看到标题。
    // 列表与右侧详情各出现一次标题：这里只要确认它渲染出来了。
    expect(
      (await screen.findAllByText("把导出重写成流式")).length,
    ).toBeGreaterThan(0);
    expect(
      screen.getAllByText(/要跑起来得先在 CI 上装 ffmpeg/).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText("cargo test")).toBeTruthy();

    // 三条回传路径都要看得见（R-RV-4）：默认那条把未发条数写在按钮上。
    const send = screen.getByRole("button", { name: /发回并重做（1）/ });
    expect(screen.getByRole("button", { name: /开返工卡（1）/ })).toBeTruthy();
    await userEvent.click(send);

    await waitFor(() =>
      expect(api.sendReview).toHaveBeenCalledWith("/repo", "TASK-1", "requeue"),
    );
    // 发出去就等于退回：队列必须重取，否则刚才那张卡还挂在原地。
    await waitFor(() =>
      expect(api.reviewQueue.mock.calls.length).toBeGreaterThan(1),
    );
  });

  it("没有验证记录时照实说，不假装验过", async () => {
    api.reviewQueue.mockResolvedValueOnce([{ ...queue[0], evidence: null }]);
    render(
      <ReviewQueue
        activeRoot="/repo"
        busy={false}
        onOpenTask={vi.fn()}
        refreshKey={1}
      />,
    );
    expect(await screen.findByText(/智能体没有报验证记录/)).toBeTruthy();
  });

  it("有工作树分支时可直接触发压缩合入并刷新审阅队列", async () => {
    render(
      <ReviewQueue
        activeRoot="/repo"
        busy={false}
        onOpenTask={vi.fn()}
        refreshKey={2}
      />,
    );
    const squashBtn = await screen.findByRole("button", { name: /压缩合入/ });
    expect(screen.getByRole("button", { name: /合并分支/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /推送提 PR/ })).toBeTruthy();

    await userEvent.click(squashBtn);
    await waitFor(() =>
      expect(api.deliverReview).toHaveBeenCalledWith(
        "/repo",
        "TASK-1",
        "squash",
      ),
    );
    await waitFor(() =>
      expect(api.reviewQueue.mock.calls.length).toBeGreaterThan(1),
    );
  });
});
