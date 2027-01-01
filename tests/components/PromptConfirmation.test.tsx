import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PromptConfirmation } from "@/components/deeplink/PromptConfirmation";

function encodeBase64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

describe("PromptConfirmation", () => {
  it("renders full decoded prompt content beyond 500 chars without truncation", () => {
    const marker = "HIDDEN_INJECTION_TAIL";
    const prefix = "A".repeat(779);
    const fullPrompt = `${prefix}${marker}`;
    expect(fullPrompt.length).toBe(800);

    render(
      <PromptConfirmation
        request={{
          version: "v1",
          resource: "prompt",
          app: "claude",
          name: "Long Prompt",
          content: encodeBase64Utf8(fullPrompt),
          enabled: true,
        }}
      />,
    );

    const preview = screen.getByText(new RegExp(marker));
    expect(preview).toBeInTheDocument();
    expect(preview.textContent).toBe(fullPrompt);
    expect(preview.className).toContain("overflow-auto");
    expect(preview.className).toContain("whitespace-pre-wrap");
    expect(preview.className).toContain("break-words");
  });
});
