import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const WT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(WT, rel), "utf8");

describe("RSI Cut V5-R4: Tier 4 runtime race & state consistency fixes", () => {
  it("guards useVoiceRecorder.start() with startSeqRef across getUserMedia and resume awaits", () => {
    const vr = read("mobile/src/lib/useVoiceRecorder.ts");
    expect(vr).toMatch(/startSeqRef/);
    expect(vr).toMatch(/startSeqRef\.current\+\+/);
    const tokenChecks = vr.match(/startToken\s*!==\s*startSeqRef\.current/g) ?? [];
    expect(tokenChecks.length).toBeGreaterThanOrEqual(2);
  });

  it("prevents ChatTab empty-state render from consuming forceScrollRef and resets isNearBottomRef", () => {
    const chat = read("mobile/src/components/ChatTab.tsx");
    expect(chat).toMatch(/if\s*\(!endRef\.current\)\s*return;/);
    const resets = chat.match(/isNearBottomRef\.current\s*=\s*true;/g) ?? [];
    // newChatToken + target switch + handleWorkspaceChange + jump-to-bottom button
    expect(resets.length).toBeGreaterThanOrEqual(4);
  });

  it("rolls back DevicesTab pushEnabled honestly when unregister fails offline", () => {
    const dev = read("mobile/src/components/DevicesTab.tsx");
    expect(dev).not.toContain("本地已关闭唤醒通知");
    expect(dev).toMatch(/catch\s*\(e\)\s*\{\s*setPushEnabled\(prev\);\s*setError\(/);
  });

  it("fixes WelcomeScreen overflow-x, App drawer inert deps, ReviewTab isRepo reset, and TasksTab status busy disable", () => {
    const css = read("mobile/src/styles.css");
    const app = read("mobile/src/App.tsx");
    const review = read("mobile/src/components/ReviewTab.tsx");
    const tasks = read("mobile/src/components/TasksTab.tsx");

    expect(css).toMatch(/\.pm-welcome\s*\{[^}]*overflow-x:\s*hidden/);
    expect(app).toMatch(/\[drawerOpen,\s*onboarded,\s*nodesLoaded,\s*nodes\.length\]/);
    expect(review).toMatch(/setIsRepo\(true\);[\s\S]{0,80}setStatusRaw\(""\);/);
    expect(tasks).toMatch(/disabled=\{Boolean\(busyIds\[task\.id\]\)\}/);
  });
});
