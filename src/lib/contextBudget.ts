/**
 * 上下文水位估算与卡住报告辅助工具（I-044, I-046）。
 */

export type ContextPressureLevel = "ok" | "warn" | "critical";

export interface ContextWatermark {
  estimatedTokens: number;
  level: ContextPressureLevel;
}

/**
 * 粗略估算对话文本的上下文 token 数（CJK 字符约 1 token，ASCII 约 4 字符 1 token），
 * 并在 300k / 350k 水位给出提示分级（I-044）。
 */
export function estimateContextWatermark(
  contents: string[],
  warnThreshold = 300_000,
  criticalThreshold = 350_000,
): ContextWatermark {
  let cjk = 0;
  let other = 0;
  for (const text of contents) {
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) > 0x2e80) cjk += 1;
      else other += 1;
    }
  }
  const estimatedTokens = Math.ceil(cjk + other / 4);
  const level: ContextPressureLevel =
    estimatedTokens >= criticalThreshold
      ? "critical"
      : estimatedTokens >= warnThreshold
        ? "warn"
        : "ok";
  return { estimatedTokens, level };
}

/**
 * 按「等待人工确认优先置顶，其次按无进展时间最久优先」排序任务卡（I-046）。
 */
export function sortNeedsYouFirst<
  T extends { state?: string | null; updatedAt?: number | null },
>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const aNeeds = a.state === "needs-you" ? 0 : 1;
    const bNeeds = b.state === "needs-you" ? 0 : 1;
    if (aNeeds !== bNeeds) return aNeeds - bNeeds;
    return (a.updatedAt ?? 0) - (b.updatedAt ?? 0);
  });
}

/**
 * 生成运行中任务的无进展时长徽标（超过 minMinutes 分钟才显示，I-046）。
 */
export function stalledMinutesLabel(
  updatedAtMs: number | null | undefined,
  nowMs: number,
  minMinutes = 10,
): string | null {
  if (!updatedAtMs || !Number.isFinite(updatedAtMs) || nowMs <= updatedAtMs) {
    return null;
  }
  const mins = Math.floor((nowMs - updatedAtMs) / 60_000);
  if (mins < minMinutes) return null;
  if (mins < 60) return `${mins} 分钟无进展`;
  const hours = Math.floor(mins / 60);
  return `${hours} 小时无进展`;
}
