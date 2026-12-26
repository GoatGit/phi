/**
 * 按事件类型自定义提示音偏好与轻量 Web Audio 提示音（I-054）。
 * 默认全部静音，由用户显式开启，避免打扰。
 */

export type NotifyEventKind = "needsYou" | "done" | "error";

export type NotifyChimeProfile = "off" | "soft" | "ping" | "alert";

export type NotifyChimePrefs = Record<NotifyEventKind, NotifyChimeProfile>;

export const DEFAULT_NOTIFY_CHIME_PREFS: NotifyChimePrefs = {
  needsYou: "off",
  done: "off",
  error: "off",
};

const STORAGE_KEY = "phi:notify-chime-prefs:v1";

const PROFILE_FREQS: Record<Exclude<NotifyChimeProfile, "off">, number[]> = {
  soft: [523.25],
  ping: [659.25, 880],
  alert: [440, 349.23],
};

export function loadNotifyChimePrefs(): NotifyChimePrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_NOTIFY_CHIME_PREFS };
    const parsed = JSON.parse(raw) as Partial<NotifyChimePrefs>;
    const valid = (v: unknown): NotifyChimeProfile =>
      v === "off" || v === "soft" || v === "ping" || v === "alert" ? v : "off";
    return {
      needsYou: valid(parsed.needsYou),
      done: valid(parsed.done),
      error: valid(parsed.error),
    };
  } catch {
    return { ...DEFAULT_NOTIFY_CHIME_PREFS };
  }
}

export function saveNotifyChimePrefs(prefs: NotifyChimePrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // 忽略配额异常
  }
}

const COALESCE_WINDOW_MS: Record<NotifyEventKind, number> = {
  done: 10_000,
  needsYou: 3_000,
  error: 3_000,
};

const lastPlayedAt: Partial<Record<NotifyEventKind, number>> = {};

/** 测试辅助：清空提示音节流窗口状态。 */
export function resetNotifyChimeCooldown(): void {
  delete lastPlayedAt.done;
  delete lastPlayedAt.needsYou;
  delete lastPlayedAt.error;
}

export function playNotifyChime(kind: NotifyEventKind): boolean {
  const profile = loadNotifyChimePrefs()[kind];
  if (profile === "off") return false;
  const nowMs = Date.now();
  const prev = lastPlayedAt[kind] ?? 0;
  if (nowMs >= prev && nowMs - prev < COALESCE_WINDOW_MS[kind]) {
    return false;
  }
  const AudioCtx =
    typeof window !== "undefined"
      ? window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext
      : undefined;
  if (!AudioCtx) return false;
  try {
    const ctx = new AudioCtx();
    lastPlayedAt[kind] = nowMs;
    const freqs = PROFILE_FREQS[profile];
    const now = ctx.currentTime;
    freqs.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + idx * 0.12);
      gain.gain.setValueAtTime(0.06, now + idx * 0.12);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.12 + 0.16);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.12);
      osc.stop(now + idx * 0.12 + 0.18);
    });
    return true;
  } catch {
    return false;
  }
}
