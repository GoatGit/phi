import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TaskRunCard } from "@/components/bots/TaskRunCard";
import { superAgentApi } from "@/lib/api/superAgent";

vi.mock("@tauri-apps/api/core", async (orig) => {
  const mod = await orig<typeof import("@tauri-apps/api/core")>();
  return { ...mod, isTauri: () => true };
});

describe("r02 chat-task closed loop regressions", () => {
  it("delegates opening a live worker terminal to onOpenWorker without discarding sessionId", async () => {
    const onOpenWorker = vi.fn().mockResolvedValue(true);
    vi.spyOn(superAgentApi, "status").mockResolvedValue({
      runs: [
        {
          taskId: "TASK-7",
          root: "/tmp/demo",
          state: "working",
          workerApp: "antigravity",
          sessionId: "sess-7",
          attempts: 1,
          detail: null,
          updatedAt: Date.now(),
        },
      ],
    } as never);
    const openWorkerSpy = vi
      .spyOn(superAgentApi, "openWorker")
      .mockResolvedValue({
        appId: "antigravity",
        sessionId: "viewer-7",
      } as never);

    render(
      <TaskRunCard
        card={{
          kind: "board",
          root: "/tmp/demo",
          taskId: "TASK-7",
          title: "闭环测试",
          assignee: "Lead",
        }}
        onOpenWorker={onOpenWorker as never}
      />,
    );

    const btn = await screen.findByText("打开终端");
    fireEvent.click(btn);
    await waitFor(() => {
      expect(onOpenWorker).toHaveBeenCalledWith("/tmp/demo", "TASK-7");
    });
    expect(openWorkerSpy).not.toHaveBeenCalled();
  });
});
