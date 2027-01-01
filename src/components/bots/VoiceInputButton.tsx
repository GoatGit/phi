import { useCallback, useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Loader2, Mic, Square, X } from "@/components/icons/phiIconSet";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { isMac } from "@/lib/platform";
import {
  detectVoiceRegionHint,
  type RecordedAudio,
} from "@/hooks/useVoiceRecorder";

interface VoiceTranscribeResult {
  text: string;
  durationSeconds: number;
  region: string;
}

const MAX_DURATION_SECONDS = 120;
const WAVEFORM_BAR_COUNT = 40;

function formatTimer(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function DesktopVoiceWaveform({
  levelsRef,
}: {
  levelsRef: React.MutableRefObject<number[]>;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    let rafId = 0;
    let activeColor = "#18181b";
    let idleColor = "rgba(101, 101, 110, 0.32)";

    const syncColors = () => {
      const rootStyle = window.getComputedStyle(document.documentElement);
      const isDark = document.documentElement.classList.contains("dark");
      const fg1 = rootStyle.getPropertyValue("--fg-1").trim();
      if (fg1) {
        activeColor = fg1.includes(" ") ? `hsl(${fg1})` : fg1;
      } else {
        activeColor = isDark ? "#f4f4f5" : "#18181b";
      }
      idleColor = isDark
        ? "rgba(161, 161, 170, 0.34)"
        : "rgba(101, 101, 110, 0.30)";
    };
    syncColors();

    const observer = new MutationObserver(syncColors);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme"],
    });

    const draw = () => {
      const rect = canvas.getBoundingClientRect();
      const width = Math.max(1, Math.floor(rect.width));
      const height = Math.max(1, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
        canvas.width = width * dpr;
        canvas.height = height * dpr;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const dotSize = 2.4;
      const gap = 4.6;
      const maxSlots = Math.max(10, Math.floor((width - 2) / gap));
      const levels = levelsRef.current;
      const startOffset = Math.max(0, levels.length - maxSlots);
      const centerY = height / 2;
      const maxBarHalf = Math.max(5, centerY - 3);
      const rightEdge = width - 1;

      for (let slot = 0; slot < maxSlots; slot++) {
        const sampleIdx = startOffset + slot;
        const level =
          sampleIdx >= 0 && sampleIdx < levels.length
            ? (levels[sampleIdx] ?? 0)
            : 0;
        const x = rightEdge - (maxSlots - 1 - slot) * gap;

        if (level < 0.045) {
          ctx.fillStyle = idleColor;
          ctx.beginPath();
          ctx.arc(x, centerY, dotSize / 2, 0, Math.PI * 2);
          ctx.fill();
        } else {
          const eased = Math.pow(level, 0.78);
          const halfH = Math.max(dotSize / 2 + 1, eased * maxBarHalf);
          const barW = 2.2;
          ctx.save();
          ctx.globalAlpha = 0.45 + Math.min(0.55, eased * 0.65);
          ctx.fillStyle = activeColor;
          ctx.beginPath();
          if (typeof ctx.roundRect === "function") {
            ctx.roundRect(
              x - barW / 2,
              centerY - halfH,
              barW,
              halfH * 2,
              barW / 2,
            );
          } else {
            ctx.rect(x - barW / 2, centerY - halfH, barW, halfH * 2);
          }
          ctx.fill();
          ctx.restore();
        }
      }

      if (!reducedMotion) {
        rafId = window.requestAnimationFrame(draw);
      }
    };

    draw();
    const timerId = reducedMotion ? window.setInterval(draw, 180) : null;

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      if (timerId !== null) window.clearInterval(timerId);
      observer.disconnect();
    };
  }, [levelsRef]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="h-6 w-[112px] shrink-0"
    />
  );
}

/**
 * 桌面端语音输入按钮：使用原生 Rust `cpal` 录音（绕过 macOS WKWebView `getUserMedia` 限制），
 * 平时不展示剩余用量；额度耗尽返回 `quota_exhausted` 时自动弹出引导框。
 */
