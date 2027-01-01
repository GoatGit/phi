import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Sparkles,
} from "@/components/icons/phiIconSet";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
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
  const [expandedDiffId, setExpandedDiffId] = useState<string | null>(null);
  const [confirmWinnerId, setConfirmWinnerId] = useState<string | null>(null);
  const confirmCandidate = confirmWinnerId
    ? comparison.candidates.find(
        (c) => c.candidate.candidateId === confirmWinnerId,
      )
    : undefined;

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
                {(diff.files.length > 0 || diff.patch) && (
                  <div className="pt-1">
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedDiffId((prev) =>
                          prev === candidate.candidateId
                            ? null
                            : candidate.candidateId,
                        )
                      }
                      className="inline-flex items-center gap-1 text-caption text-fg-2 hover:text-fg-1"
                    >
                      {expandedDiffId === candidate.candidateId ? (
                        <ChevronDown className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" />
                      )}
                      {expandedDiffId === candidate.candidateId
                        ? t("tasks.diff.hide", { defaultValue: "收起 Diff" })
                        : t("tasks.diff.show", { defaultValue: "查看 Diff" })}
                    </button>
                    {expandedDiffId === candidate.candidateId && (
                      <div className="mt-1.5 space-y-1.5 rounded border border-border bg-subtle p-2">
                        {diff.files.length > 0 && (
                          <ul className="m-0 list-none space-y-0.5 p-0 font-mono text-[11px]">
                            {diff.files.map((file) => (
                              <li
                                key={file.path}
                                className="flex items-center justify-between gap-2"
                              >
                                <span className="truncate text-fg-1">
                                  {file.path}
                                </span>
                                <span className="shrink-0 tabular-nums">
                                  <span className="text-success-text">
                                    +{file.added}
                                  </span>{" "}
                                  <span className="text-danger-text">
                                    −{file.deleted}
                                  </span>
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                        {diff.patch && (
                          <pre className="m-0 max-h-56 overflow-auto rounded bg-surface p-2 font-mono text-[11px] leading-relaxed text-fg-2 whitespace-pre">
                            {diff.patch}
                          </pre>
                        )}
                      </div>
                    )}
                  </div>
                )}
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
                    onClick={() => setConfirmWinnerId(candidate.candidateId)}
                  >
                    {t("tasks.review.arenaPick")}
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <ConfirmDialog
        isOpen={confirmWinnerId !== null}
        variant="info"
        title={t("tasks.review.arenaConfirmTitle", {
          defaultValue: "确认采纳该方案？",
        })}
        message={
          confirmCandidate
            ? `将采纳「${confirmCandidate.candidate.model || confirmCandidate.candidate.agentId}」（+${confirmCandidate.diff.added} / −${confirmCandidate.diff.deleted}），其余候选工作树将被清理。`
            : ""
        }
        confirmText={t("tasks.review.arenaPick")}
        pending={busy}
        onConfirm={() => {
          const id = confirmWinnerId;
          setConfirmWinnerId(null);
          if (id) void onPickWinner(id);
        }}
        onCancel={() => setConfirmWinnerId(null)}
      />
    </section>
  );
}
