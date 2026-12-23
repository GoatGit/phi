import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ArenaComparePanel } from "@/components/tasks/ArenaComparePanel";
import { DatabaseUpgrade } from "@/components/DatabaseUpgrade";
import type { ArenaComparison } from "@/lib/api/superAgent";

const mockInvoke = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("@tauri-apps/plugin-process", () => ({
  exit: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: string | { defaultValue?: string }) => {
      if (typeof opts === "string") return opts;
      return opts?.defaultValue ?? key;
    },
  }),
}));

describe("Super RSI Batch 2 & 3 regressions", () => {
  it("F-035: ArenaComparePanel expands candidate diff files and patch", () => {
    const candidateRecord = {
      candidateId: "c1",
      agentId: "claude",
      model: "claude-sonnet-4",
      status: "completed",
      branch: "arena/c1",
      worktree: "/tmp/c1",
      base: "abc",
      exitCode: 0,
      summary: "Minimal fix",
      estimatedCostUsd: 0.12,
      durationMs: 4000,
    };
    const comparison: ArenaComparison = {
      session: {
        taskId: "t1",
        root: "/repo",
        cardFile: "tasks/t1.md",
        winnerId: null,
        createdAt: Date.now(),
        candidates: [candidateRecord],
      },
      candidates: [
        {
          candidate: candidateRecord,
          diff: {
            base: "abc",
            files: [{ path: "src/app.ts", added: 3, deleted: 1, untracked: false }],
            patch: "@@ -1 +1 @@\n-old\n+new",
            added: 3,
            deleted: 1,
            truncated: false,
            note: null,
          },
        },
      ],
    };

    const onPickWinner = vi.fn();
    render(
      <ArenaComparePanel
        comparison={comparison}
        busy={false}
        onPickWinner={onPickWinner}
      />,
    );

    expect(screen.queryByText("src/app.ts")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /查看 Diff/ }));
    expect(screen.getByText("src/app.ts")).toBeInTheDocument();
    expect(screen.getByText(/\+new/)).toBeInTheDocument();

    // F-035: picking a winner requires confirmation
    fireEvent.click(screen.getByRole("button", { name: "tasks.review.arenaPick" }));
    expect(onPickWinner).not.toHaveBeenCalled();
    expect(screen.getByText("确认采纳该方案？")).toBeInTheDocument();
    const confirmButtons = screen.getAllByRole("button", { name: "tasks.review.arenaPick" });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);
    expect(onPickWinner).toHaveBeenCalledWith("c1");
  });

  it("F-024: DatabaseUpgrade shows portable manual guidance in portable mode", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "is_portable_mode") return true;
      return null;
    });

    render(
      <DatabaseUpgrade
        payload={{ db_version: 99, supported_version: 30, path: "/tmp/phi.db" }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("便携版需手动更新")).toBeInTheDocument();
    });
    expect(
      screen.queryByRole("button", { name: /升级应用/ }),
    ).not.toBeInTheDocument();
  });

  it("F-024: DatabaseUpgrade shows offline state instead of misleading upgradable when check fails", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "is_portable_mode") return false;
      if (cmd === "check_app_update_available") {
        throw new Error("connection timed out");
      }
      return null;
    });

    render(
      <DatabaseUpgrade
        payload={{ db_version: 99, supported_version: 30, path: "/tmp/phi.db" }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("无法连接更新服务器")).toBeInTheDocument();
    });
    expect(screen.getByText("connection timed out")).toBeInTheDocument();
  });
});
