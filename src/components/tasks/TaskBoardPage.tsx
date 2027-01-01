import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { deferAfterMenuClose } from "@/components/bots/taskCommands";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useTranslation } from "react-i18next";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCorners,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import {
  Check,
  ChevronDown,
  Clock,
  FolderMinus,
  FolderPlus,
  GripVertical,
  MessageSquare,
  Paperclip,
  RefreshCw,
  Repeat,
  SquareKanban,
  Trash2,
} from "@/components/icons/phiIconSet";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { taskSpecsApi, type TaskSpec } from "@/lib/api/taskSpecs";
import { subscribeRouterUpdated } from "@/lib/routerEvents";
import { patternLabel, triggerLabel } from "@/components/bots/taskCommands";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { HoverTip } from "@/components/ui/hover-tip";
import { fieldClass } from "@/components/ui/input";
import { Notice } from "@/components/ui/notice";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { PluginGuide } from "@/components/plugins/PluginGlyph";
import { pluginCardPageClass } from "@/components/plugins/pluginPage";
import { settingsApi } from "@/lib/api/settings";
import {
  taskErrorMessage,
  tasksApi,
  type NewTaskInput,
  type TaskBoard,
  type TaskCard,
  type TaskDetail,
  type TaskWorkspace,
} from "@/lib/api/tasks";
import {
  superAgentApi,
  type RouterAgent,
  type RouterRunState,
  type RouterTaskRun,
} from "@/lib/api/superAgent";
import { sessionsApi } from "@/lib/api/sessions";
import { useRouterStatus } from "@/hooks/useRouterStatus";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { AgentFlowView } from "./AgentFlowView";
import { AutoRouterPanel, RouterAgentDialog } from "./AutoRouterPanel";
import { ReviewQueue } from "./ReviewQueue";
import { RunStateBadge } from "./RunStateBadge";
import { stalledMinutesLabel } from "@/lib/contextBudget";
import {
  blankAgent,
  resolveRouterAgents,
  withAgentAvatar,
  withAgentDeleted,
  withAgentEnabled,
  withAgentSaved,
} from "./agentSettings";
import { nextRunHint, scheduleLabel } from "./schedule";
import { NewTaskComposer, type NewTaskTiming } from "./TaskComposer";
import { TaskDetailSheet } from "./TaskDetailSheet";

const ROOT_STORAGE_KEY = "phi.task.workspace";
/**
 * 看板自己会变：worker 改卡片、调度器挪列、排期到点。
 * 20 秒读一次文件，比盯着界面的人眼快，也不会把磁盘扫热。
 */
const BOARD_REFRESH_MS = 20_000;

interface TaskBoardPageProps {
  /** 能开本地终端会话的应用（为空表示当前平台不支持） */
  terminalApps: string[];
  /**
   * 在指定应用、指定目录开一个会话，返回会话 ID。
   *
   * 看板自己不再用它：讨论由 Router 承接（不开终端），普通任务开工走后端
   * `router_start_task`。宿主这份能力仍可能被其他页面用。
   */
  onStartSession: (
    root: string,
    appId: string,
    argumentsText?: string,
  ) => Promise<string>;
  /** 作为插件中心的一个页签嵌入：不再画自己的页头，操作行放进内容顶部 */
  embedded?: boolean;
  /** 打开一个已经存在的会话；后台派发的 worker 不会自己出现在界面上 */
  onOpenSession: (appId: string, sessionId: string) => Promise<boolean>;
  /**
   * 打开这次运行的 worker。
   *
   * 与 `onOpenSession` 分开是因为 worker 不一定在 phi 的终端表里：跑在 zellij
   * 里的 worker 要现开一个查看器挂上去，跑完了也还能看。返回 false 表示接不上。
   */
  onOpenWorker: (root: string, taskId: string) => Promise<boolean>;
  /** 后端当前确实持有的会话 id，用来区分「还能打开」与「会话已结束」 */
  liveSessionIds: string[];
  /** 由外部工作区工作台锁定当前目录：隐藏看板自带的仓库下拉切换器。 */
  controlledRoot?: string | null;
  /** 由外部工作区页签强制指定视图（例如工作区的「审阅」大页签）。 */
  controlledViewMode?: "board" | "agents" | "review";
  /** 非受控时的初始视图（工作区「看板」页签默认落简洁列视图 "board"，插件中心保持 "agents"）。 */
  defaultViewMode?: "board" | "agents";
  /** 在工作区「看板」大页签下隐藏子切换里的「审阅」，避免双份入口。 */
  hideReviewInSwitch?: boolean;
  /** 隐藏底部「这个插件做什么」说明条（嵌入工作区页面时避免旧插件痕迹干扰）。 */
  hidePluginGuide?: boolean;
  /** 初始化或移除工作区后通知外层侧栏刷新列表。 */
  onWorkspacesChanged?: () => void;
}

function readStoredRoot() {
  try {
    return localStorage.getItem(ROOT_STORAGE_KEY);
  } catch {
    return null;
  }
}

/**
 * 任务看板：直接读仓库里的 Backlog.md 任务文件。
 *
 * 阶段一只做三件事——看板、把任务变成终端会话、把会话与用量回挂到任务。
 * 任务本身永远是用户仓库里的 markdown，phi 不替它建第二份数据。
 * 入口在插件中心（`plugin:task-board`），不再占用侧栏一级导航。
 *
 * 讨论不在这里开终端：它是跟 Router 的对话，在卡片详情页的输入框与 timeline 里。
 */
