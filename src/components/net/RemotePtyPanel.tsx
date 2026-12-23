import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Power, Terminal } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { netApi } from "@/lib/api/net";
import {
  createInputHistory,
  pushInputHistory,
  stepInputHistoryDown,
  stepInputHistoryUp,
} from "@/lib/inputHistory";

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
  const [output, setOutput] = useState("");
  const [lineInput, setLineInput] = useState("");
  const activeSidRef = useRef<string | null>(null);
  const historyRef = useRef(createInputHistory());
  const mountedRef = useRef(true);
  const preRef = useRef<HTMLPreElement>(null);
  const stickToBottomRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<PtyDataEvent>("net:pty-data", (ev) => {
      if (disposed) return;
      const msg = ev.payload;
      if (!msg || msg.sessionId !== activeSidRef.current) return;
      if (msg.ok === false || msg.error) {
        const errText = msg.error || "远程终端连接异常";
        setOutput((prev) => `${prev}\n[错误 · ${errText}]\n`);
        toast.error(errText);
        activeSidRef.current = null;
        setSessionId(null);
        return;
      }
      const kind = msg.payload?.stream;
      if (kind === "stdout" || kind === "stderr") {
        const chunk = msg.payload?.data ?? "";
        setOutput((prev) => {
          const next = prev + chunk;
          if (next.length <= 64_000) return next;
          const tail = next.slice(-64_000);
          const nl = tail.indexOf("\n");
          return nl >= 0 && nl < 4096 ? tail.slice(nl + 1) : tail;
        });
      } else if (kind === "exit") {
        setOutput(
          (prev) =>
            `${prev}\n[会话已结束 · exit ${msg.payload?.exitCode ?? 0}]\n`,
        );
        activeSidRef.current = null;
        setSessionId(null);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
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

  useEffect(() => {
    const el = preRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [output]);

  const handleOpen = async () => {
    if (activeSidRef.current || connecting || sessionId) return;
    setConnecting(true);
    setOutput("");
    stickToBottomRef.current = true;
    const sid = `pty-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    activeSidRef.current = sid;
    try {
      await netApi.remotePtyOpen({ nodeId, cwd, sessionId: sid });
      if (!mountedRef.current || activeSidRef.current !== sid) {
        void netApi.remotePtyClose(sid).catch(() => {});
        return;
      }
      setSessionId(sid);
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
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[12px] text-fg-3">
          <Terminal className="h-3.5 w-3.5" />
          <span>
            {sessionId ? `交互会话已连接 · ${workspaceName}` : "未连接交互会话"}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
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

      <pre
        ref={preRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickToBottomRef.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className="h-80 overflow-auto rounded-panel border border-border bg-surface p-3 font-mono text-[11.5px] leading-relaxed text-fg-1"
      >
        {output ||
          (sessionId
            ? "等待输出…"
            : "点击「打开交互会话」启动远程全双工 Shell")}
      </pre>

      {sessionId && (
        <div className="flex items-center gap-2">
          <Input
            value={lineInput}
            onChange={(e) => setLineInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "ArrowUp") {
                e.preventDefault();
                const res = stepInputHistoryUp(historyRef.current, lineInput);
                historyRef.current = res.state;
                setLineInput(res.value);
                return;
              }
              if (e.key === "ArrowDown") {
                e.preventDefault();
                const res = stepInputHistoryDown(historyRef.current, lineInput);
                historyRef.current = res.state;
                setLineInput(res.value);
                return;
              }
              if (e.key === "Enter") {
                e.preventDefault();
                const text = lineInput;
                historyRef.current = pushInputHistory(historyRef.current, text);
                setLineInput("");
                void handleSend(`${text}\n`);
              }
            }}
            placeholder="输入命令或交互应答，Enter 发送…"
            className="h-8 font-mono text-[12px]"
          />
          <Button
            type="button"
            size="sm"
            onClick={() => {
              const text = lineInput;
              setLineInput("");
              void handleSend(`${text}\n`);
            }}
            className="h-8 px-3 text-[12px]"
          >
            发送
          </Button>
        </div>
      )}
    </div>
  );
}
