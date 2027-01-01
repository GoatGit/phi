import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const WT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(WT, rel), "utf8");

describe("RSI Cut V3-R2: unified BottomSheet/OptionSheet & zero native iOS <select> popovers", () => {
  it("provides reusable BottomSheet and OptionSheet primitives", () => {
    const sheetPath = path.join(WT, "mobile/src/components/BottomSheet.tsx");
    expect(fs.existsSync(sheetPath)).toBe(true);
    const sheet = read("mobile/src/components/BottomSheet.tsx");
    expect(sheet).toContain("export function BottomSheet");
    expect(sheet).toContain("export function OptionSheet");
    expect(sheet).toContain("Escape");
  });

  it("keeps workspace/target selectors free of native <select> in TasksTab and ReviewTab", () => {
    expect(read("mobile/src/components/ChatTab.tsx")).toContain(
      'aria-label="切换引擎或供应商"',
    );
    expect(read("mobile/src/components/TasksTab.tsx")).not.toContain("<select");
    expect(read("mobile/src/components/ReviewTab.tsx")).not.toContain("<select");
  });

  it("uses OptionSheet/BottomSheet and single-line truncated @mention subtitles in ChatTab", () => {
    const chat = read("mobile/src/components/ChatTab.tsx");
    const css = read("mobile/src/styles.css");
    expect(chat).toContain("BottomSheet");
    expect(chat).toContain("OptionSheet");
    expect(chat).toContain("pm-hop-stepper");
    expect(chat).not.toContain("📁 ");
    expect(chat).not.toContain("📄 ");
    expect(chat).not.toContain("pm-card pm-composer-sheet");
    expect(css).toContain(".pm-mention-sub");
    const subIdx = css.indexOf(".pm-mention-sub");
    const subBlock = css.slice(subIdx, css.indexOf("}", subIdx));
    expect(subBlock).toContain("text-overflow: ellipsis");
    expect(subBlock).toContain("white-space: nowrap");
  });
});
