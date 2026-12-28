import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const SITE_FILES = [
  { file: "website/index.html", base: "website" },
  { file: "website/en/index.html", base: "website/en" },
  { file: "website/ja/index.html", base: "website/ja" },
];

describe("RSI Focus Round 1: website 32 apps & current known limitations", () => {
  it("lists exactly 32 built-in app pills with valid local logos across zh-CN/en/ja", () => {
    for (const { file, base } of SITE_FILES) {
      const html = read(file);
      const pills = Array.from(
        html.matchAll(
          /<span class="app-pill"><img src="([^"]+)" alt="">([^<]+)<\/span>/g,
        ),
      );
      expect(pills.length, `${file} app-pill count`).toBe(32);
      expect(html, `${file} heading should advertise 32`).toContain("32");
      for (const name of [
        "ZCode",
        "Qoder CLI",
        "WorkBuddy / CodeBuddy",
        "Qwen Code",
        "DeepSeek Harness",
        "Kilocode",
        "Amp",
        "Auggie",
      ]) {
        expect(html, `${file} missing ${name}`).toContain(`>${name}</span>`);
      }
      for (const [, src] of pills) {
        const assetPath = path.resolve(ROOT, base, src);
        expect(fs.existsSync(assetPath), `${file} missing asset ${src}`).toBe(
          true,
        );
      }
    }
  });

  it("keeps website and known-limitations docs free of competitor names", () => {
    const banned = /\b(orca|stably|stablyai|windsurf|devin|superwhisper)\b/i;
    for (const file of [
      "website/index.html",
      "website/en/index.html",
      "website/ja/index.html",
      "docs/known-limitations.md",
      "docs/known-limitations.en.md",
    ]) {
      expect(read(file), `${file} contains banned competitor name`).not.toMatch(
        banned,
      );
    }
  });

  it("matches the desktop and mobile versions in both languages", () => {
    const desktop = "v" + JSON.parse(read("package.json")).version;
    const mobile = "mobile-v" + JSON.parse(read("mobile/package.json")).version;
    for (const file of [
      "docs/known-limitations.md",
      "docs/known-limitations.en.md",
    ]) {
      const doc = read(file);
      expect(doc, file).toContain("`" + desktop + "`");
      expect(doc, file).toContain("`" + mobile + "`");
      expect(doc, `${file} must mention 32`).toContain("32");
    }
  });
});
