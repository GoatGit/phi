import { useCallback, useEffect, useRef, useState } from "react";

export interface RecordedAudio {
  audioBase64: string;
  mimeType: string;
  durationSeconds: number;
}

const TARGET_SAMPLE_RATE = 16_000;
const MAX_DURATION_SECONDS = 120;
const WAVEFORM_BAR_COUNT = 56;

function downsampleTo16k(
  input: Float32Array,
  inputSampleRate: number,
): Int16Array {
  if (inputSampleRate === TARGET_SAMPLE_RATE) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const ratio = inputSampleRate / TARGET_SAMPLE_RATE;
  const newLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Int16Array(newLength);
  for (let i = 0; i < newLength; i++) {
    const start = Math.round(i * ratio);
    const end = Math.min(input.length, Math.round((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += input[j];
      count++;
    }
    const avg = count > 0 ? sum / count : 0;
    const s = Math.max(-1, Math.min(1, avg));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

function encodeWavBase64(chunks: Float32Array[], sampleRate: number): RecordedAudio {
  const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
  const merged = new Float32Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }
  const pcm = downsampleTo16k(merged, sampleRate);
  const dataBytes = pcm.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeStr = (pos: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(pos + i, str.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, TARGET_SAMPLE_RATE, true);
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);
  let p = 44;
  for (let i = 0; i < pcm.length; i++, p += 2) view.setInt16(p, pcm[i], true);
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return {
    audioBase64: btoa(binary),
    mimeType: "audio/wav",
    durationSeconds: Math.max(1, Math.ceil(pcm.length / TARGET_SAMPLE_RATE)),
  };
}

export function detectMobileVoiceRegion(): "cn" | "overseas" {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    if (
      tz === "Asia/Shanghai" ||
      tz === "Asia/Chongqing" ||
      tz === "Asia/Harbin" ||
      tz === "Asia/Urumqi"
    ) {
      return "cn";
    }
  } catch {
    // ignore
  }
  const lang = (navigator.language || "").toLowerCase();
  return lang.startsWith("zh-cn") || lang === "zh" ? "cn" : "overseas";
}

const DEFAULT_CN_RELAY_URL = "https://phi-voirelay-cn-gbdflyapas.cn-hongkong.fcapp.run";
const DEFAULT_OVERSEAS_RELAY_URL = "https://phi-voirelay-hk-gugflyapas.cn-hongkong.fcapp.run";

const TRANSCRIBE_TIMEOUT_MS = 30_000;

export async function transcribeMobileAudio(
  audio: RecordedAudio,
  deviceId: string,
  signal?: AbortSignal,
): Promise<string> {
  const region = detectMobileVoiceRegion();
  const relayUrl =
    region === "cn"
      ? (import.meta.env.VITE_VOICE_RELAY_CN_URL as string | undefined) ||
        DEFAULT_CN_RELAY_URL
      : (import.meta.env.VITE_VOICE_RELAY_OVERSEAS_URL as string | undefined) ||
        DEFAULT_OVERSEAS_RELAY_URL;
  const base = relayUrl.trim().replace(/\/+$/, "");
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (signal?.aborted) throw new Error("aborted");
  signal?.addEventListener("abort", onOuterAbort, { once: true });
  const timer = window.setTimeout(() => controller.abort(), TRANSCRIBE_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`${base}/v1/voice/transcribe`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "X-PHI-Device-Id": deviceId || "mobile-unknown",
        "X-PHI-App-Version": "mobile-0.1.3",
      },
      body: JSON.stringify({
        audioBase64: audio.audioBase64,
        mimeType: audio.mimeType,
      }),
    });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(signal?.aborted ? "aborted" : "transcribe_timeout");
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener("abort", onOuterAbort);
  }
  if (res.status === 402) throw new Error("quota_exhausted");
  if (res.status === 429) throw new Error("rate_limited");
  if (res.status === 503) throw new Error("budget_paused");
  if (!res.ok) {
    throw new Error(`relay_error:${res.status}`);
  }
  const data = (await res.json()) as { text?: string };
  return (data.text || "").trim();
}

