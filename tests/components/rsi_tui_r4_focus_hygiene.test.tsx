import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => undefined),
}));

import { ThemeProvider } from "@/components/theme-provider";
import { TuiStatusBar } from "@/components/shell/TuiStatusBar";
import { TuiKeybindLayer } from "@/components/shell/TuiKeybindLayer";

function FocusHarness() {
  const [helpOpen, setHelpOpen] = useState(false);
  return (
    <div>
      <nav data-tui-sidebar>
        <button type="button">sb-1</button>
      </nav>
      <main>
        <input type="search" aria-label="search-box" placeholder="搜索" />
        <button type="button">main-1</button>
        <div className="xterm">
          <div data-testid="xterm-node" tabIndex={0} />
        </div>
      </main>
      <TuiStatusBar currentView="inbox" onOpenHelp={() => setHelpOpen(true)} />
      <TuiKeybindLayer helpOpen={helpOpen} onHelpOpenChange={setHelpOpen} />
    </div>
  );
}

describe("RSI TUI R4: focus hygiene between keyboard cursor, inputs, mouse, and xterm", () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.classList.remove("dark", "light", "tui");
    document.documentElement.removeAttribute("data-tui-pane");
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

  it("clears keyboard cursor and pane highlight when focus enters input or xterm", () => {
    render(
      <ThemeProvider defaultTheme="tui">
        <FocusHarness />
      </ThemeProvider>,
    );

    fireEvent.keyDown(window, { key: "l" });
    expect(document.documentElement.getAttribute("data-tui-pane")).toBe("main");
    expect(document.querySelector("[data-tui-cursor='true']")).not.toBeNull();

    const input = screen.getByLabelText("search-box");
    fireEvent.focusIn(input);
    expect(document.documentElement.getAttribute("data-tui-pane")).toBeNull();
    expect(document.querySelector("[data-tui-cursor='true']")).toBeNull();
    expect(screen.getByRole("status", { name: "TUI 状态栏" })).not.toHaveTextContent(
      "MAIN",
    );

    // Re-activate pane, then focus xterm -> drops MAIN, shows TERM only
    fireEvent.keyDown(window, { key: "h" });
    expect(document.documentElement.getAttribute("data-tui-pane")).toBe("sidebar");
    const term = screen.getByTestId("xterm-node");
    term.focus();
    fireEvent.focusIn(term);
    expect(document.documentElement.getAttribute("data-tui-pane")).toBeNull();
    expect(document.querySelector("[data-tui-cursor='true']")).toBeNull();
    const status = screen.getByRole("status", { name: "TUI 状态栏" });
    expect(status).toHaveTextContent("TERM");
    expect(status).not.toHaveTextContent("SIDEBAR");
  });

  it("clears stale keyboard cursor on pointer interaction", () => {
    render(
      <ThemeProvider defaultTheme="tui">
        <FocusHarness />
      </ThemeProvider>,
    );

    fireEvent.keyDown(window, { key: "l" });
    expect(document.querySelector("[data-tui-cursor='true']")).not.toBeNull();

    fireEvent.pointerDown(screen.getByRole("button", { name: "sb-1" }));
    expect(document.querySelector("[data-tui-cursor='true']")).toBeNull();
    expect(document.documentElement.getAttribute("data-tui-pane")).toBeNull();
  });

  it("clears cursor immediately when '/' jumps into search input", () => {
    render(
      <ThemeProvider defaultTheme="tui">
        <FocusHarness />
      </ThemeProvider>,
    );

    fireEvent.keyDown(window, { key: "l" });
    expect(document.querySelector("[data-tui-cursor='true']")).not.toBeNull();

    fireEvent.keyDown(window, { key: "/" });
    expect(document.activeElement).toBe(screen.getByLabelText("search-box"));
    expect(document.querySelector("[data-tui-cursor='true']")).toBeNull();
    expect(document.documentElement.getAttribute("data-tui-pane")).toBeNull();
  });
});
