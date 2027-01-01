import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

describe("RSI Orca-Win B6 R1: RemoteBotChatView & RemoteWorkspaceView error/race fixes", () => {
  it("reads live threadId from getBotState and guards catch in handleDeleteThread", () => {
    const src = fs.readFileSync(
      path.resolve("src/components/net/RemoteBotChatView.tsx"),
      "utf8",
    );
    const idx = src.indexOf("const handleDeleteThread");
    expect(idx).toBeGreaterThan(-1);
    const slice = src.slice(idx, idx + 750);
    expect(slice).toContain("getBotState(keyAtStart).threadId === tid");
    expect(slice).toMatch(/catch\s*\(err\)\s*\{\s*if\s*\(botKeyRef\.current === keyAtStart\)/);
  });

  it("shows explicit error states instead of misleading empty states for Files and Diff", () => {
    const src = fs.readFileSync(
      path.resolve("src/components/net/RemoteWorkspaceView.tsx"),
      "utf8",
    );
    expect(src).toContain("filesError");
    expect(src).toContain("diffError");
    expect(src).toContain("setFilesError(");
    expect(src).toContain("setDiffError(");
  });
});