export function TaskBoardPage({
  terminalApps,
  embedded = false,
  onOpenSession,
  onOpenWorker,
  liveSessionIds,
  controlledRoot,
  controlledViewMode,
  defaultViewMode = "board",
  hideReviewInSwitch = false,
  hidePluginGuide = false,
  onWorkspacesChanged,
}: TaskBoardPageProps) {
  const { t } = useTranslation();
  const isControlledRoot = controlledRoot !== undefined;
  const [workspaces, setWorkspaces] = useState<TaskWorkspace[]>([]);
  const [activeRoot, setActiveRoot] = useState<string | null>(() =>
    controlledRoot !== undefined ? controlledRoot : readStoredRoot(),
  );
  const [board, setBoard] = useState<TaskBoard | null>(null);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [allTaskSpecs, setAllTaskSpecs] = useState<TaskSpec[]>([]);
  const [specBusyId, setSpecBusyId] = useState<string | null>(null);
  const [showAllSpecs, setShowAllSpecs] = useState(false);
  const [showHistoricalOnce, setShowHistoricalOnce] = useState(false);
  const [deleteSpecTarget, setDeleteSpecTarget] = useState<TaskSpec | null>(
    null,
  );
  const [specsByBoardTask, setSpecsByBoardTask] = useState<
    Map<string, TaskSpec>
  >(() => new Map());
  const [boardFilter, setBoardFilter] = useState<
    "all" | "needs_you" | "timer" | "signal" | "arena" | "relay"
  >("all");
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [initTarget, setInitTarget] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<string | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<TaskCard | null>(null);
  /** 待确认关掉的讨论卡：删文件不可撤销，先问一句 */
  const [discardTarget, setDiscardTarget] = useState<TaskCard | null>(null);
  const [dragging, setDragging] = useState<TaskCard | null>(null);
  /** 刚派生出的讨论卡：详情打开后自动聚焦输入框 */
  const [focusDiscussion, setFocusDiscussion] = useState(false);
  /** 从看板建完卡后，第一句已经替用户发出去了：还在等 Router 回那一句 */
  const [replyingTask, setReplyingTask] = useState<{
    taskId: string;
    message: string;
  } | null>(null);
  const router = useRouterStatus(activeRoot);
  const liveSessions = useMemo(() => new Set(liveSessionIds), [liveSessionIds]);
  /**
   * 默认落在「智能体」视图：智能体是这套看板的一级单元，看板（阶段列）是另一种读法。
   *
   * 这个状态不落盘，也不跨会话记忆：每次进来先看到的是「这队人现在手上有什么」。
   */
  const [internalViewMode, setViewMode] = useState<
    "board" | "agents" | "review"
  >(defaultViewMode);
  const viewMode = controlledViewMode ?? internalViewMode;
  const [agentEditor, setAgentEditor] = useState<{
    agent: RouterAgent;
    isNew: boolean;
  } | null>(null);

  const settings = router.status?.settings ?? null;
  const routerAgents = useMemo(() => resolveRouterAgents(settings), [settings]);
  const agentNamesById = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of routerAgents) map.set(a.id, a.name);
    return map;
  }, [routerAgents]);
  const allowedAgents = useMemo(() => settings?.workerApps ?? [], [settings]);
  const allTasks = useMemo(
    () => board?.columns.flatMap((column) => column.tasks) ?? [],
    [board],
  );

  const active = workspaces.find((entry) => entry.root === activeRoot) ?? null;

  const mountedRef = useRef(true);
  const activeRootRef = useRef<string | null>(activeRoot);
  activeRootRef.current = activeRoot;
  const boardSeqRef = useRef(0);
  const taskSpecsSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const pickingWorkspaceRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadWorkspaces = useCallback(async () => {
    const list = await tasksApi.workspaces();
    if (mountedRef.current) setWorkspaces(list);
    return list;
  }, []);

  const refreshTaskSpecs = useCallback(() => {
    const seq = ++taskSpecsSeqRef.current;
    void taskSpecsApi
      .list()
      .then((specs) => {
        if (!mountedRef.current || seq !== taskSpecsSeqRef.current) return;
        setAllTaskSpecs(specs);
        const map = new Map<string, TaskSpec>();
        for (const s of specs) {
          if (s.boardTaskId) map.set(s.boardTaskId, s);
        }
        setSpecsByBoardTask(map);
      })
      .catch(() => {});
  }, []);

  const loadBoard = useCallback(
    async (root: string) => {
      const seq = ++boardSeqRef.current;
      const next = await tasksApi.board(root);
      if (
        !mountedRef.current ||
        seq !== boardSeqRef.current ||
        activeRootRef.current !== root
      )
        return next;
      setBoard(next);
      refreshTaskSpecs();
      return next;
    },
    [refreshTaskSpecs],
  );

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen("taskspec:updated", () => {
      if (!disposed) refreshTaskSpecs();
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [refreshTaskSpecs]);

  const onWorkspacesChangedRef = useRef(onWorkspacesChanged);
  onWorkspacesChangedRef.current = onWorkspacesChanged;

  useEffect(() => {
    let disposed = false;
    void (async () => {
      setLoading(true);
      setBoard(null);
      setBoardError(null);
      setDetail(null);
      try {
        const list = await loadWorkspaces();
        if (disposed) return;
        if (controlledRoot !== undefined) {
          activeRootRef.current = controlledRoot;
          setActiveRoot(controlledRoot);
          const target = list.find((entry) => entry.root === controlledRoot);
          const canAutoOpen =
            target &&
            (target.valid || !target.error || target.error === "no-backlog");
          if (target && canAutoOpen) {
            try {
              await loadBoard(target.root);
              if (!target.valid && !disposed) {
                await loadWorkspaces();
                onWorkspacesChangedRef.current?.();
              }
            } catch (error) {
              if (!disposed) {
                setBoard(null);
                if (String(error) !== "no-backlog") {
                  const msg = taskErrorMessage(error, t);
                  setBoardError(msg);
                  toast.error(msg);
                }
              }
            }
          }
          return;
        }
        const stored = readStoredRoot();
        const preferred =
          list.find((entry) => entry.root === stored && entry.valid) ??
          list.find((entry) => entry.valid) ??
          null;
        if (preferred) {
          activeRootRef.current = preferred.root;
          setActiveRoot(preferred.root);
          await loadBoard(preferred.root);
        }
      } catch (error) {
        if (!disposed) toast.error(taskErrorMessage(error, t));
      } finally {
        if (!disposed) setLoading(false);
      }
    })();
    return () => {
      disposed = true;
    };
  }, [controlledRoot, loadWorkspaces, loadBoard, t]);

  const selectWorkspace = async (root: string) => {
    activeRootRef.current = root;
    setActiveRoot(root);
    setDetail(null);
    detailSeqRef.current += 1;
    try {
      localStorage.setItem(ROOT_STORAGE_KEY, root);
    } catch {
      // 存不了就算了：下次启动用第一个工作区
    }
    try {
      await loadBoard(root);
      if (
        mountedRef.current &&
        activeRootRef.current === root &&
        workspaces.some((entry) => entry.root === root && !entry.valid)
      ) {
        await loadWorkspaces();
        if (mountedRef.current && activeRootRef.current === root)
          onWorkspacesChangedRef.current?.();
      }
    } catch (error) {
      if (mountedRef.current && activeRootRef.current === root) {
        setBoard(null);
        toast.error(taskErrorMessage(error, t));
      }
    }
  };

  /** 刷新看板；详情开着时一并重读，避免抽屉里显示旧状态。 */
  const reload = async (root: string | null = activeRoot) => {
    if (!root) return;
    try {
      await loadBoard(root);
      const currentTaskId = openTaskIdRef.current;
      if (currentTaskId && activeRootRef.current === root) {
        const seq = ++detailSeqRef.current;
        const nextDetail = await tasksApi.detail(root, currentTaskId);
        if (
          mountedRef.current &&
          seq === detailSeqRef.current &&
          activeRootRef.current === root &&
          openTaskIdRef.current === currentTaskId
        )
          setDetail(nextDetail);
      }
    } catch (error) {
      if (!mountedRef.current || activeRootRef.current !== root) return;
      if (String(error) === "stale-fingerprint") {
        toast.info(t("tasks.errors.stale"));
        await loadBoard(root);
      } else {
        toast.error(taskErrorMessage(error, t));
      }
    }
  };

  const handleAddWorkspace = async () => {
    if (pickingWorkspaceRef.current) return;
    pickingWorkspaceRef.current = true;
    let directory: string | null = null;
    try {
      directory = await settingsApi.pickDirectory().catch(() => null);
    } finally {
      pickingWorkspaceRef.current = false;
    }
    if (!directory) return;
    try {
      const info = await tasksApi.addWorkspace(directory);
      await loadWorkspaces();
      await selectWorkspace(info.root);
    } catch (error) {
      if (String(error) === "no-backlog") {
        await handleInit(directory);
        return;
      }
      toast.error(taskErrorMessage(error, t));
    }
  };

  const handleInit = async (root: string) => {
    setInitTarget(null);
    try {
      const info = await tasksApi.initWorkspace(root);
      await loadWorkspaces();
      await selectWorkspace(info.root);
      onWorkspacesChanged?.();
      toast.success(t("tasks.initDone"));
    } catch (error) {
      toast.error(taskErrorMessage(error, t));
    }
  };

  const handleRemove = async (root: string) => {
    setRemoveTarget(null);
    try {
      await tasksApi.removeWorkspace(root);
      const list = await loadWorkspaces();
      onWorkspacesChanged?.();
      const next = list.find((entry) => entry.valid) ?? null;
      setBoard(null);
      setDetail(null);
      if (!isControlledRoot) {
        if (next) await selectWorkspace(next.root);
        else setActiveRoot(null);
      }
    } catch (error) {
      toast.error(taskErrorMessage(error, t));
    }
  };

  const handleSetStatus = async (task: TaskCard, status: string) => {
    if (!activeRoot || task.status === status) return;
    setBusy(true);
    try {
      const fresh = await tasksApi.setStatus(
        activeRoot,
        task.id,
        status,
        task.fingerprint,
      );
      setDetail((current) =>
        current && current.task.id === fresh.task.id ? fresh : current,
      );
      await loadBoard(activeRoot);
    } catch (error) {
      toast.error(taskErrorMessage(error, t));
      if (String(error) === "stale-fingerprint") await loadBoard(activeRoot);
    } finally {
      setBusy(false);
    }
  };

  /** 快速新建：标题必填，任务类型（排期）可在建卡时一并选好。 */
  const createTask = async (title: string, timing: NewTaskTiming) => {
    if (!activeRoot) return false;
    const input: NewTaskInput = { title };
    // 没选类型就不传这两个字段：新建出来的就是普通任务，卡片上也不留排期痕迹
    if (timing.recurrence) input.recurrence = timing.recurrence;
    if (timing.schedule) input.schedule = timing.schedule;
    try {
      await tasksApi.create(activeRoot, input);
      await loadBoard(activeRoot);
      return true;
    } catch (error) {
      toast.error(taskErrorMessage(error, t));
      return false;
    }
  };

  /**
   * 智能体行里的 + ：建一张卡，建好就归到这一行。
   *
   * 归属落在卡片的 `assignee` 里，与把卡拖过去是同一种事实；开工仍是显式的那一下
   * （卡片上的 ▶），所以刚记下的一件活不会因为手滑就立刻起一个进程。
   */
  const createTaskForAgent = async (
    agentId: string,
    title: string,
    timing: NewTaskTiming,
  ) => {
    if (!activeRoot) return false;
    const input: NewTaskInput = { title, assignees: [agentId] };
    if (timing.recurrence) input.recurrence = timing.recurrence;
    if (timing.schedule) input.schedule = timing.schedule;
    try {
      await tasksApi.create(activeRoot, input);
      await loadBoard(activeRoot);
      return true;
    } catch (error) {
      toast.error(taskErrorMessage(error, t));
      return false;
    }
  };

  /**
   * 把用户写的第一句话直接交给 Router。
   *
   * 「讨论一下」与「重新讨论」都是这个形状：卡片一建好，这句话就是这一轮的
   * 第一句发言，不需要人再到详情页重打一遍。回答是异步等回来的（最多几十秒），
   * 失败也只影响这一轮回复。
   */
  const speakFirstTurn = (
    root: string,
    taskId: string,
    message: string,
    fingerprint: string,
  ) => {
    setReplyingTask({ taskId, message });
    void (async () => {
      try {
        const next = await tasksApi.discussionSay(
          root,
          taskId,
          message,
          fingerprint,
        );
        // 用户可能已经切到别的卡：只有还停在这张上才换成新内容
        setDetail((current) =>
          current?.task.id === next.task.id ? next : current,
        );
        await loadBoard(root);
      } catch (error) {
        toast.error(taskErrorMessage(error, t));
        // 这句话已经写进 timeline 了（后端先记发言再等 Router），刷新一次让它可见：
        // 否则用户看到的是一片空白，会以为那句话根本没发出去而重发一遍。
        const fresh = await tasksApi.detail(root, taskId).catch(() => null);
        if (fresh) {
          setDetail((current) =>
            current?.task.id === fresh.task.id ? fresh : current,
          );
        }
      } finally {
        setReplyingTask((current) =>
          current?.taskId === taskId ? null : current,
        );
      }
    })();
  };

  /**
   * 建一张卡并立刻开讨论。
   *
   * 想法还没成形时，用户不该被迫先把它写成一条能派发的任务：这一句就是卡片的
   * 标题，也是这一轮讨论的第一句发言。建卡成功就先把详情打开、输入框收起，
   * 回复到了再铺进 timeline——失败不会让用户以为卡没建成而再建一张。
   */
  const discussNewTask = async (title: string): Promise<boolean> => {
    if (!activeRoot) return false;
    const root = activeRoot;
    let created: TaskDetail;
    try {
      created = await tasksApi.create(root, {
        title,
        discussionHold: true,
      });
    } catch (error) {
      toast.error(taskErrorMessage(error, t));
      return false;
    }

    await loadBoard(root);
    setDetail(created);
    setFocusDiscussion(true);
    speakFirstTurn(root, created.task.id, title, created.task.fingerprint);
    return true;
  };

  const handleArchive = (task: TaskCard) => setArchiveTarget(task);

  const handleSpecDeleteConfirm = async () => {
    if (!deleteSpecTarget) return;
    const spec = deleteSpecTarget;
    setSpecBusyId(spec.id);
    try {
      await taskSpecsApi.remove(spec.id);
      refreshTaskSpecs();
      setDeleteSpecTarget(null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setSpecBusyId(null);
    }
  };

  const confirmArchive = async () => {
    const task = archiveTarget;
    setArchiveTarget(null);
    if (!task || !activeRoot) return;
    setBusy(true);
    try {
      await tasksApi.archive(activeRoot, task.id, task.fingerprint);
      setDetail((current) => (current?.task.id === task.id ? null : current));
      await loadBoard(activeRoot);
      toast.success(t("tasks.archived"));
    } catch (error) {
      toast.error(taskErrorMessage(error, t));
      if (String(error) === "stale-fingerprint") await loadBoard(activeRoot);
    } finally {
      setBusy(false);
    }
  };

  const handleUnlink = async (sessionId: string) => {
    if (!activeRoot || !detail) return;
    setBusy(true);
    try {
      await tasksApi.unlinkSession(activeRoot, detail.task.id, sessionId);
      setDetail(await tasksApi.detail(activeRoot, detail.task.id));
    } catch (error) {
      toast.error(taskErrorMessage(error, t));
    } finally {
      setBusy(false);
    }
  };

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor),
  );
  const tasksById = useMemo(() => {
    const map = new Map<string, TaskCard>();
    for (const column of board?.columns ?? []) {
      for (const task of column.tasks) map.set(task.id, task);
    }
    return map;
  }, [board]);

  const handleDragEnd = (event: DragEndEvent) => {
    const overId = event.over?.id;
    if (typeof overId !== "string" || !overId.startsWith("column:")) return;
    const task = tasksById.get(String(event.active.id));
    if (!task) return;
    void handleSetStatus(task, overId.slice("column:".length));
  };

  // 轮询只在看板/详情真的开着时跑；用户正在编辑输入框也不受影响——
  // 这里只替换 detail 数据，排期编辑器的本地状态留在组件里。
  const openTaskId = detail?.task.id ?? null;
  const openTaskIdRef = useRef<string | null>(openTaskId);
  openTaskIdRef.current = openTaskId;
  useEffect(() => {
    if (!activeRoot) return;
    let alive = true;
    const root = activeRoot;
    const refreshBoard = () => {
      const bSeq = ++boardSeqRef.current;
      void tasksApi
        .board(root)
        .then((nextBoard) => {
          if (
            alive &&
            mountedRef.current &&
            bSeq === boardSeqRef.current &&
            activeRootRef.current === root
          )
            setBoard(nextBoard);
        })
        .catch(() => {
          // 轮询失败不打扰用户：下一次刷新会再试，手动刷新仍有明确报错。
        });
      const currentTaskId = openTaskIdRef.current;
      if (currentTaskId) {
        const dSeq = ++detailSeqRef.current;
        void tasksApi
          .detail(root, currentTaskId)
          .then((nextDetail) => {
            if (
              alive &&
              mountedRef.current &&
              dSeq === detailSeqRef.current &&
              activeRootRef.current === root &&
              openTaskIdRef.current === currentTaskId
            )
              setDetail(nextDetail);
          })
          .catch(() => {});
      }
    };
    const timer = window.setInterval(refreshBoard, BOARD_REFRESH_MS);
    const unsub = subscribeRouterUpdated(refreshBoard);
    return () => {
      alive = false;
      window.clearInterval(timer);
      unsub();
    };
  }, [activeRoot]);

  const renderEmptyState = () => (
    <div className="flex min-h-0 flex-1 items-center justify-center p-8">
      <div className="max-w-md text-center">
        <SquareKanban
          aria-hidden="true"
          strokeWidth={1.5}
          className="mx-auto size-8 text-fg-3"
        />
        <h2 className="mt-3 text-section font-medium">
          {t("tasks.emptyTitle")}
        </h2>
        <p className="mt-2 text-caption leading-relaxed text-fg-2">
          {t("tasks.emptyHint")}
        </p>
        <Button
          variant="solid"
          className="mt-4"
          onClick={() => void handleAddWorkspace()}
        >
          <FolderPlus data-icon className="h-3.5 w-3.5" strokeWidth={1.5} />
          {t("tasks.addWorkspace")}
        </Button>
      </div>
    </div>
  );

  const renderBody = () => {
    if (loading) {
      return (
        <div className="p-6 text-caption text-fg-3">{t("tasks.loading")}</div>
      );
    }
    if (workspaces.length === 0) {
      return renderEmptyState();
    }
    if (active && !active.valid) {
      const errText = (active.error ?? "").toLowerCase();
      const isCorruptConfig =
        errText.includes("invalid") ||
        errText.includes("parse") ||
        errText.includes("yaml") ||
        errText.includes("syntax");
      const isUninitialized =
        !isCorruptConfig &&
        (!errText ||
          errText.includes("no-backlog") ||
          errText.includes("not found") ||
          errText.includes("不存在"));
      if (isUninitialized) {
        return (
          <div className="flex flex-1 items-center justify-center p-8">
            <div className="phi-glass-card flex max-w-md flex-col items-center gap-3 rounded-card p-7 text-center">
              <h3 className="text-heading-sm font-semibold text-fg-1">
                {t("tasks.boardUninitializedTitle")}
              </h3>
              <p className="text-caption leading-relaxed text-fg-3">
                {t("tasks.boardUninitializedDesc")}
              </p>
              <code className="max-w-full truncate rounded-control bg-subtle px-2.5 py-1 font-mono text-[11px] text-fg-2">
                {active.root}
              </code>
              <div className="mt-1 flex items-center gap-2">
                <Button
                  variant="neutral"
                  size="compact"
                  onClick={() => setInitTarget(active.root)}
                >
                  {t("tasks.initWorkspace")}
                </Button>
                <Button
                  variant="ghost"
                  size="compact"
                  onClick={() => setRemoveTarget(active.root)}
                >
                  {t("tasks.removeWorkspace")}
                </Button>
              </div>
            </div>
          </div>
        );
      }
      return (
        <div className="p-4">
          <Notice
            tone="danger"
            title={t("tasks.errors.invalidWorkspace")}
            actions={
              <>
                <Button
                  variant="neutral"
                  size="compact"
                  onClick={() => setInitTarget(active.root)}
                >
                  {t("tasks.initWorkspace")}
                </Button>
                <Button
                  variant="ghost"
                  size="compact"
                  onClick={() => setRemoveTarget(active.root)}
                >
                  {t("tasks.removeWorkspace")}
                </Button>
              </>
            }
          >
            {active.root}
          </Notice>
        </div>
      );
    }
    if (!board) {
      if (active && boardError) {
        return (
          <div className="p-6">
            <Notice
              tone="danger"
              title={t("tasks.loadFailed", { defaultValue: "加载看板失败" })}
              actions={
                <Button
                  size="compact"
                  variant="outline"
                  onClick={() => {
                    setBoardError(null);
                    void loadBoard(active.root).catch((err) => {
                      setBoardError(taskErrorMessage(err, t));
                    });
                  }}
                >
                  {t("common.retry", { defaultValue: "重试" })}
                </Button>
              }
            >
              {boardError}
            </Notice>
          </div>
        );
      }
      // 登记过但一个都打不开时，不要停在「正在读取」上
      return active ? (
        <div className="p-6 text-caption text-fg-3">{t("tasks.loading")}</div>
      ) : (
        renderEmptyState()
      );
    }
    // 审阅队列：跑完等着人决定「收还是退」的那些卡，一屏看完改动与验收（R-RV-5）。
    if (viewMode === "review") {
      return (
        <ReviewQueue
          activeRoot={activeRoot}
          busy={busy}
          onOpenTask={(taskId) => void openTaskById(taskId)}
          refreshKey={(router.status?.runs ?? []).reduce(
            (acc, r) => {
              const sig = `${r.taskId}:${r.state}:${r.updatedAt}`;
              let h = acc;
              for (let i = 0; i < sig.length; i += 1) {
                h = (h * 31 + sig.charCodeAt(i)) | 0;
              }
              return h;
            },
            (router.status?.runs ?? []).length,
          )}
        />
      );
    }
    // 智能体视图：一张编制图，输入 → Lead → 智能体 → 聚焦那一栏的卡。
    if (viewMode === "agents") {
      return (
        <AgentFlowView
          tasks={allTasks}
          agents={routerAgents}
          allowed={allowedAgents}
          runsByTask={router.runsByTask}
          busy={busy}
          onOpenTask={(task) => void openDetail(task)}
          // 拖放只指派：改归属不等于授权起跑。
          onAssign={(task, agentId) => assignTask(task, agentId, false)}
          onAssignAndStart={(task, agentId) => assignTask(task, agentId, true)}
          onEditAgent={(agent) => setAgentEditor({ agent, isNew: false })}
          onAddAgent={() =>
            setAgentEditor({
              agent: blankAgent(terminalApps[0] ?? "claude"),
              isNew: true,
            })
          }
          onToggleAgent={(agent, enabled) => {
            if (!settings) return;
            void runRouterAction(async () => {
              await router.saveSettings({
                ...settings,
                ...withAgentEnabled(settings, agent.id, enabled),
              });
            });
          }}
          // Router 也有一张脸：与智能体同一种存储、同一个选择器，只是不参与派发。
          routerAvatar={settings?.routerAvatar ?? ""}
          onSetRouterAvatar={(avatar) => {
            if (!settings) return;
            void runRouterAction(async () => {
              await router.saveSettings({ ...settings, routerAvatar: avatar });
            });
          }}
          // 一栏里的 + ：建卡即归属，开工仍由卡片上的 ▶ 决定。
          onCreateForAgent={(agentId, title, timing) =>
            createTaskForAgent(agentId, title, timing)
          }
          // 讨论栏的「新建任务卡片」：不写归属，建好交给 Lead 照常挑人。
          onCreateTask={(title, timing) => createTask(title, timing)}
          onCreateDraft={(title) => discussNewTask(title)}
          // Lead 自己的模型：空表示只按规则判断，这一栏也要如实写。
          leadModel={settings?.episodeModel || null}
          // 点头像换一张：只改这一个字段，不动角色定义与允许名单。
          onSetAgentAvatar={(agent, avatar) => {
            if (!settings) return;
            void runRouterAction(async () => {
              await router.saveSettings({
                ...settings,
                ...withAgentAvatar(settings, agent.id, avatar),
              });
            });
          }}
          onDeleteAgent={(agent) => {
            if (!settings) return;
            void runRouterAction(async () => {
              await router.saveSettings({
                ...settings,
                ...withAgentDeleted(settings, agent.id),
              });
            });
          }}
        />
      );
    }
    // 快速新建落在默认列（To Do）；默认列不在看板上时退回第一列，入口不能消失
    const quickAddStatus =
      board.columns.find((column) => column.status === board.defaultStatus)
        ?.status ?? board.columns[0]?.status;
    const filterTasks = (tasks: TaskCard[]) => {
      if (boardFilter === "all") return tasks;
      return tasks.filter((task) => {
        if (boardFilter === "needs_you") {
          return router.runsByTask.get(task.id)?.state === "needs-you";
        }
        const spec = specsByBoardTask.get(task.id);
        if (!spec) return false;
        if (boardFilter === "timer" || boardFilter === "signal") {
          return spec.triggerKind === boardFilter;
        }
        return spec.pattern === boardFilter;
      });
    };

    const isDefaultWs = Boolean(
      activeRoot &&
        activeRoot.replace(/\\/g, "/").endsWith("/workspace/default"),
    );
    const wsSpecs = allTaskSpecs.filter((spec) => {
      // 只集中展示属于当前工作区的自动化/协作任务（未绑定目录的旧规则归入默认工作区）
      return spec.workspaceRoot
        ? spec.workspaceRoot === activeRoot
        : isDefaultWs;
    });
    const isHistoricalOnce = (spec: TaskSpec) =>
      spec.triggerKind === "once" && !spec.activeRunId;
    const totalHistoricalOnceCount = wsSpecs.filter(isHistoricalOnce).length;
    const hiddenOnceCount =
      boardFilter === "all" && !showHistoricalOnce
        ? totalHistoricalOnceCount
        : 0;
    const visibleSpecs = wsSpecs.filter((spec) => {
      if (boardFilter === "all") {
        return showHistoricalOnce || !isHistoricalOnce(spec);
      }
      if (boardFilter === "needs_you") {
        return (
          spec.lastStatus === "awaiting_user" ||
          spec.lastStatus === "interrupted" ||
          spec.lastStatus === "error"
        );
      }
      if (boardFilter === "timer" || boardFilter === "signal") {
        return spec.triggerKind === boardFilter;
      }
      return spec.pattern === boardFilter;
    });

    const handleSpecRunNow = async (spec: TaskSpec) => {
      setSpecBusyId(spec.id);
      try {
        const run = await taskSpecsApi.runNow(spec.id);
        toast.success(
          run.status === "awaiting_user" ? "已暂停待确认" : "已触发执行",
        );
        refreshTaskSpecs();
      } catch (e) {
        toast.error(e instanceof Error ? e.message : String(e));
      } finally {
        setSpecBusyId(null);
      }
    };

    const handleSpecResume = async (spec: TaskSpec) => {
      setSpecBusyId(spec.id);
      try {
        const runs = await taskSpecsApi.runs(spec.id, 1);
        const latest = runs[0];
        if (!latest) {
          await handleSpecRunNow(spec);
          return;
        }
        await taskSpecsApi.resumeRun(latest.id);
        toast.success("已从断点续做");
        refreshTaskSpecs();
      } catch (e) {
        toast.error(e instanceof Error ? e.message : String(e));
      } finally {
        setSpecBusyId(null);
      }
    };

    const handleSpecToggle = async (spec: TaskSpec) => {
      setSpecBusyId(spec.id);
      try {
        await taskSpecsApi.toggle(spec.id, !spec.enabled);
        refreshTaskSpecs();
      } catch (e) {
        toast.error(e instanceof Error ? e.message : String(e));
      } finally {
        setSpecBusyId(null);
      }
    };

    const filterChips: Array<{
      id: typeof boardFilter;
      label: string;
    }> = [
      { id: "all", label: t("tasks.boardFilters.all") },
      { id: "needs_you", label: t("tasks.boardFilters.needs_you") },
      { id: "timer", label: t("tasks.boardFilters.timer") },
      { id: "signal", label: t("tasks.boardFilters.signal") },
      { id: "arena", label: t("tasks.boardFilters.arena") },
      { id: "relay", label: t("tasks.boardFilters.relay") },
    ];

    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2">
        <div
          className={cn(
            "flex flex-wrap items-center gap-1.5",
            embedded ? "px-0.5" : "px-4 pt-2",
          )}
        >
          {filterChips.map((chip) => (
            <button
              key={chip.id}
              type="button"
              onClick={() => setBoardFilter(chip.id)}
              className={cn(
                "rounded-full border px-2.5 py-0.5 text-[11px] transition-colors",
                boardFilter === chip.id
                  ? "border-action bg-action-soft font-medium text-action"
                  : "border-border bg-surface text-fg-2 hover:text-fg-1",
              )}
            >
              {chip.label}
            </button>
          ))}
          {totalHistoricalOnceCount > 0 && boardFilter === "all" && (
            <button
              type="button"
              aria-pressed={showHistoricalOnce}
              onClick={() => setShowHistoricalOnce((prev) => !prev)}
              className="rounded-full px-2 py-0.5 text-[11px] text-fg-3 transition-colors hover:bg-subtle hover:text-fg-1"
            >
              {showHistoricalOnce
                ? "收起历史单次规则"
                : `已隐藏 ${hiddenOnceCount} 条历史单次规则`}
            </button>
          )}
        </div>
        {visibleSpecs.length > 0 && (
          <div
            className={cn("flex flex-wrap gap-2", embedded ? "px-0.5" : "px-4")}
          >
            {(showAllSpecs ? visibleSpecs : visibleSpecs.slice(0, 6)).map(
              (spec) => {
                const busySpec = specBusyId === spec.id;
                const status = spec.activeRunId ? "running" : spec.lastStatus;
                const canResume =
                  status === "interrupted" ||
                  status === "awaiting_user" ||
                  status === "error" ||
                  status === "cancelled";
                return (
                  <div
                    key={spec.id}
                    className="flex min-w-[240px] max-w-[360px] flex-1 flex-col gap-1.5 rounded-control border border-border bg-surface p-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate text-body font-medium text-fg-1">
                          {spec.title}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-fg-3">
                          <span className="rounded bg-action-soft px-1.5 py-0.5 text-action">
                            {triggerLabel(spec.triggerKind)} ·{" "}
                            {patternLabel(spec.pattern)}
                          </span>
                          {spec.scheduleExpr && (
                            <span className="font-mono text-fg-2">
                              {spec.scheduleExpr}
                            </span>
                          )}
                          {spec.signalSource && (
                            <span className="font-mono text-fg-2">
                              {spec.signalSource}
                              {spec.signalFilter ? `:${spec.signalFilter}` : ""}
                            </span>
                          )}
                          <span>{spec.runCount} 次</span>
                        </div>
                      </div>
                      <span
                        className={cn(
                          "shrink-0 rounded px-1.5 py-0.5 text-[10px]",
                          status === "running"
                            ? "bg-action-soft text-accent"
                            : status === "awaiting_user"
                              ? "bg-warning-soft text-warning"
                              : status === "interrupted" || status === "error"
                                ? "bg-danger-soft text-danger-text"
                                : spec.enabled
                                  ? "bg-success-soft text-success"
                                  : "bg-subtle text-fg-3",
                        )}
                      >
                        {status === "running"
                          ? "运行中"
                          : status === "awaiting_user"
                            ? "待确认"
                            : status === "interrupted"
                              ? "已中断"
                              : status === "error"
                                ? "失败"
                                : spec.enabled
                                  ? "启用"
                                  : "暂停"}
                      </span>
                    </div>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={busySpec || Boolean(spec.activeRunId)}
                        onClick={() => void handleSpecRunNow(spec)}
                        className="rounded border border-border bg-subtle px-2 py-0.5 text-[10.5px] text-fg-1 hover:bg-selected disabled:opacity-50"
                      >
                        立即触发
                      </button>
                      {canResume && (
                        <button
                          type="button"
                          disabled={busySpec}
                          onClick={() => void handleSpecResume(spec)}
                          className="rounded border border-action bg-action-soft px-2 py-0.5 text-[10.5px] text-action hover:bg-action-soft disabled:opacity-50"
                        >
                          续做
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busySpec}
                        onClick={() => void handleSpecToggle(spec)}
                        className="rounded px-2 py-0.5 text-[10.5px] text-fg-2 hover:bg-subtle disabled:opacity-50"
                      >
                        {spec.enabled ? "暂停" : "启用"}
                      </button>
                      <button
                        type="button"
                        disabled={busySpec}
                        onClick={() => setDeleteSpecTarget(spec)}
                        className="ms-auto rounded px-1.5 py-0.5 text-[10.5px] text-danger-text hover:bg-subtle disabled:opacity-50"
                      >
                        删除
                      </button>
                    </div>
                  </div>
                );
              },
            )}
            {visibleSpecs.length > 6 && (
              <div className="flex items-center px-1 text-[11px] text-fg-3">
                <button
                  type="button"
                  onClick={() => setShowAllSpecs((v) => !v)}
                  className="text-action hover:underline"
                >
                  {showAllSpecs
                    ? "收起多余规则"
                    : `展开全部规则（共 ${visibleSpecs.length} 条）`}
                </button>
              </div>
            )}
          </div>
        )}
        <DndContext
          sensors={sensors}
          collisionDetection={closestCorners}
          onDragStart={(event: DragStartEvent) => {
            setDragging(tasksById.get(String(event.active.id)) ?? null);
          }}
          onDragCancel={() => setDragging(null)}
          onDragEnd={(event) => {
            setDragging(null);
            handleDragEnd(event);
          }}
        >
          <div
            className={cn(
              "flex min-h-0 w-full flex-1 gap-3 overflow-x-auto scroll-stable",
              embedded ? "py-1" : "px-4 pb-4",
            )}
          >
            {board.columns.map((column) => (
              <BoardColumnView
                key={`${board.root}:${column.status}`}
                status={column.status}
                tasks={filterTasks(column.tasks)}
                runs={router.runsByTask}
                specsByBoardTask={specsByBoardTask}
                agentNamesById={agentNamesById}
                draggingId={dragging?.id ?? null}
                onOpen={(task) => void openDetail(task)}
                onDiscard={setDiscardTarget}
                // 快速新建固定在默认列的第一条
                onCreate={
                  column.status === quickAddStatus
                    ? (title, timing) => createTask(title, timing)
                    : undefined
                }
                onDiscuss={
                  column.status === quickAddStatus ? discussNewTask : undefined
                }
              />
            ))}
          </div>
          <DragOverlay dropAnimation={null}>
            {dragging ? <CardPreview task={dragging} /> : null}
          </DragOverlay>
        </DndContext>
      </div>
    );
  };

  const openDetail = async (task: TaskCard) => {
    const root = activeRootRef.current;
    if (!root) return;
    const seq = ++detailSeqRef.current;
    try {
      setFocusDiscussion(false);
      const next = await tasksApi.detail(root, task.id);
      if (
        !mountedRef.current ||
        seq !== detailSeqRef.current ||
        activeRootRef.current !== root
      )
        return;
      setDetail(next);
      // 运行态一起带出来：抽屉开着时不该等下一次轮询才看到状态。
      void router.refresh();
    } catch (error) {
      if (mountedRef.current && seq === detailSeqRef.current) {
        toast.error(taskErrorMessage(error, t));
      }
    }
  };

  /** 调度动作统一反馈；开始/确认完成可能同步更新任务列。 */
  const runRouterAction = async (action: () => Promise<void>) => {
    if (busy) return;
    const rootAtStart = activeRootRef.current;
    const taskIdAtStart = openTaskIdRef.current;
    setBusy(true);
    try {
      await action();
    } catch (error) {
      if (mountedRef.current) {
        toast.error(
          t("tasks.router.actionFailed", {
            error: taskErrorMessage(error, t),
          }),
        );
      }
    } finally {
      if (mountedRef.current) setBusy(false);
      await router.refresh();
      if (
        mountedRef.current &&
        rootAtStart &&
        taskIdAtStart &&
        activeRootRef.current === rootAtStart &&
        openTaskIdRef.current === taskIdAtStart
      ) {
        const seq = ++detailSeqRef.current;
        const next = await tasksApi
          .detail(rootAtStart, taskIdAtStart)
          .catch(() => null);
        if (
          next &&
          mountedRef.current &&
          seq === detailSeqRef.current &&
          activeRootRef.current === rootAtStart &&
          openTaskIdRef.current === taskIdAtStart
        )
          setDetail(next);
      }
    }
  };

  /** 打开一条已有关联会话。后端已经不持有它时说明应用重启过了，如实告知。 */
  const handleOpenSession = async (appId: string, sessionId: string) => {
    const opened = await onOpenSession(appId, sessionId).catch(() => false);
    if (!opened) toast.info(t("tasks.sessionClosed"));
  };

  /** 打开这次运行的 worker：后端决定是接回已有终端还是现开一个查看器。 */
  const handleOpenWorker = async () => {
    if (!activeRoot || !detail) return;
    const opened = await onOpenWorker(activeRoot, detail.task.id).catch(
      () => false,
    );
    if (!opened) toast.info(t("tasks.sessionClosed"));
  };

  /**
   * 发送任务：讨论到此结束，这张卡转成执行卡并进入执行列。
   *
   * 不再单独「写回」——结论每轮已经由 Router 写回卡片，这里只做那一步不可逆的
   * 动作：把卡从待办挪到下一列（`set_status` 顺手摘掉讨论卡类型，输入框随之消失）。
   */
  const handleSendDiscussion = async (): Promise<boolean> => {
    if (!activeRoot || !detail) return false;
    const root = activeRoot;
    const taskId = detail.task.id;
    const statuses = board?.statuses ?? [];
    const index = statuses.indexOf(detail.task.status);
    const next = index >= 0 ? statuses[index + 1] : undefined;
    if (!next) {
      // 只有一列或卡停在最后一列时没有「下一列」可去：这是看板配置问题，
      // 直接报错比悄悄把卡停在原地好。
      toast.error(t("tasks.discussion.noNextStatus"));
      return false;
    }
    const isStillViewing = () =>
      mountedRef.current &&
      activeRootRef.current === root &&
      openTaskIdRef.current === taskId;
    setBusy(true);
    try {
      const fresh = await tasksApi.setStatus(
        root,
        taskId,
        next,
        detail.task.fingerprint,
      );
      if (isStillViewing()) {
        setDetail(fresh);
        setFocusDiscussion(false);
      }
      // 发送任务后自动派发执行，不用再手动点一次「开始」。
      try {
        await superAgentApi.start(root, fresh.task.id);
        toast.success(t("tasks.router.started"));
      } catch (startErr) {
        toast.warning(
          `任务已转入待执行，但自动启动失败：${taskErrorMessage(startErr, t)}`,
        );
      }
      await loadBoard(root);
      await tasksApi
        .detail(root, fresh.task.id)
        .then((nextDetail) => {
          if (isStillViewing()) setDetail(nextDetail);
        })
        .catch(() => {});
      return true;
    } catch (error) {
      toast.error(taskErrorMessage(error, t));
      if (String(error) === "stale-fingerprint") await loadBoard(root);
      return false;
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  /**
   * 跟 Router 说一句。
   *
   * 讨论的承载者是 Router，不是某个 worker 的终端：这里不开会话，只把这句话
   * 交给后端，拿回 Router 的回复和更新后的 timeline。失败时输入框里的字不丢。
   */
  const handleSayDiscussion = async (message: string): Promise<boolean> => {
    if (!activeRoot || !detail) return false;
    const root = activeRoot;
    const taskId = detail.task.id;
    try {
      // 刚写回结论时指纹已变：现读一次，再拿旧指纹发话只会得到 stale-fingerprint。
      const fresh = await tasksApi.detail(root, taskId);
      const next = await tasksApi.discussionSay(
        root,
        taskId,
        message,
        fresh.task.fingerprint,
      );
      if (
        mountedRef.current &&
        activeRootRef.current === root &&
        openTaskIdRef.current === taskId
      ) {
        setDetail(next);
      }
      await loadBoard(root);
      return true;
    } catch (error) {
      toast.error(taskErrorMessage(error, t));
      // 卡片被外部改过：刷新一下，让下一次发话带上新指纹
      if (String(error) === "stale-fingerprint") await loadBoard(root);
      return false;
    }
  };

  /**
   * 从一张已完成的任务派生新一轮讨论。
   *
   * 已完成的任务不回退成讨论态：原卡的状态、结束时间与结论保持原样，
   * 新卡带着背景（目标、验收、结果、上轮结论）指回去。
   */
  const handleDeriveDiscussion = async (note: string): Promise<boolean> => {
    if (!activeRoot || !detail) return false;
    const root = activeRoot;
    try {
      const created = await tasksApi.deriveDiscussion(
        root,
        detail.task.id,
        note,
      );
      await loadBoard(root);
      setDetail(created);
      setFocusDiscussion(true);
      // 派生时写的这句话同样不该白写：它就是这一轮的第一句发言
      speakFirstTurn(root, created.task.id, note, created.task.fingerprint);
      return true;
    } catch (error) {
      toast.error(taskErrorMessage(error, t));
      return false;
    }
  };

  /**
   * 把待办列上的一张卡就地转成讨论卡。
   *
   * 讨论只在讨论卡里发生，所以普通待办卡要先转类型；转换只改卡片类型，
   * 标题与正文不动，刷新后同一张卡就带着输入框。
   */
  const handleConvertDiscussion = async (): Promise<boolean> => {
    if (!activeRoot || !detail) return false;
    const root = activeRoot;
    try {
      const next = await tasksApi.convertDiscussion(
        root,
        detail.task.id,
        detail.task.fingerprint,
      );
      setDetail(next);
      setFocusDiscussion(true);
      await loadBoard(root);
      return true;
    } catch (error) {
      toast.error(taskErrorMessage(error, t));
      if (String(error) === "stale-fingerprint") await loadBoard(root);
      return false;
    }
  };

  /** 删掉一张讨论卡：卡片、这一轮的记录与谈出的结论一起消失。 */
  const handleDiscardDiscussion = async () => {
    const target = discardTarget;
    setDiscardTarget(null);
    if (!activeRoot || !target) return;
    const root = activeRoot;
    try {
      await tasksApi.discardDiscussion(root, target.id, target.fingerprint);
      setDetail((current) => (current?.task.id === target.id ? null : current));
      setFocusDiscussion(false);
      await loadBoard(root);
      toast.success(t("tasks.discussion.discarded"));
    } catch (error) {
      toast.error(taskErrorMessage(error, t));
      if (String(error) === "stale-fingerprint") await loadBoard(root);
    }
  };

  /** 从原任务跳到它派生出的某一轮讨论。 */
  const openTaskById = async (taskId: string) => {
    const root = activeRootRef.current;
    if (!root) return;
    const seq = ++detailSeqRef.current;
    try {
      setFocusDiscussion(false);
      const next = await tasksApi.detail(root, taskId);
      if (
        !mountedRef.current ||
        seq !== detailSeqRef.current ||
        activeRootRef.current !== root
      )
        return;
      setDetail(next);
    } catch (error) {
      if (mountedRef.current && seq === detailSeqRef.current)
        toast.error(taskErrorMessage(error, t));
    }
  };

  const handleAutoStart = () => {
    if (!activeRoot || !detail) return;
    const taskId = detail.task.id;
    const root = activeRoot;
    void runRouterAction(async () => {
      await superAgentApi.start(root, taskId);
      await loadBoard(root);
      toast.success(t("tasks.router.started"));
      // 派发成功就把人带到那张卡的会话上：worker 跑在自己的 PTY 里，界面不切过去
      // 就一点痕迹都没有，看起来完全是「显示运行中、却看不到终端」。
      const status = await superAgentApi.status().catch(() => null);
      const started = status?.runs.find(
        (entry) => entry.taskId === taskId && entry.root === root,
      );
      if (started?.sessionId && started.workerApp)
        await handleOpenSession(started.workerApp, started.sessionId);
    });
  };

  const handleAutoPause = () => {
    if (!activeRoot || !detail) return;
    const taskId = detail.task.id;
    void runRouterAction(() => superAgentApi.pause(activeRoot, taskId));
  };

  const handleAutoResume = () => {
    if (!activeRoot || !detail) return;
    const taskId = detail.task.id;
    void runRouterAction(() => superAgentApi.resume(activeRoot, taskId));
  };

  // 强制结束是收尾，不是「再造一次」：收完把看板重读一遍就够了。
  const handleAutoForceEnd = () => {
    if (!activeRoot || !detail) return;
    const taskId = detail.task.id;
    const root = activeRoot;
    void runRouterAction(async () => {
      await superAgentApi.forceEnd(root, taskId);
      await loadBoard(root);
      toast.success(t("tasks.review.forceEndDone"));
    });
  };

  /** 改排期：持续任务（每隔一段时间）或定时任务（指定时刻）。 */
  const handleSetSchedule = (
    recurrence: string | null,
    schedule: string | null,
  ) => {
    if (!activeRoot || !detail) return;
    const taskId = detail.task.id;
    const fingerprint = detail.task.fingerprint;
    void runRouterAction(async () => {
      const fresh = await tasksApi.setSchedule(
        activeRoot,
        taskId,
        recurrence,
        schedule,
        fingerprint,
      );
      setDetail(fresh);
      await loadBoard(activeRoot);
      toast.success(t("tasks.schedule.saved"));
    });
  };

  /**
   * 选这张卡续接哪一个 CLI 会话。
   *
   * 与改排期同一条路：写卡片、读回最新指纹、刷新看板；卡片只要在详情里，
   * 一律以返回的那份为准，免得下一次保存拿着过期指纹被拒。
   */
  const handleSetSession = (session: string | null) => {
    if (!activeRoot || !detail) return;
    const taskId = detail.task.id;
    const fingerprint = detail.task.fingerprint;
    void runRouterAction(async () => {
      const fresh = await tasksApi.setSession(
        activeRoot,
        taskId,
        session,
        fingerprint,
      );
      setDetail(fresh);
      await loadBoard(activeRoot);
    });
  };

  /**
   * 指派（`start` = 指派并开工）。
   *
   * 拖放只调用前半截：改归属与授权起跑是两件事。改完立刻读一次看板，
   * 让卡片当场出现在新的一行，而不是等 20 秒轮询。
   */
  const assignTask = (
    task: TaskCard,
    agentId: string | null,
    start: boolean,
  ) => {
    if (!activeRoot) return;
    void runRouterAction(async () => {
      const result = await superAgentApi.assign(
        activeRoot,
        task.id,
        agentId,
        start,
        task.fingerprint,
      );
      await loadBoard(activeRoot);
      if (start) {
        toast.success(
          result.started
            ? t("tasks.router.assignStarted")
            : t("tasks.router.assignShadow"),
        );
      } else {
        toast.success(t("tasks.router.assignDone"));
      }
    });
  };

  /** 在文件管理器中显示产物。路径由后端校验必须在仓库或其独立工作树内。 */
  const handleRevealArtifact = (path: string, taskId?: string) => {
    if (!activeRoot) return;
    void tasksApi
      .revealArtifact(activeRoot, path, taskId ?? detail?.task.id)
      .catch((error) => toast.error(taskErrorMessage(error, t)));
  };

  // 工作树是一个目录（不在产物白名单里）：直接走和会话链接同一套「在 Finder 中显示」。
  const handleRevealPath = (path: string) => {
    void sessionsApi
      .revealPath(path)
      .catch((error) => toast.error(taskErrorMessage(error, t)));
  };

  // 嵌入工作区（hideReviewInSwitch）时已下线旧「智能体」切换，直接呈现干净的看板页
  const switchModes = hideReviewInSwitch
    ? ([] as const)
    : (["board", "agents", "review"] as const);

  // 页头那排操作：独立页放在页头，嵌进插件中心或工作区时放在内容顶部。
  const headerActions =
    workspaces.length > 0 ? (
      <>
        {controlledViewMode === undefined && switchModes.length > 0 && (
          <div
            role="group"
            aria-label={t("tasks.agentView.switchLabel")}
            className="flex h-8 items-center rounded-control border border-border bg-surface p-0.5"
          >
            {switchModes.map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={viewMode === mode}
                onClick={() => setViewMode(mode)}
                className={cn(
                  "h-7 rounded-[6px] px-2.5 text-caption transition-colors",
                  viewMode === mode
                    ? "bg-subtle font-medium text-fg-1"
                    : "text-fg-2 hover:text-fg-1",
                )}
              >
                {mode === "board"
                  ? t("tasks.agentView.board")
                  : mode === "review"
                    ? t("tasks.agentView.review")
                    : t("tasks.agentView.agents")}
              </button>
            ))}
          </div>
        )}
        {viewMode !== "review" && (
          <AutoRouterPanel
            status={router.status}
            statuses={board?.statuses ?? []}
            roots={workspaces.map((entry) => entry.root)}
            terminalApps={terminalApps}
            error={router.error}
            onSave={router.saveSettings}
            onRunNow={router.runNow}
          />
        )}
        {!isControlledRoot && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t("tasks.workspace")}
                className={cn(
                  fieldClass,
                  "flex h-8 w-[200px] items-center justify-between gap-2 text-start data-[state=open]:border-ring data-[state=open]:ring-[3px] data-[state=open]:ring-ring/20",
                )}
              >
                <span className="truncate">
                  {active
                    ? (active.projectName ?? active.name)
                    : t("tasks.workspace")}
                </span>
                <ChevronDown
                  aria-hidden="true"
                  className="h-4 w-4 shrink-0 opacity-50"
                  strokeWidth={1.5}
                />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-[220px]">
              {workspaces.map((entry) => (
                <DropdownMenuItem
                  key={entry.root}
                  disabled={!entry.valid}
                  onSelect={() => void selectWorkspace(entry.root)}
                >
                  <Check
                    aria-hidden="true"
                    strokeWidth={2}
                    className={cn(
                      "h-3.5 w-3.5 shrink-0",
                      entry.root === activeRoot ? "opacity-100" : "opacity-0",
                    )}
                  />
                  <span className="truncate">
                    {entry.projectName ?? entry.name}
                  </span>
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() =>
                  deferAfterMenuClose(() => void handleAddWorkspace())
                }
              >
                <FolderPlus
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0"
                  strokeWidth={1.5}
                />
                {t("tasks.addWorkspace")}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!active}
                onSelect={() => active && setRemoveTarget(active.root)}
              >
                <FolderMinus
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0"
                  strokeWidth={1.5}
                />
                {t("tasks.removeWorkspace")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {viewMode !== "review" && (
          <HoverTip content={t("tasks.refresh")}>
            <Button
              variant="ghost"
              size="icon-compact"
              aria-label={t("tasks.refresh")}
              onClick={() => void reload()}
            >
              <RefreshCw data-icon className="h-3.5 w-3.5" strokeWidth={1.5} />
            </Button>
          </HoverTip>
        )}
      </>
    ) : null;

  return (
    <div
      className={cn(
        "flex min-h-0 flex-col",
        // 嵌进插件中心时用与其它插件页同一个版心：切页签时左右边缘不跳。
        // 还要接住外层给的高度（flex-1）：列行靠它才能铺满窗口、滚动交给列内，
        // 否则列高退化成最长列的内容高，窗口下方白白空出一条。
        embedded ? cn(pluginCardPageClass, "flex-1 gap-3 pb-4") : "flex-1",
      )}
    >
      {embedded ? (
        !(
          viewMode === "review" &&
          controlledViewMode !== undefined &&
          isControlledRoot
        ) && (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {headerActions}
          </div>
        )
      ) : (
        <AppPageHeader
          variant="page"
          icon={<SquareKanban className="size-[22px]" strokeWidth={1.5} />}
          title={t("tasks.title")}
          actions={headerActions}
        />
      )}
      {renderBody()}

      {!hidePluginGuide && (
        <div className={embedded ? "shrink-0" : "shrink-0 px-4 pb-4"}>
          {/* 说明块是给第一次用的人看的：看板本身要占满一屏，这里默认收成一行。 */}
          <PluginGuide
            pluginId="task-board"
            collapsible
            defaultCollapsed
            what={t("tasks.about.what")}
            steps={[1, 2, 3, 4, 5].map((step) => t(`tasks.about.step${step}`))}
            notes={t("tasks.about.note")}
          />
        </div>
      )}

      <TaskDetailSheet
        key={detail?.task.id ?? "closed"}
        detail={detail}
        statuses={board?.statuses ?? []}
        defaultStatus={board?.defaultStatus ?? null}
        terminalApps={terminalApps}
        busy={busy}
        run={detail ? router.runsByTask.get(detail.task.id) : undefined}
        liveSessionIds={liveSessions}
        onOpenSession={(appId, sessionId) =>
          void handleOpenSession(appId, sessionId)
        }
        onOpenWorker={() => void handleOpenWorker()}
        onAutoStart={handleAutoStart}
        onAutoPause={handleAutoPause}
        onAutoResume={handleAutoResume}
        onAutoForceEnd={handleAutoForceEnd}
        agents={routerAgents}
        allowedAgents={allowedAgents}
        onAssign={(agentId, start) => {
          if (detail) assignTask(detail.task, agentId, start);
        }}
        onEnableAndStart={(agentId) => {
          if (!activeRoot || !detail) return;
          const taskId = detail.task.id;
          const root = activeRoot;
          void runRouterAction(async () => {
            const latest = await superAgentApi.settings();
            await router.saveSettings({
              ...latest,
              ...withAgentEnabled(latest, agentId, true),
            });
            await superAgentApi.start(root, taskId);
            await loadBoard(root);
            toast.success(t("tasks.router.started"));
            const status = await superAgentApi.status().catch(() => null);
            const started = status?.runs.find(
              (entry) => entry.taskId === taskId && entry.root === root,
            );
            if (started?.sessionId && started.workerApp) {
              await handleOpenSession(started.workerApp, started.sessionId);
            }
          });
        }}
        onResolve={(decision) => {
          if (!activeRoot || !detail) return;
          const run = router.runsByTask.get(detail.task.id);
          if (!run) return;
          void runRouterAction(async () => {
            await superAgentApi.resolve(
              activeRoot,
              detail.task.id,
              decision,
              run.updatedAt,
              detail.task.fingerprint,
            );
            await loadBoard(activeRoot);
          });
        }}
        onSetSchedule={handleSetSchedule}
        onSetSession={handleSetSession}
        repoRoot={activeRoot}
        onSendDiscussion={() => handleSendDiscussion()}
        onSayDiscussion={(message) => handleSayDiscussion(message)}
        onDeriveDiscussion={(note) => handleDeriveDiscussion(note)}
        onConvertDiscussion={() => handleConvertDiscussion()}
        onDiscardDiscussion={async () => {
          if (detail) setDiscardTarget(detail.task);
        }}
        onOpenTask={(taskId) => void openTaskById(taskId)}
        focusDiscussion={focusDiscussion}
        discussionReplying={replyingTask?.taskId === detail?.task.id}
        discussionFirstMessage={
          replyingTask && replyingTask.taskId === detail?.task.id
            ? replyingTask.message
            : null
        }
        onRevealArtifact={handleRevealArtifact}
        onRevealPath={handleRevealPath}
        onClose={() => {
          setDetail(null);
          setFocusDiscussion(false);
        }}
        onSetStatus={(status) => {
          if (detail) void handleSetStatus(detail.task, status);
        }}
        onArchive={() => {
          if (detail) handleArchive(detail.task);
        }}
        onUnlink={(sessionId) => void handleUnlink(sessionId)}
      />

      {agentEditor ? (
        <RouterAgentDialog
          draft={agentEditor.agent}
          isNew={agentEditor.isNew}
          terminalApps={terminalApps}
          routerAvatar={settings?.routerAvatar ?? ""}
          onCancel={() => setAgentEditor(null)}
          onSave={(agent) => {
            const isNew = agentEditor.isNew;
            setAgentEditor(null);
            if (!settings) return;
            void runRouterAction(async () => {
              await router.saveSettings({
                ...settings,
                ...withAgentSaved(settings, agent, isNew),
              });
            });
          }}
        />
      ) : null}

      <ConfirmDialog
        isOpen={Boolean(initTarget)}
        variant="info"
        title={t("tasks.initTitle")}
        message={t("tasks.initMessage")}
        confirmText={t("tasks.initWorkspace")}
        onConfirm={() => {
          if (initTarget) void handleInit(initTarget);
          else setInitTarget(null);
        }}
        onCancel={() => setInitTarget(null)}
      />
      <ConfirmDialog
        isOpen={Boolean(removeTarget)}
        title={t("tasks.removeWorkspace")}
        message={t("tasks.removeWorkspaceMessage")}
        confirmText={t("tasks.removeWorkspace")}
        onConfirm={() => {
          if (removeTarget) void handleRemove(removeTarget);
          else setRemoveTarget(null);
        }}
        onCancel={() => setRemoveTarget(null)}
      />
      <ConfirmDialog
        isOpen={Boolean(archiveTarget)}
        title={t("tasks.archiveTitle")}
        message={t("tasks.archiveMessage")}
        confirmText={t("tasks.archive")}
        pending={busy}
        onConfirm={() => void confirmArchive()}
        onCancel={() => setArchiveTarget(null)}
      />
      <ConfirmDialog
        isOpen={deleteSpecTarget !== null}
        title="删除任务规则？"
        message={
          deleteSpecTarget
            ? `确定要删除「${deleteSpecTarget.title || deleteSpecTarget.id}」吗？删除后将不再按定时或信号触发。`
            : ""
        }
        confirmText="删除"
        cancelText={t("common.cancel")}
        pending={
          deleteSpecTarget !== null && specBusyId === deleteSpecTarget.id
        }
        onConfirm={() => void handleSpecDeleteConfirm()}
        onCancel={() => {
          if (!specBusyId) setDeleteSpecTarget(null);
        }}
      />
      <ConfirmDialog
        isOpen={Boolean(discardTarget)}
        title={t("tasks.discussion.discardTitle")}
        message={`${discardTarget?.title ?? ""}\n\n${t("tasks.discussion.discardMessage")}`}
        confirmText={t("tasks.discussion.discard")}
        pending={busy}
        onConfirm={() => void handleDiscardDiscussion()}
        onCancel={() => setDiscardTarget(null)}
      />
    </div>
  );
}

const DONE_PREVIEW_COUNT = 5;

function boardDate(task: TaskCard) {
  return task.updatedDate || task.createdDate || "";
}

function BoardColumnView({
  status,
  tasks,
  runs,
  specsByBoardTask,
  agentNamesById,
  draggingId,
  onOpen,
  onDiscard,
  onCreate,
  onDiscuss,
}: {
  status: string;
  tasks: TaskCard[];
  runs: Map<string, RouterTaskRun>;
  specsByBoardTask: Map<string, TaskSpec>;
  agentNamesById: Map<string, string>;
  draggingId: string | null;
  onOpen: (task: TaskCard) => void;
  onDiscard: (task: TaskCard) => void;
  /** 只在默认列传：快速新建入口固定在该列第一条 */
  onCreate?: (title: string, timing: NewTaskTiming) => Promise<boolean>;
  /** 只在默认列传：一句话成卡并直接进入讨论 */
  onDiscuss?: (title: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const done = status.toLowerCase() === "done";
  const [expanded, setExpanded] = useState(false);
  const ordered = useMemo(
    () =>
      done
        ? [...tasks].sort(
            (a, b) =>
              boardDate(b).localeCompare(boardDate(a)) ||
              b.id.localeCompare(a.id, undefined, { numeric: true }),
          )
        : tasks,
    [done, tasks],
  );
  const visible =
    done && !expanded ? ordered.slice(0, DONE_PREVIEW_COUNT) : ordered;
  const { setNodeRef, isOver } = useDroppable({ id: `column:${status}` });

  return (
    <section
      ref={setNodeRef}
      aria-label={status}
      className={cn(
        // 列平分看板宽度，而不是各占 300 固定宽：这样整块的左右边缘与
        // 上方工具栏、下方说明块落在同一条线上，右侧不再空出一条。
        // 列是「托盘」：满色 bg-subtle、不描边。卡片要压在它上面，托盘自己不该带边框，
        // 否则两个有边的盒子叠在一起，谁在上看不出来。
        // 列多到放不下时（min-w 撑住）仍然走横向滚动。
        // 列高度必须被看板框住（min-h-0 + overflow-hidden），否则卡片一多整列跟着长高，
        // 页面变成一条长列表、各列底边错开，滚动条也无从出现——滚动交给列内的卡片区。
        "flex min-h-0 min-w-[240px] flex-1 basis-0 flex-col overflow-hidden rounded-panel bg-subtle transition-colors",
        // 拖动悬停：整列压深一档。注意不能用 bg-selected/70 这类透明度写法——
        // 主题色是 var(--bg-*) 形式，Tailwind 生成不出带 alpha 的类，会静默失效。
        isOver && "bg-selected",
      )}
    >
      {/* 内边距与卡片列表一致（px-2.5），列名和卡片左边缘才对得齐；也让卡片投影有地方落 */}
      <header className="flex h-9 shrink-0 items-center gap-2 px-2.5">
        <h2 className="m-0 truncate text-section text-fg-1">{status}</h2>
        <span className="shrink-0 text-caption tabular-nums text-fg-3">
          {tasks.length}
        </span>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto scroll-stable px-2.5 pb-2.5">
        {onCreate ? (
          <NewTaskComposer onCreate={onCreate} onDiscuss={onDiscuss} />
        ) : null}
        {tasks.length === 0 ? (
          <p className="m-0 px-2 py-3 text-caption text-fg-3">
            {t("tasks.columnEmpty")}
          </p>
        ) : (
          visible.map((task) => (
            <TaskCardView
              key={task.id}
              compact={done}
              task={task}
              run={runs.get(task.id)}
              linkedSpec={specsByBoardTask.get(task.id)}
              agentNamesById={agentNamesById}
              dragging={draggingId === task.id}
              onOpen={onOpen}
              onDiscard={onDiscard}
            />
          ))
        )}
        {done && tasks.length > DONE_PREVIEW_COUNT && (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            className="rounded-control px-2 py-1 text-start text-caption text-fg-2 hover:bg-selected"
          >
            {expanded
              ? t("tasks.collapseDone")
              : t("tasks.expandDone", {
                  count: tasks.length - DONE_PREVIEW_COUNT,
                })}
          </button>
        )}
      </div>
    </section>
  );
}

/**
 * 这些状态下排期不会到点就跑：它在跑、排队、等人回话、被暂停，
 * 后端 `advance_schedules` 会跳过它。此时卡片不承诺「下次什么时候」，
 * 否则就成了一句看着确定、其实不会发生的时间。
 */
const SCHEDULE_HELD_STATES: ReadonlySet<RouterRunState> = new Set([
  "queued",
  "dispatched",
  "working",
  "needs-you",
  "paused",
]);

function TaskCardView({
  compact,
  task,
  run,
  linkedSpec,
  agentNamesById,
  dragging,
  onOpen,
  onDiscard,
}: {
  task: TaskCard;
  compact: boolean;
  /** 这张卡的自动调度运行态；没有就是还没交给调度器 */
  run: RouterTaskRun | undefined;
  /** 从对话 / 任务规则创建的 TaskSpec 反向关联 */
  linkedSpec?: TaskSpec;
  agentNamesById: Map<string, string>;
  dragging: boolean;
  onOpen: (task: TaskCard) => void;
  onDiscard: (task: TaskCard) => void;
}) {
  const { t } = useTranslation();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    isDragging,
  } = useDraggable({ id: task.id, data: { task } });
  // 等待期的卡要靠这一行解释「在等下一轮」；看板 20 秒读一次，到点会自己变成「已到点」。
  const hint =
    task.schedule && !(run && SCHEDULE_HELD_STATES.has(run.state))
      ? nextRunHint(t, task.schedule)
      : null;

  return (
    <article
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform) }}
      className={cn(
        "group relative rounded-control border border-border bg-surface shadow-v7-card transition-shadow hover:shadow-v7-card-hover",
        (isDragging || dragging) && "opacity-40",
      )}
    >
      <button
        type="button"
        onClick={() => onOpen(task)}
        title={compact ? task.title : undefined}
        className={cn(
          "block w-full rounded-control text-start",
          compact ? "px-2 py-1 pe-7" : "p-2.5 pe-7",
          task.kind === "discussion" && "pe-14",
        )}
        aria-label={task.title}
      >
        <span
          className={cn(
            "block font-medium leading-snug text-fg-1",
            // 三档字号必须一眼分开：列头 15/600、卡标题 13/500、元信息 11。
            // 紧凑的 Done 行是回顾，不需要和待办卡一样重。
            compact
              ? "truncate text-caption"
              : "text-body [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:3] overflow-hidden",
          )}
        >
          {task.title}
        </span>
        {/* 待决定的问题就是这张卡现在唯一的内容：卡面不展示它，用户点开才知道要定什么。 */}
        {task.discussionQuestion ? (
          <span
            className={cn(
              "mt-1 flex items-start gap-1.5 text-[11px] leading-snug text-fg-2",
              compact && "truncate",
            )}
          >
            <MessageSquare
              aria-hidden="true"
              className="mt-[2px] h-3 w-3 shrink-0 text-fg-3"
              strokeWidth={1.5}
            />
            <span className={compact ? "truncate" : "line-clamp-2"}>
              {task.discussionQuestion}
            </span>
          </span>
        ) : null}
        <span
          className={cn(
            "flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-fg-3",
            !compact && "mt-1.5",
          )}
        >
          {(!compact || run?.state === "failed") && <RunStateBadge run={run} />}
          {run &&
            (run.state === "dispatched" || run.state === "working") &&
            (() => {
              const stalled = stalledMinutesLabel(run.updatedAt, Date.now());
              if (!stalled) return null;
              return (
                <span className="shrink-0 rounded bg-warning-soft px-1.5 py-0.5 text-[10px] font-medium text-warning">
                  {stalled}
                </span>
              );
            })()}
          <span className="font-mono">{task.id}</span>
          {linkedSpec && !compact ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-action-soft px-1.5 py-[1px] text-[10px] text-action">
              {triggerLabel(linkedSpec.triggerKind)} ·{" "}
              {patternLabel(linkedSpec.pattern)}
            </span>
          ) : null}
          {task.schedule && !compact ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-subtle px-1.5 py-[1px] text-fg-2">
              <Repeat
                aria-hidden="true"
                className="h-2.5 w-2.5"
                strokeWidth={1.5}
              />
              {scheduleLabel(t, task.schedule)}
            </span>
          ) : null}
          {hint ? (
            <span
              className={cn(
                "inline-flex items-center gap-0.5 tabular-nums",
                hint.due && "text-warning-text",
              )}
              title={hint.due ? t("tasks.schedule.due") : undefined}
            >
              <Clock
                aria-hidden="true"
                className="h-2.5 w-2.5"
                strokeWidth={1.5}
              />
              {hint.text}
            </span>
          ) : null}
          {task.artifactCount > 0 ? (
            <span className="inline-flex items-center gap-0.5 tabular-nums">
              <Paperclip
                aria-hidden="true"
                className="h-2.5 w-2.5"
                strokeWidth={1.5}
              />
              {task.artifactCount}
            </span>
          ) : null}
          {task.kind === "discussion" ? (
            <span className="inline-flex items-center gap-0.5 rounded-full bg-subtle px-1.5 py-[1px] text-fg-2">
              <MessageSquare
                aria-hidden="true"
                className="h-2.5 w-2.5"
                strokeWidth={1.5}
              />
              {task.round
                ? t("tasks.discussion.roundShort", { round: task.round })
                : t("tasks.discussion.held")}
            </span>
          ) : task.discussionHold ? (
            <span className="inline-flex items-center gap-0.5 rounded-full bg-subtle px-1.5 py-[1px] text-fg-2">
              <MessageSquare
                aria-hidden="true"
                className="h-2.5 w-2.5"
                strokeWidth={1.5}
              />
              {t("tasks.discussion.held")}
            </span>
          ) : null}
          {task.sourceTask ? (
            <span className="font-mono text-fg-3">
              {t("tasks.discussion.source", { id: task.sourceTask })}
            </span>
          ) : null}
          {compact && boardDate(task) && (
            <time className="ms-auto tabular-nums" title={boardDate(task)}>
              {boardDate(task).slice(0, 10)}
            </time>
          )}
          {/* 一行里不把每个指派人都铺开；过滤已删除的内部 ID（如 agent-uwyfe5），避免脏数据外露 */}
          {!compact && (task.assignees?.length ?? 0) > 0
            ? (() => {
                const firstId = task.assignees?.[0] ?? "";
                const friendly = agentNamesById.get(firstId);
                if (!friendly && /^agent-[a-z0-9]+$/i.test(firstId))
                  return null;
                return (
                  <span className="truncate">
                    {friendly ?? firstId}
                    {(task.assignees?.length ?? 0) > 1
                      ? ` +${(task.assignees?.length ?? 0) - 1}`
                      : ""}
                  </span>
                );
              })()
            : null}
        </span>
      </button>
      {task.kind === "discussion" ? (
        <button
          type="button"
          onClick={() => onDiscard(task)}
          aria-label={`${t("tasks.discussion.discard")}：${task.title}`}
          title={t("tasks.discussion.discard")}
          className="absolute end-7 top-1 flex size-6 items-center justify-center rounded-control text-fg-3 opacity-0 transition-opacity hover:bg-danger-soft hover:text-danger-text focus-visible:text-danger-text focus-visible:opacity-100 group-hover:opacity-100"
        >
          <Trash2
            aria-hidden="true"
            className="h-3.5 w-3.5"
            strokeWidth={1.5}
          />
        </button>
      ) : null}
      <button
        ref={setActivatorNodeRef}
        type="button"
        {...attributes}
        {...listeners}
        aria-label={t("tasks.dragHint")}
        title={t("tasks.dragHint")}
        className="absolute end-1 top-1 flex size-6 cursor-grab items-center justify-center rounded-control text-fg-3 opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 active:cursor-grabbing"
      >
        <GripVertical
          aria-hidden="true"
          className="h-3.5 w-3.5"
          strokeWidth={1.5}
        />
      </button>
    </article>
  );
}

/** 拖拽时跟随指针的卡片副本：列本身是滚动容器，不套 DragOverlay 会被裁掉。 */
function CardPreview({ task }: { task: TaskCard }) {
  return (
    <div className="w-[284px] rounded-control border border-border bg-surface p-2.5 shadow-v7-lg">
      <span className="block text-caption font-medium leading-snug text-fg-1 [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:3] overflow-hidden">
        {task.title}
      </span>
      <span className="mt-1.5 block font-mono text-[11px] text-fg-3">
        {task.id}
      </span>
    </div>
  );
}
