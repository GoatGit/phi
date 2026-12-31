import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

const invokeMock = vi.fn();
const listeners = new Map<string, (ev: { payload: unknown }) => void>();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  isTauri: () => true,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((event: string, cb: (ev: { payload: unknown }) => void) => {
    listeners.set(event, cb);
    return Promise.resolve(() => {
      listeners.delete(event);
    });
  }),
}));

const tMock = (k: string, opts?: Record<string, unknown>) =>
  opts?.count !== undefined ? `${k}:${opts.count}` : k;
const i18nMock = { t: tMock };
vi.mock("react-i18next", () => ({
  useTranslation: () => i18nMock,
}));

const toastWarning = vi.fn();
vi.mock("@/contexts/UpdateContext", () => ({
  useUpdate: () => ({ hasUpdate: false, isReadyToInstall: false }),
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    warning: (...args: unknown[]) => toastWarning(...args),
    error: vi.fn(),
  },
}));

describe("ReviewQueue real-time listener, TL;DR card & keyboard triage", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    toastWarning.mockReset();
    listeners.clear();
  });

  it("renders TL;DR card, navigates with j/k, blocks 'a' on failed, accepts clean with 'a'", async () => {
    const { ReviewQueue } = await import("@/components/tasks/ReviewQueue");
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "router_review_pending") return Promise.resolve([]);
      if (cmd === "router_review_queue") {
        return Promise.resolve([
          {
            root: "/repo",
            taskId: "T-FAIL",
            title: "失败卡",
            state: "failed",
            files: 1,
            added: 2,
            deleted: 1,
            notes: 0,
            unsentNotes: 0,
            branch: "phi/t-fail",
            detail: "exit 1",
            durationMs: 1200,
            exitCode: 1,
            evidence: null,
            acceptance: [],
          },
          {
            root: "/repo",
            taskId: "T-CLEAN",
            title: "干净卡",
            state: "done",
            files: 0,
            added: 0,
            deleted: 0,
            notes: 0,
            unsentNotes: 0,
            branch: null,
            detail: null,
            durationMs: 900,
            exitCode: 0,
            evidence: {
              reported: true,
              commands: [{ command: "vitest", status: "pass", note: "" }],
            },
            acceptance: [],
          },
        ]);
      }
      if (cmd === "router_review_notes") return Promise.resolve([]);
      if (cmd === "router_arena_compare") return Promise.resolve(null);
      if (cmd === "router_review_resolve") return Promise.resolve(null);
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
    expect(await screen.findByTestId("review-tldr-card")).toBeTruthy();

    // First item is failed: pressing 'a' must warn instead of accepting
    fireEvent.keyDown(window, { key: "a" });
    expect(toastWarning).toHaveBeenCalled();
    expect(
      invokeMock.mock.calls.filter((c) => c[0] === "router_review_resolve")
        .length,
    ).toBe(0);

    // Move to second clean item with 'j' and accept with 'a'
    fireEvent.keyDown(window, { key: "j" });
    await waitFor(() =>
      expect(screen.getByTestId("review-tldr-card").textContent).toContain(
        "验证全绿",
      ),
    );
    fireEvent.keyDown(window, { key: "a" });
    await waitFor(() => {
      const resolveCalls = invokeMock.mock.calls.filter(
        (c) => c[0] === "router_review_resolve",
      );
      expect(resolveCalls.length).toBe(1);
      expect(resolveCalls[0][1].taskId).toBe("T-CLEAN");
    });

    // Subscribes to router:updated for instant refresh
    expect(listeners.has("router:updated")).toBe(true);
  });
});

