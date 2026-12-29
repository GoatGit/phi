import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

describe("RSI Orca-Win B3 R1: VoiceInputButton, GlobalProxySettings, LogConfigPanel", () => {
  it("guards handleStopAndTranscribe with stoppingRef and protects typed settings in VoiceInputButton", () => {
    const src = fs.readFileSync(
      path.resolve("src/components/bots/VoiceInputButton.tsx"),
      "utf8",
    );
    expect(src).toContain("stoppingRef.current");
    expect(src).toContain("settingsDirtyRef.current");
  });

  it("handles rejections on save/test/scan in GlobalProxySettings", () => {
    const src = fs.readFileSync(
      path.resolve("src/components/settings/GlobalProxySettings.tsx"),
      "utf8",
    );
    const saveIdx = src.indexOf("const handleSave");
    const selIdx = src.indexOf("const handleSelect");
    expect(saveIdx).toBeGreaterThan(-1);
    expect(selIdx).toBeGreaterThan(saveIdx);
    const slice = src.slice(saveIdx, selIdx);
    expect((slice.match(/catch\s*\(/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });

  it("uses configRef to prevent stale closure overwrites in LogConfigPanel", () => {
    const src = fs.readFileSync(
      path.resolve("src/components/settings/LogConfigPanel.tsx"),
      "utf8",
    );
    expect(src).toContain("configRef.current");
  });
});
