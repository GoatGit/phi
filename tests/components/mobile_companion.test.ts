import { describe, expect, it } from "vitest";
import {
  hasAwaitUserSignal,
  parsePairingInput,
  parseUnifiedDiff,
  shortNodeId,
} from "../../mobile/src/lib/pairing";

describe("phi mobile companion helpers", () => {
  it("parses 6-digit pairing codes and phi://pair URIs with unicode names", () => {
    expect(parsePairingInput(" 482910 ")).toEqual({ code: "482910" });
    expect(
      parsePairingInput(
        "phi://pair?code=019283&origin=https%3A%2F%2Fphi-net.semibot.ai%2F&name=%E6%9D%A8%E7%9A%84+Mac&node=abc123456789",
      ),
    ).toEqual({
      code: "019283",
      origin: "https://phi-net.semibot.ai",
      name: "杨的 Mac",
      nodeId: "abc123456789",
    });
  });

  it("rejects malformed pairing inputs and non-http origins", () => {
    expect(parsePairingInput("12345")).toBeNull();
    expect(parsePairingInput("https://evil.example/?code=123456")).toBeNull();
    expect(parsePairingInput("phi://pair?code=abcdef")).toBeNull();
    expect(
      parsePairingInput("phi://pair?code=123456&origin=javascript:alert(1)"),
    ).toEqual({
      code: "123456",
      origin: undefined,
      name: undefined,
      nodeId: undefined,
    });
  });

  it("detects [[AWAIT_USER]] confirmation signals", () => {
    expect(hasAwaitUserSignal("方案已就绪，请确认 [[AWAIT_USER]]")).toBe(true);
    expect(hasAwaitUserSignal("一切正常")).toBe(false);
  });

  it("classifies unified diff lines for mobile read-only review", () => {
    const lines = parseUnifiedDiff(
      [
        "diff --git a/a.ts b/a.ts",
        "@@ -1,2 +1,2 @@",
        "-const oldVal = 1;",
        "+const newVal = 2;",
        " export {};",
      ].join("\n"),
    );
    expect(lines.map((l) => l.kind)).toEqual([
      "meta",
      "hunk",
      "del",
      "add",
      "ctx",
    ]);
  });

  it("shortens long iroh endpoint ids cleanly", () => {
    expect(shortNodeId("abcdef1234567890wxyz")).toBe("abcdef…wxyz");
    expect(shortNodeId("short-id")).toBe("short-id");
  });
});
