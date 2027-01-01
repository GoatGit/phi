import { useEffect, useRef } from "react";
import { useTheme } from "@/components/theme-provider";

const CURSOR_ATTR = "data-tui-cursor";
const PANE_ATTR = "data-tui-pane";
type TuiPane = "sidebar" | "main";

function isEditableOrTerminal(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(".xterm")) return true;
  if (
    target.closest(
      "[role='dialog'], [role='alertdialog'], [role='menu'], [role='listbox']",
    )
  ) {
    return true;
  }
  if (
    target.closest(
      "input, textarea, select, [contenteditable=''], [contenteditable='true'], [contenteditable='plaintext-only']",
    )
  ) {
    return true;
  }
  return false;
}

function getNavigableItems(pane?: TuiPane | null): HTMLElement[] {
  const selector =
    pane === "sidebar"
      ? "[data-tui-sidebar] button:not(:disabled)"
      : pane === "main"
        ? "main button:not(:disabled), main [role='tab']:not([disabled])"
        : "main button:not(:disabled), main [role='tab']:not([disabled]), [data-tui-sidebar] button:not(:disabled)";
  const candidates = Array.from(
    document.querySelectorAll<HTMLElement>(selector),
  );
  return candidates.filter((el) => {
    if (el.closest("[data-tui-statusbar]")) return false;
    if (el.closest("[data-tui-help-overlay]")) return false;
    if (el.closest("[hidden], [aria-hidden='true']")) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") {
      return false;
    }
    return true;
  });
}

function clearTuiCursor() {
  document
    .querySelectorAll(`[${CURSOR_ATTR}='true']`)
    .forEach((el) => el.removeAttribute(CURSOR_ATTR));
}

function setTuiCursor(el: HTMLElement | undefined) {
  clearTuiCursor();
  if (!el) return;
  el.setAttribute(CURSOR_ATTR, "true");
  el.scrollIntoView?.({ block: "nearest" });
}

function setActivePane(pane: TuiPane | null) {
  if (pane) document.documentElement.setAttribute(PANE_ATTR, pane);
  else document.documentElement.removeAttribute(PANE_ATTR);
  window.dispatchEvent(new CustomEvent("phi:tui-pane", { detail: pane }));
}

interface TuiKeybindLayerProps {
  helpOpen: boolean;
  onHelpOpenChange: (open: boolean) => void;
  onOpenCommandPalette?: () => void;
  currentView?: string;
}

const KEYBIND_ROWS: Array<[string, string]> = [
  ["h / l", "在左侧栏 [SIDEBAR] 与主视图 [MAIN] 之间切换焦点"],
  ["j / k", "在当前焦点面板内上下移动光标"],
  ["gg / G", "跳到首个 / 最后一个可操作项"],
  ["Enter", "触发当前光标所在项"],
  ["/", "聚焦搜索框或打开快捷命令面板"],
  ["⌘K / Ctrl+K", "打开全局命令面板"],
  ["⌘⇧T / Ctrl+Shift+T", "金手指：选中现场或闪念一键提炼任务"],
  ["Esc", "关闭快捷键浮层 / 清除光标"],
  ["?", "打开或关闭本帮助面板"],
  ["Ctrl+*", "焦点在终端 PTY 内时原样让渡给 CLI / Shell"],
];

/**
 * 仅在 TUI 主题下启用的无侵入键盘导航层与 `?` 帮助浮层。
 * 严格让渡输入框、弹窗与 `.xterm` 终端内的所有按键。
 */
