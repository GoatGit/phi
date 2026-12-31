import { describe, expect, it, vi, beforeEach } from "vitest";
import userEvent from "@testing-library/user-event";
import { render, screen, waitFor } from "@testing-library/react";
import i18n from "i18next";
import { beforeAll } from "vitest";
import zh from "@/i18n/locales/zh.json";
import { RunDiffSection } from "@/components/tasks/RunDiffSection";
import { superAgentApi, type RunDiff } from "@/lib/api/superAgent";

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
    },
  };
});

const runDiff = vi.mocked(superAgentApi.runDiff);
const reviewFile = vi.mocked(superAgentApi.reviewFile);

const diff = (over: Partial<RunDiff> = {}): RunDiff => ({
  base: "0123456",
  files: [
    { path: "src/a.ts", added: 12, deleted: 3, untracked: false },
    { path: "src/b.ts", added: 4, deleted: 0, untracked: true },
  ],
  patch: "diff --git a/src/a.ts b/src/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n",
  added: 16,
  deleted: 3,
  truncated: false,
  note: null,
  ...over,
});

describe("RunDiffSection — 这次运行改了什么", () => {
  beforeEach(() => {
    runDiff.mockReset();
    reviewFile.mockReset();
  });

  it("列出改了哪些文件、各增减多少，新文件单独标出来", async () => {
    runDiff.mockResolvedValue(diff());
    render(<RunDiffSection root="/repo" taskId="TASK-1" fingerprint="f1" />);

    expect(await screen.findByText("src/a.ts")).toBeTruthy();
    expect(screen.getByText("src/b.ts")).toBeTruthy();
    expect(screen.getByText(zh.tasks.diff.untracked)).toBeTruthy();
    expect(runDiff).toHaveBeenCalledWith("/repo", "TASK-1");
  });

  it("补丁默认收起，展开才渲染", async () => {
    const user = userEvent.setup();
    runDiff.mockResolvedValue(diff());
    render(<RunDiffSection root="/repo" taskId="TASK-1" fingerprint="f1" />);

    const toggle = await screen.findByRole("button", {
      name: zh.tasks.diff.show,
    });
    expect(screen.queryByText("old")).toBeNull();
    await user.click(toggle);
    expect(await screen.findByText("old")).toBeTruthy();
    expect(screen.getByText("new")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: zh.tasks.diff.hide }),
    ).toBeTruthy();
  });

  it("没有工作树时如实说没有，而不是显示一个空改动", async () => {
    runDiff.mockResolvedValue(
      diff({ files: [], patch: "", added: 0, deleted: 0, note: "no-worktree" }),
    );
    render(<RunDiffSection root="/repo" taskId="TASK-1" fingerprint="f1" />);
    expect(await screen.findByText(zh.tasks.diff.noWorktree)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: zh.tasks.diff.show }),
    ).toBeNull();
  });

  it("树里没改动时说没改动，而不是空白", async () => {
    runDiff.mockResolvedValue(
      diff({ files: [], patch: "", added: 0, deleted: 0, note: "empty" }),
    );
    render(<RunDiffSection root="/repo" taskId="TASK-1" fingerprint="f1" />);
    expect(await screen.findByText(zh.tasks.diff.empty)).toBeTruthy();
  });

  it("后端报错时把原因原样说出来", async () => {
    runDiff.mockRejectedValue("no-backlog");
    render(<RunDiffSection root="/repo" taskId="TASK-1" fingerprint="f1" />);
    await waitFor(() => {
      expect(
        screen.getByText(i18n.t("tasks.diff.failed", { error: "no-backlog" })),
      ).toBeTruthy();
    });
  });

  it("卡片指纹变了才重新算：并回结论后 diff 会不一样", async () => {
    runDiff.mockResolvedValue(diff());
    const { rerender } = render(
      <RunDiffSection root="/repo" taskId="TASK-1" fingerprint="f1" />,
    );
    await screen.findByText("src/a.ts");
    rerender(<RunDiffSection root="/repo" taskId="TASK-1" fingerprint="f1" />);
    expect(runDiff).toHaveBeenCalledTimes(1);
    rerender(<RunDiffSection root="/repo" taskId="TASK-1" fingerprint="f2" />);
    await waitFor(() => expect(runDiff).toHaveBeenCalledTimes(2));
  });

  it("没有仓库根目录时整块不出现", () => {
    const { container } = render(
      <RunDiffSection root={null} taskId="TASK-1" fingerprint="f1" />,
    );
    expect(container.textContent).toBe("");
    expect(runDiff).not.toHaveBeenCalled();
  });

  it("点击变更文件名可展开只读上下文并在上下文行上留批注", async () => {
    const user = userEvent.setup();
    const onAddNote = vi.fn();
    runDiff.mockResolvedValue(diff());
    reviewFile.mockResolvedValue({
      path: "src/a.ts",
      startLine: 1,
      totalLines: 2,
      lines: ["const first = 1;", "const second = 2;"],
      truncated: false,
      binary: false,
    });

    render(
      <RunDiffSection
        root="/repo"
        taskId="TASK-1"
        fingerprint="f1"
        notes={[]}
        onAddNote={onAddNote}
      />,
    );

    const fileBtn = await screen.findByRole("button", { name: "src/a.ts" });
    await user.click(fileBtn);

    expect(reviewFile).toHaveBeenCalledWith(
      "/repo",
      "TASK-1",
      "src/a.ts",
      1,
      200,
    );
    const secondLine = await screen.findByText("const second = 2;");
    await user.click(secondLine);

    const input = await screen.findByPlaceholderText(
      zh.tasks.review.notePlaceholder,
    );
    await user.type(input, "这里补个空值判断");
    await user.click(
      screen.getByRole("button", { name: zh.tasks.review.noteSave }),
    );
    expect(onAddNote).toHaveBeenCalledWith(
      { path: "src/a.ts", line: 2, side: "new" },
      "这里补个空值判断",
    );
  });
});

