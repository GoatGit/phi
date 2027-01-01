import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Play,
  Terminal,
  Trash2,
} from "./icons/phiIconSet";
import {
  mobileApi,
  type RemoteTerminalResult,
  type TrustedNode,
} from "../lib/api";
import { formatMobileError } from "../lib/pairing";

const QUICK_BAR_OPEN_KEY = "phi-mobile-term-quickbar-open";
const HISTORY_KEY_PREFIX = "phi-mobile-term-history:";
const CWD_KEY_PREFIX = "phi-mobile-term-cwd:";
const MAX_HISTORY = 30;
const MAX_ENTRIES = 50;
const TAP_PAN_THRESHOLD_PX = 10;
const TERM_FONT_FAMILY =
  '"JetBrains Mono", "Roboto Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

const QUICK_SNIPPETS = [
  { label: "git status", cmd: "git status -sb" },
  { label: "git diff", cmd: "git diff --stat" },
  { label: "ls -la", cmd: "ls -la" },
  { label: "pwd", cmd: "pwd" },
] as const;

interface TermEntry {
  id: string;
  command: string;
  cwd: string;
  result?: RemoteTerminalResult;
  error?: string;
  ts: number;
}

function readQuickBarOpen(): boolean {
  try {
    const raw = localStorage.getItem(QUICK_BAR_OPEN_KEY);
    return raw === null ? true : raw === "1";
  } catch {
    return true;
  }
}

