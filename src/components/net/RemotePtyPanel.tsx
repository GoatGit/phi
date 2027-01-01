import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  Eraser,
  GoldenFinger,
  Power,
  Terminal,
} from "@/components/icons/phiIconSet";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { netApi } from "@/lib/api/net";
import { dispatchGoldenFinger } from "@/lib/goldenFinger";

interface PtyDataEvent {
  sessionId: string;
  nodeId: string;
  ok: boolean;
  payload?: {
    stream?: string;
    data?: string;
    exitCode?: number | null;
  };
  error?: string | null;
}

const SCROLLBACK_LINES = 5_000;
const RECENT_CAPTURE_LINES = 80;

function stripAnsiCodes(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, "");
}

export function RemotePtyPanel({
  nodeId,
  cwd,
  workspaceName,
}: {
  nodeId: string;
  cwd: string;
  workspaceName: string;
}) {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [termSize, setTermSize] = useState<{
    cols: number;
    rows: number;
  } | null>(null);
  const activeSidRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const hostRef = useRef<HTMLDivElement>(null);
  const xtermRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const recentLinesRef = useRef<string[]>([]);
  const lastExitCodeRef = useRef<number | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const isDark =
      document.documentElement.classList.contains("dark") ||
      document.documentElement.dataset.theme === "dark";
    const term = new XTerm({
      cursorBlink: true,
      fontSize: 12.5,
      lineHeight: 1.35,
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
      scrollback: SCROLLBACK_LINES,
      convertEol: true,
      theme: isDark
        ? {
            background: "#0f1115",
            foreground: "#e5e7eb",
            cursor: "#e5e7eb",
            selectionBackground: "#334155",
          }
        : {
            background: "#fafafa",
            foreground: "#18181b",
            cursor: "#18181b",
            selectionBackground: "#cbd5e1",
          },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(el);
    try {
      fitAddon.fit();
      setTermSize({ cols: term.cols, rows: term.rows });
    } catch {
      // jsdom or hidden container
    }
    term.writeln(
      "点击「打开交互会话」启动远程全双工终端（支持 ANSI / Ctrl+C / 方向键 / Tab）",
    );

    const dataDispose = term.onData((data) => {
      const sid = activeSidRef.current;
      if (!sid) return;
      void netApi.remotePtyWrite(sid, data).catch((err) => {
        if (mountedRef.current) {
          toast.error(err instanceof Error ? err.message : String(err));
        }
      });
    });

    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            try {
              fitAddon.fit();
              setTermSize({ cols: term.cols, rows: term.rows });
            } catch {
              // ignore resize errors while hidden
            }
          })
        : null;
    observer?.observe(el);

    xtermRef.current = term;
    fitRef.current = fitAddon;
    return () => {
      observer?.disconnect();
      dataDispose.dispose();
      xtermRef.current = null;
      fitRef.current = null;
      term.dispose();
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<PtyDataEvent>("net:pty-data", (ev) => {
      if (disposed) return;
      const msg = ev.payload;
      if (!msg || msg.sessionId !== activeSidRef.current) return;
      const term = xtermRef.current;
      if (msg.ok === false || msg.error) {
        const errText = msg.error || "远程终端连接异常";
        term?.writeln(`\r\n\x1b[31m[错误 · ${errText}]\x1b[0m`);
        toast.error(errText);
        activeSidRef.current = null;
        setSessionId(null);
        return;
      }
      const kind = msg.payload?.stream;
      if (kind === "stdout" || kind === "stderr") {
        const chunk = msg.payload?.data ?? "";
        if (chunk) {
          term?.write(chunk);
          const cleanLines = stripAnsiCodes(chunk)
            .replace(/\r\n/g, "\n")
            .replace(/\r/g, "\n")
            .split("\n")
            .map((l) => l.trimEnd())
            .filter((l) => l.length > 0);
          if (cleanLines.length > 0) {
            const next = [...recentLinesRef.current, ...cleanLines];
            recentLinesRef.current = next.slice(-RECENT_CAPTURE_LINES);
          }
        }
      } else if (kind === "exit") {
        lastExitCodeRef.current = msg.payload?.exitCode ?? 0;
        term?.writeln(
          `\r\n\x1b[90m[会话已结束 · exit ${msg.payload?.exitCode ?? 0}]\x1b[0m`,
        );
        activeSidRef.current = null;
        setSessionId(null);
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      mountedRef.current = false;
      unlisten?.();
      if (activeSidRef.current) {
        const sid = activeSidRef.current;
        activeSidRef.current = null;
        setSessionId(null);
        void netApi.remotePtyClose(sid).catch(() => {});
      }
    };
  }, [nodeId, cwd]);

  const handleOpen = async () => {
    if (activeSidRef.current || connecting || sessionId) return;
    setConnecting(true);
    const term = xtermRef.current;
    term?.clear();
    term?.reset();
    try {
      fitRef.current?.fit();
      if (term) setTermSize({ cols: term.cols, rows: term.rows });
    } catch {
      // ignore
    }
    const sid = `pty-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    activeSidRef.current = sid;
    try {
      await netApi.remotePtyOpen({ nodeId, cwd, sessionId: sid });
      if (!mountedRef.current || activeSidRef.current !== sid) {
        void netApi.remotePtyClose(sid).catch(() => {});
        return;
      }
      setSessionId(sid);
      term?.focus();
    } catch (e) {
      if (activeSidRef.current === sid) {
        activeSidRef.current = null;
      }
      if (mountedRef.current) {
        toast.error(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (mountedRef.current) {
        setConnecting(false);
      }
    }
  };

  const handleSend = async (raw: string) => {
    if (!activeSidRef.current) return;
    try {
      await netApi.remotePtyWrite(activeSidRef.current, raw);
      xtermRef.current?.focus();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };

  const handleClose = async () => {
    if (!activeSidRef.current) return;
    const sid = activeSidRef.current;
    activeSidRef.current = null;
    setSessionId(null);
    await netApi.remotePtyClose(sid).catch(() => {});
  };

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[12px] text-fg-3">
          <Terminal className="h-3.5 w-3.5" />
          <span>
            {sessionId ? `交互会话已连接 · ${workspaceName}` : "未连接交互会话"}
          </span>
          {termSize && (
            <span className="font-mono text-[11px] text-fg-3">
              {termSize.cols}×{termSize.rows}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              const selected = xtermRef.current?.getSelection()?.trim() ?? "";
              const fallbackTail = recentLinesRef.current.join("\n").trim();
              const captured = selected || fallbackTail;
              const exitNote =
                lastExitCodeRef.current !== null &&
                lastExitCodeRef.current !== 0
                  ? ` · exit ${lastExitCodeRef.current}`
                  : "";
              dispatchGoldenFinger({
                sourceKind: "terminal",
                sourceLabel: `远端终端 · ${workspaceName}${exitNote}${
                  selected ? "（选区）" : fallbackTail ? "（最近输出）" : ""
                }`,
                rawContent: captured,
                trusted: false,
                workspaceRoot: cwd,
                nodeId,
                originTag: "from-terminal",
              });
            }}
            className="h-7 px-2.5 text-[11.5px] text-action hover:text-action"
            title="框选终端报错（或自动抓取最近 80 行输出）一键转为该远端工作区的任务"
          >
            <GoldenFinger className="me-1 h-3.5 w-3.5 text-action" />
            金手指 · 终端转任务
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              recentLinesRef.current = [];
              xtermRef.current?.clear();
            }}
            className="h-7 px-2 text-[11.5px]"
            aria-label="清屏"
            title="清屏"
          >
            <Eraser className="h-3.5 w-3.5" />
          </Button>
          {sessionId ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handleSend("\x03")}
                className="h-7 px-2 font-mono text-[11px]"
              >
                Ctrl+C
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handleSend("\x04")}
                className="h-7 px-2 font-mono text-[11px]"
              >
                Ctrl+D
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handleClose()}
                className="h-7 px-2.5 text-[11.5px] text-danger-text"
              >
                <Power className="me-1 h-3 w-3" />
                断开
              </Button>
            </>
          ) : (
            <Button
              type="button"
              size="sm"
              disabled={connecting}
              onClick={() => void handleOpen()}
              className="h-7 px-3 text-[11.5px]"
            >
              {connecting ? "连接中…" : "打开交互会话"}
            </Button>
          )}
        </div>
      </div>

      <div
        ref={hostRef}
        className="h-96 overflow-hidden rounded-panel border border-border bg-surface p-2"
        onClick={() => xtermRef.current?.focus()}
      />
    </div>
  );
}
