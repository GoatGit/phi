import i18n from "i18next";
import zh from "@/i18n/locales/zh.json";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { GoldenFingerProvider } from "@/components/golden-finger/GoldenFingerModal";
import { dispatchGoldenFinger } from "@/lib/goldenFinger";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

const BASE_WORKSPACES = [{ root: "/ws/phi", name: "phi" }];
const BASE_BOTS = [
  { id: "lead", name: "Lead" },
  { id: "architect", name: "架构师" },
];

describe("GoldenFinger RSI Round 2 adversarial cuts", () => {
  beforeEach(() => {
    i18n.addResourceBundle("zh", "translation", { quickTask: zh.quickTask });
    invokeMock.mockReset();
    vi.mocked(toast.info).mockReset();
    vi.mocked(toast.error).mockReset();
    vi.mocked(toast.success).mockReset();
  });

  it("flash mode clears stale clipboard title when user rewrites or empties input", async () => {
    const promoted: any[] = [];
    invokeMock.mockImplementation(async (cmd: string, args?: any) => {
      if (cmd === "router_settings") {
        return { workerApps: ["lead", "architect"], agents: BASE_BOTS };
      }
      if (cmd === "read_text_from_clipboard") {
        return "旧剪贴板标题\n旧内容";
      }
      if (cmd === "bot_promote_task_structured") {
        promoted.push(args?.input);
        return {
          detail: { task: { id: "TASK-201", title: args?.input?.title } },
          started: true,
        };
      }
      return null;
    });

    render(
      <GoldenFingerProvider
        localWorkspaces={BASE_WORKSPACES}
        localBots={BASE_BOTS}
        activeWorkspaceRoot="/ws/phi"
      >
        <div>host</div>
      </GoldenFingerProvider>,
    );

    act(() => dispatchGoldenFinger({ sourceKind: "flash", rawContent: "" }));
    const textarea = await screen.findByLabelText("闪念或现场内容");

    fireEvent.click(screen.getByRole("button", { name: /粘贴剪贴板/ }));
    await waitFor(() => expect(textarea).toHaveValue("旧剪贴板标题\n旧内容"));

    fireEvent.change(textarea, { target: { value: "   " } });
    const submitBtn = screen.getByRole("button", { name: /创建并执行/ });
    expect(submitBtn).toBeDisabled();

    fireEvent.change(textarea, { target: { value: "新的任务标题\n新内容" } });
    expect(submitBtn).not.toBeDisabled();
    fireEvent.click(submitBtn);
    await waitFor(() => expect(promoted).toHaveLength(1));
    expect(promoted[0].title).toBe("新的任务标题");
  });

  it("ignores generic originTag for linkedTask dedup and clears stale linkedTask on reopen", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "router_settings") {
        return { workerApps: ["lead"], agents: BASE_BOTS };
      }
      if (cmd === "task_board") {
        return {
          columns: [
            {
              status: "in_progress",
              tasks: [
                {
                  id: "TASK-9",
                  status: "in_progress",
                  labels: ["from-terminal", "github:pr#42"],
                },
              ],
            },
          ],
        };
      }
      if (cmd === "bot_distill_task") {
        return {
          title: "Test",
          goal: "Test goal",
          scope: "",
          nonGoals: "",
          acceptance: [],
          openQuestions: [],
          usedLlm: false,
        };
      }
      return null;
    });

    render(
      <GoldenFingerProvider
        localWorkspaces={BASE_WORKSPACES}
        localBots={BASE_BOTS}
        activeWorkspaceRoot="/ws/phi"
      >
        <div>host</div>
      </GoldenFingerProvider>,
    );

    act(() =>
      dispatchGoldenFinger({
        sourceKind: "terminal",
        sourceLabel: "zsh",
        rawContent: "npm err!",
        trusted: false,
        workspaceRoot: "/ws/phi",
        originTag: "from-terminal",
      }),
    );
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        "bot_distill_task",
        expect.anything(),
      ),
    );
    expect(invokeMock).not.toHaveBeenCalledWith(
      "task_board",
      expect.anything(),
    );
    expect(screen.queryByText(/已关联 TASK-9/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    act(() =>
      dispatchGoldenFinger({
        sourceKind: "github-pr",
        sourceLabel: "PR #42",
        rawContent: "review comment",
        trusted: false,
        workspaceRoot: "/ws/phi",
        originTag: "github:pr#42",
      }),
    );
    expect(await screen.findByText(/已关联 TASK-9/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    act(() =>
      dispatchGoldenFinger({
        sourceKind: "flash",
        rawContent: "",
        workspaceRoot: "/ws/phi",
        originTag: null,
      }),
    );
    await screen.findByLabelText("闪念或现场内容");
    expect(screen.queryByText(/已关联 TASK-9/)).not.toBeInTheDocument();
  });

  it("suppresses late distill failure toast after modal is closed", async () => {
    let rejectDistill!: (err: Error) => void;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "router_settings") {
        return { workerApps: ["lead"], agents: BASE_BOTS };
      }
      if (cmd === "bot_distill_task") {
        return new Promise((_res, rej) => {
          rejectDistill = rej;
        });
      }
      return null;
    });

    render(
      <GoldenFingerProvider
        localWorkspaces={BASE_WORKSPACES}
        localBots={BASE_BOTS}
        activeWorkspaceRoot="/ws/phi"
      >
        <div>host</div>
      </GoldenFingerProvider>,
    );

    act(() =>
      dispatchGoldenFinger({
        sourceKind: "code",
        sourceLabel: "a.ts:L1-L3",
        rawContent: "const x = 1;",
        trusted: true,
        workspaceRoot: "/ws/phi",
      }),
    );
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        "bot_distill_task",
        expect.anything(),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await act(async () => {
      rejectDistill(new Error("timeout"));
      await Promise.resolve();
    });
    expect(toast.info).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("keeps batch row dependency badge aligned with original row number and renders close button", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "router_settings") {
        return { workerApps: ["lead"], agents: BASE_BOTS };
      }
      if (cmd === "bot_distill_task") {
        return {
          title: "Plan",
          goal: "Ship plan",
          scope: "",
          nonGoals: "",
          acceptance: [],
          openQuestions: [],
          usedLlm: false,
        };
      }
      if (cmd === "bot_distill_task_batch") {
        return {
          items: [
            {
              key: "k1",
              title: "Step 1",
              goal: "g1",
              scope: "",
              acceptance: [],
              dependsOnKeys: [],
              assigneeBotId: "lead",
            },
            {
              key: "k2",
              title: "Step 2",
              goal: "g2",
              scope: "",
              acceptance: [],
              dependsOnKeys: ["k1"],
              assigneeBotId: "lead",
            },
            {
              key: "k3",
              title: "Step 3",
              goal: "g3",
              scope: "",
              acceptance: [],
              dependsOnKeys: ["k1"],
              assigneeBotId: "lead",
            },
            {
              key: "k4",
              title: "Step 4",
              goal: "g4",
              scope: "",
              acceptance: [],
              dependsOnKeys: ["k3"],
              assigneeBotId: "lead",
            },
          ],
          usedLlm: true,
        };
      }
      return null;
    });

    render(
      <GoldenFingerProvider
        localWorkspaces={BASE_WORKSPACES}
        localBots={BASE_BOTS}
        activeWorkspaceRoot="/ws/phi"
      >
        <div>host</div>
      </GoldenFingerProvider>,
    );

    act(() =>
      dispatchGoldenFinger({
        sourceKind: "chat",
        sourceLabel: "设计讨论",
        rawContent: "1. Step 1\n2. Step 2\n3. Step 3\n4. Step 4",
        trusted: true,
        workspaceRoot: "/ws/phi",
      }),
    );

    expect(
      await screen.findByRole("button", { name: "关闭" }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /1→N/ }));
    expect(await screen.findByText("依赖 #3")).toBeInTheDocument();

    const checkboxes = screen.getAllByRole("checkbox");
    fireEvent.click(checkboxes[1]);
    expect(screen.getByText("依赖 #3")).toBeInTheDocument();
  });
});
