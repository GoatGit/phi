import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export interface RouterUpdatedPayload {
  reason: string;
  at: number;
}

export interface BotStatusChangedPayload {
  threadId: string;
  targetKind: "bot" | "group";
  targetId: string;
  state: "running" | "done" | "awaiting_user" | "error" | "cancelled";
}

/**
 * 订阅后端 `router:updated` 事件并做轻量防抖，终结多视图 10s-30s 盲轮询。
 * 在非 Tauri 环境（测试/浏览器预览）下安全降级为空操作。
 */
export function subscribeRouterUpdated(
  onUpdate: () => void,
  debounceMs = 250,
): () => void {
  if (!isTauri()) return () => {};
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unlisten: (() => void) | null = null;

  const schedule = () => {
    if (disposed) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!disposed) onUpdate();
    }, debounceMs);
  };

  void listen<RouterUpdatedPayload>("router:updated", schedule)
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch(() => {
      // ignore missing listener capability in mock environments
    });

  return () => {
    disposed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    unlisten?.();
  };
}

/**
 * 订阅后端 `bot:status-changed` 全局状态流，驱动侧栏实时亮灯。
 */
export function subscribeBotStatusChanged(
  onChange: (payload: BotStatusChangedPayload) => void,
): () => void {
  if (!isTauri()) return () => {};
  let disposed = false;
  let unlisten: (() => void) | null = null;

  void listen<BotStatusChangedPayload>("bot:status-changed", (ev) => {
    if (!disposed && ev.payload) onChange(ev.payload);
  })
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch(() => {
      // ignore
    });

  return () => {
    disposed = true;
    unlisten?.();
  };
}
