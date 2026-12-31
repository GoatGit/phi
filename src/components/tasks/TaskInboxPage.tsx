import type { WorkspaceTab } from "@/lib/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  ChevronRight,
  ExternalLink,
  ListChecks,
  RefreshCw,
} from "@/components/icons/phiIconSet";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { withAgentEnabled } from "./agentSettings";
import { TaskDetailSheet } from "./TaskDetailSheet";
import { BotCombobox } from "@/components/bots/BotCombobox";
import {
  tasksApi,
  taskErrorMessage,
  type InboxTaskItem,
  type TaskDetail,
} from "@/lib/api/tasks";
import {
  superAgentApi,
  type RouterAgent,
  type RouterHumanDecision,
  type RouterTaskRun,
} from "@/lib/api/superAgent";
import { subscribeRouterUpdated } from "@/lib/routerEvents";
import { netApi } from "@/lib/api/net";
import { shortMachineName } from "@/hooks/useRemoteNodes";
import { cn } from "@/lib/utils";

type BucketKey = "failed" | "needsYou" | "running" | "done" | "todo";

interface UnifiedInboxItem extends InboxTaskItem {
  nodeId: string | null;
  nodeName: string | null;
}

function classifyItem(item: UnifiedInboxItem): BucketKey {
  const state = item.run?.state ?? "idle";
  if (state === "failed") return "failed";
  if (state === "needs-you" || item.task.discussionHold) return "needsYou";
  if (
    state === "dispatched" ||
    state === "working" ||
    state === "queued" ||
    state === "paused"
  ) {
    return "running";
  }
  if (state === "done" || item.task.status.trim().toLowerCase() === "done") {
    return "done";
  }
  return "todo";
}

const BUCKET_META: Record<
  BucketKey,
  { label: string; dotClass: string; defaultOpen: boolean }
> = {
  failed: {
    label: "执行失败",
    dotClass: "bg-danger",
    defaultOpen: true,
  },
  needsYou: {
    label: "待我确认",
    dotClass: "bg-warning-text",
    defaultOpen: true,
  },
  running: {
    label: "执行中 / 排队中",
    dotClass: "bg-action motion-safe:animate-pulse",
    defaultOpen: true,
  },
  done: {
    label: "已完成待看",
    dotClass: "bg-fg-3",
    defaultOpen: false,
  },
  todo: {
    label: "待办",
    dotClass: "bg-border-strong",
    defaultOpen: false,
  },
};

const BUCKET_ORDER: BucketKey[] = [
  "failed",
  "needsYou",
  "running",
  "done",
  "todo",
];

function resolveOwnerLabel(
  item: UnifiedInboxItem,
  agentsByNode: Record<string, RouterAgent[]>,
): string | null {
  if (item.run?.agentName) return item.run.agentName;
  const first = item.task.assignees[0]?.trim();
  if (!first) return null;
  const agents = agentsByNode[item.nodeId ?? "__local__"] ?? [];
  return agents.find((a) => a.id === first)?.name ?? null;
}

function itemKey(item: UnifiedInboxItem): string {
  return `${item.nodeId ?? "local"}::${item.root}::${item.task.id}`;
}

/**
 * 跨机全局任务收件箱：同时只读聚合本机 + 所有在线远端节点的工作区任务。
 * 点击任意任务原地打开同一个精简版 `TaskDetailSheet`，支持直接远程启停/暂停/指派/审批。
 */
