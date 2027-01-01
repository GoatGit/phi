import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("positioning copy, onboarding, release template, flatpak, and docs alignment (r11)", () => {
  it("removes outdated provider-switcher and All-in-One Assistant positioning strings", () => {
    const release = read(".github/workflows/release.yml");
    expect(release).not.toContain("Claude Code 供应商切换工具");
    expect(release).toContain("多 Bots 工作台");

    expect(read("src-tauri/Cargo.toml")).not.toContain(
      "All-in-One Assistant for Claude Code, Codex & Gemini CLI",
    );
    expect(read("package.json")).toContain("Multi-bot workbench");

    for (const loc of ["zh", "zh-TW", "en", "ja"]) {
      const json = JSON.parse(read(`src/i18n/locales/${loc}.json`)) as {
        app: { description: string };
        firstRunNotice: Record<string, string>;
        settings: { general: { expertModeHelp: string } };
      };
      expect(json.firstRunNotice.botsTitle).toBeTruthy();
      expect(json.firstRunNotice.officialTitle).toBeUndefined();
      expect(json.app.description).not.toMatch(
        /Claude Code.*(管理工具|全方位|All-in-One|オールインワン)/,
      );
      expect(json.settings.general.expertModeHelp).not.toMatch(
        /切换供应商|切換供應商|provider switching|プロバイダー切り替え/,
      );
    }

    expect(read("flatpak/ai.semibot.phi.desktop")).toContain(
      "Multi-bot workbench",
    );
    const meta = read("flatpak/ai.semibot.phi.metainfo.xml");
    expect(meta).toContain("Multi-bot workbench");
    expect(meta).not.toContain("CC Switch");

    expect(read("docs/known-limitations.md")).toContain(
      `v${JSON.parse(read("package.json")).version}`,
    );
    expect(read("docs/known-limitations.md")).not.toContain(
      "当前不会自动下载或安装更新",
    );
    expect(read("docs/getting-started.md")).not.toContain(
      "当前未启用应用内自动安装更新",
    );
    expect(read("docs/getting-started.en.md")).not.toContain(
      "currently disabled",
    );
    expect(read("scripts/generate-download-manifest.mjs")).not.toContain(
      "ccswitch.io",
    );
  });
});
