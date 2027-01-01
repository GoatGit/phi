import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  formatTaskCardDuration,
  formatTaskCardMessage,
  formatTaskResultMessage,
  parseTaskCardMessage,
  parseTaskResultMessage,
} from "@/components/bots/taskCardProtocol";
import {
  TaskResultCard,
  TaskRunCard,
} from "@/components/bots/TaskRunCard";
import { tasksApi } from "@/lib/api/tasks";

describe("taskCardProtocol & inline cards", () => {
  it("roundtrips inline task card and task result messages safely", () => {
    const cardMsg = formatTaskCardMessage({
      kind: "board",
      root: "/tmp/demo",
      taskId: "TASK-42",
      title: "修复终端全屏",
      assignee: "产品经理",
    });
    expect(parseTaskCardMessage(cardMsg)).toEqual({
      kind: "board",
      root: "/tmp/demo",
      taskId: "TASK-42",
      specId: null,
      title: "修复终端全屏",
      assignee: "产品经理",
      triggerKind: undefined,
      pattern: undefined,
    });
    expect(parseTaskCardMessage("普通回复")).toBeNull();
    expect(parseTaskCardMessage("[[PHI_TASK_CARD:{bad json}]]")).toBeNull();

    const resMsg = formatTaskResultMessage({
      root: "/tmp/demo",
      taskId: "TASK-42",
      title: "修复终端全屏",
      state: "done",
      outcome: "已完成对标报告并更新 IDEAS。",
      artifacts: [{ label: "report.md", path: "backlog/reports/report.md" }],
      durationMs: 75000,
    });
    const parsed = parseTaskResultMessage(resMsg);
    expect(parsed?.taskId).toBe("TASK-42");
    expect(parsed?.artifacts).toHaveLength(1);
    expect(formatTaskCardDuration(75000)).toBe("1m 15s");
    expect(formatTaskCardDuration(9000)).toBe("9s");
  });

  it("renders TaskRunCard and TaskResultCard with actions", () => {
    const onOpenBoard = vi.fn();
    const onQuote = vi.fn();
    render(
      <>
        <TaskRunCard
          card={{
            kind: "board",
            root: "/tmp/demo",
            taskId: "TASK-42",
            title: "修复终端全屏",
            assignee: "Lead",
          }}
          onOpenWorkspaceBoard={onOpenBoard}
        />
        <TaskResultCard
          result={{
            root: "/tmp/demo",
            taskId: "TASK-42",
            title: "修复终端全屏",
            state: "done",
            outcome: "已交付完整对标分析。",
            artifacts: [{ label: "analysis.md", path: "backlog/analysis.md" }],
            durationMs: 42000,
          }}
          onOpenWorkspaceBoard={onOpenBoard}
          onQuoteReply={onQuote}
        />
      </>,
    );
    expect(screen.getAllByText("TASK-42")).toHaveLength(2);
    expect(screen.getByText("已交付完整对标分析。")).toBeTruthy();
    expect(screen.getByText("analysis.md")).toBeTruthy();
    expect(screen.getByText("42s")).toBeTruthy();
  });

  it("opens preview dialog when clicking an artifact chip", async () => {
    const readSpy = vi.spyOn(tasksApi, "readArtifact").mockResolvedValue({
      path: "backlog/analysis.md",
      content: "# 对标分析正文",
      size: 128,
      truncated: false,
      isBinary: false,
    });
    render(
      <TaskResultCard
        result={{
          root: "/tmp/demo",
          taskId: "TASK-42",
          title: "修复终端全屏",
          state: "done",
          outcome: "已交付完整对标分析。",
          artifacts: [{ label: "analysis.md", path: "backlog/analysis.md" }],
          durationMs: 42000,
        }}
      />,
    );
    fireEvent.click(screen.getByText("analysis.md"));
    await waitFor(() => {
      expect(readSpy).toHaveBeenCalledWith("/tmp/demo", "backlog/analysis.md", {
        taskId: "TASK-42",
        binary: false,
      });
    });
    expect(await screen.findByText("对标分析正文")).toBeTruthy();
    readSpy.mockRestore();
  });
});
