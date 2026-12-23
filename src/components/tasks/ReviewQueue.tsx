import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Check,
  CircleSlash,
  GitMerge,
  RefreshCw,
  SquareArrowOutUpRight,
} from "@/components/icons/phiIconSet";
import {
  PhiPullRequest as GitPullRequest,
  PhiReview as FilePenLine,
} from "@/components/icons/PhiIcons";
import { toast } from "sonner";

import { ArenaComparePanel } from "@/components/tasks/ArenaComparePanel";
import { RunDiffSection } from "@/components/tasks/RunDiffSection";
import { Button } from "@/components/ui/button";
import {
  superAgentApi,
  type ArenaComparison,
  type DeliverMode,
  type ReviewItem,
  type ReviewNote,
} from "@/lib/api/superAgent";
import { cn } from "@/lib/utils";
import {
  createInputHistory,
  pushInputHistory,
  stepInputHistoryDown,
  stepInputHistoryUp,
} from "@/lib/inputHistory";

/**
 * 审阅队列（R-RV-5）。
 *
 * 一屏做完三件事：看改了什么、看验收与验证记录、把意见发回去。所以这里不再挂
 * 卡片的其他信息——要看上下文就开卡片，那是另一个动作。
 *
 * 三个决定都在这里给：收下（卡片置 Done、运行态离开队列）、退回（重排一次）、
 * 挂起（先不决定，状态转暂停）。点「开卡片」才走抽屉里的确认流程——那里会校验
 * 版本与指纹，用于「改动还没看完但要边看边确认」的场合。
 */
