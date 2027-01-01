import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("RSI Cut V2-R2: light/dark/system theme, WKWebView keyboard fix & tab polish", () => {
  it("supports explicit data-theme light/dark and system media fallback in styles.css", () => {
    const css = read("mobile/src/styles.css");
    expect(css).toContain(':root[data-theme="dark"]');
    expect(css).toContain(':root[data-theme="light"]');
    expect(css).toContain(':root:not([data-theme="light"])');
    // WKWebView keyboard & paste fix: avoid opacity: 0 on native OTP input
    const otpIdx = css.indexOf(".pm-otp-native");
    const otpBlock = css.slice(otpIdx, css.indexOf("}", otpIdx));
    expect(otpBlock).not.toContain("opacity: 0");
    expect(otpBlock).toContain("color: transparent");
  });

  it("exposes theme switcher in App header & DevicesTab and syncs live status", () => {
    const app = read("mobile/src/App.tsx");
    const devices = read("mobile/src/components/DevicesTab.tsx");
    expect(app).toContain("phi-mobile-theme");
    expect(app).toContain('dataset.theme');
    expect(app).toContain("onConnected");
    expect(devices).toContain("跟随系统");
    expect(devices).toContain("浅色");
    expect(devices).toContain("深色");
    // Selected PC card uses crisp neutral PHI v7 border instead of orange border
    expect(devices).not.toContain('active ? { borderColor: "var(--accent)" }');
  });

  it("handles untracked-only diffs cleanly in ReviewTab and unquotes git paths", () => {
    const review = read("mobile/src/components/ReviewTab.tsx");
    const pairing = read("mobile/src/lib/pairing.ts");
    expect(review).toContain("仅有未跟踪文件变更，暂无 diff 内容");
    expect(pairing).toContain("unquoteGitPath");
  });
});
