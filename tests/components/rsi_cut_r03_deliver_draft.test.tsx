import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import zh from "@/i18n/locales/zh.json";
import { ReviewQueue } from "@/components/tasks/ReviewQueue";
import type { DeliveryDraft, ReviewItem } from "@/lib/api/superAgent";

const queue: ReviewItem[] = [
  {
    root: "/repo",
    taskId: "TASK-9",
    title: "修复工作树清理竞态",
    status: "Doing",
    state: "done",
    detail: null,
    agentName: "Codex",
    sessionId: "s9",
    fingerprint: "review-v1",
    updatedAt: 99,
    durationMs: 12_000,
    exitCode: 0,
    evidence: {
      reported: true,
      commands: [{ command: "cargo test", status: "pass", note: "" }],
    },
    acceptance: [{ text: "清理无残留目录", done: true }],
    files: 1,
    added: 14,
    deleted: 2,
    diffNote: null,
    notes: 0,
    unsentNotes: 0,
    branch: "phi/task-9",
  },
];

const draftFixture: DeliveryDraft = {
  commitMessage: "fix(task-9): 修复工作树清理竞态\n\nFiles: 1 (+14 / -2)",
  prTitle: "fix(task-9): 修复工作树清理竞态",
  prBody:
    "## Summary\n- Task: `TASK-9`\n\n## Changes\n- `src/worktree.rs` (+14 / -2)",
  inferredType: "fix",
  filesChanged: 1,
  added: 14,
  deleted: 2,
};

const api = vi.hoisted(() => ({
  reviewQueue: vi.fn(),
  pendingDeliveries: vi.fn(async (): Promise<[string, string, string][]> => []),
  retryWriteback: vi.fn(),
  reviewNotes: vi.fn(),
  sendReview: vi.fn(),
  deliverReview: vi.fn(),
  draftDelivery: vi.fn(),
  forceEnd: vi.fn(),
  runDiff: vi.fn(),
  reviewFile: vi.fn(),
  deleteReviewNote: vi.fn(),
  addReviewNote: vi.fn(),
  resolveReview: vi.fn(),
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
  api.reviewNotes.mockResolvedValue([]);
  api.draftDelivery.mockReset();
  api.draftDelivery.mockResolvedValue(draftFixture);
  api.deliverReview.mockReset();
  api.deliverReview.mockResolvedValue({
    mode: "pr",
    branch: "phi/task-9",
    targetBranch: null,
    commit: "def5678",
    prUrl: "https://github.com/org/repo/pull/9",
    worktreeCleaned: false,
  });
  api.runDiff.mockReset();
  api.runDiff.mockResolvedValue(null);
});

describe("Round 3 Adversarial Cut: Delivery auto-draft editor in ReviewQueue", () => {
  it("loads auto-drafted commit/PR copy, lets user edit, and delivers with edited draft", async () => {
    render(
      <ReviewQueue
        activeRoot="/repo"
        busy={false}
        onOpenTask={vi.fn()}
        refreshKey={0}
      />,
    );

    const draftBtn = await screen.findByRole("button", {
      name: /起草交付文案/,
    });
    await userEvent.click(draftBtn);

    await waitFor(() =>
      expect(api.draftDelivery).toHaveBeenCalledWith("/repo", "TASK-9"),
    );

    const commitBox = (await screen.findByLabelText(
      /提交说明/,
    )) as HTMLTextAreaElement;
    const prTitleBox = screen.getByLabelText(/PR 标题/) as HTMLInputElement;
    const prBodyBox = screen.getByLabelText(/PR 描述/) as HTMLTextAreaElement;

    expect(commitBox.value).toContain("fix(task-9):");
    expect(prTitleBox.value).toBe("fix(task-9): 修复工作树清理竞态");
    expect(prBodyBox.value).toContain("## Summary");

    await userEvent.clear(prTitleBox);
    await userEvent.type(prTitleBox, "fix(task-9): 彻底修复工作树清理竞态");

    const confirmPrBtn = screen.getByRole("button", { name: /按草稿提 PR/ });
    await userEvent.click(confirmPrBtn);

    await waitFor(() =>
      expect(api.deliverReview).toHaveBeenCalledWith(
        "/repo",
        "TASK-9",
        "pr",
        draftFixture.commitMessage,
        undefined,
        "fix(task-9): 彻底修复工作树清理竞态",
        draftFixture.prBody,
      ),
    );
  });
});
