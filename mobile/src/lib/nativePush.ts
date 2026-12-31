import {
  addPluginListener,
  invoke,
  type PluginListener,
} from "@tauri-apps/api/core";

const plugin = "push-notifications";

export async function requestPushToken(prompt = true): Promise<string> {
  const permission = (command: string) =>
    invoke<{ granted: boolean }>(`plugin:${plugin}|${command}`);
  if (
    !(await permission("is_permission_granted")).granted &&
    (!prompt || !(await permission("request_permission")).granted)
  ) {
    throw new Error("请在系统设置中允许 PHI 发送通知后重试");
  }
  const { token } = await invoke<{ token: string }>(
    `plugin:${plugin}|register_for_push`,
  );
  if (!token?.trim())
    throw new Error("未收到设备令牌，请检查网络和系统推送配置");
  return token.trim();
}

// 通知只触发拉取。发送者和跳转目标都来自受信设备的收件箱。
export function listenForWake(refresh: (tappedId?: string) => void): () => void {
  const listeners: PluginListener[] = [];
  let active = true;
  function dispose() {
    active = false;
    for (const listener of listeners.splice(0)) {
      void listener.unregister().catch(() => undefined);
    }
  }
  async function start() {
    for (const event of ["notificationReceived", "notificationTapped"]) {
      const listener = await addPluginListener<{ data?: { wakeId?: unknown } }>(plugin, event, (payload) => {
        if (!active) return;
        const id = payload?.data?.wakeId;
        if (event === "notificationTapped" && typeof id === "string" &&
          /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) refresh(id);
        else refresh();
      });
      listeners.push(listener);
      if (!active) return dispose();
    }
    await invoke(`plugin:${plugin}|start_notification_events`);
  }
  void start().catch(() => {
    if (active) console.warn("系统通知不可用，继续轮询收件箱");
    dispose();
  });
  return dispose;
}
