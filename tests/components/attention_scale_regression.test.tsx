import zh from "@/i18n/locales/zh.json";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { assessReviewDecision } from "@/lib/decisionCard";
import {
  playNotifyChime,
  resetNotifyChimeCooldown,
  saveNotifyChimePrefs,
} from "@/lib/notifyChime";
import { BotCombobox } from "@/components/bots/BotCombobox";
import type { RouterAgent } from "@/lib/api/superAgent";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  isTauri: () => true,
}));

const tMock = (k: string, opts?: Record<string, unknown>) => {
  if (k.startsWith("prChecks.")) {
    const key = k.slice("prChecks.".length) as keyof typeof zh.prChecks;
    return zh.prChecks[key].replace("{{n}}", String(opts?.n));
  }
  return opts?.count !== undefined ? `${k}:${opts.count}` : k;
};
const i18nMock = { t: tMock };
vi.mock("react-i18next", () => ({
  useTranslation: () => i18nMock,
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  },
}));

describe("decisionCard risk & verification light", () => {
  it("flags failed or failing verification as high risk", () => {
    const res = assessReviewDecision({
      state: "failed",
      files: 1,
      added: 5,
      deleted: 1,
      evidenceCommands: [{ status: "fail" }],
    });
    expect(res.riskLevel).toBe("high");
    expect(res.light).toBe("fail");
  });

  it("marks clean green done items as low risk", () => {
    const res = assessReviewDecision({
      state: "done",
      files: 0,
      added: 0,
      deleted: 0,
      evidenceCommands: [{ status: "pass" }, { status: "pass" }],
    });
    expect(res.riskLevel).toBe("low");
    expect(res.light).toBe("pass");
    expect(res.lightLabel).toContain("验证全绿");
  });
});

describe("notifyChime coalescing cooldown", () => {
  beforeEach(() => {
    localStorage.clear();
    resetNotifyChimeCooldown();
    saveNotifyChimePrefs({ needsYou: "ping", done: "soft", error: "alert" });
    class MockAudioContext {
      currentTime = 0;
      destination = {};
      createOscillator() {
        return {
          type: "sine",
          frequency: { setValueAtTime: vi.fn() },
          connect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
        };
      }
      createGain() {
        return {
          gain: {
            setValueAtTime: vi.fn(),
            exponentialRampToValueAtTime: vi.fn(),
          },
          connect: vi.fn(),
        };
      }
    }
    (window as unknown as { AudioContext: unknown }).AudioContext =
      MockAudioContext;
  });

  it("coalesces rapid bursts of done chimes into a single chime", () => {
    expect(playNotifyChime("done")).toBe(true);
    expect(playNotifyChime("done")).toBe(false);
    expect(playNotifyChime("done")).toBe(false);
    // error uses independent cooldown bucket
    expect(playNotifyChime("error")).toBe(true);
    expect(playNotifyChime("error")).toBe(false);
  });
});

describe("BotCombobox search across 100 bots", () => {
  it("filters 100 bots instantly by name or description", async () => {
    const bots: RouterAgent[] = Array.from({ length: 100 }, (_, i) => ({
      id: `bot-${i}`,
      name: i === 47 ? "Rust 安全审计专家" : `Worker ${i}`,
      description: i === 47 ? "专注内存安全与并发" : `通用任务 ${i}`,
      prompt: "",
      appId: "claude",
      model: "",
      arguments: [],
      outcome: "",
      boundary: "",
      askUserWhen: [],
      steps: [],
      constraints: [],
      completion: { result: "", evidence: [] },
      avatar: "",
      enabled: true,
      allowedSkillIds: null,
      canEscalateToUser: false,
    }));
    const onChange = vi.fn();
    render(<BotCombobox bots={bots} value={null} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "选择 Bot…" }));
    const search = await screen.findByLabelText("搜索 Bot");
    fireEvent.change(search, { target: { value: "安全审计" } });
    fireEvent.click(
      await screen.findByRole("button", { name: /Rust 安全审计专家/ }),
    );
    expect(onChange).toHaveBeenCalledWith("bot-47");
  });
});

