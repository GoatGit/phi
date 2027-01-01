import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const WT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(WT, rel), "utf8");

describe("RSI Cut V5-R3: App refresh ordering, honest push toggle, terminal stderr, WelcomeScreen short-screen & A11y", () => {
  it("protects App refresh ordering, visibility reconnect concurrency, and drawer inertness", () => {
    const app = read("mobile/src/App.tsx");
    expect(app).toMatch(/refreshSeqRef/);
    expect(app).toMatch(/visibilityInFlightRef/);
    expect(app).toMatch(/drawerRef[\s\S]{0,200}\.inert\s*=/);
    expect(app).toMatch(/initError/);
  });

  it("prevents fake-success push enable, shows both stdout and stderr in terminal, and adds A11y attributes in DevicesTab", () => {
    const dev = read("mobile/src/components/DevicesTab.tsx");
    expect(dev).toContain("useSystem ? await requestPushToken() : manual");
    expect(dev).toContain("useSystem && !prefs.nativePushAvailable");
    expect(dev).not.toContain("setPushEnabled(nextEnabled)");
    expect(dev).toContain("setPushEnabled(updated.pushEnabled)");
    // Must render both stdout and stderr without swallowing stderr
    expect(dev).toContain("[termOut.stdout, termOut.stderr]");
    // Switch semantics & alerts & input labels
    expect(dev).toContain('role="switch"');
    expect(dev).toContain("aria-checked={pushEnabled}");
    expect(dev).toContain('role="alert"');
    expect(dev).toContain('aria-label="终端命令"');
    expect(dev).toContain('aria-label="推送设备令牌"');
  });

  it("makes WelcomeScreen scrollable on short viewports, uses 100dvh, and raises dark --fg-3 contrast", () => {
    const css = read("mobile/src/styles.css");
    expect(css).toMatch(/\.pm-app-frame\s*\{[^}]*100dvh/);
    expect(css).toMatch(/\.pm-welcome\s*\{[^}]*overflow-y:\s*auto/);
    expect(css).toMatch(/@media\s*\(max-height:\s*700px\)/);
    expect(css).not.toContain("--fg-3: #8e8e98");
  });
});
