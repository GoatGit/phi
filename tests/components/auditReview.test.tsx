import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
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
    fingerprint: "review-v1",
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
  pendingDeliveries: vi.fn(async (): Promise<[string, string, string][]> => []),
  retryWriteback: vi.fn(),
  resolveReview: vi.fn(),
  reviewNotes: vi.fn(),
  repairCheck: vi.fn(),
  prFindings: vi.fn(),
  repairPr: vi.fn(),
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
it("audit: clicking accept should pause on failed evidence and unsent feedback", async () => {
  api.reviewQueue.mockResolvedValue([
    {
      ...queue[0],
      state: "failed",
      evidence: {
        reported: true,
        commands: [{ command: "build", status: "fail", note: "" }],
      },
    },
  ]);
  render(
    <ReviewQueue
      activeRoot="/repo"
      busy={false}
      onOpenTask={vi.fn()}
      refreshKey={0}
    />,
  );
  await userEvent.click(await screen.findByRole("button", { name: "收下" }));
  expect(api.resolveReview).not.toHaveBeenCalled();
  expect(await screen.findByText("确认收下 TASK-1？")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "收下" }));
  expect(api.resolveReview).toHaveBeenCalledWith("/repo", "TASK-1", "accept", {
    updatedAt: 20,
    fingerprint: "review-v1",
    unsentNotes: 1,
  });
});