function readHistory(nodeId: string): string[] {
  try {
    const raw = localStorage.getItem(`${HISTORY_KEY_PREFIX}${nodeId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string").slice(0, MAX_HISTORY)
      : [];
  } catch {
    return [];
  }
}

function readCwd(nodeId: string): string {
  try {
    return localStorage.getItem(`${CWD_KEY_PREFIX}${nodeId}`) ?? "";
  } catch {
    return "";
  }
}

export function TerminalTab({
  node,
  onConnected,
}: {
  node: TrustedNode;
  onConnected?: () => void;
}) {
  const [command, setCommand] = useState("");
  const [cwd, setCwd] = useState(() => readCwd(node.nodeId));
  const [running, setRunning] = useState(false);
  const [entries, setEntries] = useState<TermEntry[]>([]);
  const [history, setHistory] = useState<string[]>(() => readHistory(node.nodeId));
  const [historyIdx, setHistoryIdx] = useState<number>(-1);
  const [quickBarOpen, setQuickBarOpen] = useState<boolean>(readQuickBarOpen);
  const outputRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const quickTouchStartRef = useRef<{ x: number; y: number } | null>(null);
  const quickMovedRef = useRef(false);
  const outTouchStartRef = useRef<{ x: number; y: number } | null>(null);
  const outMovedRef = useRef(false);

  useEffect(() => {
    setCwd(readCwd(node.nodeId));
    setHistory(readHistory(node.nodeId));
    setEntries([]);
    setHistoryIdx(-1);
  }, [node.nodeId]);

  useEffect(() => {
    try {
      localStorage.setItem(QUICK_BAR_OPEN_KEY, quickBarOpen ? "1" : "0");
    } catch {
      // 忽略隐私模式存储异常
    }
  }, [quickBarOpen]);

  useEffect(() => {
    try {
      localStorage.setItem(`${CWD_KEY_PREFIX}${node.nodeId}`, cwd);
    } catch {
      // 忽略隐私模式存储异常
    }
  }, [node.nodeId, cwd]);

  const scrollToBottom = useCallback(() => {
    const el = outputRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  useEffect(() => {
    scrollToBottom();
  }, [entries.length, running, scrollToBottom]);

  const persistHistory = (next: string[]) => {
    setHistory(next);
    try {
      localStorage.setItem(
        `${HISTORY_KEY_PREFIX}${node.nodeId}`,
        JSON.stringify(next.slice(0, MAX_HISTORY)),
      );
    } catch {
      // 忽略隐私模式存储异常
    }
  };

  const canTerminal = Boolean(node.permissions.terminal);

  const runCommand = async (raw?: string) => {
    const cmd = (raw ?? command).trim();
    if (!canTerminal || !cmd || running) return;
    setRunning(true);
    setHistoryIdx(-1);
    if (!raw) setCommand("");
    const nextHistory = [cmd, ...history.filter((h) => h !== cmd)].slice(0, MAX_HISTORY);
    persistHistory(nextHistory);
    const id = `term-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const usedCwd = cwd.trim();
    try {
      const result = await mobileApi.remoteTerminalExec(
        node.nodeId,
        cmd,
        usedCwd || undefined,
      );
      onConnected?.();
      setEntries((prev) =>
        [...prev, { id, command: cmd, cwd: usedCwd, result, ts: Date.now() }].slice(
          -MAX_ENTRIES,
        ),
      );
    } catch (err) {
      setEntries((prev) =>
        [
          ...prev,
          { id, command: cmd, cwd: usedCwd, error: formatMobileError(err), ts: Date.now() },
        ].slice(-MAX_ENTRIES),
      );
    } finally {
      setRunning(false);
    }
  };

  const stepHistory = (dir: -1 | 1) => {
    if (history.length === 0) return;
    const nextIdx =
      dir === 1
        ? Math.min(history.length - 1, historyIdx + 1)
        : Math.max(-1, historyIdx - 1);
    setHistoryIdx(nextIdx);
    setCommand(nextIdx === -1 ? "" : history[nextIdx] ?? "");
    inputRef.current?.focus();
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        gap: 8,
        minHeight: 0,
      }}
    >
      {!canTerminal && (
        <div className="pm-banner pm-banner-err" role="alert">
          当前设备未授予远程终端权限，请在桌面端设备权限中开启 terminal 后再试。
        </div>
      )}
      <div className="pm-card" style={{ padding: "8px 10px" }}>
        <div className="pm-row" style={{ gap: 8 }}>
          <Terminal size={15} className="pm-row-icon" />
          <input
            type="text"
            value={cwd}
            disabled={!canTerminal}
            onChange={(e) => setCwd(e.target.value)}
            placeholder="工作目录（留空使用远程默认）"
            aria-label="远程工作目录"
            style={{
              flex: 1,
              minWidth: 0,
              background: "transparent",
              border: "none",
              color: "var(--fg-1)",
              fontSize: 16,
              fontFamily: TERM_FONT_FAMILY,
              outline: "none",
            }}
          />
          {entries.length > 0 && (
            <button
              type="button"
              className="pm-icon-btn"
              aria-label="清空输出"
              onClick={() => setEntries([])}
            >
              <Trash2 size={14} />
            </button>
          )}
        </div>
      </div>

      <div
        ref={outputRef}
        className="pm-card"
        onTouchStart={(e) => {
          const t = e.touches[0];
          if (!t) return;
          outTouchStartRef.current = { x: t.clientX, y: t.clientY };
          outMovedRef.current = false;
        }}
        onTouchMove={(e) => {
          const start = outTouchStartRef.current;
          const t = e.touches[0];
          if (!start || !t) return;
          if (
            Math.abs(t.clientX - start.x) > TAP_PAN_THRESHOLD_PX ||
            Math.abs(t.clientY - start.y) > TAP_PAN_THRESHOLD_PX
          ) {
            outMovedRef.current = true;
          }
        }}
        onTouchEnd={() => {
          // 仅忽略滚动手势后的误触，避免滑动输出时反复弹出/收起软键盘（I-063）
          outTouchStartRef.current = null;
        }}
        onClick={() => {
          if (outMovedRef.current) {
            outMovedRef.current = false;
            return;
          }
          const sel = typeof window !== "undefined" ? window.getSelection() : null;
          if (sel && sel.toString().length > 0) return;
          inputRef.current?.focus();
        }}
        style={{
          flex: 1,
          minHeight: 160,
          overflowY: "auto",
          overscrollBehavior: "contain",
          touchAction: "pan-y",
          WebkitOverflowScrolling: "touch",
          fontFamily: TERM_FONT_FAMILY,
          fontSize: 14,
          lineHeight: 1.5,
          fontVariantNumeric: "tabular-nums",
          fontSynthesis: "none",
          WebkitTextSizeAdjust: "100%",
          textSizeAdjust: "100%",
          padding: 10,
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        {entries.length === 0 ? (
          <div className="pm-muted" style={{ fontSize: 14 }}>
            在下方输入命令，或在快捷栏一键执行（需 PC 端授予 terminal 权限）。
          </div>
        ) : (
          entries.map((entry) => (
            <div key={entry.id} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <div style={{ color: "var(--accent)", wordBreak: "break-all" }}>
                $ {entry.command}
                {entry.cwd ? `  (${entry.cwd})` : ""}
              </div>
              {entry.error ? (
                <div style={{ color: "var(--danger, #e5484d)", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                  {entry.error}
                </div>
              ) : (
                <>
                  {entry.result?.stdout && (
                    <pre style={{ margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-word", color: "var(--fg-1)" }}>
                      {entry.result.stdout}
                    </pre>
                  )}
                  {entry.result?.stderr && (
                    <pre style={{ margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-word", color: "var(--warning-text, #d97706)" }}>
                      {entry.result.stderr}
                    </pre>
                  )}
                  <div className="pm-muted" style={{ fontSize: 11 }}>
                    exit {entry.result?.exitCode ?? "?"}
                    {entry.result?.truncated ? " · 输出已截断" : ""}
                  </div>
                </>
              )}
            </div>
          ))
        )}
      </div>

      {/* 可折叠且状态持久化的终端快捷栏（I-070） */}
      <div className="pm-card" style={{ padding: "6px 8px", display: "flex", flexDirection: "column", gap: 6 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <button
            type="button"
            className="pm-btn pm-btn-sm"
            aria-expanded={quickBarOpen}
            onClick={() => setQuickBarOpen((prev) => !prev)}
            style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 14 }}
          >
            {quickBarOpen ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
            <span>{quickBarOpen ? "收起快捷栏" : "展开快捷栏"}</span>
          </button>
          <div style={{ display: "flex", gap: 4 }}>
            <button
              type="button"
              className="pm-btn pm-btn-sm"
              aria-label="上一条命令"
              disabled={history.length === 0}
              onClick={() => stepHistory(1)}
            >
              ↑
            </button>
            <button
              type="button"
              className="pm-btn pm-btn-sm"
              aria-label="下一条命令"
              disabled={historyIdx < 0}
              onClick={() => stepHistory(-1)}
            >
              ↓
            </button>
          </div>
        </div>

        {quickBarOpen && (
          <div
            onTouchStart={(e) => {
              const t = e.touches[0];
              if (!t) return;
              quickTouchStartRef.current = { x: t.clientX, y: t.clientY };
              quickMovedRef.current = false;
            }}
            onTouchMove={(e) => {
              const start = quickTouchStartRef.current;
              const t = e.touches[0];
              if (!start || !t) return;
              if (
                Math.abs(t.clientX - start.x) > TAP_PAN_THRESHOLD_PX ||
                Math.abs(t.clientY - start.y) > TAP_PAN_THRESHOLD_PX
              ) {
                quickMovedRef.current = true;
              }
            }}
            onTouchEnd={() => {
              quickTouchStartRef.current = null;
            }}
            style={{
              display: "flex",
              flexWrap: "nowrap",
              overflowX: "auto",
              touchAction: "pan-x",
              WebkitOverflowScrolling: "touch",
              gap: 6,
              paddingBottom: 2,
            }}
          >
            {QUICK_SNIPPETS.map((item) => (
              <button
                key={item.cmd}
                type="button"
                className="pm-btn pm-btn-sm"
                disabled={!canTerminal || running}
                onClick={() => {
                  if (quickMovedRef.current) {
                    quickMovedRef.current = false;
                    return;
                  }
                  void runCommand(item.cmd);
                }}
                style={{
                  fontSize: 11,
                  fontFamily: TERM_FONT_FAMILY,
                  flexShrink: 0,
                  whiteSpace: "nowrap",
                }}
              >
                {item.label}
              </button>
            ))}
            <button
              type="button"
              className="pm-btn pm-btn-sm"
              onClick={() => {
                if (quickMovedRef.current) {
                  quickMovedRef.current = false;
                  return;
                }
                setCommand((prev) => `${prev}\t`);
                inputRef.current?.focus();
              }}
              style={{ fontSize: 11, flexShrink: 0 }}
            >
              Tab
            </button>
            <button
              type="button"
              className="pm-btn pm-btn-sm"
              onClick={() => {
                if (quickMovedRef.current) {
                  quickMovedRef.current = false;
                  return;
                }
                setCommand("");
              }}
              style={{ fontSize: 11, flexShrink: 0 }}
            >
              Esc
            </button>
          </div>
        )}
      </div>

      <form
        className="pm-pill-composer"
        onSubmit={(e) => {
          e.preventDefault();
          void runCommand();
        }}
      >
        <input
          ref={inputRef}
          type="text"
          className="pm-pill-input"
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp") {
              e.preventDefault();
              stepHistory(1);
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              stepHistory(-1);
            } else if (e.key === "Escape") {
              e.preventDefault();
              setCommand("");
            } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "l") {
              e.preventDefault();
              setEntries([]);
            }
          }}
          placeholder={canTerminal ? "输入远程 shell 命令…" : "未授予终端权限"}
          disabled={!canTerminal}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          style={{
            fontFamily: TERM_FONT_FAMILY,
            fontSize: 16,
            lineHeight: 1.4,
            fontVariantNumeric: "tabular-nums",
          }}
        />
        <button
          type="submit"
          className="pm-pill-send"
          aria-label="执行命令"
          disabled={!canTerminal || running || !command.trim()}
        >
          <Play size={15} fill="currentColor" />
        </button>
      </form>
    </div>
  );
}
