import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const WT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(WT, rel), "utf8");

describe("RSI Cut V3-R3: compact grouped lists, reduced copy & readable Review file list", () => {
  it("uses compact hairline-separated grouped list rows in TasksTab instead of stacked cards", () => {
    const tasks = read("mobile/src/components/TasksTab.tsx");
    expect(tasks).toContain("pm-group");
    expect(tasks).toContain("pm-task-row");
    expect(tasks).not.toContain('visibleTasks.map((task) => (\n            <div key={task.id} className="pm-card');
  });

  it("replaces clipped horizontal file chip strip in ReviewTab with a vertical grouped file list", () => {
    const review = read("mobile/src/components/ReviewTab.tsx");
    expect(review).toContain("pm-file-row");
    expect(review).toContain("pm-file-tag");
    expect(review).toContain("仅有未跟踪文件变更，暂无 diff 内容");
  });

  it("trims verbose helper copy and collapses optional push token behind an expandable row in DevicesTab", () => {
    const devices = read("mobile/src/components/DevicesTab.tsx");
    expect(devices).toContain("pm-group");
    expect(devices).toContain("showPushToken");
    expect(devices).not.toContain("仅接收「任务完成 / 等待拍板」的唤醒信号，不含正文，点开后再经 P2P 拉取。");
    expect(devices).not.toContain("输入桌面端「设置 → 设备」中的 6 位数字配对码");
    expect(devices).not.toContain("APNs / FCM device token（真机环境自动注入）");
  });
});
