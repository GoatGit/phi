import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ChevronDown,
  CircleSlash,
  Pause,
  Play,
  RotateCcw,
  SquareTerminal,
  UserCheck,
} from "@/components/icons/phiIconSet";
import { Button } from "@/components/ui/button";
import { getAppDisplayName } from "@/components/shell/AppGlyph";
import type {
  RouterAgent,
  RouterHumanDecision,
  RouterTaskRun,
} from "@/lib/api/superAgent";
import { cn } from "@/lib/utils";
import { resolveAssignee } from "./agentSettings";
import { runStateKey } from "./RunStateBadge";

interface AutoRouterSectionProps {
  run?: RouterTaskRun;
  busy: boolean;
  onStart: () => void;
  onPause: () => void;
  onResume: () => void;
  onResolve: (decision: RouterHumanDecision) => void;
  onOpenWorker?: () => void;
  assignees?: string[];
  agents?: RouterAgent[];
  allowedAgents?: string[];
  taskStatus?: string;
  onAssign?: (agentId: string | null, start: boolean) => void;
  onEnableAndStart?: (agentId: string) => void;
  onForceEnd?: () => void;
}

const STATE_DOT: Record<string, string> = {
  queued: "bg-action",
  dispatched: "bg-action motion-safe:animate-pulse",
  working: "bg-action motion-safe:animate-pulse",
  needsYou: "bg-warning-text",
  failed: "bg-danger-text",
  paused: "bg-fg-3",
  done: "bg-fg-3",
  idle: "bg-fg-3",
};

/**
 * 详情抽屉右侧的状态与操作区。
 *
 * 只呈现核心状态、只读负责人与下一步主动作；「转交 Bot」默认折叠，避免每张卡常驻下拉表单。
 */
