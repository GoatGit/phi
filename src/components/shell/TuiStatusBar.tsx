import { useEffect, useState } from "react";
import { useTheme } from "@/components/theme-provider";
import { dispatchGoldenFinger } from "@/lib/goldenFinger";
import { isMac } from "@/lib/platform";

interface TuiStatusBarProps {
  currentView: string;
  selectedRemoteKind?: string | null;
  onOpenHelp: () => void;
  onOpenCommandPalette?: () => void;
}

function viewModeLabel(view: string, remoteKind?: string | null): string {
  if (remoteKind === "bot") return "remote:bot";
  if (remoteKind === "group") return "remote:group";
  if (remoteKind === "workspace") return "remote:ws";
  if (view.startsWith("bot:")) return "chat:bot";
  if (view.startsWith("group:")) return "chat:group";
  if (view === "inbox") return "inbox";
  if (view === "devices") return "devices";
  if (view === "settings") return "settings";
  if (view === "usage") return "usage";
  if (view === "routingOverview") return "routing";
  if (view.includes("terminal")) return "terminal";
  if (view.includes("review")) return "review";
  if (view.includes("board")) return "board";
  if (view.includes("files")) return "files";
  return view || "home";
}

/**
 * 仅在 TUI 主题下渲染的 24px 底部状态与快捷键提示栏。
 */
export function TuiStatusBar({
  currentView,
  selectedRemoteKind,
  onOpenHelp,
  onOpenCommandPalette,
}: TuiStatusBarProps) {
  const { theme } = useTheme();
  const [inTerminal, setInTerminal] = useState(false);
  const [activePane, setActivePane] = useState<string | null>(() =>
    typeof document !== "undefined"
      ? document.documentElement.getAttribute("data-tui-pane")
      : null,
  );

  useEffect(() => {
    if (theme !== "tui") return;
    const sync = () => {
      const active = document.activeElement;
      setInTerminal(Boolean(active?.closest?.(".xterm")));
    };
    const onPane = (ev: Event) => {
      const next = (ev as CustomEvent<string | null>).detail;
      setActivePane(next ?? null);
    };
    document.addEventListener("focusin", sync);
    document.addEventListener("focusout", sync);
    window.addEventListener("phi:tui-pane", onPane);
    sync();
    setActivePane(document.documentElement.getAttribute("data-tui-pane"));
    return () => {
      document.removeEventListener("focusin", sync);
      document.removeEventListener("focusout", sync);
      window.removeEventListener("phi:tui-pane", onPane);
    };
  }, [theme]);

  if (theme !== "tui") return null;

  const mode = viewModeLabel(currentView, selectedRemoteKind);
  const paneBadge = inTerminal
    ? "TERM"
    : activePane === "sidebar"
      ? "SIDEBAR"
      : activePane === "main"
        ? "MAIN"
        : null;

  return (
    <footer
      data-tui-statusbar
      role="status"
      aria-label="TUI 状态栏"
      className="flex h-[24px] shrink-0 items-center justify-between gap-3 border-t border-[#212731] bg-[#0e1116] px-3 font-mono text-[11px] text-[#6e7887] select-none"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="font-semibold text-[#f59e0b]">● {mode}</span>
        {paneBadge && (
          <span className="border border-[#2b323c] px-1 text-[10px] text-[#d8dee9]">
            {paneBadge}
          </span>
        )}
        {inTerminal && (
          <span className="text-[#4ade80]">Ctrl 键已让渡终端</span>
        )}
      </div>

      <div className="hidden min-w-0 items-center gap-3 overflow-hidden whitespace-nowrap md:flex">
        <span>
          <kbd className="text-[#d8dee9]">h/l</kbd> 分区
        </span>
        <span>
          <kbd className="text-[#d8dee9]">j/k</kbd> 移动
        </span>
        <span>
          <kbd className="text-[#d8dee9]">gg/G</kbd> 首尾
        </span>
        <span>
          <kbd className="text-[#d8dee9]">⏎</kbd> 打开
        </span>
        <button
          type="button"
          onClick={() => dispatchGoldenFinger()}
          className="text-[#f59e0b] hover:text-[#fbbf24]"
        >
          <kbd className="text-[#fbbf24]">{isMac() ? "⌘⇧T" : "^⇧T"}</kbd> 金手指
        </button>
        {onOpenCommandPalette && (
          <button
            type="button"
            onClick={onOpenCommandPalette}
            className="hover:text-[#fbbf24]"
          >
            <kbd className="text-[#d8dee9]">/</kbd> 命令
          </button>
        )}
        <button
          type="button"
          onClick={onOpenHelp}
          className="hover:text-[#fbbf24]"
        >
          <kbd className="text-[#d8dee9]">?</kbd> 帮助
        </button>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={onOpenHelp}
          className="text-[#9aa5b4] hover:text-[#f59e0b] md:hidden"
        >
          [?]
        </button>
        <span className="text-[#9aa5b4]">[TUI]</span>
      </div>
    </footer>
  );
}
