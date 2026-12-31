import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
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

describe("ReviewQueue", () => {
  it("主动读取 PR 并只交回当前提交选择的节点", async () => {
    const head = "b".repeat(40);
    api.reviewQueue.mockResolvedValue([{ ...queue[0], repairHead: head }]);
    api.prFindings.mockResolvedValue({
      number: 42,
      findings: [
        { id: "check_1", label: "lint", thread: false },
        { id: "thread_2", label: "a.rs:3", thread: true },
      ],
    });
    render(
      <ReviewQueue
        activeRoot="/repo"
        busy={false}
        onOpenTask={vi.fn()}
        refreshKey={0}
      />,
    );
    const inspect = await screen.findByRole("button", {
      name: "查看 GitHub PR 检查",
    });
    expect(api.prFindings).not.toHaveBeenCalled();
    await userEvent.click(inspect);
    const buttons = await screen.findAllByRole("button", {
      name: "交回原会话修复",
    });
    expect(buttons).toHaveLength(2);
    await userEvent.click(buttons[1]);
    expect(api.repairPr).toHaveBeenCalledWith(
      { root: "/repo", taskId: "TASK-1", sessionId: "s1", updatedAt: 20, head },
      { number: 42, id: "thread_2" },
    );
  });

  it("批量通过跳过已有失败证据的完成项", async () => {
    const done = {
      ...queue[0],
      state: "done",
      branch: null,
      files: 0,
      unsentNotes: 0,
    };
    api.reviewQueue.mockResolvedValue([
      done,
      { ...done, taskId: "TASK-2" },
      {
        ...done,
        taskId: "TASK-3",
        evidence: {
          reported: true,
          commands: [{ command: "check", status: "fail", note: "" }],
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
    expect(await screen.findByText(/批量过安全项/)).toHaveTextContent(
      "批量过安全项（2）",
    );
  });

  it("只交回失败项的序号、原会话和提交，不带日志正文", async () => {
    const head = "a".repeat(40);
    api.reviewQueue.mockResolvedValue([
      {
        ...queue[0],
        repairHead: head,
        evidence: {
          reported: true,
          commands: [
            { command: "check", status: "fail", note: "untrusted note" },
          ],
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
    await userEvent.click(
      await screen.findByRole("button", { name: "交回原会话修复" }),
    );
    await waitFor(() =>
      expect(api.repairCheck).toHaveBeenCalledWith({
        root: "/repo",
        taskId: "TASK-1",
        updatedAt: 20,
        sessionId: "s1",
        head,
        check: 0,
      }),
    );
  });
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

it("restores pending local writes even when the queue is empty", async () => {
  api.reviewQueue.mockResolvedValue([]);
  api.pendingDeliveries.mockResolvedValueOnce([
    ["/repo", "TASK-1", "main (123)"],
    ["/other", "TASK-2", "hidden"],
  ]);
  render(
    <ReviewQueue
      activeRoot="/repo"
      busy={false}
      onOpenTask={vi.fn()}
      refreshKey={0}
    />,
  );
  const retry = await screen.findByRole("button", {
    name: zh.prChecks.retryLocal,
  });
  expect(screen.queryByText("hidden")).toBeNull();
  await userEvent.click(retry);
  expect(api.retryWriteback).toHaveBeenCalledWith("/repo", "TASK-1");
  await waitFor(() =>
    expect(screen.queryByText(zh.prChecks.retryLocal)).toBeNull(),
  );
});

it("waits for CI, never repairs skipped checks and disarms after one repair", async () => {
  const head = "a".repeat(40);
  api.reviewQueue.mockResolvedValue([{ ...queue[0], repairHead: head }]);
  api.repairPr.mockClear();
  const report = {
    number: 34,
    state: "OPEN",
    pending: 1,
    findings: [
      { id: "skip", thread: false, blocked: true, label: "SKIPPED" },
      { id: "fail", thread: false, blocked: false, label: "unit" },
    ],
  };
  api.prFindings
    .mockResolvedValueOnce(report)
    .mockResolvedValueOnce(report)
    .mockResolvedValue({ ...report, pending: 0 });
  render(
    <ReviewQueue
      activeRoot="/repo"
      busy={false}
      onOpenTask={vi.fn()}
      refreshKey={0}
    />,
  );
  await userEvent.click(
    await screen.findByRole("button", { name: zh.prChecks.inspect }),
  );
  const watch = await screen.findByLabelText(zh.prChecks.watch);
  expect(screen.getAllByText(zh.firstSteps.repair)).toHaveLength(1);
  vi.useFakeTimers();
  try {
    fireEvent.click(watch);
    fireEvent.click(screen.getByLabelText(zh.prChecks.auto));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(api.repairPr).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(api.repairPr).toHaveBeenCalledWith(
      expect.objectContaining({ head }),
      { number: 34, id: "fail" },
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120000);
    });
    expect(api.repairPr).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("restores monitoring only for the submitted PR and never restores automatic repair", async () => {
  const head = "b".repeat(40);
  const entry = { ...queue[0], prNumber: 51, repairHead: head };
  api.reviewQueue.mockResolvedValue([entry]);
  api.prFindings.mockResolvedValue({
    number: 51,
    state: "OPEN",
    pending: 1,
    findings: [],
  });
  api.repairPr.mockClear();
  const show = () =>
    render(
      <ReviewQueue
        activeRoot="/repo"
        busy={false}
        onOpenTask={vi.fn()}
        refreshKey={0}
      />,
    );
  const view = show();
  await userEvent.click(
    await screen.findByRole("button", {
      name: "PR #51 · " + zh.prChecks.inspect,
    }),
  );
  await userEvent.click(await screen.findByLabelText(zh.prChecks.watch));
  await userEvent.click(screen.getByLabelText(zh.prChecks.auto));
  view.unmount();
  const next = show();
  expect(
    await screen.findByLabelText(zh.prChecks.auto, {}, { timeout: 3000 }),
  ).not.toBeChecked();
  expect(screen.getByLabelText(zh.prChecks.watch)).toBeChecked();
  expect(api.repairPr).not.toHaveBeenCalled();
  await userEvent.click(screen.getByLabelText(zh.prChecks.watch));
  next.unmount();
});