export function ReviewQueue({
  activeRoot,
  busy,
  onOpenTask,
  refreshKey,
}: {
  activeRoot: string | null;
  busy: boolean;
  onOpenTask: (taskId: string) => void;
  /** 外层刷新后跟着重取：切仓库、跑完一轮都该看见新东西。 */
  refreshKey: number;
}) {
  const { t } = useTranslation();
  const [items, setItems] = useState<ReviewItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [notes, setNotes] = useState<ReviewNote[]>([]);
  const [working, setWorking] = useState(false);
  const [draftOpen, setDraftOpen] = useState(false);
  const [draftLoading, setDraftLoading] = useState(false);
  const [draftCommit, setDraftCommit] = useState("");
  const commitHistoryRef = useRef(createInputHistory());
  const [draftPrTitle, setDraftPrTitle] = useState("");
  const [draftPrBody, setDraftPrBody] = useState("");
  const [arena, setArena] = useState<ArenaComparison | null>(null);

  const load = useCallback(async () => {
    try {
      const queue = await superAgentApi.reviewQueue();
      setItems(queue);
      setError(null);
    } catch (reason: unknown) {
      setError(String(reason));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const visible = useMemo(
    () =>
      (items ?? []).filter((item) => !activeRoot || item.root === activeRoot),
    [items, activeRoot],
  );

  const current = useMemo(
    () =>
      visible.find((item) => `${item.root}\u0000${item.taskId}` === selected) ??
      visible[0] ??
      null,
    [visible, selected],
  );

  const currentRoot = current?.root ?? null;
  const currentTaskId = current?.taskId ?? null;
  const currentKey =
    currentRoot !== null && currentTaskId !== null
      ? `${currentRoot}\u0000${currentTaskId}`
      : null;
  const currentKeyRef = useRef<string | null>(currentKey);
  currentKeyRef.current = currentKey;
  const draftSeqRef = useRef(0);

  // 选中项的批注与竞技场：仅在切换卡片 (root, taskId) 时重置草稿与重拉，后台刷新不破坏未保存草稿。
  useEffect(() => {
    setDraftOpen(false);
    setDraftLoading(false);
    setDraftCommit("");
    setDraftPrTitle("");
    setDraftPrBody("");
    setArena(null);
    if (!currentRoot || !currentTaskId) {
      setNotes([]);
      return;
    }
    let alive = true;
    superAgentApi
      .reviewNotes(currentRoot, currentTaskId)
      .then((value) => {
        if (alive) setNotes(value);
      })
      .catch(() => {
        if (alive) setNotes([]);
      });
    superAgentApi
      .arenaCompare?.(currentRoot, currentTaskId)
      .then((value) => {
        if (alive) setArena(value);
      })
      .catch((error: unknown) => {
        console.warn("[ReviewQueue] arenaCompare failed:", error);
        if (alive) setArena(null);
      });
    return () => {
      alive = false;
    };
  }, [currentRoot, currentTaskId]);

  const reloadItem = async () => {
    await load();
    if (current) {
      setNotes(await superAgentApi.reviewNotes(current.root, current.taskId));
    }
  };

  const run = async (action: () => Promise<unknown>, done: string) => {
    setWorking(true);
    try {
      await action();
      await reloadItem();
      toast.success(done);
    } catch (reason: unknown) {
      toast.error(String(reason));
    } finally {
      setWorking(false);
    }
  };

  /** 把批注发回去。三条路都先写卡片，区别只在「接下来谁接着干」。 */
  const send = async (route: "requeue" | "resume" | "rework") => {
    if (!current) return;
    await run(async () => {
      const sent = await superAgentApi.sendReview(
        current.root,
        current.taskId,
        route,
      );
      // 发出去之后这张卡就换了去处（重排、续会话或开返工卡），队列里不该还挂着它。
      if (sent > 0) {
        setSelected(null);
        await load();
      }
    }, t("tasks.review.sendDone"));
  };

  /** 采纳同卡多模型竞技场胜出方案，并自动清理落选工作树与分支。 */
  const pickArenaWinner = async (candidateId: string) => {
    if (!current) return;
    await run(
      async () => {
        await superAgentApi.arenaPick(
          current.root,
          current.taskId,
          candidateId,
        );
        const refreshed = await superAgentApi.arenaCompare(
          current.root,
          current.taskId,
        );
        setArena(refreshed);
      },
      t("tasks.review.arenaPickDone", { candidate: candidateId }),
    );
  };

  /** 自动起草提交说明与 PR 文案供人工微调后再交付（带跨卡切换与重入序号竞态防线）。 */
  const openDraft = async () => {
    if (!current) return;
    const requestKey = `${current.root}\u0000${current.taskId}`;
    const seq = ++draftSeqRef.current;
    setDraftLoading(true);
    try {
      const draft = await superAgentApi.draftDelivery(
        current.root,
        current.taskId,
      );
      if (currentKeyRef.current !== requestKey || draftSeqRef.current !== seq) {
        return;
      }
      setDraftCommit(draft.commitMessage);
      setDraftPrTitle(draft.prTitle);
      setDraftPrBody(draft.prBody);
      setDraftOpen(true);
    } catch (reason: unknown) {
      if (currentKeyRef.current === requestKey && draftSeqRef.current === seq) {
        toast.error(String(reason));
      }
    } finally {
      if (currentKeyRef.current === requestKey && draftSeqRef.current === seq) {
        setDraftLoading(false);
      }
    }
  };

  /** 直接交付工作树分支（压缩合入 / 合并分支 / 推送提 PR，G3）。 */
  const deliver = async (mode: DeliverMode, useDraft = false) => {
    if (!current) return;
    setWorking(true);
    const trimmedDraftCommit = draftCommit.trim();
    if (useDraft && trimmedDraftCommit) {
      commitHistoryRef.current = pushInputHistory(
        commitHistoryRef.current,
        trimmedDraftCommit,
      );
    }
    try {
      const result = useDraft
        ? await superAgentApi.deliverReview(
            current.root,
            current.taskId,
            mode,
            trimmedDraftCommit || draftCommit,
            undefined,
            draftPrTitle,
            draftPrBody,
          )
        : await superAgentApi.deliverReview(current.root, current.taskId, mode);
      const summary =
        result.prUrl ??
        (result.targetBranch && result.commit
          ? `${result.targetBranch} (${result.commit})`
          : result.branch);
      setDraftOpen(false);
      setSelected(null);
      await load();
      toast.success(t("tasks.review.deliverDone", { summary }));
    } catch (reason: unknown) {
      toast.error(String(reason));
    } finally {
      setWorking(false);
    }
  };

  if (error) {
    return (
      <div className="flex flex-col items-start gap-3 p-6 text-caption text-warning-text">
        <span>{t("tasks.review.loadFailed", { error })}</span>
        <Button
          variant="outline"
          size="compact"
          onClick={() => {
            setError(null);
            void load();
          }}
        >
          <RefreshCw data-icon className="h-3.5 w-3.5" strokeWidth={1.5} />
          {t("common.retry")}
        </Button>
      </div>
    );
  }
  if (items === null) {
    return (
      <div className="p-6 text-caption text-fg-3">
        {t("tasks.review.loading")}
      </div>
    );
  }
  if (visible.length === 0) {
    return (
      <div className="p-6 text-caption text-fg-3">
        {t("tasks.review.empty")}
      </div>
    );
  }

  // 批注是异步取的：在它回来之前（或取失败），队列里已经算好的未发条数
  // 仍然算数。否则按钮会先显示「（0）」并禁用，明明有一句话还没发出去。
  const unsent = current
    ? Math.max(notes.filter((note) => !note.sent).length, current.unsentNotes)
    : 0;

  return (
    <div className="flex min-h-0 flex-1 gap-3 px-1">
      <div className="flex w-[300px] shrink-0 flex-col gap-2 overflow-y-auto">
        <div className="flex items-center justify-between gap-2">
          <span className="text-caption text-fg-3">
            {t("tasks.review.count", { count: visible.length })}
          </span>
          <div className="flex items-center gap-1">
            {visible.length > 1 && (
              <Button
                variant="ghost"
                size="compact"
                disabled={working || busy}
                onClick={() =>
                  void run(async () => {
                    for (const item of visible) {
                      await superAgentApi.resolveReview(
                        item.root,
                        item.taskId,
                        "accept",
                      );
                    }
                    setSelected(null);
                  }, `已全部通过（${visible.length} 项）`)
                }
              >
                <Check data-icon className="h-3.5 w-3.5" strokeWidth={1.5} />
                全部通过
              </Button>
            )}
            <Button
              variant="ghost"
              size="compact"
              onClick={() => void load()}
              disabled={working}
            >
              <RefreshCw data-icon className="h-3.5 w-3.5" strokeWidth={1.5} />
              {t("tasks.refresh")}
            </Button>
          </div>
        </div>
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {visible.map((item) => {
            const key = `${item.root}\u0000${item.taskId}`;
            const active =
              current !== null &&
              key === `${current.root}\u0000${current.taskId}`;
            return (
              <li key={key}>
                <button
                  type="button"
                  aria-current={active}
                  onClick={() => setSelected(key)}
                  className={cn(
                    "w-full rounded-[8px] border px-2.5 py-2 text-left transition-colors",
                    active
                      ? "border-border-strong bg-surface"
                      : "border-border bg-canvas hover:bg-subtle",
                  )}
                >
                  <p className="m-0 truncate text-body text-fg-1">
                    {item.title}
                  </p>
                  <p className="m-0 mt-0.5 truncate text-caption text-fg-3">
                    {item.agentName ?? t("tasks.review.noAgent")} ·{" "}
                    {item.state === "needs-you"
                      ? t("tasks.review.needYou")
                      : t("tasks.review.done")}
                    {item.notes > 0
                      ? ` · ${t("tasks.review.notes", { count: item.notes })}`
                      : ""}
                  </p>
                  {item.files > 0 ? (
                    <p className="m-0 mt-0.5 truncate font-mono text-caption text-fg-3">
                      <span className="text-success-text">+{item.added}</span>{" "}
                      <span className="text-danger-text">−{item.deleted}</span>{" "}
                      · {t("tasks.diff.files", { count: item.files })}
                    </p>
                  ) : item.diffNote && item.diffNote !== "no-worktree" ? (
                    <p className="m-0 mt-0.5 truncate font-mono text-caption text-fg-3">
                      {item.diffNote}
                    </p>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      </div>

      {current ? (
        <div className="flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto rounded-[8px] border border-border bg-canvas p-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <h2 className="m-0 truncate text-title text-fg-1">
                {current.title}
              </h2>
              <p className="m-0 mt-0.5 text-caption text-fg-3">
                {current.agentName ?? t("tasks.review.noAgent")}
                {current.durationMs !== null
                  ? ` · ${t("tasks.review.duration", {
                      seconds: Math.round(current.durationMs / 1000),
                    })}`
                  : ""}
                {current.exitCode !== null
                  ? ` · ${t("tasks.review.exitCode", { code: current.exitCode })}`
                  : ""}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="ghost"
                size="compact"
                onClick={() => onOpenTask(current.taskId)}
              >
                <SquareArrowOutUpRight
                  data-icon
                  className="h-3.5 w-3.5"
                  strokeWidth={1.5}
                />
                {t("tasks.review.openCard")}
              </Button>
              <Button
                size="compact"
                disabled={working || busy}
                onClick={() =>
                  void run(
                    () =>
                      superAgentApi.resolveReview(
                        current.root,
                        current.taskId,
                        "accept",
                      ),
                    t("tasks.review.acceptDone"),
                  )
                }
              >
                <Check data-icon className="h-3.5 w-3.5" strokeWidth={1.5} />
                {t("tasks.review.accept")}
              </Button>
              {current.branch ? (
                <>
                  <Button
                    variant="outline"
                    size="compact"
                    disabled={working || busy || draftLoading}
                    onClick={() => void openDraft()}
                  >
                    <FilePenLine
                      data-icon
                      className="h-3.5 w-3.5"
                      strokeWidth={1.5}
                    />
                    {t("tasks.review.draftDelivery")}
                  </Button>
                  <Button
                    variant="outline"
                    size="compact"
                    disabled={working || busy}
                    onClick={() => void deliver("squash")}
                  >
                    <GitMerge
                      data-icon
                      className="h-3.5 w-3.5"
                      strokeWidth={1.5}
                    />
                    {t("tasks.review.deliverSquash")}
                  </Button>
                  <Button
                    variant="outline"
                    size="compact"
                    disabled={working || busy}
                    onClick={() => void deliver("merge")}
                  >
                    {t("tasks.review.deliverMerge")}
                  </Button>
                  <Button
                    variant="outline"
                    size="compact"
                    disabled={working || busy}
                    onClick={() => void deliver("pr")}
                  >
                    <GitPullRequest
                      data-icon
                      className="h-3.5 w-3.5"
                      strokeWidth={1.5}
                    />
                    {t("tasks.review.deliverPr")}
                  </Button>
                </>
              ) : null}
              <Button
                variant="outline"
                size="compact"
                disabled={working || busy}
                onClick={() =>
                  void run(
                    () =>
                      superAgentApi.resolveReview(
                        current.root,
                        current.taskId,
                        "reject",
                      ),
                    t("tasks.review.rejectDone"),
                  )
                }
              >
                {t("tasks.review.reject")}
              </Button>
              <Button
                variant="ghost"
                size="compact"
                disabled={working || busy}
                onClick={() =>
                  void run(
                    () =>
                      superAgentApi.resolveReview(
                        current.root,
                        current.taskId,
                        "park",
                      ),
                    t("tasks.review.parkDone"),
                  )
                }
              >
                {t("tasks.review.park")}
              </Button>
              <Button
                variant="ghost"
                size="compact"
                disabled={working || busy}
                onClick={() =>
                  void run(
                    () => superAgentApi.forceEnd(current.root, current.taskId),
                    t("tasks.review.forceEndDone"),
                  )
                }
              >
                <CircleSlash
                  data-icon
                  className="h-3.5 w-3.5"
                  strokeWidth={1.5}
                />
                {t("tasks.review.forceEnd")}
              </Button>
              {unsent > 0 && (
                <>
                  <Button
                    size="compact"
                    disabled={working}
                    onClick={() => void send("requeue")}
                  >
                    {t("tasks.review.routeRequeue", { count: unsent })}
                  </Button>
                  <Button
                    variant="outline"
                    size="compact"
                    disabled={working || !current.sessionId}
                    title={
                      current.sessionId
                        ? undefined
                        : t("tasks.review.resumeUnavailable")
                    }
                    onClick={() => void send("resume")}
                  >
                    {t("tasks.review.routeResume", { count: unsent })}
                  </Button>
                  <Button
                    variant="ghost"
                    size="compact"
                    disabled={working}
                    onClick={() => void send("rework")}
                  >
                    {t("tasks.review.routeRework", { count: unsent })}
                  </Button>
                </>
              )}
            </div>
          </div>

          {draftOpen && current.branch ? (
            <section
              aria-label={t("tasks.review.draftDelivery")}
              className="space-y-2 rounded-[8px] border border-border bg-subtle p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="m-0 text-body font-medium text-fg-1">
                  {t("tasks.review.draftDelivery")}
                </h3>
                <Button
                  variant="ghost"
                  size="compact"
                  disabled={working}
                  onClick={() => setDraftOpen(false)}
                >
                  {t("tasks.review.draftClose")}
                </Button>
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="review-draft-commit"
                  className="block text-caption text-fg-2"
                >
                  {t("tasks.review.draftCommitLabel")}
                </label>
                <textarea
                  id="review-draft-commit"
                  rows={3}
                  value={draftCommit}
                  onChange={(e) => setDraftCommit(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    const el = e.currentTarget;
                    if (
                      e.key === "ArrowUp" &&
                      (e.altKey ||
                        (el.selectionStart === 0 && el.selectionEnd === 0))
                    ) {
                      const next = stepInputHistoryUp(
                        commitHistoryRef.current,
                        draftCommit,
                      );
                      if (next.value !== draftCommit) {
                        e.preventDefault();
                        commitHistoryRef.current = next.state;
                        setDraftCommit(next.value);
                      }
                    } else if (
                      e.key === "ArrowDown" &&
                      (e.altKey ||
                        (el.selectionStart === draftCommit.length &&
                          el.selectionEnd === draftCommit.length))
                    ) {
                      const next = stepInputHistoryDown(
                        commitHistoryRef.current,
                        draftCommit,
                      );
                      if (next.value !== draftCommit) {
                        e.preventDefault();
                        commitHistoryRef.current = next.state;
                        setDraftCommit(next.value);
                      }
                    }
                  }}
                  title="支持 ↑/↓（或 Alt+↑/↓）回溯历史提交说明"
                  className="w-full rounded-[6px] border border-border bg-canvas px-2 py-1.5 font-mono text-caption text-fg-1"
                />
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="review-draft-pr-title"
                  className="block text-caption text-fg-2"
                >
                  {t("tasks.review.draftPrTitleLabel")}
                </label>
                <input
                  id="review-draft-pr-title"
                  type="text"
                  value={draftPrTitle}
                  onChange={(e) => setDraftPrTitle(e.target.value)}
                  className="w-full rounded-[6px] border border-border bg-canvas px-2 py-1.5 text-caption text-fg-1"
                />
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="review-draft-pr-body"
                  className="block text-caption text-fg-2"
                >
                  {t("tasks.review.draftPrBodyLabel")}
                </label>
                <textarea
                  id="review-draft-pr-body"
                  rows={5}
                  value={draftPrBody}
                  onChange={(e) => setDraftPrBody(e.target.value)}
                  className="w-full rounded-[6px] border border-border bg-canvas px-2 py-1.5 font-mono text-caption text-fg-1"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button
                  size="compact"
                  disabled={working || busy}
                  onClick={() => void deliver("squash", true)}
                >
                  {t("tasks.review.deliverDraftSquash")}
                </Button>
                <Button
                  variant="outline"
                  size="compact"
                  disabled={working || busy}
                  onClick={() => void deliver("merge", true)}
                >
                  {t("tasks.review.deliverDraftMerge")}
                </Button>
                <Button
                  variant="outline"
                  size="compact"
                  disabled={working || busy}
                  onClick={() => void deliver("pr", true)}
                >
                  {t("tasks.review.deliverDraftPr")}
                </Button>
              </div>
            </section>
          ) : null}

          {arena ? (
            <ArenaComparePanel
              comparison={arena}
              busy={working || busy}
              onPickWinner={pickArenaWinner}
            />
          ) : null}

          {current.detail ? (
            <p className="m-0 whitespace-pre-wrap break-words rounded-[6px] border border-border bg-subtle px-2 py-1.5 text-caption text-fg-2">
              {current.detail}
            </p>
          ) : null}

          <section
            aria-label={t("tasks.review.checks")}
            className="space-y-1.5"
          >
            <h3 className="m-0 text-body font-medium text-fg-1">
              {t("tasks.review.checks")}
            </h3>
            {current.evidence && current.evidence.reported ? (
              current.evidence.commands.length > 0 ? (
                <ul className="m-0 flex list-none flex-col gap-1 p-0 text-caption">
                  {current.evidence.commands.map((command, index) => (
                    <li
                      key={`${command.command}-${index}`}
                      className="flex min-w-0 items-start gap-2"
                    >
                      <span
                        className={cn(
                          "mt-0.5 shrink-0",
                          command.status === "pass"
                            ? "text-success-text"
                            : command.status === "fail"
                              ? "text-danger-text"
                              : "text-fg-3",
                        )}
                      >
                        {command.status === "pass"
                          ? "✓"
                          : command.status === "fail"
                            ? "✗"
                            : "?"}
                      </span>
                      <span className="min-w-0 break-words font-mono text-fg-2">
                        {command.command}
                        {command.note ? (
                          <span className="ml-1 font-sans text-fg-3">
                            {command.note}
                          </span>
                        ) : null}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="m-0 text-caption text-fg-3">
                  {t("tasks.review.checksEmpty")}
                </p>
              )
            ) : current.branch ? (
              <p className="m-0 text-caption text-warning-text">
                {t("tasks.review.checksMissing")}
              </p>
            ) : (
              <p className="m-0 text-caption text-fg-3">
                {t("tasks.review.checksEmpty")}
              </p>
            )}
          </section>

          {current.acceptance.length > 0 ? (
            <section aria-label={t("tasks.acceptance")} className="space-y-1">
              <h3 className="m-0 text-body font-medium text-fg-1">
                {t("tasks.acceptance")}
              </h3>
              <ul className="m-0 flex list-none flex-col gap-1 p-0 text-caption">
                {current.acceptance.map((item, index) => (
                  <li
                    key={`${item.text}-${index}`}
                    className="flex items-start gap-2"
                  >
                    <Check
                      data-icon
                      aria-hidden
                      className={cn(
                        "mt-0.5 h-3.5 w-3.5 shrink-0",
                        item.done ? "text-success-text" : "text-fg-3",
                      )}
                      strokeWidth={1.5}
                    />
                    <span className={item.done ? "text-fg-2" : "text-fg-1"}>
                      {item.text}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {current.branch ? (
            <RunDiffSection
              root={current.root}
              taskId={current.taskId}
              fingerprint={`${current.updatedAt}`}
              notes={notes}
              onAddNote={async (target, text) => {
                try {
                  await superAgentApi.addReviewNote(
                    current.root,
                    current.taskId,
                    target.path,
                    target.line,
                    target.side,
                    text,
                  );
                } catch (reason: unknown) {
                  toast.error(String(reason));
                  throw reason;
                }
                try {
                  await reloadItem();
                } catch (reason: unknown) {
                  toast.error(String(reason));
                }
              }}
              onEditNote={async (id, text) => {
                try {
                  await superAgentApi.updateReviewNote(
                    current.root,
                    current.taskId,
                    id,
                    text,
                  );
                } catch (reason: unknown) {
                  toast.error(String(reason));
                  throw reason;
                }
                try {
                  await reloadItem();
                } catch (reason: unknown) {
                  toast.error(String(reason));
                }
              }}
              onDeleteNote={async (id) => {
                try {
                  await superAgentApi.deleteReviewNote(
                    current.root,
                    current.taskId,
                    id,
                  );
                } catch (reason: unknown) {
                  toast.error(String(reason));
                  throw reason;
                }
                try {
                  await reloadItem();
                } catch (reason: unknown) {
                  toast.error(String(reason));
                }
              }}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
