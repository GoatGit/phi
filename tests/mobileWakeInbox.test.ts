import { it, expect } from "vitest";
import {
  wakeTargetRoot,
  mergeWakeInbox,
  wakeRoutes,
  permittedWakeEvents,
} from "../mobile/src/lib/wakeInbox";
const now = 100000000;
const event = {
  id: "a",
  createdAt: now,
  kind: "task_failed" as const,
  fromNodeId: "pc",
  targetNodeId: "me",
};
it("只显示本机信任来源，过滤过期、错发、未知与重复的唤醒", () => {
  const rows = mergeWakeInbox(
    [event],
    [
      event,
      { ...event, id: "b", fromNodeId: "other" },
      { ...event, id: "c", targetNodeId: "else" },
      { ...event, id: "d", createdAt: 0 },
      { ...event, id: "e", kind: "invalid" as never },
    ],
    "me",
    ["pc"],
    now,
  );
  expect(rows).toEqual([event]);
  expect(mergeWakeInbox(rows, [], "me", [], now)).toEqual([]);
  expect(mergeWakeInbox(rows, [], "", ["pc"], now)).toEqual([]);
});
it("乱序到达按时间排列，保留零正文字段并导航到对应功能", () => {
  const extra = { ...event, id: "b", createdAt: now - 1, body: "private" };
  const rows = mergeWakeInbox([], [event, extra], "me", ["pc"], now);
  expect(rows.map((row) => row.id)).toEqual(["a", "b"]);
  expect(rows[1]).not.toHaveProperty("body");
  expect(wakeRoutes.task_failed.tab).toBe("tasks");
  expect(wakeRoutes.group_reply.tab).toBe("chat");
});
it("任务权限已撤销时只显示仍获授权的聊天提醒", () => {
  const chat = { ...event, kind: "group_reply" as const };
  const devices = [
    {
      nodeId: "pc",
      permissions: {
        chat: true,
        tasks: false,
        terminal: false,
        connectors: false,
      },
    },
  ];
  expect(permittedWakeEvents([event, chat], devices)).toEqual([chat]);
  expect(permittedWakeEvents([chat], [])).toEqual([]);
});

it("通知失效或越权时不回退到其他项目", () => {
  const roots = ["personal", "work"];
  expect(wakeTargetRoot("notice", null, roots, "personal")).toBe("");
  expect(
    wakeTargetRoot("notice", { root: "other", taskId: "T" }, roots, "personal"),
  ).toBe("");
  expect(
    wakeTargetRoot("notice", { root: "work", taskId: "T" }, roots, "personal"),
  ).toBe("work");
  expect(wakeTargetRoot(undefined, null, roots, "personal")).toBe("personal");
});