describe("TaskInboxPage inline quick actions & real-time refresh", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    listeners.clear();
  });

  it("does not surface a late inbox failure after leaving the page", async () => {
    const { TaskInboxPage } = await import("@/components/tasks/TaskInboxPage");
    const { toast } = await import("sonner");
    vi.mocked(toast.error).mockClear();
    let reject!: (reason: Error) => void;
    const request = new Promise((_, fail) => {
      reject = fail;
    });
    invokeMock.mockImplementation((cmd: string) =>
      cmd === "task_inbox" ? request : Promise.resolve({}),
    );
    const view = render(<TaskInboxPage onOpenWorkspace={() => {}} />);
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "task_inbox")).toBe(
      true,
    );
    view.unmount();
    await act(async () => {
      reject(new Error("late failure"));
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("allows one-click retry on failed row without opening drawer and listens to router:updated", async () => {
    const { TaskInboxPage } = await import("@/components/tasks/TaskInboxPage");
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "task_inbox") {
        return Promise.resolve([
          {
            root: "/repo",
            workspaceName: "phi",
            task: {
              id: "T-ERR",
              title: "需要重试的任务",
              status: "In Progress",
              assignees: [],
              discussionHold: false,
            },
            run: { state: "failed", detail: "退出码 1", agentName: "Builder" },
          },
        ]);
      }
      if (cmd === "router_settings") {
        return Promise.resolve({ agents: [], workerApps: [] });
      }
      if (cmd === "router_batch_action") {
        return Promise.resolve({ okCount: 1, failed: [] });
      }
      return Promise.resolve(null);
    });

    render(<TaskInboxPage onOpenWorkspace={() => {}} />);
    const retryBtn = await screen.findByRole("button", { name: "重试" });
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("router_batch_action", {
        items: [{ root: "/repo", taskId: "T-ERR" }],
        action: "requeue",
        agentId: null,
      });
    });
    expect(listeners.has("router:updated")).toBe(true);
  });
});

describe("Sidebar Fleet Pulse strip (F-065)", () => {
  it("renders aggregated failed/needsYou/running counts and navigates to inbox", async () => {
    const { QueryClient, QueryClientProvider } = await import(
      "@tanstack/react-query"
    );
    const { Sidebar } = await import("@/components/shell/Sidebar");
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onSelectPage = vi.fn();
    render(
      <QueryClientProvider client={qc}>
        <Sidebar
          view="inbox"
          workspaces={[
            {
              root: "/a",
              name: "alpha",
              projectName: null,
              statuses: ["To Do", "In Progress", "Done"],
              defaultStatus: "To Do",
              taskPrefix: "A",
              valid: true,
              error: null,
              isGitRepo: true,
            },
            {
              root: "/b",
              name: "beta",
              projectName: null,
              statuses: ["To Do", "In Progress", "Done"],
              defaultStatus: "To Do",
              taskPrefix: "B",
              valid: true,
              error: null,
              isGitRepo: true,
            },
          ]}
          workspaceBadges={{
            "/a": {
              running: 2,
              review: 0,
              failed: 1,
              needsYou: 3,
              terminals: 0,
            },
            "/b": {
              running: 4,
              review: 1,
              failed: 2,
              needsYou: 0,
              terminals: 0,
            },
          }}
          inboxAttentionCount={6}
          inboxBreakdown={{ failed: 3, needsYou: 3, running: 6 }}
          activeWorkspaceRoot={null}
          onSelectWorkspace={() => {}}
          onAddWorkspace={() => {}}
          onRemoveWorkspace={() => {}}
          onSelectPage={onSelectPage}
        />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("fleet-pulse-strip")).toBeNull();
    expect(screen.queryByRole("button", { name: "治理中心" })).toBeNull();
    const centerBtn = await screen.findByTestId("sidebar-inbox-button");
    expect(centerBtn.textContent).toContain("指挥中心");
    expect(centerBtn.textContent).toContain("6");
    expect(centerBtn.getAttribute("title")).toBe(
      "失败 3 · 待处理 3 · 运行中 6",
    );
    fireEvent.click(centerBtn);
    expect(onSelectPage).toHaveBeenCalledWith("inbox");
  });
});
