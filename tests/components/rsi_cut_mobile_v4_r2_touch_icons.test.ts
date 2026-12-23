import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const WT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(WT, rel), "utf8");

function getSizes(src: string, icon: string): number[] {
  const re = new RegExp(`<${icon}[^>]*size=\\{(\\d+)\\}`, "g");
  return [...src.matchAll(re)].map((m) => Number(m[1]));
}

describe("RSI Cut V4-R2: sheets, tabs, and action buttons icon scale & HIG touch targets", () => {
  it("upgrades BottomSheet close/check icons to >= 18px and close button >= 34px", () => {
    const sheet = read("mobile/src/components/BottomSheet.tsx");
    const css = read("mobile/src/styles.css");
    expect(Math.min(...getSizes(sheet, "X"))).toBeGreaterThanOrEqual(18);
    expect(Math.min(...getSizes(sheet, "Check"))).toBeGreaterThanOrEqual(18);
    const closeBlock = css.slice(css.indexOf(".pm-sheet-close"), css.indexOf("}", css.indexOf(".pm-sheet-close")));
    expect(closeBlock).toMatch(/width:\s*(3[4-9]|4\d)px/);
    expect(closeBlock).toMatch(/height:\s*(3[4-9]|4\d)px/);
  });

  it("upgrades TasksTab, ReviewTab, and DevicesTab icons and touch target sizing", () => {
    const tasks = read("mobile/src/components/TasksTab.tsx");
    const review = read("mobile/src/components/ReviewTab.tsx");
    const devices = read("mobile/src/components/DevicesTab.tsx");
    const chat = read("mobile/src/components/ChatTab.tsx");
    const css = read("mobile/src/styles.css");

    expect(Math.min(...getSizes(tasks, "RefreshCw"))).toBeGreaterThanOrEqual(18);
    expect(Math.min(...getSizes(tasks, "Plus"))).toBeGreaterThanOrEqual(18);
    expect(Math.min(...getSizes(tasks, "Play"))).toBeGreaterThanOrEqual(15);

    expect(Math.min(...getSizes(review, "RefreshCw"))).toBeGreaterThanOrEqual(18);
    expect(Math.min(...getSizes(review, "Check"))).toBeGreaterThanOrEqual(16);
    expect(Math.min(...getSizes(review, "RotateCcw"))).toBeGreaterThanOrEqual(15);

    expect(Math.min(...getSizes(devices, "Laptop"))).toBeGreaterThanOrEqual(20);
    expect(Math.min(...getSizes(devices, "Bell"))).toBeGreaterThanOrEqual(18);
    expect(Math.min(...getSizes(devices, "Trash2"))).toBeGreaterThanOrEqual(17);
    expect(Math.min(...getSizes(devices, "RefreshCw"))).toBeGreaterThanOrEqual(16);
    expect(Math.min(...getSizes(devices, "Terminal"))).toBeGreaterThanOrEqual(17);

    // Zero tiny 10px/11px icons left anywhere in ChatTab
    expect(chat).not.toContain("size={10}");
    expect(chat).not.toContain("size={11}");

    const iconBtn = css.slice(css.indexOf(".pm-icon-btn"), css.indexOf("}", css.indexOf(".pm-icon-btn")));
    expect(iconBtn).toMatch(/width:\s*3[8-9]px|width:\s*4\dpx/);
    const rowBlock = css.slice(css.indexOf(".pm-group-row"), css.indexOf("}", css.indexOf(".pm-group-row")));
    expect(rowBlock).toMatch(/min-height:\s*(4[89]|5\d)px/);
  });
});
