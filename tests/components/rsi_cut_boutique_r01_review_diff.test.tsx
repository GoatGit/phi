import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import zh from "@/i18n/locales/zh.json";
import { RunDiffSection } from "@/components/tasks/RunDiffSection";
import { ReviewQueue } from "@/components/tasks/ReviewQueue";
import {
  superAgentApi,
  type ReviewNote,
  type RunDiff,
  type WorktreeFileView,
} from "@/lib/api/superAgent";

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
});

vi.mock("@/lib/api/superAgent", async (origin) => {
  const actual = await origin<typeof import("@/lib/api/superAgent")>();
  return {
    ...actual,
    superAgentApi: {
      ...actual.superAgentApi,
      runDiff: vi.fn(),
      reviewFile: vi.fn(),
      reviewQueue: vi.fn(),
      pendingDeliveries: vi.fn(
        async (): Promise<[string, string, string][]> => [],
      ),
      retryWriteback: vi.fn(),
      reviewNotes: vi.fn(),
      addReviewNote: vi.fn(),
      updateReviewNote: vi.fn(),
      deleteReviewNote: vi.fn(),
    },
  };
});

const runDiff = vi.mocked(superAgentApi.runDiff);
const reviewFile = vi.mocked(superAgentApi.reviewFile);
const reviewQueue = vi.mocked(superAgentApi.reviewQueue);
const reviewNotes = vi.mocked(superAgentApi.reviewNotes);

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const makeDiff = (files: RunDiff["files"]): RunDiff => ({
  base: "0123456",
  files,
  patch: "diff --git a/src/a.ts b/src/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n",
  added: 1,
  deleted: 1,
  truncated: false,
  note: null,
});

const makeFileView = (path: string, line: string): WorktreeFileView => ({
  path,
  startLine: 1,
  totalLines: 1,
  lines: [line],
  truncated: false,
  binary: false,
});

describe("Super RSI Boutique R01: ReviewQueue & RunDiffSection reliability cuts", () => {
  beforeEach(() => {
    runDiff.mockReset();
    reviewFile.mockReset();
    reviewQueue.mockReset();
    reviewNotes.mockReset();
    reviewNotes.mockResolvedValue([]);
  });

  it("R1-1: 切换 taskId 时立即清空旧任务的 diff，不把上一张卡的文件名显示在新卡标题下", async () => {
    const t2Diff = deferred<RunDiff>();
    runDiff.mockImplementation((_root, taskId) => {
      if (taskId === "t1") {
        return Promise.resolve(
          makeDiff([
            { path: "src/alpha.ts", added: 3, deleted: 0, untracked: false },
          ]),
        );
      }
      return t2Diff.promise;
    });

    const { rerender } = render(
      <RunDiffSection root="/repo" taskId="t1" fingerprint="1" />,
    );
    expect(await screen.findByText("src/alpha.ts")).toBeTruthy();

    rerender(<RunDiffSection root="/repo" taskId="t2" fingerprint="2" />);
    expect(screen.queryByText("src/alpha.ts")).toBeNull();
    expect(screen.getByText(zh.tasks.diff.loading)).toBeTruthy();

    await act(async () => {
      t2Diff.resolve(
        makeDiff([
          { path: "src/beta.ts", added: 5, deleted: 1, untracked: false },
        ]),
      );
    });
    expect(await screen.findByText("src/beta.ts")).toBeTruthy();
  });

  it("R1-2: 快速切换文件预览时丢弃过期 reviewFile 响应，保持最新点击文件的内容", async () => {
    const user = userEvent.setup();
    runDiff.mockResolvedValue(
      makeDiff([
        { path: "src/a.ts", added: 1, deleted: 0, untracked: false },
        { path: "src/b.ts", added: 1, deleted: 0, untracked: false },
      ]),
    );
    const slowA = deferred<WorktreeFileView>();
    reviewFile.mockImplementation((_root, _taskId, path) => {
      if (path === "src/a.ts") return slowA.promise;
      return Promise.resolve(makeFileView("src/b.ts", "FRESH_B_CONTENT"));
    });

    render(<RunDiffSection root="/repo" taskId="t1" fingerprint="1" />);
    const btnA = await screen.findByRole("button", { name: "src/a.ts" });
    const btnB = screen.getByRole("button", { name: "src/b.ts" });

    await user.click(btnA);
    await user.click(btnB);
    expect(await screen.findByText("FRESH_B_CONTENT")).toBeTruthy();

    await act(async () => {
      slowA.resolve(makeFileView("src/a.ts", "STALE_A_CONTENT"));
    });
    expect(screen.getByText("FRESH_B_CONTENT")).toBeTruthy();
    expect(screen.queryByText("STALE_A_CONTENT")).toBeNull();
  });

  it("R1-3: ReviewQueue 加载失败时展示可点击的「重试」按钮并在重试后恢复列表", async () => {
    const user = userEvent.setup();
    reviewQueue
      .mockRejectedValueOnce(new Error("network timeout"))
      .mockResolvedValueOnce([]);

    render(
      <ReviewQueue
        activeRoot="/repo"
        busy={false}
        onOpenTask={vi.fn()}
        refreshKey={0}
      />,
    );
    const retryBtn = await screen.findByRole("button", {
      name: zh.common.retry,
    });
    expect(retryBtn).toBeTruthy();

    await user.click(retryBtn);
    await waitFor(() => {
      expect(reviewQueue).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByText(/network timeout/)).toBeNull();
  });

  it("R1-4: 编辑批注保存失败时保留编辑框与草稿内容，不吞错或静默关闭", async () => {
    const user = userEvent.setup();
    const note: ReviewNote = {
      id: "n1",
      root: "/repo",
      taskId: "t1",
      file: "src/a.ts",
      line: 1,
      side: "new",
      text: "原始批注",
      createdAt: 1,
      updatedAt: 1,
      sent: false,
    };
    const onEditNote = vi.fn().mockRejectedValue(new Error("save failed"));
    runDiff.mockResolvedValue(
      makeDiff([{ path: "src/a.ts", added: 1, deleted: 0, untracked: false }]),
    );

    render(
      <RunDiffSection
        root="/repo"
        taskId="t1"
        fingerprint="1"
        notes={[note]}
        onEditNote={onEditNote}
      />,
    );

    await user.click(
      await screen.findByRole("button", { name: zh.tasks.review.noteEdit }),
    );
    const textarea = screen.getByDisplayValue("原始批注");
    await user.clear(textarea);
    await user.type(textarea, "未保存修改");
    await user.click(
      screen.getByRole("button", { name: zh.tasks.review.noteSave }),
    );

    await waitFor(() => {
      expect(onEditNote).toHaveBeenCalledWith("n1", "未保存修改");
    });
    expect(screen.getByDisplayValue("未保存修改")).toBeTruthy();
  });
});
