import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { humanizeError } from "@/utils/errorUtils";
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
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { assessReviewDecision } from "@/lib/decisionCard";
import { subscribeRouterUpdated } from "@/lib/routerEvents";
import {
  superAgentApi,
  type ArenaComparison,
  type DeliverMode,
  type ReviewItem,
  type ReviewNote,
  type PrReport,
  type RepairTarget,
} from "@/lib/api/superAgent";
import { cn } from "@/lib/utils";
import {
  createInputHistory,
  pushInputHistory,
  stepInputHistoryDown,
  stepInputHistoryUp,
} from "@/lib/inputHistory";

function reviewVersion({ updatedAt, fingerprint, unsentNotes }: ReviewItem) {
  return { updatedAt, fingerprint, unsentNotes };
}

function needsConfirmation(item: ReviewItem) {
  return (
    Boolean(item.prNumber) ||
    item.state === "failed" ||
    item.evidence?.commands.some((c) => c.status === "fail") ||
    item.unsentNotes > 0 ||
    Boolean(item.branch && item.files > 0)
  );
}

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
  const [receipts, setReceipts] = useState<[string, string, string][]>([]);
  const [items, setItems] = useState<ReviewItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [notes, setNotes] = useState<ReviewNote[]>([]);
  const [working, setWorking] = useState(false);
  const [draftOpen, setDraftOpen] = useState(false);
  const [pendingAccept, setPendingAccept] = useState<ReviewItem | null>(null);
  const [batchSnapshot, setBatchSnapshot] = useState<ReviewItem[] | null>(null);
  const confirmBatchAccept = batchSnapshot !== null;
  const [draftLoading, setDraftLoading] = useState(false);
  const [draftCommit, setDraftCommit] = useState("");
  const commitHistoryRef = useRef(createInputHistory());
  const [draftPrTitle, setDraftPrTitle] = useState("");
  const [draftPrBody, setDraftPrBody] = useState("");
  const [arena, setArena] = useState<ArenaComparison | null>(null);

  const mountedRef = useRef(true);
  const queueSeqRef = useRef(0);
  const notesSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    const seq = ++queueSeqRef.current;
    try {
      const [queue, pending] = await Promise.all([
        superAgentApi.reviewQueue(),
        superAgentApi.pendingDeliveries(),
      ]);
      if (!mountedRef.current || seq !== queueSeqRef.current) return;
      setReceipts(pending);
      setItems(queue);
      setError(null);
    } catch (reason: unknown) {
      if (!mountedRef.current || seq !== queueSeqRef.current) return;
      setError(String(reason));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  useEffect(() => subscribeRouterUpdated(() => void load()), [load]);

  const visible = useMemo(
    () =>
      (items ?? []).filter((item) => !activeRoot || item.root === activeRoot),
    [items, activeRoot],
  );

  // 仅允许批量「通过」完全无未合并分支、无改动文件、无未发批注的干净 done 项（放在 early return 之前遵守 Hooks 规则）
  const safeAcceptItems = useMemo(
    () =>
      visible.filter(
        (item) =>
          item.state === "done" &&
          !item.evidence?.commands.some((c) => c.status === "fail") &&
          !item.prNumber &&
          !item.branch &&
          item.files === 0 &&
          item.unsentNotes === 0,
      ),
    [visible],
  );
  const skippedAcceptCount = visible.length - safeAcceptItems.length;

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

  // 键盘极速分诊：j/k 切换 · a 通过 · r 退回 · p 挂起 · o 打开卡片（输入框与弹窗打开时自动屏蔽）
  const hotkeyStateRef = useRef<{
    visible: typeof visible;
    current: typeof current;
    working: boolean;
    busy: boolean;
    confirmBatchAccept: boolean;
    onOpenTask: typeof onOpenTask;
    run: (action: () => Promise<unknown>, done: string) => Promise<void>;
  }>({
    visible,
    current,
    working,
    busy,
    confirmBatchAccept: confirmBatchAccept || Boolean(pendingAccept),
    onOpenTask,
    run: async () => {},
  });
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        e.isComposing
      ) {
        return;
      }
      const {
        visible: vis,
        current: cur,
        working: isWorking,
        busy: isBusy,
        confirmBatchAccept: modalOpen,
        onOpenTask: openTask,
        run: runFn,
      } = hotkeyStateRef.current;
      if (
        modalOpen ||
        (typeof document !== "undefined" &&
          document.querySelector('[role="dialog"], [role="alertdialog"]'))
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName?.toLowerCase() ?? "";
        if (
          tag === "input" ||
          tag === "textarea" ||
          tag === "select" ||
          target.isContentEditable
        ) {
          return;
        }
      }
      if (vis.length === 0 || !cur) return;
      const key = e.key.toLowerCase();
      if (key === "j" || key === "k") {
        e.preventDefault();
        const idx = vis.findIndex(
          (item) =>
            `${item.root}\u0000${item.taskId}` === currentKeyRef.current,
        );
        const curIdx = idx >= 0 ? idx : 0;
        const nextIdx =
          key === "j"
            ? Math.min(vis.length - 1, curIdx + 1)
            : Math.max(0, curIdx - 1);
        const next = vis[nextIdx];
        if (next) setSelected(`${next.root}\u0000${next.taskId}`);
      } else if (key === "o") {
        e.preventDefault();
        openTask(cur.taskId);
      } else if (
        (key === "a" || key === "r" || key === "p") &&
        !isWorking &&
        !isBusy
      ) {
        e.preventDefault();
        if (key === "a" && needsConfirmation(cur)) {
          toast.warning(t("tasks.review.keyGuard"));
          return;
        }
        const action = key === "a" ? "accept" : key === "r" ? "reject" : "park";
        const label = t(`tasks.review.${action}Done`);
        void runFn(async () => {
          await superAgentApi.resolveReview(
            cur.root,
            cur.taskId,
            action,
            reviewVersion(cur),
          );
          setSelected(null);
        }, `${label}：${cur.taskId}`);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [t]);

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
    const seq = ++notesSeqRef.current;
    superAgentApi
      .reviewNotes(currentRoot, currentTaskId)
      .then((value) => {
        if (alive && mountedRef.current && seq === notesSeqRef.current)
          setNotes(value);
      })
      .catch(() => {
        if (alive && mountedRef.current && seq === notesSeqRef.current)
          setNotes([]);
      });
    superAgentApi
      .arenaCompare?.(currentRoot, currentTaskId)
      .then((value) => {
        if (alive && mountedRef.current && seq === notesSeqRef.current)
          setArena(value);
      })
      .catch((error: unknown) => {
        console.warn("[ReviewQueue] arenaCompare failed:", error);
        if (alive && mountedRef.current && seq === notesSeqRef.current)
          setArena(null);
      });
    return () => {
      alive = false;
    };
  }, [currentRoot, currentTaskId]);

  const reloadItem = async () => {
    const requestKey = currentKeyRef.current;
    await load();
    if (
      !mountedRef.current ||
      !requestKey ||
      currentKeyRef.current !== requestKey
    )
      return;
    const [root, taskId] = requestKey.split("\u0000");
    if (!root || !taskId) return;
    const seq = ++notesSeqRef.current;
    const nextNotes = await superAgentApi.reviewNotes(root, taskId);
    if (
      mountedRef.current &&
      seq === notesSeqRef.current &&
      currentKeyRef.current === requestKey
    )
      setNotes(nextNotes);
  };

  const workingRef = useRef(false);
  const run = async (action: () => Promise<unknown>, done: string) => {
    if (workingRef.current) return;
    workingRef.current = true;
    setWorking(true);
    try {
      await action();
      await reloadItem();
      if (mountedRef.current) toast.success(done);
    } catch (reason: unknown) {
      if (mountedRef.current) {
        toast.error(String(reason));
        if (String(reason).includes("审阅内容已变化")) await load();
      }
    } finally {
      workingRef.current = false;
      if (mountedRef.current) setWorking(false);
    }
  };
  hotkeyStateRef.current = {
    visible,
    current,
    working,
    busy,
    confirmBatchAccept: confirmBatchAccept || Boolean(pendingAccept),
    onOpenTask,
    run,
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
    const root = current.root;
    const taskId = current.taskId;
    const requestKey = `${root}\u0000${taskId}`;
    await run(
      async () => {
        await superAgentApi.arenaPick(root, taskId, candidateId);
        const refreshed = await superAgentApi.arenaCompare(root, taskId);
        if (mountedRef.current && currentKeyRef.current === requestKey) {
          setArena(refreshed);
        }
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
        toast.error(humanizeError(reason));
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
    const requestKey = `${current.root}\u0000${current.taskId}`;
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
      if (!mountedRef.current) return;
      if (currentKeyRef.current === requestKey) {
        setDraftOpen(false);
        setSelected(mode === "pr" ? requestKey : null);
      }
      await load();
      if (mountedRef.current) {
        toast.success(t("tasks.review.deliverDone", { summary }));
      }
    } catch (reason: unknown) {
      if (mountedRef.current && String(reason).includes("writeback-pending")) {
        toast.error(t("prChecks.local"));
        await load();
      } else if (mountedRef.current) toast.error(String(reason));
    } finally {
      if (mountedRef.current) setWorking(false);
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
  const retries = receipts
    .filter(([root]) => !activeRoot || activeRoot === root)
    .map(([root, id, summary]) => (
      <div
        key={JSON.stringify([root, id])}
        className="space-y-2 rounded-control border border-border p-3 text-caption break-words"
        role="status"
      >
        <b>
          {id} · {t("prChecks.local")}
        </b>
        <p>{root}</p>
        <p>{summary}</p>
        <Button
          disabled={working || busy}
          size="compact"
          onClick={() =>
            void run(
              () => superAgentApi.retryWriteback(root, id),
              t("prChecks.restored"),
            )
          }
        >
          {t("prChecks.retryLocal")}
        </Button>
      </div>
    ));
  if (visible.length === 0 && retries.length)
    return <div className="overflow-auto p-3">{retries}</div>;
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

  const accept = (item: ReviewItem) =>
    run(
      () =>
        superAgentApi.resolveReview(
          item.root,
          item.taskId,
          "accept",
          reviewVersion(item),
        ),
      t("tasks.review.acceptDone"),
    );

  const handleBatchAccept = async () => {
    setBatchSnapshot(null);
    if (!batchSnapshot?.length) return;
    setWorking(true);
    try {
      const res = await superAgentApi.batchAction(
        batchSnapshot.map((item) => ({
          expected: reviewVersion(item),
          root: item.root,
          taskId: item.taskId,
        })),
        "accept",
      );
      setSelected(null);
      await load();
      if (res.failed.length > 0) {
        toast.warning(
          t("prChecks.accepted", { n: res.okCount }) +
            " · " +
            t("prChecks.failCount", { n: res.failed.length }) +
            " (" +
            res.failed
              .slice(0, 3)
              .map((f) => f.taskId)
              .join(", ") +
            ")",
        );
      } else {
        toast.success(
          t("prChecks.accepted", { n: res.okCount }) +
            (skippedAcceptCount
              ? " · " + t("prChecks.skipped", { n: skippedAcceptCount })
              : ""),
        );
      }
    } catch (err) {
      toast.error(humanizeError(err));
    } finally {
      setWorking(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 gap-3 px-1">
      <div className="flex w-[300px] shrink-0 flex-col gap-2 overflow-y-auto">
        {retries}
        <div className="flex items-center justify-between gap-2">
          <span className="text-caption text-fg-3">
            {t("tasks.review.count", { count: visible.length })}
          </span>
          <div className="flex items-center gap-1">
            {safeAcceptItems.length > 1 && (
              <Button
                variant="ghost"
                size="compact"
                disabled={working || busy}
                onClick={() => setBatchSnapshot(safeAcceptItems)}
                title={
                  skippedAcceptCount > 0
                    ? t("prChecks.skip", { n: skippedAcceptCount })
                    : undefined
                }
              >
                <Check data-icon className="h-3.5 w-3.5" strokeWidth={1.5} />
                {t("prChecks.batch", { n: safeAcceptItems.length })}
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
            const summary = assessReviewDecision({
              state: item.state,
              files: item.files,
              added: item.added,
              deleted: item.deleted,
              branch: item.branch,
              unsentNotes: item.unsentNotes,
              detail: item.detail,
              evidenceCommands: item.evidence?.commands ?? null,
            });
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
                  <div className="flex items-start justify-between gap-2">
                    <p className="m-0 min-w-0 flex-1 truncate text-body text-fg-1">
                      {item.prNumber ? `PR #${item.prNumber} · ` : ""}
                      {item.title}
                    </p>
                    <span
                      className={cn(
                        "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium",
                        summary.riskLevel === "high"
                          ? "bg-danger-soft text-danger-text"
                          : summary.riskLevel === "medium"
                            ? "bg-warning-soft text-warning-text"
                            : "bg-success-soft text-success-text",
                      )}
                    >
                      {summary.riskLabel}
                    </span>
                  </div>
                  <p className="m-0 mt-0.5 truncate text-caption text-fg-3">
                    {item.agentName ?? t("tasks.review.noAgent")} ·{" "}
                    <span
                      className={cn(
                        item.state === "failed" &&
                          "font-medium text-danger-text",
                        item.state === "needs-you" &&
                          "font-medium text-warning-text",
                      )}
                    >
                      {item.state === "failed"
                        ? t("prChecks.failure")
                        : item.state === "needs-you"
                          ? t("tasks.review.needYou")
                          : t("tasks.review.done")}
                    </span>
                    {" · "}
                    <span
                      className={cn(
                        summary.light === "pass" && "text-success-text",
                        summary.light === "fail" && "text-danger-text",
                      )}
                    >
                      {summary.lightLabel}
                    </span>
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
          {(() => {
            const card = assessReviewDecision({
              state: current.state,
              files: current.files,
              added: current.added,
              deleted: current.deleted,
              branch: current.branch,
              unsentNotes: current.unsentNotes,
              detail: current.detail,
              evidenceCommands: current.evidence?.commands ?? null,
            });
            return (
              <div
                data-testid="review-tldr-card"
                className={cn(
                  "flex flex-wrap items-center justify-between gap-2 rounded-[8px] border px-3 py-2 text-caption",
                  card.riskLevel === "high"
                    ? "border-danger bg-danger-soft text-danger-text"
                    : card.riskLevel === "medium"
                      ? "border-warning bg-warning-soft text-warning-text"
                      : "border-success bg-success-soft text-success-text",
                )}
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="shrink-0 rounded bg-surface px-1.5 py-0.5 text-[10.5px] font-semibold text-fg-1">
                    {card.riskLabel}
                  </span>
                  <span className="min-w-0 truncate text-fg-1">
                    {card.tldr}
                  </span>
                </div>
                <span className="hidden shrink-0 font-mono text-[10px] text-fg-3 md:inline">
                  {t("prChecks.keys")}
                </span>
              </div>
            );
          })()}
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
                onClick={() => {
                  if (needsConfirmation(current) || unsent)
                    setPendingAccept(current);
                  else void accept(current);
                }}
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
                    {current.prNumber
                      ? t("prChecks.update", { number: current.prNumber })
                      : t("tasks.review.deliverPr")}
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
                        reviewVersion(current),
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
                        reviewVersion(current),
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
                  title={t("prChecks.history")}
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
                  {current.prNumber
                    ? t("prChecks.update", { number: current.prNumber })
                    : t("tasks.review.deliverDraftPr")}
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
            {current.repairHead && current.sessionId && (
              <PrFindings
                prNumber={current.prNumber}
                key={JSON.stringify([
                  current.root,
                  current.taskId,
                  current.updatedAt,
                  current.repairHead,
                  current.prNumber,
                  current.sessionId,
                ])}
                target={{
                  root: current.root,
                  taskId: current.taskId,
                  head: current.repairHead,
                  sessionId: current.sessionId,
                  updatedAt: current.updatedAt,
                }}
                disabled={working || busy}
                run={run}
              />
            )}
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
                      {command.status === "fail" &&
                        current.repairHead &&
                        current.sessionId && (
                          <Button
                            type="button"
                            size="compact"
                            variant="outline"
                            disabled={working || busy}
                            title={current.repairHead}
                            onClick={() => {
                              const {
                                root,
                                taskId,
                                sessionId,
                                updatedAt,
                                repairHead,
                              } = current;
                              if (!sessionId || !repairHead) return;
                              void run(async () => {
                                try {
                                  await superAgentApi.repairCheck({
                                    root,
                                    taskId,
                                    sessionId,
                                    updatedAt,
                                    head: repairHead,
                                    check: index,
                                  });
                                } catch (error) {
                                  if (String(error).includes("review-changed"))
                                    throw t("firstSteps.stale");
                                  throw error;
                                }
                              }, t("firstSteps.queued"));
                            }}
                          >
                            {t("firstSteps.repair")}
                          </Button>
                        )}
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
                  toast.error(humanizeError(reason));
                  throw reason;
                }
                try {
                  await reloadItem();
                } catch (reason: unknown) {
                  toast.error(humanizeError(reason));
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
                  toast.error(humanizeError(reason));
                  throw reason;
                }
                try {
                  await reloadItem();
                } catch (reason: unknown) {
                  toast.error(humanizeError(reason));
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
                  toast.error(humanizeError(reason));
                  throw reason;
                }
                try {
                  await reloadItem();
                } catch (reason: unknown) {
                  toast.error(humanizeError(reason));
                }
              }}
            />
          ) : null}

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
        </div>
      ) : null}
      <ConfirmDialog
        isOpen={Boolean(pendingAccept)}
        title={t("tasks.review.riskTitle", { id: pendingAccept?.taskId })}
        message={t("tasks.review.riskBody")}
        confirmText={t("tasks.review.accept")}
        onCancel={() => setPendingAccept(null)}
        onConfirm={() => {
          setPendingAccept(null);
          if (
            pendingAccept &&
            !busy &&
            !working &&
            pendingAccept.root === current?.root &&
            pendingAccept.taskId === current.taskId
          )
            void accept(pendingAccept);
        }}
      />
      <ConfirmDialog
        isOpen={confirmBatchAccept}
        title={t("prChecks.title")}
        message={
          t("prChecks.description", { n: batchSnapshot?.length ?? 0 }) +
          (skippedAcceptCount
            ? " " + t("prChecks.skip", { n: skippedAcceptCount })
            : "")
        }
        confirmText={t("prChecks.confirm")}
        cancelText={t("common.cancel")}
        onConfirm={() => void handleBatchAccept()}
        onCancel={() => setBatchSnapshot(null)}
      />
    </div>
  );
}

