import { beforeEach, expect, it, vi } from "vitest";
import { listenForWake, requestPushToken } from "../mobile/src/lib/nativePush";
const { invoke, addPluginListener } = vi.hoisted(() => ({
  invoke: vi.fn(),
  addPluginListener: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke, addPluginListener }));
beforeEach(() => vi.resetAllMocks());

it("拒绝授权后不向推送服务注册", async () => {
  invoke.mockResolvedValue({ granted: false });
  await expect(requestPushToken()).rejects.toThrow("系统设置");
  expect(invoke.mock.calls.map(([name]) => name.split("|")[1])).toEqual([
    "is_permission_granted",
    "request_permission",
  ]);
});
it("已授权时直接获取系统令牌，拒绝空值", async () => {
  for (const token of [" token ", " "]) {
    invoke
      .mockResolvedValueOnce({ granted: true })
      .mockResolvedValueOnce({ token });
    if (token.trim()) expect(await requestPushToken()).toBe("token");
    else await expect(requestPushToken()).rejects.toThrow("未收到设备令牌");
  }
  expect(invoke).toHaveBeenNthCalledWith(
    2,
    "plugin:push-notifications|register_for_push",
  );
});
it("收到通知和冷启动点击都只触发拉取，卸载后不再响应", async () => {
  const refresh = vi.fn(),
    unregister = vi.fn().mockResolvedValue(undefined);
  addPluginListener.mockResolvedValue({ unregister });
  const stop = listenForWake(refresh);
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenCalledWith(
      "plugin:push-notifications|start_notification_events",
    ),
  );
  expect(addPluginListener.mock.calls.map(([, event]) => event)).toEqual([
    "notificationReceived",
    "notificationTapped",
  ]);
  for (const [, , cb] of addPluginListener.mock.calls)
    cb({ target: "untrusted" });
  expect(refresh.mock.calls).toEqual([[], []]);
  const wakeId = "005b5c53-0677-48c8-9759-4c26436b0304";
  for (const [, , cb] of addPluginListener.mock.calls) cb({ data: { wakeId } });
  expect(refresh.mock.calls).toEqual([[], [], [], [wakeId]]);
  stop();
  addPluginListener.mock.calls[0][2]({});
  expect(refresh).toHaveBeenCalledTimes(4);
  expect(unregister).toHaveBeenCalledTimes(2);
});
it("页面提前关闭时清理尚在注册的监听", async () => {
  const unregister = vi.fn().mockResolvedValue(undefined);
  addPluginListener.mockResolvedValue({ unregister });
  listenForWake(vi.fn())();
  await vi.waitFor(() => expect(unregister).toHaveBeenCalledOnce());
  expect(invoke).not.toHaveBeenCalled();
});
it("后台令牌刷新不触发系统弹窗", async () => {
  invoke.mockResolvedValue({ granted: false });
  await expect(requestPushToken(false)).rejects.toThrow("系统设置");
  expect(invoke).toHaveBeenCalledTimes(1);
});
