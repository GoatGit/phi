import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

describe("RSI R2 mobile remote UI hardening", () => {
  it("normalizes desktop lowercase slugs and mobile Title Case task statuses", async () => {
    const mod = await import("../../mobile/src/lib/pairing");
    const normalize = (mod as Record<string, unknown>).normalizeTaskStatus as
      | ((raw?: string) => string)
      | undefined;
    expect(typeof normalize).toBe("function");
    expect(normalize!("todo")).toBe("To Do");
    expect(normalize!("backlog")).toBe("To Do");
    expect(normalize!("in_progress")).toBe("In Progress");
    expect(normalize!("In Progress")).toBe("In Progress");
    expect(normalize!("review")).toBe("In Review");
    expect(normalize!("in_review")).toBe("In Review");
    expect(normalize!("In Review")).toBe("In Review");
    expect(normalize!("done")).toBe("Done");
  });

  it("renders a send button in mobile ChatTab when draft or attachments are present", () => {
    const src = fs.readFileSync(
      path.resolve("mobile/src/components/ChatTab.tsx"),
      "utf8",
    );
    expect(src).toMatch(/aria-label="发送消息"/);
  });

  it("uses >=16px font size on mobile TerminalTab inputs to avoid iOS zoom", () => {
    const src = fs.readFileSync(
      path.resolve("mobile/src/components/TerminalTab.tsx"),
      "utf8",
    );
    expect(src).not.toMatch(/fontSize:\s*(12|13)[\s,]/);
    expect(src).toMatch(/permissions\.terminal/);
  });
});
