import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import zh from "@/i18n/locales/zh.json";
import { ReviewQueue } from "@/components/tasks/ReviewQueue";
import {
  findWorkspaceSplitOwner,
  pruneWorkspaceSplitState,
  splitWorkspacePane,
  type WorkspaceSplitState,
} from "@/components/workspace/workspaceSplitState";
import type { DeliveryDraft, ReviewItem } from "@/lib/api/superAgent";

const twoItems: ReviewItem[] = [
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

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
});

beforeEach(() => {
  api.reviewQueue.mockReset();
  api.reviewQueue.mockImplementation(async () =>
    twoItems.map((item) => ({ ...item })),
  );
  api.reviewNotes.mockReset();
  api.reviewNotes.mockResolvedValue([]);
  api.arenaCompare.mockReset();
  api.arenaCompare.mockResolvedValue(null);
  api.runDiff.mockReset();
  api.runDiff.mockResolvedValue(null);
  api.draftDelivery.mockReset();
});

describe("Round 6 Tier 4 Hardening Cuts", () => {
  it("ignores stale draftDelivery responses after switching cards and preserves draft across refreshKey updates", async () => {
    let resolveDraftA!: (draft: DeliveryDraft) => void;
    api.draftDelivery.mockImplementationOnce(
      () =>
        new Promise<DeliveryDraft>((resolve) => {
          resolveDraftA = resolve;
        }),
    );

    const { rerender } = render(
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

    // Switch to Card B before Card A's draft resolves
    const cardBBtn = screen.getByRole("button", { name: /任务 B/ });
    await userEvent.click(cardBBtn);

    resolveDraftA({
      commitMessage: "feat(task-a): 卡 A 的提交说明",
      prTitle: "feat(task-a): 卡 A 的 PR 标题",
      prBody: "卡 A 的正文",
      inferredType: "feat",
      filesChanged: 1,
      added: 5,
      deleted: 1,
    });

    // Give promise microtasks a chance to flush: Card A's draft must NOT appear on Card B
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByLabelText(/提交说明/)).toBeNull();

    // Now open draft on Card B and verify refreshKey bump does NOT wipe user edits
    api.draftDelivery.mockResolvedValueOnce({
      commitMessage: "feat(task-b): 卡 B 初始说明",
      prTitle: "feat(task-b): 卡 B 标题",
      prBody: "卡 B 正文",
      inferredType: "feat",
      filesChanged: 1,
      added: 8,
      deleted: 2,
    });
    await userEvent.click(screen.getByRole("button", { name: /起草交付文案/ }));
    const commitBox = (await screen.findByLabelText(
      /提交说明/,
    )) as HTMLTextAreaElement;
    await userEvent.type(commitBox, "（已手改）");

    rerender(
      <ReviewQueue
        activeRoot="/repo"
        busy={false}
        onOpenTask={vi.fn()}
        refreshKey={1}
      />,
    );
    await waitFor(() =>
      expect(api.reviewQueue.mock.calls.length).toBeGreaterThanOrEqual(2),
    );
    const commitBoxAfter = screen.getByLabelText(
      /提交说明/,
    ) as HTMLTextAreaElement;
    expect(commitBoxAfter.value).toContain("（已手改）");
  });

  it("locates child pane owner and prunes split trees only when sessions actually disappear", () => {
    let state: WorkspaceSplitState = { trees: {}, activePaneByRoot: {} };
    state = splitWorkspacePane(state, "s1", "s1", "right", "s2");
    state = splitWorkspacePane(state, "s3", "s3", "down", "s4");

    expect(findWorkspaceSplitOwner(state.trees, "s2")).toBe("s1");
    expect(findWorkspaceSplitOwner(state.trees, "s4")).toBe("s3");
    expect(findWorkspaceSplitOwner(state.trees, "unknown")).toBeNull();

    // Cancel close: all sessions still exist -> trees untouched
    const unchanged = pruneWorkspaceSplitState(
      state,
      new Set(["s1", "s2", "s3", "s4"]),
    );
    expect(unchanged).toBe(state);

    // Inactive tree root s3 actually closed -> s3 tree collapses, s1 tree preserved
    const pruned = pruneWorkspaceSplitState(state, new Set(["s1", "s2", "s4"]));
    expect(pruned.trees.s1).toBeTruthy();
    expect(pruned.trees.s3).toBeUndefined();
    expect(pruned.trees.s4).toBeUndefined();
  });
});
