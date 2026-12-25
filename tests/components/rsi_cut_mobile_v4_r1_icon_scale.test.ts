import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const WT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(WT, rel), "utf8");

function getSizes(src: string, icon: string): number[] {
  const re = new RegExp(`<${icon}[^>]*size=\\{(\\d+)\\}`, "g");
  return [...src.matchAll(re)].map((m) => Number(m[1]));
}

describe("RSI Cut V4-R1: mobile global chrome & composer optical icon scale", () => {
  it("upgrades drawer and floating header icons to >= 20px (group/footer >= 18px) and logo >= 26px", () => {
    const app = read("mobile/src/App.tsx");
    const css = read("mobile/src/styles.css");

    for (const icon of ["MessageSquare", "SquareKanban", "GitPullRequest", "Equal"]) {
      const sizes = getSizes(app, icon);
      expect(sizes.length, icon).toBeGreaterThan(0);
      expect(Math.min(...sizes), icon).toBeGreaterThanOrEqual(20);
    }
    expect(Math.min(...getSizes(app, "Search"))).toBeGreaterThanOrEqual(20);
    expect(Math.min(...getSizes(app, "SquarePen"))).toBeGreaterThanOrEqual(19);
    expect(Math.min(...getSizes(app, "Sun"))).toBeGreaterThanOrEqual(20);
    expect(Math.min(...getSizes(app, "Moon"))).toBeGreaterThanOrEqual(20);
    expect(Math.min(...getSizes(app, "Laptop"))).toBeGreaterThanOrEqual(18);
    expect(Math.min(...getSizes(app, "Users"))).toBeGreaterThanOrEqual(18);

    const floatBtn = css.slice(css.indexOf(".pm-float-btn"), css.indexOf("}", css.indexOf(".pm-float-btn")));
    expect(floatBtn).toMatch(/width:\s*4[2-8]px/);
    expect(floatBtn).toMatch(/height:\s*4[2-8]px/);

    const logoBlock = css.slice(css.indexOf(".pm-brand-logo"), css.indexOf("}", css.indexOf(".pm-brand-logo")));
    expect(logoBlock).toMatch(/width:\s*2[6-9]px/);

    const drawerItem = css.slice(css.indexOf(".pm-drawer-item"), css.indexOf("}", css.indexOf(".pm-drawer-item")));
    expect(drawerItem).toMatch(/height:\s*4[4-8]px/);
  });

  it("upgrades composer pill controls (+, @, Mic, Send, Stop) and fixes dangling empty state title", () => {
    const chat = read("mobile/src/components/ChatTab.tsx");
    const css = read("mobile/src/styles.css");

    expect(Math.min(...getSizes(chat, "Plus"))).toBeGreaterThanOrEqual(22);
    expect(Math.min(...getSizes(chat, "AtSign"))).toBeGreaterThanOrEqual(19);
    expect(Math.min(...getSizes(chat, "Mic"))).toBeGreaterThanOrEqual(20);
    expect(chat).toContain('enterKeyHint="send"');
    expect(chat).toContain('aria-label="发送消息"');
    expect(Math.min(...getSizes(chat, "ArrowUp"))).toBeGreaterThanOrEqual(16);
    expect(Math.min(...getSizes(chat, "Square"))).toBeGreaterThanOrEqual(14);

    // No dangling "询问 " when selected is still loading
    expect(chat).not.toContain('className="pm-hero-title">询问 {selected?.name}<');

    const pillBlock = css.slice(css.indexOf(".pm-pill-composer"), css.indexOf("}", css.indexOf(".pm-pill-composer")));
    expect(pillBlock).toMatch(/min-height:\s*(5[4-9]|6\d)px/);

    const pillIcon = css.slice(css.indexOf(".pm-pill-icon"), css.indexOf("}", css.indexOf(".pm-pill-icon")));
    expect(pillIcon).toMatch(/width:\s*4[0-8]px/);
    expect(pillIcon).toMatch(/height:\s*4[0-8]px/);
  });
});
