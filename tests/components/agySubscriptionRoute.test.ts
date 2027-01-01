import { describe, expect, it } from "vitest";
import { supplierCompatibleWith } from "@/components/gateway/useGatewayCatalog";

describe("supplierCompatibleWith", () => {
  it("allows subscription suppliers for antigravity and gemini but keeps typesafe isolated", () => {
    const subUrl = "https://subscriptions.phi.invalid/antigravity";
    expect(supplierCompatibleWith("antigravity", "openai_chat", subUrl)).toBe(
      true,
    );
    expect(supplierCompatibleWith("gemini", "openai_chat", subUrl)).toBe(true);
    expect(supplierCompatibleWith("claude", "openai_chat", subUrl)).toBe(true);
    expect(supplierCompatibleWith("typesafe", "openai_chat", subUrl)).toBe(
      false,
    );
  });

  it("still rejects non-subscription openai_chat suppliers for antigravity and gemini", () => {
    expect(
      supplierCompatibleWith(
        "antigravity",
        "openai_chat",
        "https://api.deepseek.com/v1",
      ),
    ).toBe(false);
    expect(
      supplierCompatibleWith(
        "gemini",
        "openai_chat",
        "https://api.deepseek.com/v1",
      ),
    ).toBe(false);
    expect(
      supplierCompatibleWith(
        "antigravity",
        "gemini_native",
        "https://generativelanguage.googleapis.com/v1beta",
      ),
    ).toBe(true);
  });
});
