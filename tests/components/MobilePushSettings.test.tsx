import { afterEach, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { DevicesTab } from "../../mobile/src/components/DevicesTab";
import { TasksTab } from "../../mobile/src/components/TasksTab";
import { mobileApi, writeMobileCache } from "../../mobile/src/lib/api";
import * as system from "../../mobile/src/lib/nativePush";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

function open(enabled: boolean, available = true) {
  render(
    <DevicesTab
      status={null}
      nodes={[]}
      selectedNodeId={null}
      prefs={{ pushEnabled: enabled, nativePushAvailable: available }}
      theme="system"
      onThemeChange={() => {}}
      onSelectNode={() => {}}
      onRefresh={async () => {
        throw Error("offline");
      }}
    />,
  );
  const control = screen.getByRole("switch", { name: "唤醒通知" });
  fireEvent.click(control);
  return control;
}

it("未配置推送不调用系统注册，保留高级输入", async () => {
  const register = vi.spyOn(system, "requestPushToken");
  const control = open(false, false);
  await screen.findByText(/此安装包未配置系统推送/);
  expect(control).toHaveAttribute("aria-checked", "false");
  expect(screen.getByLabelText("推送设备令牌")).toHaveAttribute(
    "type",
    "password",
  );
  expect(register).not.toHaveBeenCalled();
});
it("远端注销失败保持开启", async () => {
  vi.spyOn(mobileApi, "registerPushToken").mockRejectedValue(
    Error("remote_unregister_failed"),
  );
  const control = open(true);
  await screen.findByText(/云端注销失败/);
  expect(control).toHaveAttribute("aria-checked", "true");
});
it("远端注销成功后，列表刷新失败也不会把开关改回开启", async () => {
  vi.spyOn(mobileApi, "registerPushToken").mockResolvedValue({
    pushEnabled: false,
  });
  const control = open(true);
  await waitFor(() => expect(control).not.toBeDisabled());
  expect(control).toHaveAttribute("aria-checked", "false");
});

it.each([true, false])(
  "按事件定位受信设备的任务，检查当前可见的工作区 (%s)",
  async (visible) => {
    const node = {
      nodeId: "test-pc",
      displayName: "pc",
      platform: "macos",
      pairedAtMs: 1,
      permissions: {
        tasks: true,
        chat: false,
        terminal: false,
        connectors: false,
      },
    };
    const workspaces = ["first", "second"].map((root) => ({
      name: root,
      root,
      openTasks: 0,
      doneTasks: 1,
    }));
    writeMobileCache("workspaces:test-pc", [{ root: "stale" }]);
    const work = vi.spyOn(mobileApi, "remoteWorkspaces").mockResolvedValue({
      workspaces,
      focus: { root: visible ? "second" : "removed", taskId: "a" },
    });
    vi.spyOn(mobileApi, "remoteTaskSpecs").mockResolvedValue({ specs: [] });
    const tasks = vi.spyOn(mobileApi, "remoteTasks").mockResolvedValue({
      tasks: [
        { id: "b", title: "Other task", status: "In Review" },
        { id: "a", title: "Target task", status: "Done" },
      ],
    });
    render(<TasksTab node={node} wakeEventId="wake-1" />);
    if (visible) {
      await screen.findByText("Target task");
      expect(tasks).toHaveBeenCalledWith(node.nodeId, "second");
      expect(tasks).toHaveBeenCalledTimes(1);
      expect(screen.getByText("本次通知").parentElement).toHaveTextContent(
        "Target task",
      );
    } else {
      await screen.findByText(/通知对应的任务已不可用/);
      expect(tasks).not.toHaveBeenCalled();
      expect(screen.queryByText("本次通知")).toBeNull();
    }
    expect(work).toHaveBeenCalledWith(node.nodeId, "wake-1");
    localStorage.clear();
  },
);
