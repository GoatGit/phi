import { describe, expect, it } from "vitest";
import {
  parseDiff,
  pairSplitRows,
} from "@/components/sessions/reader/SessionDiff";
import {
  serializeSplitTree,
  saveTerminalLayout,
  loadTerminalLayout,
  TERMINAL_LAYOUT_KEY,
} from "@/components/terminal/layoutPersistence";
import type { TerminalSession } from "@/lib/api/terminal";

describe("pairSplitRows", () => {
  it("pairs contiguous del/add blocks side-by-side with file headers", () => {
    const raw = [
      "diff --git a/foo.ts b/foo.ts",
      "--- a/foo.ts",
      "+++ b/foo.ts",
      "@@ -1,3 +1,3 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const c = 4;",
      " const d = 5;",
    ].join("\n");
    const rows = pairSplitRows(parseDiff(raw));
    expect(rows[0]).toEqual({ type: "file", path: "foo.ts" });
    expect(rows[1]).toMatchObject({
      type: "pair",
      left: { type: "context", text: "const a = 1;", lineNo: 1 },
      right: { type: "context", text: "const a = 1;", lineNo: 1 },
    });
    expect(rows[2]).toMatchObject({
      type: "pair",
      left: { type: "del", text: "const b = 2;", lineNo: 2 },
      right: { type: "add", text: "const b = 3;", lineNo: 2 },
    });
    expect(rows[3]).toMatchObject({
      type: "pair",
      left: undefined,
      right: { type: "add", text: "const c = 4;", lineNo: 3 },
    });
  });
});

describe("terminal layoutPersistence", () => {
  it("round-trips split tree layout through localStorage", () => {
    localStorage.removeItem(TERMINAL_LAYOUT_KEY);
    const sessions = [
      { id: "s1", appId: "claude", launchCwd: "/repo", launchArgs: "" },
      { id: "s2", appId: "claude", launchCwd: "/repo/sub", launchArgs: "--x" },
    ] as TerminalSession[];
    const tree = {
      kind: "split" as const,
      axis: "x" as const,
      ratio: 0.4,
      first: { kind: "pane" as const, id: "s1" },
      second: { kind: "pane" as const, id: "s2" },
    };
    const serialized = serializeSplitTree(tree, sessions);
    expect(serialized).toEqual({
      kind: "split",
      axis: "x",
      ratio: 0.4,
      first: { kind: "pane", appId: "claude", cwd: "/repo", args: "" },
      second: { kind: "pane", appId: "claude", cwd: "/repo/sub", args: "--x" },
    });
    saveTerminalLayout({ "claude:s1": tree }, sessions);
    expect(loadTerminalLayout()).toHaveLength(1);
    expect(loadTerminalLayout()[0].appId).toBe("claude");
  });
});
