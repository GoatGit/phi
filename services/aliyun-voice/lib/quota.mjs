import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const DEFAULT_DEVICE_QUOTA_SECONDS = 60_000; // 1000 分钟
export const DEFAULT_RATE_LIMIT_PER_MIN = 15;
export const DEFAULT_IP_DAILY_SECONDS = 3_600 * 6; // 单 IP 每日上限 6 小时
export const DEFAULT_GLOBAL_DAILY_SECONDS = 3_600 * 200; // 全局日熔断 200 小时

function utcDayKey(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * 额度与限流存储（内存实现；可选 JSON 文件持久化用于单实例 NAS/本地开发）。
 * 生产多实例部署可替换为 Tablestore 条件更新实现，保持同一接口。
 */
export class QuotaLedger {
  constructor(options = {}) {
    this.deviceQuotaSeconds =
      Number(options.deviceQuotaSeconds) || DEFAULT_DEVICE_QUOTA_SECONDS;
    this.rateLimitPerMin =
      Number(options.rateLimitPerMin) || DEFAULT_RATE_LIMIT_PER_MIN;
    this.ipDailySeconds =
      Number(options.ipDailySeconds) || DEFAULT_IP_DAILY_SECONDS;
    this.globalDailySeconds =
      Number(options.globalDailySeconds) || DEFAULT_GLOBAL_DAILY_SECONDS;
    this.persistPath = options.persistPath || null;

    this.devices = new Map(); // deviceId -> usedSeconds
    this.dailyIp = new Map(); // `${day}:${ip}` -> usedSeconds
    this.dailyGlobal = new Map(); // day -> usedSeconds
    this.minuteHits = new Map(); // deviceId -> number[] timestamps

    if (this.persistPath) {
      this.#load();
    }
  }

  #load() {
    try {
      const raw = JSON.parse(readFileSync(this.persistPath, "utf8"));
      if (raw && typeof raw === "object") {
        for (const [k, v] of Object.entries(raw.devices || {})) {
          this.devices.set(k, Number(v) || 0);
        }
        for (const [k, v] of Object.entries(raw.dailyIp || {})) {
          this.dailyIp.set(k, Number(v) || 0);
        }
        for (const [k, v] of Object.entries(raw.dailyGlobal || {})) {
          this.dailyGlobal.set(k, Number(v) || 0);
        }
      }
    } catch {
      // 文件不存在或损坏时从空台账启动
    }
  }

  #save() {
    if (!this.persistPath) return;
    mkdirSync(dirname(this.persistPath), { recursive: true });
    writeFileSync(
      this.persistPath,
      JSON.stringify({
        devices: Object.fromEntries(this.devices),
        dailyIp: Object.fromEntries(this.dailyIp),
        dailyGlobal: Object.fromEntries(this.dailyGlobal),
      }),
    );
  }

  /**
   * 原子校验并预扣额度。上游调用失败时需调用 refund()。
   */
  reserve({ deviceId, ip, durationSeconds, nowMs = Date.now() }) {
    const cleanDevice = String(deviceId || "").trim();
    if (!cleanDevice) {
      return { ok: false, status: 400, error: "missing_device_id" };
    }
    const seconds = Math.max(1, Math.ceil(Number(durationSeconds) || 0));

    // 1. 单设备每分钟突发限流
    const windowStart = nowMs - 60_000;
    const hits = (this.minuteHits.get(cleanDevice) || []).filter(
      (t) => t > windowStart,
    );
    if (hits.length >= this.rateLimitPerMin) {
      this.minuteHits.set(cleanDevice, hits);
      return { ok: false, status: 429, error: "rate_limited" };
    }

    // 2. 全局日预算熔断（防止账单失控）
    const day = utcDayKey(nowMs);
    const globalUsed = this.dailyGlobal.get(day) || 0;
    if (globalUsed + seconds > this.globalDailySeconds) {
      return { ok: false, status: 503, error: "budget_paused" };
    }

    // 3. 单 IP 每日上限（防脚本批量伪造 deviceId）
    const ipKey = `${day}:${ip || "unknown"}`;
    const ipUsed = this.dailyIp.get(ipKey) || 0;
    if (ipUsed + seconds > this.ipDailySeconds) {
      return { ok: false, status: 429, error: "ip_daily_limit" };
    }

    // 4. 每设备总免费额度（默认 1000 分钟 = 60000 秒）
    const deviceUsed = this.devices.get(cleanDevice) || 0;
    if (deviceUsed + seconds > this.deviceQuotaSeconds) {
      return { ok: false, status: 402, error: "quota_exhausted" };
    }

    hits.push(nowMs);
    this.minuteHits.set(cleanDevice, hits);
    this.devices.set(cleanDevice, deviceUsed + seconds);
    this.dailyIp.set(ipKey, ipUsed + seconds);
    this.dailyGlobal.set(day, globalUsed + seconds);
    this.#save();

    return { ok: true, day, ipKey, seconds };
  }

  refund(reservation) {
    if (!reservation || !reservation.ok) return;
    const { deviceId, day, ipKey, seconds } = reservation;
    if (deviceId) {
      const next = Math.max(0, (this.devices.get(deviceId) || 0) - seconds);
      this.devices.set(deviceId, next);
    }
    if (ipKey) {
      const next = Math.max(0, (this.dailyIp.get(ipKey) || 0) - seconds);
      this.dailyIp.set(ipKey, next);
    }
    if (day) {
      const next = Math.max(0, (this.dailyGlobal.get(day) || 0) - seconds);
      this.dailyGlobal.set(day, next);
    }
    this.#save();
  }
}
