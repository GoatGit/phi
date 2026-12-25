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
import { withAgentEnabled } from "./agentSettings";
import { TaskDetailSheet } from "./TaskDetailSheet";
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
import { netApi } from "@/lib/api/net";
import { shortMachineName } from "@/hooks/useRemoteNodes";
import { cn } from "@/lib/utils";

type BucketKey = "needsYou" | "running" | "done" | "todo";

interface UnifiedInboxItem extends InboxTaskItem {
  nodeId: string | null;
  nodeName: string | null;
}

function classifyItem(item: UnifiedInboxItem): BucketKey {
  const state = item.run?.state ?? "idle";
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
  needsYou: {
    label: "待我确认",
    dotClass: "bg-warning-text",
    defaultOpen: true,
  },
  running: {
    label: "执行中",
    dotClass: "bg-action motion-safe:animate-pulse",
    defaultOpen: true,
  },
  done: {
    label: "已完成待看",
    dotClass: "bg-fg-3",
    defaultOpen: true,
  },
  todo: {
    label: "待办",
    dotClass: "bg-border-strong",
    defaultOpen: false,
  },
};

const BUCKET_ORDER: BucketKey[] = ["needsYou", "running", "done", "todo"];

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
  remoteNodes = [],
  onOpenWorkspace,
  onOpenRemoteWorkspace,
  onInboxChanged,
}: {
  remoteNodes?: Array<{ nodeId: string; displayName: string }>;
  onOpenWorkspace: (root: string, tab?: "board" | "review") => void;
  onOpenRemoteWorkspace?: (
    nodeId: string,
    nodeName: string,
    root: string,
  ) => void;
  onInboxChanged?: (attentionCount: number) => void;
}) {
  const { t } = useTranslation();
  const [items, setItems] = useState<UnifiedInboxItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [scopeFilter, setScopeFilter] = useState<string>("all");
  const [agentsByNode, setAgentsByNode] = useState<
    Record<string, RouterAgent[]>
  >({});
  const [allowedByNode, setAllowedByNode] = useState<Record<string, string[]>>(
    {},
  );
  const [openBuckets, setOpenBuckets] = useState<Record<BucketKey, boolean>>({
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
          return b === "needsYou" || b === "running";
        }).length;
        onInboxChanged?.(attention);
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
    [onInboxChanged, remoteNodeKey, t],
  );

  useEffect(() => {
    void load(false);
    const timer = window.setInterval(() => {
      if (!document.hidden) void load(true);
    }, 10_000);
    return () => window.clearInterval(timer);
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
    if (scopeFilter === "all") return items;
    return items.filter(
      (item) => `${item.nodeId ?? "local"}::${item.root}` === scopeFilter,
    );
  }, [items, scopeFilter]);

  const grouped = useMemo(() => {
    const buckets: Record<BucketKey, UnifiedInboxItem[]> = {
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
      setSelectedItem(null);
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
          <span className="inline-flex items-center gap-2">
            <ListChecks aria-hidden className="h-4 w-4 text-fg-2" />
            <span>收件箱</span>
            {remoteNodes.length > 0 && (
              <span className="rounded-full bg-subtle px-2 py-0.5 text-[10.5px] font-normal text-fg-3">
                本机 + {remoteNodes.length} 台远端
              </span>
            )}
          </span>
        }
        actions={
          <Button
            variant="ghost"
            size="compact"
            disabled={refreshing}
            onClick={() => void load(true)}
            aria-label="刷新"
          >
            <RefreshCw
              className={cn("h-3.5 w-3.5", refreshing && "animate-spin")}
            />
            <span>刷新</span>
          </Button>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        <div className="mx-auto max-w-4xl space-y-4">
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
              当前没有需要处理的任务
            </div>
          ) : (
            <div className="space-y-3">
              {BUCKET_ORDER.map((bucketKey) => {
                const list = grouped[bucketKey];
                if (list.length === 0) return null;
                const meta = BUCKET_META[bucketKey];
                const isOpen = openBuckets[bucketKey];
                return (
                  <section
                    key={bucketKey}
                    aria-label={meta.label}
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
                        <span>{meta.label}</span>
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
                        {list.map((item) => {
                          const owner = resolveOwnerLabel(item, agentsByNode);
                          return (
                            <li
                              key={itemKey(item)}
                              className="group flex items-center gap-3 px-3.5 py-2.5 transition-colors hover:bg-subtle/60"
                            >
                              <button
                                type="button"
                                onClick={() => void openItem(item)}
                                className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                              >
                                <span className="shrink-0 font-mono text-[11px] text-fg-3">
                                  {item.task.id}
                                </span>
                                <span className="min-w-0 flex-1 truncate text-[13px] text-fg-1">
                                  {item.task.title}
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
        repoRoot={selectedItem?.root ?? null}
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
        onRevealArtifact={(path) => {
          if (!selectedItem || selectedItem.nodeId) return;
          void tasksApi.revealArtifact(selectedItem.root, path);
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
    </div>
  );
}
