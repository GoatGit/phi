import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("RSI Cut R6: desktop PHI v7 design system, OTP pad CSS, anti-wrap & PostCSS isolation", () => {
  it("uses desktop PHI v7 Zinc neutral tokens and Liquid Glass chrome instead of demo beige", () => {
    const css = read("mobile/src/styles.css");
    // No warm demo beige
    expect(css).not.toContain("#f6f4ef");
    // Exact desktop v7 tokens (light + dark)
    expect(css).toContain("#f5f5f7");
    expect(css).toContain("#161618");
    expect(css).toContain("#1c1c1e");
    expect(css).toContain("#2e2e33");
    // Translucent glass header / tabbar
    expect(css).toContain("backdrop-filter:");
    // Prevent vertical Chinese button wrapping (+ 配/对, + 添/加)
    expect(css).toContain("white-space: nowrap;");
    expect(css).toContain("flex-shrink: 0;");
    // 6-slot 9-key numeric OTP keypad styles
    expect(css).toContain(".pm-otp-wrap");
    expect(css).toContain(".pm-otp-slots");
    expect(css).toContain(".pm-otp-slot-active");
  });

  it("renders real desktop PHI brand logo images in header", () => {
    const app = read("mobile/src/App.tsx");
    expect(app).toContain("phi-logo-light.png");
    expect(app).toContain("phi-logo-dark.png");
    expect(fs.existsSync(path.join(ROOT, "mobile/src/assets/phi/phi-logo-light.png"))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, "mobile/src/assets/phi/phi-logo-dark.png"))).toBe(true);
  });

  it("isolates mobile Vite PostCSS config from root Tailwind config", () => {
    const vite = read("mobile/vite.config.ts");
    expect(vite).toContain("postcss");
    expect(vite).toContain("plugins: []");
  });
});
