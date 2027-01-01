import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

const invokeMock = vi.fn();
const listenMock = vi.fn<(...args: unknown[]) => Promise<() => void>>(() =>
  Promise.resolve(() => {}),
);
const searchMessagesMock = vi.fn();
const pairPollMock = vi.fn();
const stableT = (k: string, d?: string) => (typeof d === "string" ? d : k);
const stableI18n = { language: "zh" };

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  isTauri: () => false,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: unknown[]) => listenMock(...args),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: stableT, i18n: stableI18n }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

vi.mock("@/lib/api/bots", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/api/bots")>();
  return {
    ...mod,
    botsApi: {
      ...mod.botsApi,
      searchMessages: (...args: unknown[]) => searchMessagesMock(...args),
    },
  };
});

vi.mock("@/lib/api/net", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/api/net")>();
  return {
    ...mod,
    netApi: {
      ...mod.netApi,
      pairPoll: (...args: unknown[]) => pairPollMock(...args),
      status: vi.fn(() =>
        Promise.resolve({
          running: true,
          nodeId: "node-1",
          displayName: "Mac",
          brokerOrigin: "https://example.com",
          listenAddr: "",
          pairedCount: 0,
        }),
      ),
      listNodes: vi.fn(() => Promise.resolve([])),
      pairedDevices: vi.fn(() => Promise.resolve([])),
      pairCreate: vi.fn(() =>
        Promise.resolve({
          code: "123456",
          expiresAt: Date.now() + 60_000,
          expiresIn: 60,
        }),
      ),
    },
  };
});

describe("R1: unstable callback refs, infinite loops & polling mutex", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    searchMessagesMock.mockReset();
    pairPollMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("TaskInboxPage does not loop when parent passes inline onInboxChanged allocating a new object", async () => {
    const { TaskInboxPage } = await import("@/components/tasks/TaskInboxPage");
    let inboxCalls = 0;
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "task_inbox") {
        inboxCalls += 1;
        if (inboxCalls > 5) return new Promise(() => {});
        return Promise.resolve([
          {
            root: "/repo",
            workspaceName: "phi",
            task: {
              id: "T-1",
              title: "稳定任务行",
              status: "In Progress",
              assignees: [],
              discussionHold: false,
            },
            run: { state: "failed", detail: "exit 1", agentName: "Builder" },
          },
        ]);
      }
      if (cmd === "router_settings") {
        return Promise.resolve({ agents: [], workerApps: [] });
      }
      return Promise.resolve(null);
    });

    function Wrapper() {
      const [summary, setSummary] = useState({ attention: 0 });
      return (
        <div data-attention={summary.attention}>
          <TaskInboxPage
            onOpenWorkspace={() => {}}
            onInboxChanged={(count) =>
              setSummary((prev) => ({ ...prev, attention: count }))
            }
          />
        </div>
      );
    }

    render(<Wrapper />);
    await waitFor(() => expect(inboxCalls).toBeGreaterThanOrEqual(1));
    await new Promise((r) => setTimeout(r, 120));
    expect(inboxCalls).toBe(1);
    expect(screen.getByText("稳定任务行")).toBeTruthy();
  });

  it("WorkspaceGitPanel does not loop when parent passes inline onCountChange allocating a new object", async () => {
    const { WorkspaceGitPanel } = await import(
      "@/components/workspace/WorkspaceGitPanel"
    );
    let diffCalls = 0;
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "workspace_git_diff") {
        diffCalls += 1;
        if (diffCalls > 5) return new Promise(() => {});
        return Promise.resolve({
          isRepo: true,
          branch: "main",
          files: [{ path: "a.ts", status: "M" }],
          diff: "diff --git a/a.ts b/a.ts\n",
        });
      }
      return Promise.resolve(null);
    });

    function Wrapper() {
      const [state, setState] = useState({ count: 0 });
      return (
        <div data-count={state.count}>
          <WorkspaceGitPanel
            root="/repo"
            onCountChange={(c) => setState({ count: c })}
          />
        </div>
      );
    }

    render(<Wrapper />);
    await waitFor(() => expect(diffCalls).toBeGreaterThanOrEqual(1));
    await new Promise((r) => setTimeout(r, 120));
    expect(diffCalls).toBe(1);
  });

  it("CommandPalette does not re-run searchMessages when parent re-renders with new inline onSelectMessageHit", async () => {
    const { CommandPalette } = await import(
      "@/components/shell/CommandPalette"
    );
    searchMessagesMock.mockResolvedValue([]);

    const baseProps = {
      open: true,
      onOpenChange: () => {},
      workspaces: [],
      bots: [],
      groups: [],
      onSelectBot: () => {},
      onSelectGroup: () => {},
      onSelectWorkspace: () => {},
      onCreateBot: () => {},
      onCreateGroup: () => {},
      onAddWorkspace: () => {},
      onSelectPage: () => {},
    };

    const { rerender } = render(
      <CommandPalette {...baseProps} onSelectMessageHit={() => {}} />,
    );
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "hello" } });
    await waitFor(() => expect(searchMessagesMock).toHaveBeenCalledTimes(1));

    rerender(<CommandPalette {...baseProps} onSelectMessageHit={() => {}} />);
    rerender(<CommandPalette {...baseProps} onSelectMessageHit={() => {}} />);
    await new Promise((r) => setTimeout(r, 260));
    expect(searchMessagesMock).toHaveBeenCalledTimes(1);
  });

  it("DevicesSection serializes pairPoll so slow responses do not overlap", async () => {
    const { DevicesSection } = await import(
      "@/components/settings/DevicesSection"
    );
    let resolveFirst!: (v: { status: string }) => void;
    pairPollMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          if (!resolveFirst) resolveFirst = resolve;
        }),
    );

    render(<DevicesSection onDevicesChanged={() => {}} />);
    const btn = await screen.findByRole("button", { name: /添加设备/ });
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(btn);
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6500);
    });
    expect(pairPollMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveFirst?.({ status: "pending" });
      await vi.advanceTimersByTimeAsync(0);
    });
  });
});
