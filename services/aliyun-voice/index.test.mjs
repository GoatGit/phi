import { test } from "node:test";
import assert from "node:assert/strict";
import { estimateAudioDurationSeconds } from "./lib/wav.mjs";
import { QuotaLedger } from "./lib/quota.mjs";

function makeWav(durationSec, sampleRate = 16000) {
  const dataLen = durationSec * sampleRate * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byteRate
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataLen, 40);
  return buf;
}

test("estimateAudioDurationSeconds parses PCM16 WAV accurately", () => {
  assert.equal(estimateAudioDurationSeconds(makeWav(5), "audio/wav"), 5);
  assert.equal(estimateAudioDurationSeconds(makeWav(12), "audio/wav"), 12);
});

test("QuotaLedger enforces 1000-min cap, refunds on failure, and rate-limits", () => {
  const ledger = new QuotaLedger({
    deviceQuotaSeconds: 60,
    rateLimitPerMin: 2,
    ipDailySeconds: 1000,
    globalDailySeconds: 1000,
  });

  const r1 = ledger.reserve({
    deviceId: "dev-1",
    ip: "1.2.3.4",
    durationSeconds: 40,
    nowMs: 1_000,
  });
  assert.equal(r1.ok, true);

  // Exceeds 60s cap -> 402 quota_exhausted
  const r2 = ledger.reserve({
    deviceId: "dev-1",
    ip: "1.2.3.4",
    durationSeconds: 25,
    nowMs: 2_000,
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.status, 402);
  assert.equal(r2.error, "quota_exhausted");

  // Refund restores capacity
  ledger.refund({ ...r1, deviceId: "dev-1" });
  const r3 = ledger.reserve({
    deviceId: "dev-1",
    ip: "1.2.3.4",
    durationSeconds: 25,
    nowMs: 3_000,
  });
  assert.equal(r3.ok, true);

  // 3rd request within 60s -> 429 rate_limited
  const r4 = ledger.reserve({
    deviceId: "dev-1",
    ip: "1.2.3.4",
    durationSeconds: 5,
    nowMs: 4_000,
  });
  assert.equal(r4.ok, false);
  assert.equal(r4.status, 429);
  assert.equal(r4.error, "rate_limited");
});

test("QuotaLedger trips global daily budget circuit breaker", () => {
  const ledger = new QuotaLedger({
    deviceQuotaSeconds: 60_000,
    rateLimitPerMin: 100,
    ipDailySeconds: 60_000,
    globalDailySeconds: 10,
  });
  const ok = ledger.reserve({
    deviceId: "dev-a",
    ip: "1.1.1.1",
    durationSeconds: 10,
  });
  assert.equal(ok.ok, true);
  const tripped = ledger.reserve({
    deviceId: "dev-b",
    ip: "2.2.2.2",
    durationSeconds: 1,
  });
  assert.equal(tripped.ok, false);
  assert.equal(tripped.status, 503);
  assert.equal(tripped.error, "budget_paused");
});
