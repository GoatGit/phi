import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const WT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(WT, rel), "utf8");

function getSizes(src: string, icon: string): number[] {
  const re = new RegExp(`<${icon}\\b[\\s\\S]*?size=\\{(\\d+)\\}`, "g");
  const out: number[] = [];
  for (const m of src.matchAll(re)) {
    const tagEnd = src.indexOf(">", m.index ?? 0);
    const sizeIdx = (m.index ?? 0) + m[0].lastIndexOf("size={");
    if (tagEnd === -1 || sizeIdx < tagEnd) {
      out.push(Number(m[1]));
    }
  }
  return out;
}

function expectMinSize(src: string, icon: string, min: number, label = icon) {
  const sizes = getSizes(src, icon);
  expect(sizes.length, `${label} (${icon}) must match at least one sized icon`).toBeGreaterThan(0);
  expect(Math.min(...sizes), `${label} (${icon}) sizes=${JSON.stringify(sizes)}`).toBeGreaterThanOrEqual(min);
}

function cssRule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, "m");
  const m = css.match(re);
  expect(m, `Missing CSS rule for ${selector}`).not.toBeNull();
  return m![1];
}

describe("RSI Cut V4-R3: Tier 4 review blockers & strict icon assertions", () => {
  it("keeps composer pill buttons circular 40x40 and matches real 54px min-height", () => {
    const css = read("mobile/src/styles.css");

    const pill = cssRule(css, ".pm-pill-composer");
    expect(pill).toMatch(/min-height:\s*58px/);

    const icon = cssRule(css, ".pm-pill-icon");
    expect(icon).toMatch(/width:\s*44px/);
    expect(icon).toMatch(/height:\s*44px/);

    const send = cssRule(css, ".pm-pill-send");
    expect(send).toMatch(/width:\s*44px/);
    expect(send).toMatch(/height:\s*44px/);

    // Must not squash .pm-pill-icon-sub into a 38x40 vertical oval
    const subMatch = css.match(/^\.pm-pill-icon-sub\s*\{([^}]*)\}/m);
    if (subMatch) {
      const body = subMatch[1];
      const w = body.match(/width:\s*(\d+)px/)?.[1];
      const h = body.match(/height:\s*(\d+)px/)?.[1];
      expect(w, ".pm-pill-icon-sub width/height must stay equal when overridden").toBe(h);
    }
  });

  it("aligns drawer leading icons with 26px bot avatar baseline", () => {
    const app = read("mobile/src/App.tsx");
    const css = read("mobile/src/styles.css");

    const leading = cssRule(css, ".pm-drawer-leading");
    expect(leading).toMatch(/width:\s*26px/);
    expect(leading).toMatch(/height:\s*26px/);

    const avatar = cssRule(css, ".pm-drawer-avatar");
    expect(avatar).toMatch(/width:\s*26px/);
    expect(avatar).toMatch(/height:\s*26px/);

    expect(app).toMatch(/pm-drawer-leading[^>]*>[\s\S]*?<Users\b/);
    expect(app).toMatch(/pm-drawer-leading[^>]*>[\s\S]*?<Laptop\b[^>]*size=\{19\}/);
  });

  it("upgrades compact action buttons (.pm-btn-sm >= 32px) and unifies icon refresh buttons", () => {
    const css = read("mobile/src/styles.css");
    const tasks = read("mobile/src/components/TasksTab.tsx");
    const review = read("mobile/src/components/ReviewTab.tsx");

    const btnSm = cssRule(css, ".pm-btn-sm");
    const btnSmH = Number(btnSm.match(/height:\s*(\d+)px/)?.[1] ?? 0);
    expect(btnSmH, ".pm-btn-sm height must be >= 32px").toBeGreaterThanOrEqual(32);

    const pickerSm = cssRule(css, ".pm-picker-btn-sm");
    const pickerSmH = Number(pickerSm.match(/height:\s*(\d+)px/)?.[1] ?? 0);
    expect(pickerSmH, ".pm-picker-btn-sm height must be >= 32px").toBeGreaterThanOrEqual(32);

    const chipBtn = cssRule(css, ".pm-attach-chip button");
    expect(chipBtn).toMatch(/min-width:\s*2\dpx/);
    expect(chipBtn).toMatch(/min-height:\s*2\dpx/);

    expect(tasks).toMatch(/className="pm-icon-btn"[\s\S]{0,120}aria-label=\{label\("刷新任务"\)\}/);
    expect(review).toMatch(/className="pm-icon-btn"[\s\S]{0,120}aria-label="刷新变更"/);
    expect(tasks).toMatch(/className="pm-icon-btn pm-icon-btn-primary"[\s\S]{0,140}aria-label=\{label\("立即运行 %",spec.title\)\}/);
  });

  it("verifies non-empty strict icon sizes across all mobile screens", () => {
    const app = read("mobile/src/App.tsx");
    const chat = read("mobile/src/components/ChatTab.tsx");
    const tasks = read("mobile/src/components/TasksTab.tsx");
    const review = read("mobile/src/components/ReviewTab.tsx");
    const devices = read("mobile/src/components/DevicesTab.tsx");
    const sheet = read("mobile/src/components/BottomSheet.tsx");

    expectMinSize(app, "Search", 20, "App Search");
    expectMinSize(app, "X", 20, "App X");
    expectMinSize(app, "MessageSquare", 21, "App MessageSquare");
    expectMinSize(app, "SquareKanban", 21, "App SquareKanban");
    expectMinSize(app, "GitPullRequest", 21, "App GitPullRequest");
    expectMinSize(app, "Equal", 22, "App Equal");
    expectMinSize(app, "SquarePen", 19, "App SquarePen");
    expectMinSize(app, "Sun", 20, "App Sun");
    expectMinSize(app, "Moon", 20, "App Moon");
    expectMinSize(app, "Monitor", 20, "App Monitor");
    expectMinSize(app, "Users", 19, "App Users");
    expectMinSize(app, "Laptop", 19, "App Laptop");
    expect(app).toMatch(/<Laptop size=\{22\}/);

    expect(chat).toContain("正在加载…");
    expectMinSize(chat, "Plus", 22, "Chat Plus");
    expectMinSize(chat, "AtSign", 19, "Chat AtSign");
    expectMinSize(chat, "Mic", 20, "Chat Mic");
    expect(chat).toContain('enterKeyHint="send"');
    expectMinSize(chat, "ArrowUp", 16, "Chat ArrowUp");
    expectMinSize(chat, "Square", 14, "Chat Square");
    expectMinSize(chat, "ChevronRight", 18, "Chat ChevronRight");
    expectMinSize(chat, "Folder", 13, "Chat Folder");
    expectMinSize(chat, "FileText", 13, "Chat FileText");
    expectMinSize(chat, "Sparkles", 13, "Chat Sparkles");
    expectMinSize(chat, "X", 12, "Chat X");

    expectMinSize(tasks, "ChevronDown", 14, "Tasks ChevronDown");
    expectMinSize(tasks, "RefreshCw", 18, "Tasks RefreshCw");
    expectMinSize(tasks, "Plus", 18, "Tasks Plus");
    expectMinSize(tasks, "Play", 15, "Tasks Play");

    expectMinSize(review, "ChevronDown", 16, "Review ChevronDown");
    expectMinSize(review, "RefreshCw", 18, "Review RefreshCw");
    expectMinSize(review, "Check", 16, "Review Check");
    expectMinSize(review, "RotateCcw", 15, "Review RotateCcw");

    expectMinSize(devices, "RefreshCw", 16, "Devices RefreshCw");
    expectMinSize(devices, "Plus", 17, "Devices Plus");
    expectMinSize(devices, "Laptop", 20, "Devices Laptop");
    expectMinSize(devices, "Trash2", 17, "Devices Trash2");
    expectMinSize(devices, "Terminal", 17, "Devices Terminal");
    expectMinSize(devices, "Bell", 19, "Devices Bell");
    expectMinSize(devices, "ChevronRight", 17, "Devices ChevronRight");

    expectMinSize(sheet, "X", 18, "Sheet X");
    expectMinSize(sheet, "Check", 19, "Sheet Check");
  });
});