export function TuiKeybindLayer({
  helpOpen,
  onHelpOpenChange,
  onOpenCommandPalette,
  currentView,
}: TuiKeybindLayerProps) {
  const { theme } = useTheme();
  const paneRef = useRef<TuiPane | null>(null);
  const cursorIdxRef = useRef(-1);
  const lastGRef = useRef(0);
  const onHelpOpenChangeRef = useRef(onHelpOpenChange);
  const onOpenCommandPaletteRef = useRef(onOpenCommandPalette);
  onHelpOpenChangeRef.current = onHelpOpenChange;
  onOpenCommandPaletteRef.current = onOpenCommandPalette;

  useEffect(() => {
    if (theme !== "tui") return;
    paneRef.current = null;
    cursorIdxRef.current = -1;
    lastGRef.current = 0;
    clearTuiCursor();
    setActivePane(null);
  }, [currentView, theme]);

  useEffect(() => {
    if (theme !== "tui") {
      clearTuiCursor();
      cursorIdxRef.current = -1;
      paneRef.current = null;
      lastGRef.current = 0;
      setActivePane(null);
      return;
    }

    const resetCursor = () => {
      lastGRef.current = 0;
      if (cursorIdxRef.current !== -1 || paneRef.current !== null) {
        cursorIdxRef.current = -1;
        paneRef.current = null;
        clearTuiCursor();
        setActivePane(null);
      }
    };

    const syncPane = (el: HTMLElement) => {
      if (!paneRef.current) {
        const pane: TuiPane = el.closest("[data-tui-sidebar]")
          ? "sidebar"
          : "main";
        paneRef.current = pane;
        setActivePane(pane);
      }
    };

    const focusPane = (pane: TuiPane) => {
      const items = getNavigableItems(pane);
      if (items.length === 0) return false;
      paneRef.current = pane;
      cursorIdxRef.current = 0;
      setActivePane(pane);
      setTuiCursor(items[0]);
      return true;
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (helpOpen) {
        if (event.key === "Escape" || event.key === "?") {
          event.preventDefault();
          onHelpOpenChangeRef.current(false);
        }
        return;
      }

      if (isEditableOrTerminal(event.target)) return;

      if (event.key !== "g") {
        lastGRef.current = 0;
      }

      if (event.key === "?") {
        event.preventDefault();
        onHelpOpenChangeRef.current(true);
        return;
      }

      if (event.key === "Escape") {
        resetCursor();
        return;
      }

      if (event.key === "/") {
        event.preventDefault();
        const searchInput = document.querySelector<HTMLInputElement>(
          "main input[data-search-input], main input[type='search'], main input[placeholder*='搜索'], main input[placeholder*='过滤'], main input[placeholder*='搜尋'], main input[placeholder*='Search'], main input[placeholder*='Filter'], main input[placeholder*='検索']",
        );
        resetCursor();
        if (searchInput) {
          searchInput.focus();
          return;
        }
        onOpenCommandPaletteRef.current?.();
        return;
      }

      if (event.key === "h" || event.key === "l") {
        if (focusPane(event.key === "h" ? "sidebar" : "main")) {
          event.preventDefault();
        }
        return;
      }

      if (event.key === "j" || event.key === "k") {
        const items = getNavigableItems(paneRef.current);
        if (items.length === 0) return;
        event.preventDefault();
        const delta = event.key === "j" ? 1 : -1;
        const next =
          cursorIdxRef.current < 0
            ? delta > 0
              ? 0
              : items.length - 1
            : (cursorIdxRef.current + delta + items.length) % items.length;
        cursorIdxRef.current = next;
        syncPane(items[next]);
        setTuiCursor(items[next]);
        return;
      }

      if (event.key === "G") {
        const items = getNavigableItems(paneRef.current);
        if (items.length === 0) return;
        event.preventDefault();
        cursorIdxRef.current = items.length - 1;
        syncPane(items[cursorIdxRef.current]);
        setTuiCursor(items[cursorIdxRef.current]);
        return;
      }

      if (event.key === "g") {
        const now = Date.now();
        if (now - lastGRef.current < 600) {
          const items = getNavigableItems(paneRef.current);
          if (items.length > 0) {
            event.preventDefault();
            cursorIdxRef.current = 0;
            syncPane(items[0]);
            setTuiCursor(items[0]);
          }
          lastGRef.current = 0;
        } else {
          lastGRef.current = now;
        }
        return;
      }

      if (event.key === "Enter" && cursorIdxRef.current >= 0) {
        const items = getNavigableItems(paneRef.current);
        const target = items[cursorIdxRef.current];
        if (target) {
          event.preventDefault();
          target.click();
        }
      }
    };

    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (
        isEditableOrTerminal(target) ||
        (target instanceof Element &&
          target.getAttribute(CURSOR_ATTR) !== "true")
      ) {
        resetCursor();
      }
    };
    const onPointerDown = () => resetCursor();

    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("pointerdown", onPointerDown);
      resetCursor();
    };
  }, [theme, helpOpen]);

  if (theme !== "tui" || !helpOpen) return null;

  return (
    <div
      data-tui-help-overlay
      role="dialog"
      aria-modal="true"
      aria-label="TUI 快捷键"
      onClick={() => onHelpOpenChange(false)}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 font-mono"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md border border-[#f59e0b] bg-[#0e1116] text-[#d8dee9]"
      >
        <div className="flex items-center justify-between border-b border-[#252c36] px-4 py-2 text-[12px]">
          <span className="font-semibold text-[#f59e0b]">
            ── TUI KEYBINDS ──
          </span>
          <button
            type="button"
            onClick={() => onHelpOpenChange(false)}
            className="text-[#9aa5b4] hover:text-[#f59e0b]"
          >
            [Esc]
          </button>
        </div>
        <dl className="divide-y divide-[#1d232c] px-4 py-1 text-[12px]">
          {KEYBIND_ROWS.map(([key, desc]) => (
            <div key={key} className="flex items-baseline gap-4 py-2">
              <dt className="w-28 shrink-0 font-semibold text-[#4ade80]">
                {key}
              </dt>
              <dd className="text-[#9aa5b4]">{desc}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}
