import { readFileSync } from "node:fs";
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { AppPageHeader } from "@/components/shell/AppPageHeader";

it("长标题可收缩且可查看原文，操作按钮保留", () => {
  const title = "工作区".repeat(90);
  render(<AppPageHeader title={title} actions={<button>刷新</button>} />);
  const h = screen.getByRole("heading");
  expect(h.title).toBe(title);
  expect(h.classList.contains("truncate")).toBe(true);
  expect(h.parentElement?.classList.contains("shrink-0")).toBe(false);
  expect(screen.getByRole("button").textContent).toBe("刷新");
});

function luminance(hex: string) {
  const [r, g, b] = hex.match(/[a-f\d]{2}/gi)!.map((pair) => {
    const x = parseInt(pair, 16) / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const css = readFileSync("src/index.css", "utf8");
const themes = css.split("}").filter((s) => s.includes("--action-fg:"));
it("浅色、深色、TUI 都提供独立配色", () => {
  expect(themes.length).toBeGreaterThanOrEqual(3);
});
for (const block of themes) {
  const token = (name: string) =>
    block.match(new RegExp("--" + name + ":\\s*(#[a-fA-F0-9]{6})"))![1];
  it("主题 " + token("bg-app") + " 的按钮与辅助文字对比度", () => {
    for (const [fg, bg] of [
      ["action-fg", "action-bg"],
      ["action-fg", "action-hover"],
      ["text-3", "bg-selected"],
    ]) {
      const a = luminance(token(fg)),
        b = luminance(token(bg));
      expect(
        (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
}
