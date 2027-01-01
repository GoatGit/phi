import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

describe("RSI Orca-Win B2 R1: LiveBrowser transient error handling", () => {
  it("preserves preview frame and avoids leaking session on transient action failure", () => {
    const src = fs.readFileSync(
      path.resolve("src/components/plugins/visual/LiveBrowser.tsx"),
      "utf8",
    );
    const sendStart = src.indexOf("async function send(");
    expect(sendStart).toBeGreaterThan(-1);
    const slice = src.slice(sendStart, sendStart + 1400);
    // Must not unconditionally wipe sample/changes before every request
    expect(slice).not.toMatch(/if \(busy\) return;\s*clear\(\);/);
    // Must guard frame teardown in catch by fatal op (start / close)
    const catchIdx = slice.indexOf("} catch {");
    expect(catchIdx).toBeGreaterThan(-1);
    const catchSlice = slice.slice(catchIdx);
    expect(catchSlice).toMatch(/request\.op === "start"|request\.op === "close"/);
  });
});
