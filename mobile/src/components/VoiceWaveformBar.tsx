import { useEffect, useRef, type MutableRefObject } from "react";
import { ArrowUp, Square, X } from "./icons/phiIconSet";

interface VoiceWaveformBarProps {
  levelsRef: MutableRefObject<number[]>;
  elapsedSeconds: number;
  disabled?: boolean;
  onCancel: () => void;
  onStopToDraft: () => void;
  onStopAndSend: () => void;
}

/**
 * 录音态内联波形条（日/夜间自适应）：
 * 左侧「×」取消，中间实时从右向左滚动的点阵/柱状声纹，右侧「■」转写填入输入框、「↑」转写并直接发送。
 * 通过 canvas + rAF 直接读取 levelsRef，避免录音期间高频触发 ChatTab 重渲染。
 */
export function VoiceWaveformBar({
  levelsRef,
  elapsedSeconds,
  disabled = false,
  onCancel,
  onStopToDraft,
  onStopAndSend,
}: VoiceWaveformBarProps) {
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
    let idleColor = "rgba(101, 101, 110, 0.35)";

    const syncColors = () => {
      const style = window.getComputedStyle(canvas);
      const fg1 = style.getPropertyValue("--fg-1").trim();
      const fg3 = style.getPropertyValue("--fg-3").trim();
      if (fg1) activeColor = fg1;
      if (fg3) {
        idleColor =
          style.colorScheme === "dark"
            ? "rgba(157, 157, 166, 0.34)"
            : "rgba(101, 101, 110, 0.30)";
      }
    };
    syncColors();

    const observer = new MutationObserver(syncColors);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "class"],
    });
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    mq?.addEventListener?.("change", syncColors);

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

      const dotSize = 2.6;
      const gap = 5.4;
      const maxSlots = Math.max(12, Math.floor((width - 2) / gap));
      const levels = levelsRef.current;
      const startOffset = Math.max(0, levels.length - maxSlots);
      const centerY = height / 2;
      const maxBarHalf = Math.max(6, centerY - 6);
      const rightEdge = width - 2;

      for (let slot = 0; slot < maxSlots; slot++) {
        const sampleIdx = startOffset + slot;
        const level =
          sampleIdx >= 0 && sampleIdx < levels.length ? (levels[sampleIdx] ?? 0) : 0;
        const x = rightEdge - (maxSlots - 1 - slot) * gap;

        if (level < 0.045) {
          ctx.fillStyle = idleColor;
          ctx.beginPath();
          ctx.arc(x, centerY, dotSize / 2, 0, Math.PI * 2);
          ctx.fill();
        } else {
          const eased = Math.pow(level, 0.78);
          const halfH = Math.max(dotSize / 2 + 1.2, eased * maxBarHalf);
          const barW = 2.6;
          const top = centerY - halfH;
          const barH = halfH * 2;
          const alpha = 0.45 + Math.min(0.55, eased * 0.65);
          ctx.save();
          ctx.globalAlpha = alpha;
          ctx.fillStyle = activeColor;
          ctx.beginPath();
          ctx.roundRect(x - barW / 2, top, barW, barH, barW / 2);
          ctx.fill();
          ctx.restore();
        }
      }

      if (!reducedMotion) {
        rafId = window.requestAnimationFrame(draw);
      }
    };

    draw();
    let timerId: number | null = null;
    if (reducedMotion) {
      timerId = window.setInterval(draw, 180);
    }

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      if (timerId !== null) window.clearInterval(timerId);
      observer.disconnect();
      mq?.removeEventListener?.("change", syncColors);
    };
  }, [levelsRef]);

  const mm = String(Math.floor(elapsedSeconds / 60)).padStart(2, "0");
  const ss = String(elapsedSeconds % 60).padStart(2, "0");

  return (
    <div
      className="pm-voice-bar"
      role="group"
      aria-label={`录音中 ${mm}:${ss}`}
    >
      <button
        type="button"
        className="pm-voice-action"
        aria-label="取消录音"
        onMouseDown={(e) => e.preventDefault()}
        onClick={onCancel}
      >
        <X size={18} strokeWidth={2} />
      </button>

      <div className="pm-voice-wave-wrap" aria-hidden="true">
        <canvas ref={canvasRef} className="pm-voice-canvas" />
      </div>

      <div className="pm-voice-right">
        <button
          type="button"
          className="pm-voice-action"
          aria-label="停止录音"
          disabled={disabled}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onStopToDraft}
        >
          <Square size={12} fill="currentColor" strokeWidth={0} />
        </button>
        <button
          type="button"
          className="pm-voice-send"
          aria-label="完成并发送"
          disabled={disabled}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onStopAndSend}
        >
          <ArrowUp size={18} strokeWidth={2.4} />
        </button>
      </div>
    </div>
  );
}
