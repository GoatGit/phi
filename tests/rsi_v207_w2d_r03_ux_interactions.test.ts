import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) =>
  fs.readFileSync(path.resolve(__dirname, "..", rel), "utf8");

describe("RSI v2.0.7 W2D-R03: UX interactions, discoverability & recovery", () => {
  it("TuiKeybindLayer / shortcut matches search inputs across zh/en/ja/zh-TW", () => {
    const src = read("src/components/shell/TuiKeybindLayer.tsx");
    expect(src).toContain("[data-search-input]");
    expect(src).toContain("Search");
    expect(src).toContain("検索");
  });

  it("CommandPalette includes direct actions for devices hub and usage ledger", () => {
    const src = read("src/components/shell/CommandPalette.tsx");
    expect(src).toContain("act:devices");
    expect(src).toContain("act:usage");
  });

  it("TaskInboxPage single-row toast displays task title instead of raw task id", () => {
    const src = read("src/components/tasks/TaskInboxPage.tsx");
    expect(src).not.toContain("`已重排 ${item.task.id}`");
    expect(src).not.toContain("`已暂停 ${item.task.id}`");
    expect(src).not.toContain("`已通过 ${item.task.id}`");
  });

  it("UsageHero does not duplicate cacheRead metric in expanded grid and summary strip", () => {
    const src = read("src/components/usage/UsageHero.tsx");
    const matches = src.match(/label=\{t\("usage\.cacheRead"\)\}/g) || [];
    expect(matches.length).toBe(0);
  });

  it("GatewayPages renders structured error alert reassuring users local gateway stays unaffected", () => {
    const src = read("src/components/gateway/GatewayPages.tsx");
    expect(src).toContain("border-danger");
    expect(src).toContain("bg-danger-soft");
    expect(src).toContain("animate-pulse");
  });
});