it("同编号跨项目切换不沿用补丁和未提交批注", async () => {
  const user = userEvent.setup();
  runDiff.mockResolvedValue(diff());
  const show = (root: string) => (
    <RunDiffSection
      root={root}
      taskId="SHARED"
      fingerprint="f"
      onAddNote={vi.fn()}
    />
  );
  const view = render(show("/a"));
  await user.click(
    await screen.findByRole("button", { name: zh.tasks.diff.show }),
  );
  reviewFile.mockResolvedValue({
    path: "src/a.ts",
    startLine: 1,
    totalLines: 1,
    lines: ["private line"],
    truncated: false,
    binary: false,
  });
  await user.click(await screen.findByRole("button", { name: "src/a.ts" }));
  await user.click(await screen.findByText("private line"));
  await user.type(await screen.findByRole("textbox"), "private");
  view.rerender(show("/b"));
  await screen.findByText("src/a.ts");
  expect(screen.queryByDisplayValue("private")).toBeNull();
  expect(screen.queryByText("new")).toBeNull();
});

it("首次展开实际补丁后冻结耗时，跨项目同名卡不共享", async () => {
  const { taskCreated, firstDiffSeconds } = await import("@/lib/firstDiff");
  const user = userEvent.setup();
  runDiff.mockResolvedValue(diff());
  const now = vi.spyOn(performance, "now");
  try {
    now.mockReturnValue(1000);
    taskCreated("/a", "new");
    render(<RunDiffSection root="/a" taskId="new" fingerprint="f" />);
    const toggle = await screen.findByRole("button", {
      name: zh.tasks.diff.show,
    });
    now.mockReturnValue(6000);
    await user.click(toggle);
    expect(
      await screen.findByText(zh.featureGuide.firstDiff.replace("{{n}}", "5")),
    ).toBeTruthy();
    now.mockReturnValue(10000);
    await user.click(toggle);
    await user.click(toggle);
    expect(firstDiffSeconds("/a", "new")).toBe(5);
    expect(firstDiffSeconds("/b", "new")).toBeUndefined();
  } finally {
    now.mockRestore();
  }
});
