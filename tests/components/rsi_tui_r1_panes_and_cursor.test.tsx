import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => undefined),
}));

import { ThemeProvider } from "@/components/theme-provider";
import { TuiStatusBar } from "@/components/shell/TuiStatusBar";
import { TuiKeybindLayer } from "@/components/shell/TuiKeybindLayer";

function PaneHarness({ view }: { view: string }) {
  const [helpOpen, setHelpOpen] = useState(false);
  return (
    <div>
      <nav data-tui-sidebar>
        <button type="button">sb-1</button>
        <button type="button">sb-2</button>
      </nav>
      <main>
        <button type="button">main-1</button>
        <button type="button">main-2</button>
        <div className="xterm">
          <div data-testid="xterm-node" tabIndex={0} />
        </div>
      </main>
      <TuiStatusBar currentView={view} onOpenHelp={() => setHelpOpen(true)} />
      <TuiKeybindLayer
        helpOpen={helpOpen}
        onHelpOpenChange={setHelpOpen}
        currentView={view}
      />
    </div>
  );
}

describe("RSI TUI R1: pane-aware keyboard navigation and status bar focus", () => {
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

  it("switches active pane between sidebar and main with h/l and reflects live pane in status bar", () => {
    render(
      <ThemeProvider defaultTheme="tui">
        <PaneHarness view="inbox" />
      </ThemeProvider>,
    );

    // Move into main pane with l -> focuses first main button
    fireEvent.keyDown(window, { key: "l" });
    expect(document.documentElement.getAttribute("data-tui-pane")).toBe("main");
    expect(screen.getByRole("button", { name: "main-1" })).toHaveAttribute(
      "data-tui-cursor",
      "true",
    );
    expect(screen.getByRole("status", { name: "TUI 状态栏" })).toHaveTextContent(
      "MAIN",
    );

    // j moves only within main pane
    fireEvent.keyDown(window, { key: "j" });
    expect(screen.getByRole("button", { name: "main-2" })).toHaveAttribute(
      "data-tui-cursor",
      "true",
    );
    fireEvent.keyDown(window, { key: "j" });
    expect(screen.getByRole("button", { name: "main-1" })).toHaveAttribute(
      "data-tui-cursor",
      "true",
    );

    // h switches to sidebar pane and focuses first sidebar button
    fireEvent.keyDown(window, { key: "h" });
    expect(document.documentElement.getAttribute("data-tui-pane")).toBe(
      "sidebar",
    );
    expect(screen.getByRole("button", { name: "sb-1" })).toHaveAttribute(
      "data-tui-cursor",
      "true",
    );
    expect(screen.getByRole("status", { name: "TUI 状态栏" })).toHaveTextContent(
      "SIDEBAR",
    );

    // j inside sidebar moves to sb-2, never leaks to main
    fireEvent.keyDown(window, { key: "j" });
    expect(screen.getByRole("button", { name: "sb-2" })).toHaveAttribute(
      "data-tui-cursor",
      "true",
    );
  });

  it("clears stale cursor when currentView changes", () => {
    const { rerender } = render(
      <ThemeProvider defaultTheme="tui">
        <PaneHarness view="inbox" />
      </ThemeProvider>,
    );

    fireEvent.keyDown(window, { key: "l" });
    expect(document.querySelector("[data-tui-cursor='true']")).not.toBeNull();

    rerender(
      <ThemeProvider defaultTheme="tui">
        <PaneHarness view="devices" />
      </ThemeProvider>,
    );
    expect(document.querySelector("[data-tui-cursor='true']")).toBeNull();
  });

  it("passes h/l/j/k through inside xterm", () => {
    render(
      <ThemeProvider defaultTheme="tui">
        <PaneHarness view="terminal" />
      </ThemeProvider>,
    );

    const term = screen.getByTestId("xterm-node");
    fireEvent.keyDown(term, { key: "h" });
    fireEvent.keyDown(term, { key: "l" });
    expect(document.querySelector("[data-tui-cursor='true']")).toBeNull();
  });
});