export function TaskInboxPage({
  onCreateTask,
  hasProjects,
  onOpenGuide,
  recent = [],
  remoteNodes = [],
  onOpenWorkspace,
  onOpenRemoteWorkspace,
  onInboxChanged,
  headerTitle,
}: {
  onCreateTask?: () => void;
  hasProjects?: boolean;
  onOpenGuide?: () => void;
  remoteNodes?: Array<{ nodeId: string; displayName: string }>;
  recent?: { root: string; name: string; tab: WorkspaceTab }[];
  onOpenWorkspace: (root: string, tab?: WorkspaceTab) => void;
  onOpenRemoteWorkspace?: (
    nodeId: string,
    nodeName: string,
    root: string,
  ) => void;
  onInboxChanged?: (attentionCount: number) => void;
  headerTitle?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const [items, setItems] = useState<UnifiedInboxItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [scopeFilter, setScopeFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [batchAssignBot, setBatchAssignBot] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [confirmBatchAccept, setConfirmBatchAccept] = useState(false);
  const [agentsByNode, setAgentsByNode] = useState<
    Record<string, RouterAgent[]>
  >({});
  const [allowedByNode, setAllowedByNode] = useState<Record<string, string[]>>(
    {},
  );
  const [openBuckets, setOpenBuckets] = useState<Record<BucketKey, boolean>>({
    failed: BUCKET_META.failed.defaultOpen,
    needsYou: BUCKET_META.needsYou.defaultOpen,
    running: BUCKET_META.running.defaultOpen,
    done: BUCKET_META.done.defaultOpen,
    todo: BUCKET_META.todo.defaultOpen,
  });

  const [selectedItem, setSelectedItem] = useState<UnifiedInboxItem | null>(
    null,
  );
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [detailBusy, setDetailBusy] = useState(false);
  const loadSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const selectedKeyRef = useRef<string | null>(null);
  selectedKeyRef.current = selectedItem ? itemKey(selectedItem) : null;
  const onInboxChangedRef = useRef(onInboxChanged);
  onInboxChangedRef.current = onInboxChanged;

  const remoteNodeKey = remoteNodes
    .map((n) => n.nodeId)
    .sort()
    .join(",");

  const load = useCallback(
    async (silent = false) => {
      const seq = ++loadSeqRef.current;
      if (silent) setRefreshing(true);
      else setLoading(true);
      try {
        const failedNodes: string[] = [];
        const [localItems, localSettings, ...remoteResults] = await Promise.all(
          [
            tasksApi.inbox(),
            superAgentApi.settings().catch(() => null),
            ...remoteNodes.map(async (node) => {
              const shortName = shortMachineName(node.displayName);
              const [inboxRes, routerRes] = await Promise.all([
                netApi
                  .peerCall<{
                    items?: InboxTaskItem[];
                  }>(node.nodeId, "task.inbox", {}, 12_000)
                  .catch(() => {
                    failedNodes.push(shortName);
                    return { items: [] };
                  }),
                netApi
                  .peerCall<{
                    agents?: RouterAgent[];
                    workerApps?: string[];
                    runs?: RouterTaskRun[];
                  }>(node.nodeId, "router.status", {}, 10_000)
                  .catch(() => null),
              ]);
              return { node, inboxRes, routerRes };
            }),
          ],
        );

        if (seq !== loadSeqRef.current) return;

        const nextAgents: Record<string, RouterAgent[]> = {
          __local__: localSettings?.agents ?? [],
        };
        const nextAllowed: Record<string, string[]> = {
          __local__: localSettings?.workerApps ?? [],
        };
        const unified: UnifiedInboxItem[] = localItems.map((it) => ({
          ...it,
          nodeId: null,
          nodeName: null,
        }));

        for (const r of remoteResults) {
          const shortName = shortMachineName(r.node.displayName);
          nextAgents[r.node.nodeId] = r.routerRes?.agents ?? [];
          nextAllowed[r.node.nodeId] = r.routerRes?.workerApps ?? [];
          for (const it of r.inboxRes.items ?? []) {
            unified.push({
              ...it,
              nodeId: r.node.nodeId,
              nodeName: shortName,
            });
          }
        }

        setAgentsByNode(nextAgents);
        setAllowedByNode(nextAllowed);
        setItems(unified);
        if (!silent && failedNodes.length > 0) {
          toast.warning(`部分远端节点暂不可达：${failedNodes.join("、")}`);
        }

        const attention = unified.filter((it) => {
          const b = classifyItem(it);
          return b === "failed" || b === "needsYou";
        }).length;
        onInboxChangedRef.current?.(attention);
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        toast.error(taskErrorMessage(err, t));
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [remoteNodeKey, t],
  );

  useEffect(() => {
    void load(false);
    const timer = window.setInterval(() => {
      if (!document.hidden) void load(true);
    }, 30_000);
    const unsub = subscribeRouterUpdated(() => {
      if (!document.hidden) void load(true);
    });
    return () => {
      loadSeqRef.current += 1;
      window.clearInterval(timer);
      unsub();
    };
  }, [load]);

  const filterOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of items) {
      const k = `${item.nodeId ?? "local"}::${item.root}`;
      const label = item.nodeName
        ? `${item.workspaceName} · ${item.nodeName}`
        : item.workspaceName;
      if (!map.has(k)) map.set(k, label);
    }
    return Array.from(map.entries()).map(([key, label]) => ({ key, label }));
  }, [items]);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (
        scopeFilter !== "all" &&
        `${item.nodeId ?? "local"}::${item.root}` !== scopeFilter
      ) {
        return false;
      }
      if (!q) return true;
      return (
        item.task.title.toLowerCase().includes(q) ||
        item.task.id.toLowerCase().includes(q) ||
        item.workspaceName.toLowerCase().includes(q) ||
        (item.run?.detail ?? "").toLowerCase().includes(q)
      );
    });
  }, [items, scopeFilter, searchQuery]);

  const grouped = useMemo(() => {
    const buckets: Record<BucketKey, UnifiedInboxItem[]> = {
      failed: [],
      needsYou: [],
      running: [],
      done: [],
      todo: [],
    };
    for (const item of filtered) {
      buckets[classifyItem(item)].push(item);
    }
    return buckets;
  }, [filtered]);

  const visibleKeySet = useMemo(
    () => new Set(filtered.filter((it) => !it.nodeId).map((it) => itemKey(it))),
    [filtered],
  );

  const selectedLocalItems = useMemo(
    () => filtered.filter((it) => !it.nodeId && selectedKeys.has(itemKey(it))),
    [filtered, selectedKeys],
  );

  const safeAcceptLocalItems = useMemo(
    () => selectedLocalItems.filter((it) => it.run?.state === "done"),
    [selectedLocalItems],
  );

  // 自动清理已消失/被筛选隐藏的旧选择，防止对不可见任务误操作
  useEffect(() => {
    setSelectedKeys((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const k of prev) {
        if (visibleKeySet.has(k)) next.add(k);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [visibleKeySet]);

  const toggleSelectKey = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSelectBucket = (list: UnifiedInboxItem[]) => {
    const localKeys = list.filter((it) => !it.nodeId).map((it) => itemKey(it));
    if (localKeys.length === 0) return;
    setSelectedKeys((prev) => {
      const allSelected = localKeys.every((k) => prev.has(k));
      const next = new Set(prev);
      if (allSelected) {
        for (const k of localKeys) next.delete(k);
      } else {
        for (const k of localKeys) next.add(k);
      }
      return next;
    });
  };

  const runBatch = async (
    action: "pause" | "requeue" | "accept" | "assign",
    agentId?: string | null,
  ) => {
    const targets =
      action === "accept" ? safeAcceptLocalItems : selectedLocalItems;
    if (targets.length === 0 || batchBusy) return;
    setBatchBusy(true);
    try {
      const res = await superAgentApi.batchAction(
        targets.map((it) => ({
          root: it.root,
          taskId: it.task.id,
          ...(action === "accept" && it.run
            ? {
                expected: {
                  updatedAt: it.run.updatedAt,
                  fingerprint: it.task.fingerprint,
                  unsentNotes: 0,
                },
              }
            : {}),
        })),
        action,
        agentId,
      );
      if (res.failed.length > 0) {
        const preview = res.failed
          .slice(0, 3)
          .map((f) => `${f.taskId}: ${f.error}`)
          .join("；");
        toast.warning(
          `成功 ${res.okCount} 项，失败 ${res.failed.length} 项（${preview}）`,
        );
      } else if (
        action === "accept" &&
        selectedLocalItems.length > targets.length
      ) {
        toast.success(
          `已通过 ${res.okCount} 项已完成任务，跳过 ${selectedLocalItems.length - targets.length} 项未完成/失败任务`,
        );
      } else {
        toast.success(`已批量处理 ${res.okCount} 项任务`);
      }
      setSelectedKeys(new Set());
      setBatchAssignBot(null);
      await load(true);
    } catch (err) {
      toast.error(taskErrorMessage(err, t));
    } finally {
      setBatchBusy(false);
    }
  };

  const runQuickAction = async (
    item: UnifiedInboxItem,
    action: "pause" | "requeue" | "accept",
  ) => {
    if (item.nodeId || batchBusy) return;
    setBatchBusy(true);
    try {
      const res = await superAgentApi.batchAction(
        [
          {
            root: item.root,
            taskId: item.task.id,
            ...(action === "accept" && item.run
              ? {
                  expected: {
                    updatedAt: item.run.updatedAt,
                    fingerprint: item.task.fingerprint,
                    unsentNotes: 0,
                  },
                }
              : {}),
          },
        ],
        action,
      );
      if (res.failed.length > 0) {
        toast.error(res.failed[0].error);
      } else {
        const label = item.task.title.trim() || item.task.id;
        toast.success(
          action === "requeue"
            ? `已重排「${label}」`
            : action === "pause"
              ? `已暂停「${label}」`
              : `已通过「${label}」`,
        );
        await load(true);
      }
    } catch (err) {
      toast.error(taskErrorMessage(err, t));
    } finally {
      setBatchBusy(false);
    }
  };

  const fetchDetail = async (item: UnifiedInboxItem): Promise<TaskDetail> => {
    if (!item.nodeId) return await tasksApi.detail(item.root, item.task.id);
    const res = await netApi.peerCall<{ detail: TaskDetail }>(
      item.nodeId,
      "task.read",
      { root: item.root, taskId: item.task.id },
      15_000,
    );
    return res.detail;
  };

  const openItem = async (item: UnifiedInboxItem) => {
    const seq = ++detailSeqRef.current;
    const key = itemKey(item);
    setSelectedItem(item);
    try {
      const next = await fetchDetail(item);
      if (seq !== detailSeqRef.current || selectedKeyRef.current !== key)
        return;
      setDetail(next);
    } catch (err) {
      if (seq !== detailSeqRef.current || selectedKeyRef.current !== key)
        return;
      toast.error(taskErrorMessage(err, t));
      // 保留抽屉状态以便用户重试或手动关闭，避免点开即闪退。
      setDetail(null);
    }
  };

  const reloadDetailAndList = async (item: UnifiedInboxItem) => {
    const seq = ++detailSeqRef.current;
    const key = itemKey(item);
    await load(true);
    try {
      const next = await fetchDetail(item);
      if (seq !== detailSeqRef.current || selectedKeyRef.current !== key)
        return;
      setDetail(next);
    } catch {
      if (seq !== detailSeqRef.current || selectedKeyRef.current !== key)
        return;
      setDetail(null);
      setSelectedItem(null);
    }
  };

  const runAction = async (fn: () => Promise<void>) => {
    if (detailBusy) return;
    setDetailBusy(true);
    try {
      await fn();
    } catch (err) {
      toast.error(taskErrorMessage(err, t));
    } finally {
      setDetailBusy(false);
    }
  };

  const activeRun = useMemo(() => {
    if (!selectedItem || !detail) return undefined;
    const match = items.find(
      (it) =>
        it.nodeId === selectedItem.nodeId &&
        it.root === selectedItem.root &&
        it.task.id === detail.task.id,
    );
    return match?.run ?? selectedItem.run ?? undefined;
  }, [detail, items, selectedItem]);

  const activeNodeKey = selectedItem?.nodeId ?? "__local__";

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      <AppPageHeader
        title={
          headerTitle ?? (
            <span className="inline-flex items-center gap-2">
              <ListChecks aria-hidden className="h-4 w-4 text-fg-2" />
              <span>收件箱</span>
              {remoteNodes.length > 0 && (
                <span className="rounded-full bg-subtle px-2 py-0.5 text-[10.5px] font-normal text-fg-3">
                  本机 + {remoteNodes.length} 台远端
                </span>
              )}
            </span>
          )
        }
        actions={
          <Button
            variant="ghost"
            size="compact"
            disabled={refreshing}
            onClick={() => void load(true)}
            aria-label={t("taskStart.refresh")}
          >
            <RefreshCw
              className={cn("h-3.5 w-3.5", refreshing && "animate-spin")}
            />
            <span>{t("taskStart.refresh")}</span>
          </Button>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        <div className="mx-auto max-w-4xl space-y-4">
          {recent.length > 0 && (
            <nav
              aria-label={t("recentProjects.title")}
              className="flex flex-wrap items-center gap-2"
            >
              <span className="text-xs text-fg-2">
                {t("recentProjects.title")}
              </span>
              {recent.map(({ root, name, tab }) => (
                <Button
                  key={root}
                  size="compact"
                  variant="outline"
                  className="min-w-0 max-w-full"
                  title={root}
                  onClick={() => onOpenWorkspace(root, tab)}
                >
                  <span className="max-w-40 truncate">{name}</span>
                  <span className="text-fg-2">
                    {t(`recentProjects.${tab}`)}
                  </span>
                </Button>
              ))}
            </nav>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {onCreateTask && (
              <Button size="compact" onClick={onCreateTask}>
                {t(hasProjects ? "taskStart.create" : "taskStart.choose")}
              </Button>
            )}
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t("taskStart.search")}
              aria-label={t("taskStart.searchLabel")}
              className="h-8 min-w-[220px] flex-1 rounded-control border border-border bg-surface px-2.5 text-[12px] text-fg-1 placeholder:text-fg-3 focus:border-border-strong focus:outline-none"
            />
            {selectedLocalItems.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 rounded-control border border-action bg-action-soft px-2 py-1 text-[11.5px]">
                <span className="font-medium text-action">
                  已选 {selectedLocalItems.length} 项
                </span>
                <Button
                  size="compact"
                  variant="ghost"
                  disabled={batchBusy}
                  onClick={() => void runBatch("requeue")}
                >
                  批量重排
                </Button>
                <Button
                  size="compact"
                  variant="ghost"
                  disabled={batchBusy}
                  onClick={() => void runBatch("pause")}
                >
                  批量暂停
                </Button>
                <Button
                  size="compact"
                  variant="ghost"
                  disabled={batchBusy || safeAcceptLocalItems.length === 0}
                  title={
                    safeAcceptLocalItems.length === 0
                      ? "仅可批量通过已完成（done）任务"
                      : undefined
                  }
                  onClick={() => setConfirmBatchAccept(true)}
                >
                  批量通过
                  {safeAcceptLocalItems.length > 0 &&
                  safeAcceptLocalItems.length < selectedLocalItems.length
                    ? `（${safeAcceptLocalItems.length}）`
                    : ""}
                </Button>
                <div className="w-36">
                  <BotCombobox
                    bots={agentsByNode.__local__ ?? []}
                    value={batchAssignBot}
                    placeholder="批量指派…"
                    allowEmpty={false}
                    className="h-6 text-[11px]"
                    onChange={(aid) => {
                      if (aid) {
                        setBatchAssignBot(aid);
                        void runBatch("assign", aid);
                      }
                    }}
                  />
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedKeys(new Set())}
                  className="px-1 text-fg-3 hover:text-fg-1"
                >
                  取消
                </button>
              </div>
            )}
          </div>
          {filterOptions.length > 1 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setScopeFilter("all")}
                className={cn(
                  "rounded-full px-2.5 py-1 text-[11.5px] transition-colors",
                  scopeFilter === "all"
                    ? "bg-selected font-medium text-fg-1"
                    : "text-fg-3 hover:bg-subtle hover:text-fg-1",
                )}
              >
                全部 ({items.length})
              </button>
              {filterOptions.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => setScopeFilter(opt.key)}
                  className={cn(
                    "rounded-full px-2.5 py-1 text-[11.5px] transition-colors",
                    scopeFilter === opt.key
                      ? "bg-selected font-medium text-fg-1"
                      : "text-fg-3 hover:bg-subtle hover:text-fg-1",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          {loading ? (
            <div className="py-16 text-center text-caption text-fg-3">
              {t("tasks.loading")}
            </div>
          ) : filtered.length === 0 ? (
            <div className="py-16 text-center text-caption text-fg-3">
              {items.length > 0 ? (
                t("taskStart.noResults")
              ) : (
                <div className="mx-auto max-w-sm space-y-3">
                  <p className="text-sm font-medium text-fg-1">
                    {t("taskStart.empty")}
                  </p>
                  <p className="leading-5 text-fg-2">{t("firstSteps.path")}</p>
                  {onOpenGuide && (
                    <Button
                      variant="outline"
                      size="compact"
                      onClick={onOpenGuide}
                    >
                      {t("featureGuide.title")}
                    </Button>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              {BUCKET_ORDER.map((bucketKey) => {
                const list = grouped[bucketKey];
                if (list.length === 0) return null;
                const meta = BUCKET_META[bucketKey];
                const bucketLabel = t(`taskStart.${bucketKey}`, {
                  defaultValue: meta.label,
                });
                const isOpen = openBuckets[bucketKey];
                return (
                  <section
                    key={bucketKey}
                    aria-label={bucketLabel}
                    className="rounded-panel border border-border bg-surface"
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setOpenBuckets((prev) => ({
                          ...prev,
                          [bucketKey]: !prev[bucketKey],
                        }))
                      }
                      className="flex w-full items-center justify-between px-3.5 py-2.5 text-left"
                    >
                      <span className="inline-flex items-center gap-2 text-[12.5px] font-medium text-fg-1">
                        <span
                          aria-hidden
                          className={cn("size-2 rounded-full", meta.dotClass)}
                        />
                        <span>{bucketLabel}</span>
                        <span className="tabular-nums text-[11.5px] font-normal text-fg-3">
                          {list.length}
                        </span>
                      </span>
                      <ChevronRight
                        aria-hidden
                        className={cn(
                          "h-3.5 w-3.5 text-fg-3 transition-transform",
                          isOpen ? "rotate-90" : "rotate-0",
                        )}
                      />
                    </button>

                    {isOpen && (
                      <ul className="m-0 list-none divide-y divide-border border-t border-border p-0">
                        {list.some((it) => !it.nodeId) && (
                          <li className="flex items-center justify-between bg-subtle px-3.5 py-1.5 text-[11px] text-fg-3">
                            <label className="inline-flex cursor-pointer items-center gap-2">
                              <input
                                type="checkbox"
                                checked={list
                                  .filter((it) => !it.nodeId)
                                  .every((it) => selectedKeys.has(itemKey(it)))}
                                onChange={() => toggleSelectBucket(list)}
                                className="h-3.5 w-3.5 rounded border-border accent-action"
                              />
                              <span>全选本组本机任务</span>
                            </label>
                          </li>
                        )}
                        {list.map((item) => {
                          const owner = resolveOwnerLabel(item, agentsByNode);
                          const key = itemKey(item);
                          const checked = selectedKeys.has(key);
                          return (
                            <li
                              key={key}
                              className={cn(
                                "group flex items-center gap-3 px-3.5 py-2.5 transition-colors hover:bg-subtle",
                                checked && "bg-action-soft",
                              )}
                            >
                              {!item.nodeId && (
                                <input
                                  type="checkbox"
                                  aria-label={`选择 ${item.task.id}`}
                                  checked={checked}
                                  onChange={() => toggleSelectKey(key)}
                                  className="h-3.5 w-3.5 shrink-0 accent-action"
                                />
                              )}
                              <button
                                type="button"
                                onClick={() => void openItem(item)}
                                className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                              >
                                <span className="shrink-0 font-mono text-[11px] text-fg-3">
                                  {item.task.id}
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className="flex items-center gap-1.5">
                                    <span className="truncate text-[13px] text-fg-1">
                                      {item.task.title}
                                    </span>
                                    {item.run?.state === "queued" && (
                                      <span className="shrink-0 rounded bg-warning-soft px-1.5 py-0 text-[10px] font-medium text-warning-text">
                                        排队中
                                        {item.run.attempts > 0
                                          ? ` · 已试 ${item.run.attempts} 次`
                                          : ""}
                                      </span>
                                    )}
                                    {item.run?.state === "paused" && (
                                      <span className="shrink-0 rounded bg-subtle px-1.5 py-0 text-[10px] font-medium text-fg-3">
                                        已暂停
                                      </span>
                                    )}
                                    {(item.run?.state === "working" ||
                                      item.run?.state === "dispatched") && (
                                      <span className="shrink-0 rounded bg-action-soft px-1.5 py-0 text-[10px] font-medium text-action">
                                        运行中
                                      </span>
                                    )}
                                  </span>
                                  {item.run?.detail &&
                                    (item.run.state === "failed" ||
                                      item.run.state === "needs-you" ||
                                      item.run.state === "queued" ||
                                      item.run.state === "paused") && (
                                      <span
                                        className={cn(
                                          "block truncate text-[11px]",
                                          item.run.state === "failed"
                                            ? "text-danger-text"
                                            : item.run.state === "needs-you"
                                              ? "text-warning-text"
                                              : "text-fg-3",
                                        )}
                                      >
                                        {item.run.detail}
                                      </span>
                                    )}
                                </span>
                                <span className="shrink-0 rounded bg-subtle px-1.5 py-0.5 text-[10.5px] text-fg-3">
                                  {item.workspaceName}
                                </span>
                                {item.nodeName && (
                                  <span className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px] text-fg-2">
                                    {item.nodeName}
                                  </span>
                                )}
                                {owner && (
                                  <span className="hidden shrink-0 text-[11.5px] text-fg-2 sm:inline">
                                    {owner}
                                  </span>
                                )}
                              </button>
                              {!item.nodeId && (
                                <span className="flex shrink-0 items-center gap-1">
                                  {(item.run?.state === "failed" ||
                                    item.run?.state === "paused") && (
                                    <button
                                      type="button"
                                      disabled={batchBusy}
                                      onClick={() =>
                                        void runQuickAction(item, "requeue")
                                      }
                                      className="rounded border border-border bg-surface px-1.5 py-0.5 text-[10.5px] text-fg-2 transition-colors hover:border-action hover:text-action disabled:opacity-50"
                                    >
                                      重试
                                    </button>
                                  )}
                                  {(item.run?.state === "working" ||
                                    item.run?.state === "dispatched" ||
                                    item.run?.state === "queued") && (
                                    <button
                                      type="button"
                                      disabled={batchBusy}
                                      onClick={() =>
                                        void runQuickAction(item, "pause")
                                      }
                                      className="rounded border border-border bg-surface px-1.5 py-0.5 text-[10.5px] text-fg-2 transition-colors hover:border-border-strong hover:text-fg-1 disabled:opacity-50"
                                    >
                                      暂停
                                    </button>
                                  )}
                                  {item.run?.state === "done" && (
                                    <button
                                      type="button"
                                      disabled={batchBusy}
                                      onClick={() =>
                                        void runQuickAction(item, "accept")
                                      }
                                      className="rounded border border-border bg-surface px-1.5 py-0.5 text-[10.5px] text-success-text transition-colors hover:border-success disabled:opacity-50"
                                    >
                                      通过
                                    </button>
                                  )}
                                  {item.run?.state === "needs-you" && (
                                    <button
                                      type="button"
                                      onClick={() => void openItem(item)}
                                      className="rounded border border-border bg-surface px-1.5 py-0.5 text-[10.5px] text-warning-text transition-colors hover:border-border-strong"
                                    >
                                      审阅
                                    </button>
                                  )}
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  if (item.nodeId && item.nodeName) {
                                    onOpenRemoteWorkspace?.(
                                      item.nodeId,
                                      item.nodeName,
                                      item.root,
                                    );
                                  } else {
                                    onOpenWorkspace(
                                      item.root,
                                      item.task.worktree ? "review" : "board",
                                    );
                                  }
                                }}
                                title="打开工作区"
                                aria-label={`打开工作区 ${item.workspaceName}`}
                                className="shrink-0 rounded p-1 text-fg-3 opacity-0 transition-opacity hover:bg-surface hover:text-fg-1 group-hover:opacity-100"
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </section>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <TaskDetailSheet
        detail={detail}
        statuses={selectedItem?.statuses ?? []}
        defaultStatus={selectedItem?.defaultStatus ?? null}
        busy={detailBusy}
        run={activeRun}
        agents={agentsByNode[activeNodeKey] ?? []}
        allowedAgents={allowedByNode[activeNodeKey] ?? []}
        repoRoot={selectedItem?.nodeId ? null : (selectedItem?.root ?? null)}
        onClose={() => {
          setDetail(null);
          setSelectedItem(null);
        }}
        onSetStatus={(status) => {
          if (!selectedItem || !detail) return;
          void runAction(async () => {
            if (!selectedItem.nodeId) {
              await tasksApi.setStatus(
                selectedItem.root,
                detail.task.id,
                status,
                detail.task.fingerprint,
              );
            } else {
              await netApi.remoteTaskUpdateStatus({
                nodeId: selectedItem.nodeId,
                root: selectedItem.root,
                taskId: detail.task.id,
                status,
                expectedFingerprint: detail.task.fingerprint,
              });
            }
            await reloadDetailAndList(selectedItem);
          });
        }}
        onSetSchedule={(recurrence, schedule) => {
          if (!selectedItem || !detail) return;
          void runAction(async () => {
            if (!selectedItem.nodeId) {
              await tasksApi.setSchedule(
                selectedItem.root,
                detail.task.id,
                recurrence,
                schedule,
                detail.task.fingerprint,
              );
            } else {
              await netApi.peerCall(selectedItem.nodeId, "task.set_schedule", {
                root: selectedItem.root,
                taskId: detail.task.id,
                recurrence,
                schedule,
                fingerprint: detail.task.fingerprint,
              });
            }
            await reloadDetailAndList(selectedItem);
          });
        }}
        onArchive={() => {
          if (!selectedItem || !detail) return;
          void runAction(async () => {
            if (!selectedItem.nodeId) {
              await tasksApi.archive(
                selectedItem.root,
                detail.task.id,
                detail.task.fingerprint,
              );
            } else {
              await netApi.peerCall(selectedItem.nodeId, "task.archive", {
                root: selectedItem.root,
                taskId: detail.task.id,
                fingerprint: detail.task.fingerprint,
              });
            }
            setDetail(null);
            setSelectedItem(null);
            await load(true);
            toast.success(t("tasks.archived"));
          });
        }}
        onRevealArtifact={(path, taskId) => {
          if (!selectedItem) return;
          if (selectedItem.nodeId) {
            toast.info("暂不支持在远端节点打开文件夹");
            return;
          }
          void tasksApi
            .revealArtifact(selectedItem.root, path, taskId ?? detail?.task.id)
            .catch((error) => toast.error(taskErrorMessage(error, t)));
        }}
        onRevealPath={(path) => {
          if (selectedItem?.nodeId) return;
          void tasksApi.revealArtifact(path, ".");
        }}
        onAutoStart={() => {
          if (!selectedItem || !detail) return;
          void runAction(async () => {
            if (!selectedItem.nodeId) {
              await superAgentApi.start(selectedItem.root, detail.task.id);
            } else {
              await netApi.peerCall(selectedItem.nodeId, "router.start", {
                root: selectedItem.root,
                taskId: detail.task.id,
              });
            }
            toast.success(t("tasks.router.started"));
            await reloadDetailAndList(selectedItem);
          });
        }}
        onEnableAndStart={
          selectedItem && !selectedItem.nodeId
            ? (agentId) => {
                if (!selectedItem || !detail) return;
                void runAction(async () => {
                  const latest = await superAgentApi.settings();
                  const nextPatch = withAgentEnabled(latest, agentId, true);
                  const saved = await superAgentApi.saveSettings({
                    ...latest,
                    ...nextPatch,
                  });
                  setAllowedByNode((prev) => ({
                    ...prev,
                    __local__: saved.workerApps ?? [],
                  }));
                  await superAgentApi.start(selectedItem.root, detail.task.id);
                  toast.success(t("tasks.router.started"));
                  await reloadDetailAndList(selectedItem);
                });
              }
            : undefined
        }
        onAutoPause={() => {
          if (!selectedItem || !detail) return;
          void runAction(async () => {
            if (!selectedItem.nodeId) {
              await superAgentApi.pause(selectedItem.root, detail.task.id);
            } else {
              await netApi.peerCall(selectedItem.nodeId, "router.pause", {
                root: selectedItem.root,
                taskId: detail.task.id,
              });
            }
            await reloadDetailAndList(selectedItem);
          });
        }}
        onAutoResume={() => {
          if (!selectedItem || !detail) return;
          void runAction(async () => {
            if (!selectedItem.nodeId) {
              await superAgentApi.resume(selectedItem.root, detail.task.id);
            } else {
              await netApi.peerCall(selectedItem.nodeId, "router.resume", {
                root: selectedItem.root,
                taskId: detail.task.id,
              });
            }
            await reloadDetailAndList(selectedItem);
          });
        }}
        onAutoForceEnd={() => {
          if (!selectedItem || !detail) return;
          void runAction(async () => {
            if (!selectedItem.nodeId) {
              await superAgentApi.forceEnd(selectedItem.root, detail.task.id);
            } else {
              await netApi.peerCall(selectedItem.nodeId, "router.force_end", {
                root: selectedItem.root,
                taskId: detail.task.id,
              });
            }
            await reloadDetailAndList(selectedItem);
          });
        }}
        onAssign={(agentId, start) => {
          if (!selectedItem || !detail) return;
          void runAction(async () => {
            if (!selectedItem.nodeId) {
              await superAgentApi.assign(
                selectedItem.root,
                detail.task.id,
                agentId,
                start,
                detail.task.fingerprint,
              );
            } else {
              const res = await netApi.peerCall<{ startError?: string | null }>(
                selectedItem.nodeId,
                "router.assign",
                {
                  root: selectedItem.root,
                  taskId: detail.task.id,
                  agentId,
                  start,
                  fingerprint: detail.task.fingerprint,
                },
              );
              if (res?.startError) {
                toast.warning(`已指派但自动启动失败：${res.startError}`);
              }
            }
            await reloadDetailAndList(selectedItem);
          });
        }}
        onResolve={(decision: RouterHumanDecision) => {
          if (!selectedItem || !detail || !activeRun) return;
          void runAction(async () => {
            if (!selectedItem.nodeId) {
              await superAgentApi.resolve(
                selectedItem.root,
                detail.task.id,
                decision,
                activeRun.updatedAt,
                detail.task.fingerprint,
              );
            } else {
              await netApi.peerCall(selectedItem.nodeId, "router.resolve", {
                root: selectedItem.root,
                taskId: detail.task.id,
                decision,
                expectedUpdatedAt: activeRun.updatedAt,
                fingerprint: detail.task.fingerprint,
              });
            }
            await reloadDetailAndList(selectedItem);
          });
        }}
        onUnlink={(sessionId) => {
          if (!selectedItem || !detail || selectedItem.nodeId) return;
          void runAction(async () => {
            await tasksApi.unlinkSession(
              selectedItem.root,
              detail.task.id,
              sessionId,
            );
            await reloadDetailAndList(selectedItem);
          });
        }}
      />
      <ConfirmDialog
        isOpen={confirmBatchAccept}
        title="批量通过已完成任务？"
        message={
          selectedLocalItems.length > safeAcceptLocalItems.length
            ? `将通过 ${safeAcceptLocalItems.length} 项已完成（done）任务，并自动跳过 ${selectedLocalItems.length - safeAcceptLocalItems.length} 项失败/待确认/执行中任务。`
            : `将通过 ${safeAcceptLocalItems.length} 项已完成（done）任务。`
        }
        confirmText="确认批量通过"
        cancelText="取消"
        onConfirm={() => {
          setConfirmBatchAccept(false);
          void runBatch("accept");
        }}
        onCancel={() => setConfirmBatchAccept(false)}
      />
    </div>
  );
}