export function VoiceInputButton({
  disabled,
  onTranscribed,
}: {
  disabled?: boolean;
  onTranscribed: (text: string) => void;
}) {
  const [recording, setRecording] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [transcribing, setTranscribing] = useState(false);
  const [quotaDialogOpen, setQuotaDialogOpen] = useState(false);
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [customApiKey, setCustomApiKey] = useState("");
  const [customModel, setCustomModel] = useState("whisper-large-v3-turbo");
  const [savingSettings, setSavingSettings] = useState(false);
  const [lastFailedAudio, setLastFailedAudio] = useState<RecordedAudio | null>(
    null,
  );
  const timerRef = useRef<number | null>(null);
  const startingRef = useRef(false);
  const stoppingRef = useRef(false);
  const settingsDirtyRef = useRef(false);
  const levelsRef = useRef<number[]>(new Array(WAVEFORM_BAR_COUNT).fill(0));
  const mountedRef = useRef(true);

  useEffect(() => {
    if (!recording || !isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<number>("voice:level", (ev) => {
      if (disposed) return;
      const raw = typeof ev.payload === "number" ? ev.payload : 0;
      const level = Math.min(1, Math.max(0, raw));
      const buf = levelsRef.current;
      const prev = buf[buf.length - 1] ?? 0;
      const smoothed =
        level > prev ? prev * 0.25 + level * 0.75 : prev * 0.55 + level * 0.45;
      buf.shift();
      buf.push(smoothed);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [recording]);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimer();
      void invoke("voice_cancel_recording").catch(() => undefined);
    };
  }, [clearTimer]);

  // 打开配置弹窗时回填已保存的配置（API Key 仅返回脱敏占位符，后端保存时保留真 Key）
  useEffect(() => {
    if (!quotaDialogOpen) return;
    settingsDirtyRef.current = false;
    let active = true;
    void invoke<{
      baseUrl?: string | null;
      apiKey?: string | null;
      model?: string | null;
    }>("voice_get_settings")
      .then((s) => {
        if (!active || settingsDirtyRef.current) return;
        setCustomBaseUrl(s.baseUrl ?? "");
        setCustomApiKey(s.apiKey ?? "");
        setCustomModel(s.model ?? "whisper-large-v3-turbo");
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [quotaDialogOpen]);

  const runTranscribe = useCallback(
    async (audio: RecordedAudio) => {
      setTranscribing(true);
      try {
        const res = await invoke<VoiceTranscribeResult>("voice_transcribe", {
          req: {
            audioBase64: audio.audioBase64,
            mimeType: audio.mimeType,
            durationSeconds: audio.durationSeconds,
            regionHint: detectVoiceRegionHint(),
          },
        });
        if (!mountedRef.current) return;
        setLastFailedAudio(null);
        if (res.text.trim()) {
          onTranscribed(res.text.trim());
        } else {
          toast.info("未识别到清晰语音");
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setLastFailedAudio(audio);
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("quota_exhausted") || msg.includes("not_configured")) {
          setQuotaDialogOpen(true);
        } else if (msg.includes("rate_limited")) {
          toast.error("请求过于频繁，请稍后再试", {
            action: {
              label: "重试",
              onClick: () => void runTranscribe(audio),
            },
          });
        } else if (msg.includes("budget_paused")) {
          toast.error("免费语音通道暂时繁忙，可配置自有 API Key 继续使用", {
            action: {
              label: "配置",
              onClick: () => setQuotaDialogOpen(true),
            },
          });
        } else {
          toast.error(`语音转写失败：${msg}`, {
            action: {
              label: "重试",
              onClick: () => void runTranscribe(audio),
            },
          });
        }
      } finally {
        if (mountedRef.current) setTranscribing(false);
      }
    },
    [onTranscribed],
  );

  const handleStopAndTranscribe = useCallback(async () => {
    if (stoppingRef.current) return;
    stoppingRef.current = true;
    clearTimer();
    levelsRef.current.fill(0);
    setRecording(false);
    setElapsedSeconds(0);
    try {
      const audio = await invoke<RecordedAudio>("voice_stop_recording");
      await runTranscribe(audio);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes("empty_audio")) {
        toast.error(`停止录音失败：${msg}`);
      }
    } finally {
      stoppingRef.current = false;
    }
  }, [clearTimer, runTranscribe]);

  const handleCancel = useCallback(() => {
    clearTimer();
    levelsRef.current.fill(0);
    setRecording(false);
    setElapsedSeconds(0);
    void invoke("voice_cancel_recording").catch(() => undefined);
  }, [clearTimer]);

  const shortcutLabel = isMac() ? "⌥M" : "Alt+M";

  const handleToggle = useCallback(async () => {
    if (disabled || transcribing) return;
    if (recording) {
      await handleStopAndTranscribe();
      return;
    }
    if (startingRef.current) return;
    startingRef.current = true;
    try {
      levelsRef.current.fill(0);
      await invoke("voice_start_recording");
      if (!mountedRef.current) {
        void invoke("voice_cancel_recording").catch(() => undefined);
        return;
      }
      clearTimer();
      setRecording(true);
      setElapsedSeconds(0);
      const startedAt = Date.now();
      timerRef.current = window.setInterval(() => {
        const secs = Math.floor((Date.now() - startedAt) / 1000);
        setElapsedSeconds(secs);
        if (secs >= MAX_DURATION_SECONDS) {
          void handleStopAndTranscribe();
        }
      }, 250);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg || "无法启动麦克风录音");
    } finally {
      startingRef.current = false;
    }
  }, [disabled, transcribing, recording, handleStopAndTranscribe, clearTimer]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && recording) {
        e.preventDefault();
        handleCancel();
        return;
      }
      if (
        !disabled &&
        e.altKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        e.code === "KeyM"
      ) {
        e.preventDefault();
        void handleToggle();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [disabled, recording, handleCancel, handleToggle]);

  const handleSaveCustom = async () => {
    setSavingSettings(true);
    try {
      await invoke("voice_save_settings", {
        settings: {
          baseUrl: customBaseUrl.trim() || null,
          apiKey: customApiKey.trim() || null,
          model: customModel.trim() || null,
        },
      });
      toast.success("已保存自定义语音转写配置");
      setQuotaDialogOpen(false);
      if (lastFailedAudio) {
        void runTranscribe(lastFailedAudio);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSettings(false);
    }
  };

  return (
    <>
      {recording ? (
        <div
          role="group"
          aria-label={`录音中 ${formatTimer(elapsedSeconds)}`}
          className="me-1.5 inline-flex h-8 items-center gap-1.5 rounded-full border border-border-strong bg-surface px-1 shadow-v7-xs transition-all duration-150"
        >
          <button
            type="button"
            aria-label="取消录音"
            title="取消录音（Esc）"
            onClick={handleCancel}
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-subtle text-fg-2 transition-colors hover:bg-selected hover:text-fg-1"
          >
            <X className="h-3.5 w-3.5" />
          </button>

          <DesktopVoiceWaveform levelsRef={levelsRef} />

          <span className="shrink-0 font-mono text-[11px] tabular-nums text-fg-3">
            {formatTimer(elapsedSeconds)}
          </span>

          <button
            type="button"
            aria-label="停止录音并转写"
            title={`停止并转写（${shortcutLabel} · Esc 取消）`}
            onClick={() => void handleStopAndTranscribe()}
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-action text-action-fg transition-transform hover:brightness-95 active:scale-95"
          >
            <Square className="h-2.5 w-2.5 fill-current" />
          </button>
        </div>
      ) : (
        <button
          type="button"
          disabled={disabled || transcribing}
          aria-label={transcribing ? "正在识别语音" : "语音输入"}
          title={
            transcribing ? "正在识别语音…" : `语音输入（${shortcutLabel}）`
          }
          onClick={() => void handleToggle()}
          className="me-1.5 inline-flex h-8 w-8 items-center justify-center rounded-full border border-border bg-subtle text-fg-2 transition-colors hover:border-border-strong hover:text-fg-1 disabled:opacity-50"
        >
          {transcribing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Mic className="h-3.5 w-3.5" />
          )}
        </button>
      )}

      <Dialog open={quotaDialogOpen} onOpenChange={setQuotaDialogOpen}>
        <DialogContent className="max-w-md overflow-hidden">
          <DialogHeader>
            <DialogTitle>配置语音转写服务</DialogTitle>
            <DialogDescription>
              免费体验额度已用完（或中转尚未配置）。填入兼容 OpenAI
              `/audio/transcriptions` 的端点即可继续使用。
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <div className="space-y-1.5">
              <label className="text-caption font-medium text-fg-2">
                接口地址（Base URL）
              </label>
              <Input
                value={customBaseUrl}
                onChange={(e) => {
                  settingsDirtyRef.current = true;
                  setCustomBaseUrl(e.target.value);
                }}
                placeholder="https://api.groq.com/openai/v1"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-caption font-medium text-fg-2">
                API Key（本地 Whisper 可留空）
              </label>
              <Input
                type="password"
                value={customApiKey}
                onChange={(e) => {
                  settingsDirtyRef.current = true;
                  setCustomApiKey(e.target.value);
                }}
                placeholder="gsk_... / sk-..."
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-caption font-medium text-fg-2">
                模型名称
              </label>
              <Input
                value={customModel}
                onChange={(e) => {
                  settingsDirtyRef.current = true;
                  setCustomModel(e.target.value);
                }}
                placeholder="whisper-large-v3-turbo"
              />
            </div>
          </DialogBody>
          <DialogFooter className="border-t border-border">
            <Button
              type="button"
              variant="ghost"
              onClick={() => setQuotaDialogOpen(false)}
            >
              关闭
            </Button>
            <Button
              type="button"
              variant="solid"
              disabled={savingSettings || !customBaseUrl.trim()}
              onClick={() => void handleSaveCustom()}
            >
              {savingSettings ? "保存中…" : "保存并启用"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
