import { useCallback, useEffect, useRef, useState } from "react";

export interface RecordedAudio {
  audioBase64: string;
  mimeType: string;
  durationSeconds: number;
}

const TARGET_SAMPLE_RATE = 16_000;
const MAX_DURATION_SECONDS = 120;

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

function encodeWavBase64(
  chunks: Float32Array[],
  sampleRate: number,
): RecordedAudio {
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
    for (let i = 0; i < str.length; i++) {
      view.setUint8(pos + i, str.charCodeAt(i));
    }
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, TARGET_SAMPLE_RATE, true);
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);

  let p = 44;
  for (let i = 0; i < pcm.length; i++, p += 2) {
    view.setInt16(p, pcm[i], true);
  }

  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return {
    audioBase64: btoa(binary),
    mimeType: "audio/wav",
    durationSeconds: Math.max(1, Math.ceil(pcm.length / TARGET_SAMPLE_RATE)),
  };
}

export function detectVoiceRegionHint(): "cn" | "overseas" {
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
    // 忽略环境不支持 Intl 的情况
  }
  if (typeof navigator !== "undefined") {
    const lang = (navigator.language || "").toLowerCase();
    if (lang.startsWith("zh-cn") || lang === "zh") return "cn";
  }
  return "overseas";
}

export function useVoiceRecorder() {
  const [recording, setRecording] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const streamRef = useRef<MediaStream | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const procRef = useRef<ScriptProcessorNode | null>(null);
  const chunksRef = useRef<Float32Array[]>([]);
  const timerRef = useRef<number | null>(null);
  const sampleRateRef = useRef(TARGET_SAMPLE_RATE);
  const startingRef = useRef(false);
  const mountedRef = useRef(true);

  const cleanup = useCallback(() => {
    startingRef.current = false;
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (sourceRef.current) {
      sourceRef.current.disconnect();
      sourceRef.current = null;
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
    setRecording(false);
    setElapsedSeconds(0);
    chunksRef.current = [];
    if (!chunks.length) return null;
    return encodeWavBase64(chunks, rate);
  }, [cleanup]);

  const cancel = useCallback(() => {
    chunksRef.current = [];
    cleanup();
    setRecording(false);
    setElapsedSeconds(0);
  }, [cleanup]);

  const start = useCallback(
    async (onAutoStop?: (audio: RecordedAudio) => void) => {
      if (startingRef.current || streamRef.current) return;
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("microphone_unavailable");
      }
      startingRef.current = true;
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (err) {
        startingRef.current = false;
        throw err;
      }
      if (!mountedRef.current || !startingRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        startingRef.current = false;
        return;
      }
      let ctx: AudioContext | null = null;
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext })
            .webkitAudioContext;
        ctx = new AudioCtx();
        sampleRateRef.current = ctx.sampleRate || TARGET_SAMPLE_RATE;
        const source = ctx.createMediaStreamSource(stream);
        const processor = ctx.createScriptProcessor(4096, 1, 1);
        chunksRef.current = [];
        processor.onaudioprocess = (event) => {
          const channel = event.inputBuffer.getChannelData(0);
          chunksRef.current.push(new Float32Array(channel));
        };
        source.connect(processor);
        processor.connect(ctx.destination);

        streamRef.current = stream;
        ctxRef.current = ctx;
        sourceRef.current = source;
        procRef.current = processor;
        startingRef.current = false;
        setRecording(true);
        setElapsedSeconds(0);
      } catch (err) {
        if (ctx) void ctx.close().catch(() => undefined);
        stream.getTracks().forEach((t) => t.stop());
        startingRef.current = false;
        throw err;
      }

      const startedAt = Date.now();
      timerRef.current = window.setInterval(() => {
        const secs = Math.floor((Date.now() - startedAt) / 1000);
        setElapsedSeconds(secs);
        if (secs >= MAX_DURATION_SECONDS) {
          const audio = stop();
          if (audio && onAutoStop) onAutoStop(audio);
        }
      }, 250);
    },
    [stop],
  );

  return { recording, elapsedSeconds, start, stop, cancel };
}
