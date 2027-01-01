import { describe, expect, it } from "vitest";
import { parseInlineMarkdown } from "../../mobile/src/components/SimpleMarkdown";

describe("RSI Cut V3-R5: strictly O(n) parenthesis matching in inline markdown links", () => {
  it("resolves deeply adversarial unmatched [a](x...) and [a](((...)) inputs in linear time", () => {
    const t0 = Date.now();
    parseInlineMarkdown("[a](x".repeat(16000) + ")");
    parseInlineMarkdown("[a]((".repeat(4000) + "))");
    parseInlineMarkdown("[a](x".repeat(16000) + ")]");
    expect(Date.now() - t0).toBeLessThan(80);
  });

  it("still matches nested balanced parentheses in real URLs", () => {
    const tokens = parseInlineMarkdown("看 [A](https://example.com/x_(y_(z))) 和 [B](https://example.com/ok)");
    expect(tokens.filter((t) => t.kind === "link")).toEqual([
      { kind: "link", text: "A", href: "https://example.com/x_(y_(z))" },
      { kind: "link", text: "B", href: "https://example.com/ok" },
    ]);
  });
});
