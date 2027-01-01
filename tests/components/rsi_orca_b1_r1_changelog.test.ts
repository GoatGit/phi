import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

describe("RSI Orca-Win B1 R1: zero stale /zh/changelog references", () => {
  it("has no stale /zh/changelog URLs in WhatsNewNotice test or docs", () => {
    for (const rel of [
      "tests/components/WhatsNewNotice.test.tsx",
      "src/whats-new/README.md",
      "docs/website.md",
    ]) {
      const text = fs.readFileSync(path.resolve(rel), "utf8");
      expect(text, rel).not.toContain("usephi.dev/zh/changelog");
      expect(text, rel).not.toContain("<zh|en|ja>/changelog");
    }
  });
});