function PrFindings({
  prNumber,
  target,
  disabled,
  run,
}: {
  prNumber?: number | null;
  target: RepairTarget;
  disabled: boolean;
  run: (action: () => Promise<unknown>, done: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [report, setReport] = useState<PrReport | null>(null);
  const [contexts, setContexts] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const aliveRef = useRef(true);
  const inspectSeqRef = useRef(0);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      inspectSeqRef.current += 1;
    };
  }, []);
  function explain(reason: unknown) {
    const code = String(reason);
    if (code.includes("review-changed")) return t("firstSteps.stale");
    if (code.includes("review-open-pr-required")) return t("prChecks.missing");
    if (
      code.includes("review-ambiguous-pr") ||
      code.includes("review-incomplete")
    ) {
      return t("prChecks.incomplete");
    }
    console.warn("[PrFindings] unexpected error", { error: code });
    return t("prChecks.failed");
  }
  // Remember read-only monitoring for this tab. Automatic repair always needs a fresh opt-in.
  const monitorKey = prNumber
    ? JSON.stringify([
        "phi.watchPr",
        target.root,
        target.taskId,
        prNumber,
        target.head,
      ])
    : null;
  const [watch, changeWatch] = useState(() => {
    try {
      return Boolean(monitorKey && sessionStorage.getItem(monitorKey) === "1");
    } catch {
      return false;
    }
  });
  const setWatch = (enabled: boolean) => {
    changeWatch(enabled);
    if (!monitorKey) return;
    try {
      if (enabled) sessionStorage.setItem(monitorKey, "1");
      else sessionStorage.removeItem(monitorKey);
    } catch {
      /* Current view only. */
    }
  };
  const [auto, setAuto] = useState(false);
  const autoRef = useRef(false);
  const inspectRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!watch || disabled || loading) return;
    const timer = window.setInterval(
      () => {
        if (document.visibilityState === "visible") inspectRef.current();
      },
      report ? 60000 : 1000,
    );
    return () => window.clearInterval(timer);
  }, [watch, disabled, loading, report]);
  inspectRef.current = () => void inspect(true);
  async function inspect(background = false) {
    const seq = ++inspectSeqRef.current;
    setLoading(true);
    if (!background) setReport(null);
    setError("");
    try {
      const next = await superAgentApi.prFindings(target);
      if (!aliveRef.current || seq !== inspectSeqRef.current) return;
      if (prNumber && next.number !== prNumber)
        throw new Error("review-changed");
      setReport(next);
      if (next.state !== "OPEN" || (report && next.number !== report.number)) {
        setWatch(false);
        setAuto(false);
        autoRef.current = false;
        return;
      }
      const fix = next.findings.find((f) => !f.thread && !f.blocked);
      if (
        background &&
        document.visibilityState === "visible" &&
        autoRef.current &&
        fix &&
        !next.pending &&
        next.number === report?.number
      ) {
        autoRef.current = false;
        setAuto(false);
        setWatch(false);
        await run(async () => {
          await superAgentApi.repairPr(target, {
            number: next.number,
            id: fix.id,
          });
          if (aliveRef.current) setReport(null);
        }, t("firstSteps.queued"));
      }
    } catch (e) {
      if (aliveRef.current && seq === inspectSeqRef.current) {
        setWatch(false);
        autoRef.current = false;
        setAuto(false);
        setReport(null);
        setError(explain(e));
      }
    } finally {
      if (aliveRef.current && seq === inspectSeqRef.current) setLoading(false);
    }
  }
  return (
    <div className="space-y-1 text-caption">
      <Button
        type="button"
        variant="outline"
        size="compact"
        disabled={disabled || loading}
        onClick={() => void inspect()}
      >
        {prNumber ? `PR #${prNumber} · ` : ""}
        {t(loading ? "prChecks.loading" : "prChecks.inspect")}
      </Button>
      <div aria-live="polite">
        {error && <p className="text-warning-text">{error}</p>}
        {report && (
          <>
            <p className="font-mono text-fg-3">
              PR #{report.number} · {target.head.slice(0, 8)}
            </p>
            {report.state === "MERGED" || report.state === "CLOSED" ? (
              <p>
                {t(
                  report.state === "MERGED"
                    ? "prChecks.merged"
                    : "prChecks.closed",
                )}
              </p>
            ) : (
              <>
                <label className="flex items-center gap-2 py-1">
                  <input
                    type="checkbox"
                    disabled={disabled || loading}
                    checked={watch}
                    onChange={(e) => {
                      setWatch(e.target.checked);
                      autoRef.current = false;
                      setAuto(false);
                    }}
                  />
                  {t("prChecks.watch")}
                </label>
                {watch && (
                  <label className="flex items-center gap-2 py-1">
                    <input
                      type="checkbox"
                      disabled={disabled || loading}
                      checked={auto}
                      onChange={(e) => {
                        autoRef.current = e.target.checked;
                        setAuto(e.target.checked);
                      }}
                    />
                    {t("prChecks.auto")}
                  </label>
                )}
                {report.pending > 0 ? (
                  <p>{t("prChecks.pending", { count: report.pending })}</p>
                ) : (
                  report.findings.length === 0 && <p>{t("prChecks.empty")}</p>
                )}
              </>
            )}
            {report.findings.map((f) => (
              <div
                key={f.id}
                className="flex flex-wrap items-center gap-2 py-1"
              >
                <span className="min-w-0 flex-1 break-all">
                  {t(
                    f.blocked
                      ? "prChecks.blocked"
                      : f.thread
                        ? "prChecks.thread"
                        : "prChecks.check",
                  )}{" "}
                  · <bdi>{f.label}</bdi>
                </span>
                {!f.blocked && (
                  <>
                    <Button
                      type="button"
                      size="compact"
                      variant="outline"
                      disabled={disabled || loading}
                      onClick={() =>
                        void run(async () => {
                          try {
                            autoRef.current = false;
                            setAuto(false);
                            setWatch(false);
                            await superAgentApi.repairPr(target, {
                              number: report.number,
                              id: f.id,
                              ...(contexts[f.id]?.trim()
                                ? { context: contexts[f.id].trim() }
                                : {}),
                            });
                            if (aliveRef.current) setReport(null);
                          } catch (e) {
                            throw explain(e);
                          }
                        }, t("firstSteps.queued"))
                      }
                    >
                      {t("firstSteps.repair")}
                    </Button>
                    <input
                      className="h-8 w-full rounded-control border border-border bg-surface px-2"
                      aria-label={t("prChecks.context") + " · " + f.label}
                      placeholder={t("prChecks.context")}
                      disabled={loading || disabled}
                      maxLength={400}
                      value={contexts[f.id] ?? ""}
                      onChange={(e) =>
                        setContexts({ ...contexts, [f.id]: e.target.value })
                      }
                    />
                  </>
                )}
              </div>
            ))}
          </>
        )}
      </div>
    </div>
  );
}
