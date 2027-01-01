import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const LOCALES = ["zh", "zh-TW", "en", "ja"] as const;
const REQUIRED_KEYS = [
  "updateReadyDialogTitle",
  "updateReadyDialogDesc",
  "remindLater",
] as const;

describe("RSI v2.0.7 R02: UpdateReadyDialog i18n keys", () => {
  it.each(LOCALES)("defines all UpdateReadyDialog keys in %s.json", (locale) => {
    const file = path.resolve(__dirname, `../src/i18n/locales/${locale}.json`);
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as {
      settings?: Record<string, string>;
    };
    for (const key of REQUIRED_KEYS) {
      expect(
        typeof data.settings?.[key] === "string" &&
          data.settings[key].trim().length > 0,
        `${locale}.json missing settings.${key}`,
      ).toBe(true);
    }
  });
});
