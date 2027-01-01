import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BotMarkdown } from "@/components/bots/BotMarkdown";

describe("BotMarkdown remote image gate", () => {
  it("does not autoload external images until user clicks load, then uses no-referrer", () => {
    const url = "https://example.com/tracker.png?secret=123";
    render(<BotMarkdown content={`![pixel](${url})`} />);

    expect(document.querySelector("img")).toBeNull();
    const button = screen.getByRole("button");
    expect(button).toHaveTextContent("pixel");
    expect(button).toHaveTextContent(url);

    fireEvent.click(button);

    const img = document.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe(url);
    expect(img?.getAttribute("referrerpolicy")).toBe("no-referrer");

    fireEvent.error(img!);
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByRole("link")).toHaveAttribute("href", url);
  });
});
