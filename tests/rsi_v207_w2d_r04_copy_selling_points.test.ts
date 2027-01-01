import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) =>
  fs.readFileSync(path.resolve(__dirname, "..", rel), "utf8");

describe("RSI v2.0.7 W2D-R04: Human-feel copy, jargon cleanup & core selling points", () => {
  it("TeamBlueprintCard replaces L2/跳 jargon with plain user language", () => {
    const src = read("src/components/bots/TeamBlueprintCard.tsx");
    expect(src).not.toContain("L2 待确认");
    expect(src).not.toContain("上限 {g.maxHops} 跳");
    expect(src).toContain("需你确认后创建");
    expect(src).toContain("最多自动接力");
  });

  it("TaskRulesSheet avoids leaking raw unknown status strings directly as label", () => {
    const src = read("src/components/bots/TaskRulesSheet.tsx");
    expect(src).toContain("title={status}");
    expect(src).toContain("状态未知");
  });

  it("GroupEditorDialog shortens long workspace paths inside select option", () => {
    const src = read("src/components/bots/GroupEditorDialog.tsx");
    expect(src).not.toContain("{ws.name} ({ws.root})");
    expect(src).toContain("title={ws.root}");
  });

  it("DevicesHubPage communicates zero-payload P2P trust moat", () => {
    const src = read("src/components/net/DevicesHubPage.tsx");
    expect(src).toContain("零正文控制面");
    expect(src).toContain("端到端加密直连");
  });

  it("website highlights 3-in-1 gateway moat, zero-payload mesh, and plain L0-L3 wording without competitor names", () => {
    const html = read("website/index.html");
    expect(html).toContain("可靠性成绩单");
    expect(html).toContain("零正文控制面");
    expect(html).toContain("关键改动需你点确认");
    expect(html.toLowerCase()).not.toContain("orca");
  });

  it("zh.json rewrites robotic error strings and removes literal null jargon", () => {
    const zh = read("src/i18n/locales/zh.json");
    expect(zh).not.toContain('"checkUpdateFailed": "检查更新失败，请稍后重试。"');
    expect(zh).not.toContain("值必须是字符串或 null。");
  });
});