export function AutoRouterSection({
  run,
  busy,
  onStart,
  onPause,
  onResume,
  onResolve,
  onOpenWorker,
  assignees = [],
  agents = [],
  allowedAgents = [],
  taskStatus = "",
  onAssign,
  onEnableAndStart,
  onForceEnd,
}: AutoRouterSectionProps) {
  const { t } = useTranslation();
  const [decision, setDecision] = useState<RouterHumanDecision>("continue");
  const [reassignOpen, setReassignOpen] = useState(false);

  const state = run?.state ?? "idle";
  const finished =
    state === "done" || taskStatus.trim().toLowerCase() === "done";
  const key = finished && state === "idle" ? "done" : runStateKey(state);
  const running = state === "dispatched" || state === "working";

  const assignment = resolveAssignee({ assignees }, agents, allowedAgents);
  const disabledAgent = assignment.unknown
    ? agents.find((agent) => agent.id === assignment.unknown)
    : undefined;
  const activeAgent = assignment.agentId
    ? agents.find((agent) => agent.id === assignment.agentId)
    : undefined;
  // 若旧 ID 已不在列表中但运行记录里仍保留了可读名字（如文档调研员），优先显示可读名字
  const displayOwner = activeAgent
    ? activeAgent.name
    : disabledAgent
      ? `${disabledAgent.name}（已停用）`
      : assignment.unknown
        ? run?.agentName && (!run.agentId || run.agentId === assignment.unknown)
          ? run.agentName
          : t("tasks.router.unknownAssignee", { id: assignment.unknown })
        : run?.agentName ||
          (run?.workerApp ? getAppDisplayName(run.workerApp) : null);
  const isOrphaned =
    Boolean(assignment.unknown) &&
    !disabledAgent &&
    !(run?.agentName && (!run.agentId || run.agentId === assignment.unknown));

  const [choice, setChoice] = useState(
    assignment.agentId ?? assignment.unknown ?? "",
  );
  useEffect(() => {
    setChoice(assignment.agentId ?? assignment.unknown ?? "");
  }, [assignment.agentId, assignment.unknown]);
  const chosen = choice === "" ? null : choice;
  const choices = agents.filter((agent) => allowedAgents.includes(agent.id));

  return (
    <section aria-label={t("tasks.router.section")} className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-body font-medium text-fg-1">
          <span
            aria-hidden="true"
            className={cn("size-2 rounded-full", STATE_DOT[key] ?? "bg-fg-3")}
          />
          {t(`tasks.router.state.${key}`)}
        </span>
        {run && run.attempts > 0 ? (
          <span className="text-[11px] tabular-nums text-fg-3">
            {t("tasks.router.attempts", { count: run.attempts })}
          </span>
        ) : null}
      </div>

      {/* 只读核心元信息：负责 Bot / 引擎 / 模型 / 耗时 */}
      {displayOwner ||
      run?.workerApp ||
      run?.agentModel ||
      (run?.startedAt !== null && run?.endedAt !== null) ? (
        <div className="space-y-1 rounded-control border border-border bg-subtle/40 px-2.5 py-2 text-caption">
          {displayOwner ? (
            <div className="flex items-center justify-between gap-2">
              <span className="text-fg-3">负责</span>
              <span
                className={cn(
                  "truncate font-medium",
                  isOrphaned || disabledAgent
                    ? "text-warning-text"
                    : "text-fg-1",
                )}
              >
                {displayOwner}
                {run?.workerApp &&
                !displayOwner.includes(getAppDisplayName(run.workerApp)) ? (
                  <span className="ml-1 font-normal text-fg-3">
                    ({getAppDisplayName(run.workerApp)})
                  </span>
                ) : null}
              </span>
            </div>
          ) : null}
          {run?.agentModel ? (
            <div className="flex items-center justify-between gap-2">
              <span className="text-fg-3">模型</span>
              <span className="truncate font-mono text-[11px] text-fg-2">
                {run.agentModel}
              </span>
            </div>
          ) : null}
          {run && run.startedAt !== null && run.endedAt !== null ? (
            <div className="flex items-center justify-between gap-2">
              <span className="text-fg-3">耗时</span>
              <span className="tabular-nums text-fg-2">
                {Math.max(0, Math.round((run.endedAt - run.startedAt) / 1000))}s
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      {run?.detail ? (
        <p className="m-0 whitespace-pre-wrap rounded-control bg-subtle px-2.5 py-1.5 text-caption leading-relaxed text-fg-2">
          {run.detail}
        </p>
      ) : null}

      {onOpenWorker ? (
        <Button
          variant="neutral"
          size="compact"
          disabled={busy}
          onClick={onOpenWorker}
        >
          <SquareTerminal data-icon className="h-3.5 w-3.5" strokeWidth={1.5} />
          {t("tasks.openSession")}
        </Button>
      ) : null}

      {state === "needs-you" ? (
        <form
          className="space-y-2 rounded-control border border-warning bg-warning-soft/50 p-2.5"
          onSubmit={(event) => {
            event.preventDefault();
            onResolve(decision);
          }}
        >
          <label className="block text-caption text-fg-1">
            {t("tasks.router.confirmDecision")}
            <select
              className="mt-1.5 block w-full rounded-control border border-border bg-surface p-1.5 text-caption"
              value={decision}
              disabled={busy}
              onChange={(event) =>
                setDecision(event.target.value as RouterHumanDecision)
              }
            >
              <option value="continue">
                {t("tasks.router.confirmContinue")}
              </option>
              <option value="complete">
                {t("tasks.router.confirmComplete")}
              </option>
              <option value="pause">{t("tasks.router.pause")}</option>
            </select>
          </label>
          <Button type="submit" variant="solid" size="compact" disabled={busy}>
            {t("tasks.router.confirmSubmit")}
          </Button>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {running || state === "queued" ? (
            <>
              <Button
                variant="neutral"
                size="compact"
                disabled={busy}
                onClick={onPause}
              >
                <Pause data-icon className="h-3.5 w-3.5" strokeWidth={1.5} />
                {t("tasks.router.pause")}
              </Button>
              {onForceEnd ? (
                <Button
                  variant="ghost"
                  size="compact"
                  disabled={busy}
                  onClick={onForceEnd}
                >
                  <CircleSlash
                    data-icon
                    className="h-3.5 w-3.5"
                    strokeWidth={1.5}
                  />
                  {t("tasks.review.forceEnd")}
                </Button>
              ) : null}
            </>
          ) : state === "paused" ? (
            <Button
              variant="neutral"
              size="compact"
              disabled={busy}
              onClick={onResume}
            >
              <RotateCcw data-icon className="h-3.5 w-3.5" strokeWidth={1.5} />
              {t("tasks.router.resume")}
            </Button>
          ) : finished ? null : disabledAgent && onEnableAndStart ? (
            <Button
              variant="solid"
              size="compact"
              disabled={busy}
              onClick={() => onEnableAndStart(disabledAgent.id)}
            >
              <Play data-icon className="h-3.5 w-3.5" strokeWidth={1.5} />
              启用 {disabledAgent.name} 并开始
            </Button>
          ) : (
            <Button
              variant="solid"
              size="compact"
              disabled={busy}
              onClick={onStart}
            >
              <Play data-icon className="h-3.5 w-3.5" strokeWidth={1.5} />
              {t("tasks.router.start")}
            </Button>
          )}
          {onForceEnd &&
          !running &&
          state !== "queued" &&
          state !== "idle" &&
          !finished ? (
            <Button
              variant="ghost"
              size="compact"
              disabled={busy}
              onClick={onForceEnd}
            >
              <CircleSlash
                data-icon
                className="h-3.5 w-3.5"
                strokeWidth={1.5}
              />
              {t("tasks.review.forceEnd")}
            </Button>
          ) : null}
        </div>
      )}

      {/* 转交 Bot：会话创建的任务默认只读；仅在异常或主动点击时展开 */}
      {onAssign && !finished ? (
        <div className="pt-0.5">
          <button
            type="button"
            className={cn(
              "inline-flex items-center gap-1 text-[11.5px] transition-colors",
              isOrphaned || disabledAgent
                ? "font-medium text-warning-text hover:opacity-85"
                : "text-fg-3 hover:text-fg-1",
            )}
            onClick={() => setReassignOpen((v) => !v)}
          >
            <ChevronDown
              className={cn(
                "h-3 w-3 transition-transform",
                reassignOpen || isOrphaned || Boolean(disabledAgent)
                  ? "rotate-0"
                  : "-rotate-90",
              )}
            />
            <span>
              {disabledAgent
                ? "当前 Bot 已停用，可转交其他 Bot"
                : isOrphaned
                  ? "原 Bot 不可用，点击转交"
                  : "转交 Bot"}
            </span>
          </button>
          {reassignOpen || isOrphaned || Boolean(disabledAgent) ? (
            <div className="mt-2 space-y-1.5 rounded-control border border-border p-2">
              <select
                className="block w-full rounded-control border border-border bg-surface p-1.5 text-caption"
                value={choice}
                disabled={busy}
                aria-label={t("tasks.router.assignTitle")}
                onChange={(event) => setChoice(event.target.value)}
              >
                <option value="">{t("tasks.router.assignNone")}</option>
                {assignment.unknown ? (
                  <option value={assignment.unknown} disabled>
                    {displayOwner}
                  </option>
                ) : null}
                {choices.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}
                  </option>
                ))}
              </select>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="neutral"
                  size="compact"
                  disabled={
                    busy ||
                    (assignees[0] ?? "") === (chosen ?? "") ||
                    (chosen !== null && !allowedAgents.includes(chosen))
                  }
                  onClick={() => {
                    onAssign(chosen, false);
                  }}
                >
                  <UserCheck
                    data-icon
                    className="h-3.5 w-3.5"
                    strokeWidth={1.5}
                  />
                  {t("tasks.router.assign")}
                </Button>
                {!running &&
                !finished &&
                chosen &&
                allowedAgents.includes(chosen) ? (
                  <Button
                    variant="solid"
                    size="compact"
                    disabled={busy}
                    onClick={() => {
                      onAssign(chosen, true);
                      setReassignOpen(false);
                    }}
                  >
                    <Play data-icon className="h-3.5 w-3.5" strokeWidth={1.5} />
                    {t("tasks.router.assignAndStart")}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
