import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  isTauri: () => true,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  },
}));

const sampleSnapshot = {
  generatedAt: Date.now(),
  patrol: {
    healthScore: 79,
    totalRuns: 6,
    running: 1,
    queued: 0,
    needsYou: 1,
    failed: 1,
    done: 3,
    paused: 0,
  },
  audit: {
    doneTotal: 3,
    verifiedPass: 2,
    verificationFailed: 0,
    missingEvidence: 1,
    highReworkRuns: 1,
    verifiedDoneRatePct: 67,
  },
  finops: {
    todayCostUsd: 8.5,
    dailyCostBudgetUsd: 10.0,
    budgetUsagePct: 85,
    todayDispatches: 6,
    dispatchesPerDay: 200,
    todayJudgeCalls: 2,
    judgeCallsPerDay: 400,
    wastedAttempts: 2,
  },
  scorecard: [
    {
      agentId: "flaky",
      agentName: "Flaky Bot",
      appId: "claude",
      model: "sonnet",
      totalRuns: 3,
      doneCount: 1,
      failedCount: 2,
      needsYouCount: 0,
      firstPassRatePct: 33,
      reworkRatePct: 67,
      failureRatePct: 67,
      avgDurationMs: 5000,
      rating: "retire_candidate",
    },
  ],
  proposals: [
    {
      id: "finops:budget-warn",
      category: "finops",
      title: "启用低成本模型降档策略",
      evidence: "今日花费已达日预算的 85%",
      suggestedContent: "将低风险任务降档至轻量模型。",
      severity: "medium",
    },
  ],
  brain: {
    policy: {
      dailyBudgetWarnPct: 80,
      minSampleForScorecard: 3,
      highReworkThresholdPct: 50,
      highFailureThresholdPct: 40,
      autoDigestEnabled: false,
      digestHour: 18,
      digestMinute: 0,
      digestPushMobile: false,
    },
    memories: [],
    digests: [],
    dismissedProposalIds: [],
  },
};

describe("GovernanceCenterPage (Company Brain & 6 Lead roles)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("renders 6 governance cards, switches to scorecard, and promotes RSI proposal into Company Brain", async () => {
    const { GovernanceCenterPage } = await import(
      "@/components/tasks/GovernanceCenterPage"
    );
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "governance_snapshot") return Promise.resolve(sampleSnapshot);
      if (cmd === "governance_promote_proposal") {
        return Promise.resolve({
          id: "mem-1",
          category: "finops",
          title: "启用低成本模型降档策略",
          content: "将低风险任务降档至轻量模型。",
          source: "rsi-proposal:finops:budget-warn",
          confidence: 1,
          status: "active",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
      }
      if (cmd === "governance_generate_digest") {
        return Promise.resolve({
          date: "2026-12-26",
          generatedAt: Date.now(),
          completed: 3,
          failed: 1,
          needsYou: 1,
          running: 1,
          costUsd: 8.5,
          tldr: "健康分 79",
          exceptions: [],
          budgetNote: "今日花费 $8.50",
        });
      }
      return Promise.resolve(null);
    });

    render(<GovernanceCenterPage />);
    expect(await screen.findByText("79")).toBeTruthy();
    expect(screen.getByText("67%")).toBeTruthy();
    expect(screen.getByText("$8.50")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /生成今日日报/ }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("governance_generate_digest"),
    );

    fireEvent.click(screen.getByRole("tab", { name: /Bot 记分卡/ }));
    expect(await screen.findByText("Flaky Bot")).toBeTruthy();
    expect(screen.getByText("待复核")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /RSI 提案/ }));
    fireEvent.click(await screen.findByRole("button", { name: "晋升记忆" }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("governance_promote_proposal", {
        proposalId: "finops:budget-warn",
      }),
    );
  });

  it("saves scheduled auto-digest policy settings and mobile wake toggle", async () => {
    const { GovernanceCenterPage } = await import(
      "@/components/tasks/GovernanceCenterPage"
    );
    invokeMock.mockImplementation((cmd: string, args?: { policy?: unknown }) => {
      if (cmd === "governance_snapshot") return Promise.resolve(sampleSnapshot);
      if (cmd === "governance_update_policy") {
        return Promise.resolve(args?.policy ?? sampleSnapshot.brain.policy);
      }
      return Promise.resolve(null);
    });

    render(<GovernanceCenterPage />);
    const autoSwitch = await screen.findByRole("switch", {
      name: "定时自动生成日报",
    });
    const timeInput = screen.getByLabelText("日报生成时间") as HTMLInputElement;
    const pushSwitch = screen.getByRole("switch", {
      name: "生成后推送唤醒到手机",
    });

    expect(timeInput.disabled).toBe(true);
    expect(pushSwitch.hasAttribute("disabled")).toBe(true);

    fireEvent.click(autoSwitch);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("governance_update_policy", {
        policy: expect.objectContaining({
          autoDigestEnabled: true,
          digestHour: 18,
          digestMinute: 0,
          digestPushMobile: false,
        }),
      }),
    );

    await waitFor(() => expect(timeInput.disabled).toBe(false));
    fireEvent.change(timeInput, { target: { value: "09:30" } });
    fireEvent.blur(timeInput);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("governance_update_policy", {
        policy: expect.objectContaining({
          autoDigestEnabled: true,
          digestHour: 9,
          digestMinute: 30,
          digestPushMobile: false,
        }),
      }),
    );

    await waitFor(() => expect(pushSwitch.hasAttribute("disabled")).toBe(false));
    fireEvent.click(pushSwitch);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("governance_update_policy", {
        policy: expect.objectContaining({
          autoDigestEnabled: true,
          digestHour: 9,
          digestMinute: 30,
          digestPushMobile: true,
        }),
      }),
    );
  });
});
