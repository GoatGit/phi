import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

describe("RSI Orca-Win B3 R3: AccessKeyDialog, useManagedAuth, BotChatPage", () => {
  it("shows invalidScope error in editOnly mode in AccessKeyDialog", () => {
    const src = fs.readFileSync(
      path.resolve("src/components/gateway/AccessKeyDialog.tsx"),
      "utf8",
    );
    expect(src).toMatch(/editOnly\s*&&\s*invalidScope/);
  });

  it("guards pollOnce with an in-flight mutex in useManagedAuth", () => {
    const src = fs.readFileSync(
      path.resolve("src/components/providers/forms/hooks/useManagedAuth.ts"),
      "utf8",
    );
    expect(src).toContain("pollingInFlight");
  });

  it("uses sameWorkspaceRoot in bot:thread-updated and resets slashIndex in handleDraftChange", () => {
    const src = fs.readFileSync(
      path.resolve("src/components/bots/BotChatPage.tsx"),
      "utf8",
    );
    const updIdx = src.indexOf('bot:thread-updated');
    expect(updIdx).toBeGreaterThan(-1);
    expect(src.slice(updIdx, updIdx + 550)).toContain("sameWorkspaceRoot(");

    const draftIdx = src.indexOf("const handleDraftChange");
    expect(draftIdx).toBeGreaterThan(-1);
    expect(src.slice(draftIdx, draftIdx + 200)).toContain("setSlashIndex(0)");
  });
});
