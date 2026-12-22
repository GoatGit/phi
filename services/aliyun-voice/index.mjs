import { createServer } from "node:http";
import { estimateAudioDurationSeconds } from "./lib/wav.mjs";
import { QuotaLedger } from "./lib/quota.mjs";
import { transcribeUpstream } from "./lib/upstream.mjs";

const MAX_AUDIO_BYTES = 10 * 1024 * 1024; // 10 MiB
const MAX_DURATION_SECONDS = 120; // 单段最长 120 秒
const PORT = Number(process.env.FC_SERVER_PORT || process.env.PORT || 9000);

const ledger = new QuotaLedger({
  deviceQuotaSeconds: Number(process.env.DEVICE_QUOTA_SECONDS) || 60_000,
  rateLimitPerMin: Number(process.env.RATE_LIMIT_PER_MIN) || 15,
  ipDailySeconds: Number(process.env.IP_DAILY_SECONDS) || 21_600,
  globalDailySeconds: Number(process.env.GLOBAL_DAILY_SECONDS) || 720_000,
  persistPath: process.env.QUOTA_STORE_PATH || null,
});

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers":
      "Content-Type, X-PHI-Device-Id, X-PHI-App-Version",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  res.end(body);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("payload_too_large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function clientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) {
    return fwd.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

export function createVoiceServer({
  ledgerImpl = ledger,
  transcribeImpl = transcribeUpstream,
} = {}) {
  return createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers":
          "Content-Type, X-PHI-Device-Id, X-PHI-App-Version",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      });
      res.end();
      return;
    }

    const url = new URL(req.url || "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        provider: process.env.UPSTREAM_PROVIDER || "dashscope",
        region: process.env.FC_REGION || process.env.VOICE_REGION || "unknown",
      });
      return;
    }

    if (req.method !== "POST" || url.pathname !== "/v1/voice/transcribe") {
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    const deviceId = String(req.headers["x-phi-device-id"] || "").trim();
    if (!deviceId) {
      sendJson(res, 400, { error: "missing_device_id" });
      return;
    }

    let raw;
    try {
      raw = await readBody(req, Math.ceil(MAX_AUDIO_BYTES * 1.4));
    } catch (err) {
      sendJson(res, err?.status || 400, {
        error: err?.message || "read_body_failed",
      });
      return;
    }

    let audioBuffer;
    let mimeType = "audio/wav";
    let language = "";
    try {
      const parsed = JSON.parse(raw.toString("utf8"));
      if (!parsed || typeof parsed.audioBase64 !== "string") {
        sendJson(res, 400, { error: "invalid_payload" });
        return;
      }
      audioBuffer = Buffer.from(parsed.audioBase64, "base64");
      mimeType = String(parsed.mimeType || "audio/wav");
      language = String(parsed.language || "");
    } catch {
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }

    if (!audioBuffer.length || audioBuffer.length > MAX_AUDIO_BYTES) {
      sendJson(res, audioBuffer.length ? 413 : 400, {
        error: audioBuffer.length ? "audio_too_large" : "empty_audio",
      });
      return;
    }

    const durationSeconds = estimateAudioDurationSeconds(audioBuffer, mimeType);
    if (durationSeconds > MAX_DURATION_SECONDS) {
      sendJson(res, 400, { error: "audio_too_long" });
      return;
    }

    const reservation = ledgerImpl.reserve({
      deviceId,
      ip: clientIp(req),
      durationSeconds,
    });
    if (!reservation.ok) {
      sendJson(res, reservation.status, { error: reservation.error });
      return;
    }

    try {
      const text = await transcribeImpl({
        audioBuffer,
        mimeType,
        filename: mimeType.includes("mp4")
          ? "audio.m4a"
          : mimeType.includes("webm")
            ? "audio.webm"
            : "audio.wav",
        language,
      });
      sendJson(res, 200, { text, durationSeconds });
    } catch (err) {
      ledgerImpl.refund({ ...reservation, deviceId });
      sendJson(res, 502, {
        error: "upstream_failed",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = createVoiceServer();
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`[phi-voice] listening on :${PORT}`);
  });
}
