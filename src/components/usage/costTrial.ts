import type { ModelStats } from "@/types/usage";
import { parseFiniteNumber } from "./format";

const minimumRequests = 30;
const maximumTokenGap = 0.2;
const minimumDifference = 0.15;

/** Compare observed spend per successful request. No traffic is rerouted. */
export function costTrial(rows: ModelStats[]) {
  const samples = rows.flatMap((row) => {
    const cost = parseFiniteNumber(row.totalCost);
    if (
      !row.model?.trim() ||
      cost === null ||
      cost <= 0 ||
      !Number.isSafeInteger(row.requestCount) ||
      row.requestCount < minimumRequests ||
      !Number.isSafeInteger(row.totalTokens) ||
      row.totalTokens <= 0 ||
      !Number.isFinite(row.successRate) ||
      row.successRate <= 0 ||
      row.successRate > 100
    )
      return [];
    const unit = cost / ((row.requestCount * row.successRate) / 100);
    if (!Number.isFinite(unit) || unit <= 0) return [];
    return [
      {
        model: row.model,
        count: row.requestCount,
        rate: row.successRate,
        tokens: row.totalTokens / row.requestCount,
        unit,
      },
    ];
  });
  const primary = samples.sort((a, b) => b.count - a.count)[0];
  if (!primary) return null;
  const candidate = samples
    .filter(
      (s) =>
        s.model !== primary.model &&
        s.rate >= primary.rate &&
        Math.abs(s.tokens - primary.tokens) <=
          primary.tokens * maximumTokenGap &&
        s.unit <= primary.unit * (1 - minimumDifference),
    )
    .sort((a, b) => a.unit - b.unit)[0];
  if (!candidate) return null;
  return {
    primary: primary.model,
    candidate: candidate.model,
    percent: Math.round(((primary.unit - candidate.unit) * 100) / primary.unit),
  };
}