export function useVoiceRecorder() {
  const [recording, setRecording] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const levelsRef = useRef<number[]>(new Array(WAVEFORM_BAR_COUNT).fill(0));
  const streamRef = useRef<MediaStream | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const procRef = useRef<ScriptProcessorNode | null>(null);
  const chunksRef = useRef<Float32Array[]>([]);
  const timerRef = useRef<number | null>(null);
  const sampleRateRef = useRef(TARGET_SAMPLE_RATE);
  const mountedRef = useRef(true);
  const startingRef = useRef(false);
  const recordingRef = useRef(false);
  const startSeqRef = useRef(0);

  const cleanup = useCallback(() => {
    startSeqRef.current++;
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (procRef.current) {
      procRef.current.disconnect();
      procRef.current.onaudioprocess = null;
      procRef.current = null;
    }
    if (ctxRef.current) {
      void ctxRef.current.close().catch(() => undefined);
      ctxRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    startingRef.current = false;
    recordingRef.current = false;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cleanup();
    };
  }, [cleanup]);

  const stop = useCallback((): RecordedAudio | null => {
    const chunks = chunksRef.current;
    const rate = sampleRateRef.current;
    cleanup();
    if (mountedRef.current) {
      setRecording(false);
      setElapsedSeconds(0);
    }
    chunksRef.current = [];
    levelsRef.current.fill(0);
    if (!chunks.length) return null;
    return encodeWavBase64(chunks, rate);
  }, [cleanup]);

  const cancel = useCallback(() => {
    chunksRef.current = [];
    levelsRef.current.fill(0);
    cleanup();
    if (mountedRef.current) {
      setRecording(false);
      setElapsedSeconds(0);
    }
  }, [cleanup]);

  const start = useCallback(
    async (onAutoStop?: (audio: RecordedAudio) => void) => {
      if (startingRef.current || recordingRef.current) return;
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("microphone_unavailable");
      }
      startingRef.current = true;
      const startToken = ++startSeqRef.current;
      let stream: MediaStream | null = null;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (!mountedRef.current || startToken !== startSeqRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext })
            .webkitAudioContext;
        const ctx = new AudioCtx();
        streamRef.current = stream;
        ctxRef.current = ctx;
        if (ctx.state === "suspended") {
          await ctx.resume().catch(() => undefined);
        }
        if (!mountedRef.current || startToken !== startSeqRef.current) {
          if (startToken === startSeqRef.current) cleanup();
          return;
        }
        sampleRateRef.current = ctx.sampleRate || TARGET_SAMPLE_RATE;
        const source = ctx.createMediaStreamSource(stream);
        const processor = ctx.createScriptProcessor(2048, 1, 1);
        chunksRef.current = [];
        levelsRef.current.fill(0);
        processor.onaudioprocess = (event) => {
          const data = event.inputBuffer.getChannelData(0);
          chunksRef.current.push(new Float32Array(data));
          let sumSq = 0;
          for (let i = 0; i < data.length; i += 2) {
            const s = data[i];
            sumSq += s * s;
          }
          const rms = Math.sqrt(sumSq / Math.max(1, data.length / 2));
          const level = Math.min(1, Math.max(0, (rms - 0.008) * 10));
          const buf = levelsRef.current;
          const prev = buf[buf.length - 1] ?? 0;
          const smoothed = level > prev ? prev * 0.25 + level * 0.75 : prev * 0.55 + level * 0.45;
          buf.shift();
          buf.push(smoothed);
        };
        source.connect(processor);
        processor.connect(ctx.destination);
        procRef.current = processor;
        recordingRef.current = true;
        setRecording(true);
        setElapsedSeconds(0);
        const startedAt = Date.now();
        timerRef.current = window.setInterval(() => {
          const secs = Math.floor((Date.now() - startedAt) / 1000);
          if (mountedRef.current) setElapsedSeconds(secs);
          if (secs >= MAX_DURATION_SECONDS) {
            const audio = stop();
            if (audio && onAutoStop && mountedRef.current) onAutoStop(audio);
          }
        }, 250);
      } catch (err) {
        if (stream) {
          stream.getTracks().forEach((t) => t.stop());
        }
        if (startToken === startSeqRef.current) {
          cleanup();
          throw err;
        }
      } finally {
        if (startToken === startSeqRef.current) {
          startingRef.current = false;
        }
      }
    },
    [cleanup, stop],
  );

  return { recording, elapsedSeconds, levelsRef, start, stop, cancel };
}
