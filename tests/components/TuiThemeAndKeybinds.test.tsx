import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => undefined),
}));

import { ThemeProvider, useTheme } from "@/components/theme-provider";
import { TuiStatusBar } from "@/components/shell/TuiStatusBar";
import { TuiKeybindLayer } from "@/components/shell/TuiKeybindLayer";

function ThemeHarness() {
  const { theme, setTheme } = useTheme();
  const [helpOpen, setHelpOpen] = useState(false);
  const [clicked, setClicked] = useState("");
  const [paletteCount, setPaletteCount] = useState(0);

  return (
    <div>
      <button type="button" onClick={() => setTheme("light")}>
        to-light
      </button>
      <button type="button" onClick={() => setTheme("dark")}>
        to-dark
      </button>
      <button type="button" onClick={() => setTheme("tui")}>
        to-tui
      </button>
      <span data-testid="active-theme">{theme}</span>
      <span data-testid="clicked">{clicked}</span>
      <span data-testid="palette-count">{paletteCount}</span>

      <main>
        <button type="button" onClick={() => setClicked("item-1")}>
          item-1
        </button>
        <button type="button" onClick={() => setClicked("item-2")}>
          item-2
        </button>
        <button type="button" onClick={() => setClicked("item-3")}>
          item-3
        </button>
        <textarea aria-label="draft" />
        <div className="xterm">
          <div data-testid="xterm-inner" tabIndex={0}>
            terminal
          </div>
        </div>
      </main>

      <TuiStatusBar
        currentView="inbox"
        onOpenHelp={() => setHelpOpen(true)}
        onOpenCommandPalette={() => setPaletteCount((c) => c + 1)}
      />
      <TuiKeybindLayer
        helpOpen={helpOpen}
        onHelpOpenChange={setHelpOpen}
        onOpenCommandPalette={() => setPaletteCount((c) => c + 1)}
      />
    </div>
  );
}

describe("TUI theme, status bar and keyboard layer", () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.classList.remove("dark", "light", "tui");
    Element.prototype.scrollIntoView = vi.fn();
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
  });

  it("toggles html.dark + html.tui classes and only renders status bar in tui theme", () => {
    render(
      <ThemeProvider defaultTheme="dark">
        <ThemeHarness />
      </ThemeProvider>,
    );

    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.classList.contains("tui")).toBe(false);
    expect(screen.queryByRole("status", { name: "TUI 状态栏" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "to-tui" }));
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.classList.contains("tui")).toBe(true);
    expect(screen.getByRole("status", { name: "TUI 状态栏" })).toHaveTextContent(
      "inbox",
    );
    expect(window.localStorage.getItem("phi-theme")).toBe("tui");

    fireEvent.click(screen.getByRole("button", { name: "to-light" }));
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.classList.contains("tui")).toBe(false);
    expect(screen.queryByRole("status", { name: "TUI 状态栏" })).toBeNull();
  });

  it("supports j/k, gg/G, Enter, /, ? overlay and Esc in tui theme", () => {
    render(
      <ThemeProvider defaultTheme="tui">
        <ThemeHarness />
      </ThemeProvider>,
    );

    fireEvent.keyDown(window, { key: "j" });
    expect(screen.getByRole("button", { name: "item-1" })).toHaveAttribute(
      "data-tui-cursor",
      "true",
    );
    fireEvent.keyDown(window, { key: "j" });
    expect(screen.getByRole("button", { name: "item-2" })).toHaveAttribute(
      "data-tui-cursor",
      "true",
    );
    fireEvent.keyDown(window, { key: "k" });
    expect(screen.getByRole("button", { name: "item-1" })).toHaveAttribute(
      "data-tui-cursor",
      "true",
    );
    fireEvent.keyDown(window, { key: "G" });
    expect(screen.getByRole("button", { name: "item-3" })).toHaveAttribute(
      "data-tui-cursor",
      "true",
    );
    fireEvent.keyDown(window, { key: "g" });
    fireEvent.keyDown(window, { key: "g" });
    expect(screen.getByRole("button", { name: "item-1" })).toHaveAttribute(
      "data-tui-cursor",
      "true",
    );
    fireEvent.keyDown(window, { key: "Enter" });
    expect(screen.getByTestId("clicked")).toHaveTextContent("item-1");

    fireEvent.keyDown(window, { key: "/" });
    expect(screen.getByTestId("palette-count")).toHaveTextContent("1");

    fireEvent.keyDown(window, { key: "?" });
    expect(screen.getByRole("dialog", { name: "TUI 快捷键" })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "TUI 快捷键" })).toBeNull();
  });

  it("passes keys through without interception inside textarea and xterm", () => {
    render(
      <ThemeProvider defaultTheme="tui">
        <ThemeHarness />
      </ThemeProvider>,
    );

    const textarea = screen.getByRole("textbox", { name: "draft" });
    fireEvent.keyDown(textarea, { key: "j" });
    fireEvent.keyDown(textarea, { key: "?" });
    expect(screen.queryByRole("dialog", { name: "TUI 快捷键" })).toBeNull();
    expect(document.querySelector("[data-tui-cursor='true']")).toBeNull();

    const term = screen.getByTestId("xterm-inner");
    fireEvent.keyDown(term, { key: "j" });
    fireEvent.keyDown(term, { key: "?" });
    fireEvent.keyDown(term, { key: "/" });
    expect(screen.queryByRole("dialog", { name: "TUI 快捷键" })).toBeNull();
    expect(screen.getByTestId("palette-count")).toHaveTextContent("0");
    expect(document.querySelector("[data-tui-cursor='true']")).toBeNull();
  });
});