describe("ReviewQueue failed label & safe batch accept", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("renders failed state accurately and only batch-accepts clean done items", async () => {
    const { ReviewQueue } = await import("@/components/tasks/ReviewQueue");
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "router_review_pending") return Promise.resolve([]);
      if (cmd === "router_review_queue") {
        return Promise.resolve([
          {
            root: "/repo",
            taskId: "T-1",
            updatedAt: 1,
            fingerprint: "v1",
            title: "干净已完成1",
            state: "done",
            files: 0,
            added: 0,
            deleted: 0,
            notes: 0,
            unsentNotes: 0,
            branch: null,
            detail: null,
            evidence: {
              reported: true,
              commands: [{ command: "test", status: "pass", note: "" }],
            },
            acceptance: [],
          },
          {
            root: "/repo",
            taskId: "T-2",
            updatedAt: 2,
            fingerprint: "v2",
            title: "干净已完成2",
            state: "done",
            files: 0,
            added: 0,
            deleted: 0,
            notes: 0,
            unsentNotes: 0,
            branch: null,
            detail: null,
            evidence: null,
            acceptance: [],
          },
          {
            root: "/repo",
            taskId: "T-3",
            title: "失败任务",
            state: "failed",
            files: 2,
            added: 10,
            deleted: 3,
            notes: 0,
            unsentNotes: 0,
            branch: "phi/t-3",
            detail: "exit 1",
            evidence: null,
            acceptance: [],
          },
        ]);
      }
      if (cmd === "router_review_notes") return Promise.resolve([]);
      if (cmd === "router_arena_compare") return Promise.resolve(null);
      if (cmd === "router_review_resolve") return Promise.resolve(null);
      if (cmd === "router_batch_action") {
        return Promise.resolve({ okCount: 2, failed: [] });
      }
      return Promise.resolve(null);
    });

    render(
      <ReviewQueue
        activeRoot={null}
        busy={false}
        onOpenTask={() => {}}
        refreshKey={1}
      />,
    );
    expect(await screen.findByText(/失败任务/)).toBeTruthy();
    expect(screen.getAllByText("失败").length).toBeGreaterThan(0);
    expect(screen.getByText("高风险")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /批量过安全项（2）/ }));
    fireEvent.click(
      await screen.findByRole("button", { name: "确认批量通过" }),
    );
    await waitFor(() => {
      const calls = invokeMock.mock.calls.filter(
        (c) => c[0] === "router_batch_action",
      );
      expect(calls.length).toBe(1);
      expect(calls[0][1].action).toBe("accept");
      expect(calls[0][1].items).toEqual([
        {
          root: "/repo",
          taskId: "T-1",
          expected: { fingerprint: "v1", updatedAt: 1, unsentNotes: 0 },
        },
        {
          root: "/repo",
          taskId: "T-2",
          expected: { fingerprint: "v2", updatedAt: 2, unsentNotes: 0 },
        },
      ]);
    });
  });
});

describe("TaskInboxPage failed bucket & attention count", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("shows failed items open at top, collapses done, and excludes running from attention", async () => {
    const { TaskInboxPage } = await import("@/components/tasks/TaskInboxPage");
    const onInboxChanged = vi.fn();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "task_inbox") {
        return Promise.resolve([
          {
            root: "/repo",
            workspaceName: "phi",
            task: {
              id: "T-FAIL",
              title: "构建崩溃任务",
              status: "In Progress",
              assignees: [],
              discussionHold: false,
            },
            run: { state: "failed", detail: "退出码 1", agentName: "Builder" },
          },
          {
            root: "/repo",
            workspaceName: "phi",
            task: {
              id: "T-RUN",
              title: "正常运行任务",
              status: "In Progress",
              assignees: [],
              discussionHold: false,
            },
            run: { state: "working", agentName: "Coder", attempts: 1 },
          },
          {
            root: "/repo",
            workspaceName: "phi",
            task: {
              id: "T-QUEUE",
              title: "卡住排队任务",
              status: "In Progress",
              assignees: [],
              discussionHold: false,
            },
            run: {
              state: "queued",
              detail: "批量重新排队",
              agentName: "Coder",
              attempts: 3,
            },
          },
          {
            root: "/repo",
            workspaceName: "phi",
            task: {
              id: "T-DONE",
              title: "已完成绿卡",
              status: "Done",
              assignees: [],
              discussionHold: false,
            },
            run: { state: "done", agentName: "Tester" },
          },
        ]);
      }
      if (cmd === "router_settings") {
        return Promise.resolve({ agents: [], workerApps: [] });
      }
      return Promise.resolve(null);
    });

    render(
      <TaskInboxPage
        onOpenWorkspace={() => {}}
        onInboxChanged={onInboxChanged}
      />,
    );
    expect(await screen.findByText("构建崩溃任务")).toBeTruthy();
    expect(screen.getByText("退出码 1")).toBeTruthy();
    expect(screen.getByText("运行中")).toBeTruthy();
    expect(screen.getByText("排队中 · 已试 3 次")).toBeTruthy();
    expect(screen.getByText("批量重新排队")).toBeTruthy();
    expect(screen.queryByText("已完成绿卡")).toBeNull();
    await waitFor(() => expect(onInboxChanged).toHaveBeenCalledWith(1));
  });
});
