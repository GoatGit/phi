import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Loader2, Mic, Square, X } from "lucide-react";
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
import { cn } from "@/lib/utils";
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

function formatTimer(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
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
  const mountedRef = useRef(true);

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
    let active = true;
    void invoke<{
      baseUrl?: string | null;
      apiKey?: string | null;
      model?: string | null;
    }>("voice_get_settings")
      .then((s) => {
        if (!active) return;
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
    clearTimer();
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
    }
  }, [clearTimer, runTranscribe]);

  const handleCancel = useCallback(() => {
    clearTimer();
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
    try {
      await invoke("voice_start_recording");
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
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg || "无法启动麦克风录音");
    }
  }, [disabled, transcribing, recording, handleStopAndTranscribe]);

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
      {recording && (
        <div className="me-1 inline-flex h-8 items-center gap-1.5 rounded-full border border-danger/30 bg-danger-soft px-2.5 text-[11.5px] font-medium text-danger-text">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-danger" />
          <span className="font-mono tabular-nums">
            {formatTimer(elapsedSeconds)}
          </span>
          <button
            type="button"
            aria-label="取消录音"
            onClick={handleCancel}
            className="ms-0.5 flex h-4 w-4 items-center justify-center rounded-full hover:bg-danger-soft"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      <button
        type="button"
        disabled={disabled || transcribing}
        aria-label={recording ? "停止录音并转写" : "语音输入"}
        title={
          recording
            ? `点击停止并转写（${shortcutLabel} · Esc 取消）`
            : `语音输入（${shortcutLabel}）`
        }
        onClick={() => void handleToggle()}
        className={cn(
          "me-1.5 inline-flex h-8 w-8 items-center justify-center rounded-full border transition-colors disabled:opacity-50",
          recording
            ? "border-danger bg-danger text-white hover:bg-danger/90"
            : "border-border bg-subtle text-fg-2 hover:border-border-strong hover:text-fg-1",
        )}
      >
        {transcribing ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : recording ? (
          <Square className="h-3 w-3 fill-current" />
        ) : (
          <Mic className="h-3.5 w-3.5" />
        )}
      </button>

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
                onChange={(e) => setCustomBaseUrl(e.target.value)}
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
                onChange={(e) => setCustomApiKey(e.target.value)}
                placeholder="gsk_... / sk-..."
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-caption font-medium text-fg-2">
                模型名称
              </label>
              <Input
                value={customModel}
                onChange={(e) => setCustomModel(e.target.value)}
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
