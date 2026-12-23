import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { beforeAll, describe, expect, it, vi } from "vitest";
import zh from "@/i18n/locales/zh.json";
import { ArenaComparePanel } from "@/components/tasks/ArenaComparePanel";
import type { ArenaComparison } from "@/lib/api/superAgent";

const comparisonFixture: ArenaComparison = {
  session: {
    taskId: "TASK-22",
    root: "/repo",
    cardFile: "backlog/tasks/task-22.md",
    createdAt: 1_700_000_000_000,
    winnerId: null,
    candidates: [
      {
        candidateId: "claude",
        agentId: "claude",
        model: "claude-sonnet-4",
        worktree: "/repo/.worktrees/task-22--claude",
        branch: "phi/task-22--claude",
        base: "abc123",
        status: "ready",
        estimatedCostUsd: 0.12,
        durationMs: 18_000,
        exitCode: 0,
        summary: "精简改动",
      },
      {
        candidateId: "codex",
        agentId: "codex",
        model: "gpt-5.3-codex",
        worktree: "/repo/.worktrees/task-22--codex",
        branch: "phi/task-22--codex",
        base: "abc123",
        status: "ready",
        estimatedCostUsd: 0.08,
        durationMs: 14_000,
        exitCode: 0,
        summary: "包含额外重构",
      },
    ],
  },
  candidates: [
    {
      candidate: {
        candidateId: "claude",
        agentId: "claude",
        model: "claude-sonnet-4",
        worktree: "/repo/.worktrees/task-22--claude",
        branch: "phi/task-22--claude",
        base: "abc123",
        status: "ready",
        estimatedCostUsd: 0.12,
        durationMs: 18_000,
        exitCode: 0,
        summary: "精简改动",
      },
      diff: {
        base: "abc123",
        files: [{ path: "src/a.ts", added: 10, deleted: 2, untracked: false }],
        patch: "",
        added: 10,
        deleted: 2,
        truncated: false,
        note: null,
      },
    },
    {
      candidate: {
        candidateId: "codex",
        agentId: "codex",
        model: "gpt-5.3-codex",
        worktree: "/repo/.worktrees/task-22--codex",
        branch: "phi/task-22--codex",
        base: "abc123",
        status: "ready",
        estimatedCostUsd: 0.08,
        durationMs: 14_000,
        exitCode: 0,
        summary: "包含额外重构",
      },
      diff: {
        base: "abc123",
        files: [
          { path: "src/a.ts", added: 24, deleted: 8, untracked: false },
          { path: "src/b.ts", added: 15, deleted: 0, untracked: true },
        ],
        patch: "",
        added: 39,
        deleted: 8,
        truncated: false,
        note: null,
      },
    },
  ],
};

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
});

describe("Round 4 Adversarial Cut: ArenaComparePanel side-by-side comparison", () => {
  it("renders both candidate diffs/costs side by side and invokes onPickWinner", async () => {
    const onPickWinner = vi.fn().mockResolvedValue(undefined);
    render(
      <ArenaComparePanel
        comparison={comparisonFixture}
        busy={false}
        onPickWinner={onPickWinner}
      />,
    );

    expect(screen.getByText("claude-sonnet-4")).toBeTruthy();
    expect(screen.getByText("gpt-5.3-codex")).toBeTruthy();
    expect(screen.getByText("+10")).toBeTruthy();
    expect(screen.getByText("+39")).toBeTruthy();
    expect(screen.getByText("$0.12")).toBeTruthy();
    expect(screen.getByText("$0.08")).toBeTruthy();

    const pickButtons = screen.getAllByRole("button", { name: /采纳此方案/ });
    expect(pickButtons).toHaveLength(2);

    await userEvent.click(pickButtons[0]);
    const confirmBtn = await screen.findByRole("button", { name: /确认|采纳/ });
    await userEvent.click(confirmBtn);
    await waitFor(() => expect(onPickWinner).toHaveBeenCalledWith("claude"));
  });
});
