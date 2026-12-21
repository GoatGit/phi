import { useTranslation } from "react-i18next";
import { Check, Sparkles } from "@/components/icons/phiIconSet";

import { Button } from "@/components/ui/button";
import type { ArenaComparison } from "@/lib/api/superAgent";
import { cn } from "@/lib/utils";

/**
 * 同卡多模型竞技场并排对比面板：
 * 展示每个候选模型的改动行数、文件数、预估成本、耗时与摘要，并支持一键采纳胜出方案。
 */
export function ArenaComparePanel({
  comparison,
  busy,
  onPickWinner,
}: {
  comparison: ArenaComparison;
  busy: boolean;
  onPickWinner: (candidateId: string) => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const winnerId = comparison.session.winnerId;

  return (
    <section
      aria-label={t("tasks.review.arenaTitle")}
      className="space-y-2 rounded-[8px] border border-border bg-subtle p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="m-0 flex items-center gap-1.5 text-body font-medium text-fg-1">
          <Sparkles className="h-3.5 w-3.5 text-fg-2" strokeWidth={1.5} />
          {t("tasks.review.arenaTitle")}
        </h3>
        <span className="text-caption text-fg-3">
          {t("tasks.review.arenaCandidatesCount", {
            count: comparison.candidates.length,
          })}
        </span>
      </div>

      <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
        {comparison.candidates.map(({ candidate, diff }) => {
          const isWinner = winnerId === candidate.candidateId;
          const isDiscarded = candidate.status === "discarded";
          return (
            <div
              key={candidate.candidateId}
              className={cn(
                "flex flex-col justify-between gap-2 rounded-[8px] border p-2.5",
                isWinner
                  ? "border-border-strong bg-surface"
                  : "border-border bg-canvas",
                isDiscarded && "opacity-60",
              )}
            >
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-body font-medium text-fg-1">
                    {candidate.model || candidate.agentId}
                  </span>
                  <span className="shrink-0 font-mono text-caption text-fg-3">
                    {candidate.candidateId}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-caption text-fg-3">
                  <span className="text-success-text">+{diff.added}</span>
                  <span className="text-danger-text">−{diff.deleted}</span>
                  <span>
                    {t("tasks.diff.files", { count: diff.files.length })}
                  </span>
                  {candidate.estimatedCostUsd !== null ? (
                    <span>${candidate.estimatedCostUsd.toFixed(2)}</span>
                  ) : null}
                  {candidate.durationMs !== null ? (
                    <span>{Math.round(candidate.durationMs / 1000)}s</span>
                  ) : null}
                </div>
                {candidate.summary ? (
                  <p className="m-0 text-caption text-fg-2">
                    {candidate.summary}
                  </p>
                ) : null}
              </div>

              <div className="flex items-center justify-end pt-1">
                {isWinner ? (
                  <span className="inline-flex items-center gap-1 text-caption font-medium text-success-text">
                    <Check className="h-3.5 w-3.5" strokeWidth={1.5} />
                    {t("tasks.review.arenaWinner")}
                  </span>
                ) : (
                  <Button
                    size="compact"
                    variant="outline"
                    disabled={busy || isDiscarded || winnerId !== null}
                    onClick={() => void onPickWinner(candidate.candidateId)}
                  >
                    {t("tasks.review.arenaPick")}
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
