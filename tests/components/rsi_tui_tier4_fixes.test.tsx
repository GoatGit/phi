import { readFileSync } from "node:fs";
import path from "node:path";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => undefined),
}));

import { ThemeProvider } from "@/components/theme-provider";
import { TuiStatusBar } from "@/components/shell/TuiStatusBar";
import { TuiKeybindLayer } from "@/components/shell/TuiKeybindLayer";

function Tier4Harness({
  onOpenCommandPalette,
}: {
  onOpenCommandPalette?: () => void;
}) {
  const [helpOpen, setHelpOpen] = useState(false);
  return (
    <div>
      <nav data-tui-sidebar>
        <button type="button">sb-1</button>
      </nav>
      <main>
        <button type="button">main-1</button>
        <button type="button">main-2</button>
        <div role="alertdialog" aria-label="confirm-delete">
          <button type="button">dlg-btn</button>
        </div>
        <div role="menu" aria-label="ctx-menu">
          <button type="button">menu-btn</button>
        </div>
        <div role="listbox" aria-label="opts">
          <div role="option" tabIndex={0}>
            opt-1
          </div>
        </div>
        <div data-testid="ce-empty" contentEditable tabIndex={0} />
      </main>
      <TuiStatusBar
        currentView="inbox"
        onOpenHelp={() => setHelpOpen(true)}
        onOpenCommandPalette={onOpenCommandPalette}
      />
      <TuiKeybindLayer
        helpOpen={helpOpen}
        onHelpOpenChange={setHelpOpen}
        onOpenCommandPalette={onOpenCommandPalette}
      />
    </div>
  );
}

describe("RSI TUI Tier 4 fixes: keybind guards, pane sync, remote chat hooks, and CSS", () => {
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

  it("blocks h/l/j/k/G/gg inside alertdialog, menu, listbox, and empty contenteditable", () => {
    render(
      <ThemeProvider defaultTheme="tui">
        <Tier4Harness />
      </ThemeProvider>,
    );

    for (const target of [
      screen.getByRole("button", { name: "dlg-btn" }),
      screen.getByRole("button", { name: "menu-btn" }),
      screen.getByRole("option", { name: "opt-1" }),
      screen.getByTestId("ce-empty"),
    ]) {
      fireEvent.keyDown(target, { key: "j" });
      fireEvent.keyDown(target, { key: "l" });
      fireEvent.keyDown(target, { key: "G" });
      expect(document.querySelector("[data-tui-cursor='true']")).toBeNull();
    }
  });

  it("syncs active pane attr and status bar on initial G and clears cursor on Tab focus move and '/' palette open", () => {
    const onPalette = vi.fn();
    render(
      <ThemeProvider defaultTheme="tui">
        <Tier4Harness onOpenCommandPalette={onPalette} />
      </ThemeProvider>,
    );

    // G when paneRef is null syncs paneRef + status bar badge
    fireEvent.keyDown(window, { key: "G" });
    expect(document.documentElement.getAttribute("data-tui-pane")).toBe("main");
    expect(screen.getByRole("status", { name: "TUI 状态栏" })).toHaveTextContent(
      "MAIN",
    );

    // Moving focus to another button without data-tui-cursor clears stale cursor
    const sb1 = screen.getByRole("button", { name: "sb-1" });
    fireEvent.focusIn(sb1);
    expect(document.querySelector("[data-tui-cursor='true']")).toBeNull();
    expect(document.documentElement.getAttribute("data-tui-pane")).toBeNull();

    // g -> Escape -> g within 600ms must NOT fire gg
    fireEvent.keyDown(window, { key: "g" });
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.keyDown(window, { key: "g" });
    expect(document.querySelector("[data-tui-cursor='true']")).toBeNull();

    // g -> j -> g within 600ms must NOT fire gg (cursor advances to dlg-btn, never jumps back to main-1)
    fireEvent.keyDown(window, { key: "l" });
    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "g" });
    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "g" });
    expect(screen.getByRole("button", { name: "dlg-btn" })).toHaveAttribute(
      "data-tui-cursor",
      "true",
    );
    fireEvent.keyDown(window, { key: "Escape" });

    // '/' resets cursor before invoking command palette
    fireEvent.keyDown(window, { key: "l" });
    expect(document.querySelector("[data-tui-cursor='true']")).not.toBeNull();
    fireEvent.keyDown(window, { key: "/" });
    expect(onPalette).toHaveBeenCalledTimes(1);
    expect(document.querySelector("[data-tui-cursor='true']")).toBeNull();
  });

  it("keeps RemoteGroupChatView isolated from .phi-composer and wires TUI composer & assistant-only row hooks", () => {
    const root = process.cwd();
    const remoteBot = readFileSync(
      path.join(root, "src/components/net/RemoteBotChatView.tsx"),
      "utf8",
    );
    const remoteGroup = readFileSync(
      path.join(root, "src/components/net/RemoteGroupChatView.tsx"),
      "utf8",
    );
    const css = readFileSync(path.join(root, "src/index.css"), "utf8");

    for (const [name, src] of [
      ["RemoteBotChatView", remoteBot],
      ["RemoteGroupChatView", remoteGroup],
    ] as const) {
      expect(src, `${name} missing data-tui-input-row`).toContain("data-tui-input-row");
      expect(src, `${name} missing data-tui-prompt`).toContain("data-tui-prompt");
      expect(src, `${name} missing data-tui-composer-bar`).toContain("data-tui-composer-bar");
      expect(src, `${name} must only mark assistant rows`).toContain(
        'data-tui-bot-row={m.role === "assistant" ? "" : undefined}',
      );
    }
    expect(remoteGroup).toMatch(
      /data-tui-bot-header=\{\s*m\.role === "assistant" \? "" : undefined\s*\}/,
    );
    expect(remoteGroup).not.toContain("phi-composer");

    expect(css).toContain("--tw-ring-shadow");
    expect(css).toContain('[role="tab"][aria-selected="true"] .bg-action');
    expect(css).toContain('[role="tab"][aria-selected="true"][data-tui-cursor="true"]');
    expect(css).toContain(
      'div:not([role="tablist"]):has(> button[role="tab"][aria-selected="true"])',
    );
    expect(css).toContain(
      "html.tui [data-tui-dock-inner]:has(> [data-tui-input-row])",
    );
  });
});
