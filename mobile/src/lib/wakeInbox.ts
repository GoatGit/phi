import type { WakeEvent } from "./api";

export const wakeRoutes = {
  await_user: { text: "需要你确认", tab: "chat" },
  group_reply: { text: "群组有新回复", tab: "chat" },
  task_done: { text: "任务已完成", tab: "tasks" },
  task_failed: { text: "任务执行失败", tab: "tasks" },
} as const;

const ttl = 24 * 3600_000;
const maxNotices = 20;
export function mergeWakeInbox(
  previous: WakeEvent[],
  events: WakeEvent[],
  localId: string,
  trusted: string[],
  now: number,
): WakeEvent[] {
  const valid = new Map<string, WakeEvent>();
  for (const event of [...previous, ...events]) {
    if (
      !localId ||
      typeof event?.id !== "string" ||
      !event.id.trim() ||
      typeof event.fromNodeId !== "string" ||
      event.targetNodeId !== localId ||
      !trusted.includes(event.fromNodeId) ||
      !Object.prototype.hasOwnProperty.call(wakeRoutes, event.kind) ||
      !Number.isSafeInteger(event.createdAt) ||
      event.createdAt > now + 60_000 ||
      now - event.createdAt >= ttl
    )
      continue;
    const { id, fromNodeId, targetNodeId, kind, createdAt } = event;
    valid.set(`${fromNodeId}\u0000${id}`, {
      id,
      fromNodeId,
      targetNodeId,
      kind,
      createdAt,
    });
  }
  return [...valid.values()]
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, maxNotices);
}

export function permittedWakeEvents(
  events: WakeEvent[],
  nodes: readonly Pick<import("./api").TrustedNode, "nodeId" | "permissions">[],
) {
  return events.filter((event) => {
    if (!event || !Object.prototype.hasOwnProperty.call(wakeRoutes, event.kind))
      return false;
    const node = nodes.find((item) => item.nodeId === event.fromNodeId);
    return node?.permissions?.[wakeRoutes[event.kind].tab] === true;
  });
}

/** A stale notice must not silently open the first unrelated workspace. */
export function wakeTargetRoot(
  eventId: string | undefined,
  focus: { root: string; taskId: string } | null | undefined,
  roots: string[],
  previous: string,
): string {
  if (eventId) return focus?.taskId && roots.includes(focus.root) ? focus.root : "";
  return roots.includes(previous) ? previous : roots[0] ?? "";
}
