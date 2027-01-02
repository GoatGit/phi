import {
  consumePendingBotDraft,
  PREFILL_BOT_DRAFT_EVENT,
} from "@/lib/sendToBot";
import {
  LocalCmdConfirmBar,
  LocalCmdResultCard,
  parseExplicitLocalCommand,
} from "./LocalCmdPanel";
import {
  ThreadAttentionActions,
  ThreadAttentionTabs,
  classifyThreadAttention,
  type ThreadAttentionFilter,
} from "./ThreadAttentionControls";
import { AttachmentSnapshotBadge } from "./AttachmentSnapshotBadge";
import {
  findGroupedEntryForModel,
  groupVariantModels,
  parseEffortSuffix,
  pickVariantModel,
  type VariantEffort,
} from "./modelVariantGrouping";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { humanizeError } from "@/utils/errorUtils";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  AlertCircle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  Clock,
  Copy,
  GitBranch,
  Globe,
  ListChecks,
  ListPlus,
  Loader2,
  Pencil,
  Play,
  Quote,
  RotateCcw,
  Square,
  Trash2,
  X,
} from "@/components/icons/phiIconSet";
import {
  PhiArena as Swords,
  PhiAtSign as AtSign,
  PhiBookOpen as BookOpen,
  PhiCrown as Crown,
  PhiFolder as Folder,
  PhiRelay as Workflow,
  PhiTerminal as TerminalIcon,
  PhiTopic as MessageSquarePlus,
  PhiUsers as Users,
} from "@/components/icons/PhiIcons";
import { toast } from "sonner";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { AgentAvatar } from "@/components/tasks/AgentAvatar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { BotMarkdown } from "./BotMarkdown";
import { BotMemoryDialog } from "./BotMemoryDialog";
import { TaskRulesSheet } from "./TaskRulesSheet";
import { BOT_ENGINE_OPTIONS, botEngineLabel } from "./BotEditorDialog";
import { AttachmentChipsRow, ComposerPlusMenu } from "./ComposerPlusMenu";
import { VoiceInputButton } from "./VoiceInputButton";
import { estimateContextWatermark } from "@/lib/contextBudget";
import {
  recordLatestNotificationTarget,
  suggestMcpToolsForDraft,
} from "@/lib/agentPresets";
import { uniqueAttachmentFilename } from "@/lib/filePathLinks";
import { playNotifyChime } from "@/lib/notifyChime";
import { setDirtySource } from "@/lib/dirtyRegistry";
import { useAllMcpServers } from "@/hooks/useMcp";
import { SlashCommandMenu } from "./SlashCommandMenu";
import { TaskConfirmCard, type TaskConfirmResult } from "./TaskConfirmCard";
import { TeamBlueprintCard } from "./TeamBlueprintCard";
import { TaskPlanCard } from "./TaskPlanCard";
import { PlanGateCard } from "./PlanGateCard";
import { TaskPlansDrawer } from "./TaskPlansDrawer";
import { TaskRunCard, TaskResultCard } from "./TaskRunCard";
import {
  formatTaskCardMessage,
  parseTaskCardMessage,
  parseTaskResultMessage,
} from "./taskCardProtocol";
import {
  autogovApi,
  parseBlueprintFromText,
  stripBlueprintBlock,
  stripStreamingBlueprintTail,
  type TeamBlueprint,
} from "@/lib/api/autogov";
import {
  parseInlinePlanGate,
  parseTaskPlanFromText,
  stripIncompleteTaskPlanTail,
  stripTaskPlanBlock,
  taskPlanApi,
  type TaskPlanDraft,
} from "@/lib/api/taskPlan";
import {
  DistillTaskCard,
  type DistillTaskConfirmPayload,
} from "./DistillTaskCard";
import {
  formatAttachmentsForPrompt,
  groupModeForSlashCommand,
  normalizeLeadingSlash,
  parseSlashTaskInput,
  pathsToComposerAttachments,
  registerComposerFileDropHandler,
  SLASH_TASK_COMMANDS,
  syncDraftPrefixForGroupMode,
  type ComposerAttachment,
  type ParsedTaskDraft,
} from "./taskCommands";
import { taskSpecsApi } from "@/lib/api/taskSpecs";
import {
  botsApi,
  isLeadBot,
  type ArenaCandidateReply,
  type BotAttachment,
  type BotGroup,
  type BotMessage,
  type BotThread,
  type EngineCatalogEntry,
  type GroupMode,
  type TaskDistillDraft,
  type ThreadTargetKind,
  type WorkspaceLiveStatus,
} from "@/lib/api/bots";
import { superAgentApi, type RouterAgent } from "@/lib/api/superAgent";
import {
  taskErrorMessage,
  tasksApi,
  type TaskWorkspace,
} from "@/lib/api/tasks";
import {
  normalizeWorkspacePath,
  workspaceBasename,
} from "@/hooks/useWorkspaces";
import { cn } from "@/lib/utils";

// 模块级运行中会话注册表：跨页面切换/组件卸载保持「正在思考」状态与完成后的自动刷新
interface InFlightThreadState {
  mode: GroupMode | null;
  startedAt: number;
}
interface CapturedThreadStep {
  botId: string;
  stepIndex: number;
  state: string;
  toolName: string;
  summary: string;
  output?: string | null;
  durationMs?: number | null;
}
const inFlightThreads = new Map<string, InFlightThreadState>();
/** 按 threadId 持久化未发送草稿与附件，切换 Bot/群组/话题时不丢失、不串发附件。 */
const BOT_DRAFTS_STORAGE_KEY = "phi:bot-drafts:v1";
const MAX_PERSISTED_DRAFTS = 50;
const MAX_CACHED_ATTACHMENTS_THREADS = 20;
let persistDraftsTimer: number | null = null;
function loadPersistedDrafts(): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const raw = localStorage.getItem(BOT_DRAFTS_STORAGE_KEY);
    if (!raw) return map;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return map;
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && v) map.set(k, v);
    }
  } catch {
    // 忽略存储异常
  }
  return map;
}
function persistDrafts(map: Map<string, string>): void {
  if (persistDraftsTimer !== null) {
    window.clearTimeout(persistDraftsTimer);
  }
  persistDraftsTimer = window.setTimeout(() => {
    persistDraftsTimer = null;
    try {
      const entries = Array.from(map.entries()).slice(-MAX_PERSISTED_DRAFTS);
      localStorage.setItem(
        BOT_DRAFTS_STORAGE_KEY,
        JSON.stringify(Object.fromEntries(entries)),
      );
    } catch {
      // 忽略配额异常
    }
  }, 300);
}
const BLUEPRINT_STATE_KEY = "phi:blueprint-state:v1";
type BlueprintCardStatus = "applied" | "dismissed";
const loadBlueprintStates = (): Record<string, BlueprintCardStatus> => {
  try {
    const raw = localStorage.getItem(BLUEPRINT_STATE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, BlueprintCardStatus>) : {};
  } catch {
    return {};
  }
};
const saveBlueprintStates = (m: Record<string, BlueprintCardStatus>) => {
  try {
    localStorage.setItem(
      BLUEPRINT_STATE_KEY,
      JSON.stringify(Object.fromEntries(Object.entries(m).slice(-200))),
    );
  } catch {}
};
const TASK_PLAN_STATE_KEY = "phi:task-plan-state:v1";
const loadTaskPlanStates = (): Record<string, BlueprintCardStatus> => {
  try {
    const raw = localStorage.getItem(TASK_PLAN_STATE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, BlueprintCardStatus>) : {};
  } catch {
    return {};
  }
};
const saveTaskPlanStates = (m: Record<string, BlueprintCardStatus>) => {
  try {
    localStorage.setItem(
      TASK_PLAN_STATE_KEY,
      JSON.stringify(Object.fromEntries(Object.entries(m).slice(-200))),
    );
  } catch {}
};
const draftsByThread = loadPersistedDrafts();
const attachmentsByThread = new Map<string, ComposerAttachment[]>();
/** 仅供宿主在新建话题后填充待确认的图文草稿。 */
export function stageVisualDraft(
  threadId: string,
  text: string,
  path: string | null,
  name: string,
) {
  draftsByThread.set(threadId, text);
  if (!path) return;
  attachmentsByThread.set(threadId, [
    { id: `img-${threadId}`, kind: "image", name, value: path },
  ]);
}

const pendingOptimisticByThread = new Map<string, BotMessage>();
const stepsByThread = new Map<string, CapturedThreadStep[]>();
const inFlightListeners = new Set<() => void>();
const completedThreadListeners = new Set<(threadId: string) => void>();

function mergePendingOptimistic(
  threadId: string,
  rows: BotMessage[],
): BotMessage[] {
  const pending = pendingOptimisticByThread.get(threadId);
  if (!pending) return rows;
  if (rows.some((m) => m.id === pending.id)) return rows;
  if (
    rows.some(
      (m) =>
        m.senderKind === "user" &&
        m.content === pending.content &&
        Math.abs(m.createdAt - pending.createdAt) < 120_000,
    )
  ) {
    return rows;
  }
  return [...rows, pending];
}

function notifyInFlightChange() {
  for (const fn of inFlightListeners) fn();
}

function notifyThreadCompleted(threadId: string) {
  for (const fn of completedThreadListeners) fn(threadId);
}

function normalizeWsPath(root: string | null | undefined): string | null {
  const norm = normalizeWorkspacePath(root?.trim());
  return norm || null;
}

function sameWorkspaceRoot(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const na = normalizeWsPath(a);
  const nb = normalizeWsPath(b);
  return na !== null && nb !== null && na === nb;
}

interface BotChatPageProps {
  targetKind: ThreadTargetKind;
  bot: RouterAgent | null;
  group: BotGroup | null;
  allBots: RouterAgent[];
  workspaces: TaskWorkspace[];
  /** 从工作区双向直达或召唤时优先选中的线程 ID。 */
  preferredThreadId?: string | null;
  /** 嵌入工作区「对话」页签时启用紧凑内联工具栏，不重复渲染 AppPageHeader。 */
  embedded?: boolean;
  /** 锁定当前对话归属的工作区（工作区入口页用）：仅列出/新建挂载到该工作区的线程。 */
  lockedWorkspaceRoot?: string | null;
  /** 嵌入态工具栏左侧插槽（例如工作区「找谁聊」Bot/群组选择器）。 */
  toolbarLeading?: ReactNode;
  onEditBot: (bot: RouterAgent) => void;
  onEditGroup: (group: BotGroup) => void;
  onUpdateBotEngine?: (
    bot: RouterAgent,
    appId: string,
    chatModel?: string | null,
  ) => Promise<void> | void;
  onOpenWorkspaceBoard?: (workspaceRoot: string) => void;
  onOpenWorkspaceFiles?: (workspaceRoot: string) => void;
  onOpenWorkspaceTerminal?: (workspaceRoot: string, appId?: string) => void;
  onOpenWorker?: (root: string, taskId: string) => void | Promise<unknown>;
}

const MAX_ARENA_BOTS = 4;
const OPAQUE_AGENT_ID_RE = /^agent-[a-z0-9]{4,}$/i;

function botMentionHandle(member: RouterAgent): string {
  const id = member.id.trim();
  const name = member.name.trim();
  if (id && !OPAQUE_AGENT_ID_RE.test(id)) {
    return id;
  }
  if (name && !/\s/.test(name)) {
    return name;
  }
  return id || name;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasMentionToken(text: string, id: string): boolean {
  const re = new RegExp(`(?:^|\\s)@${escapeRegExp(id)}(?=\\s|$)`);
  return re.test(text);
}

function toggleMentionToken(text: string, id: string): string {
  if (hasMentionToken(text, id)) {
    const re = new RegExp(`(^|\\s)@${escapeRegExp(id)}(?=\\s|$)`, "g");
    return text
      .replace(re, "$1")
      .replace(/\s{2,}/g, " ")
      .trimStart();
  }
  const trimmedEnd = text.replace(/\s+$/, "");
  return trimmedEnd ? `${trimmedEnd} @${id} ` : `@${id} `;
}

interface MentionCandidate {
  id: string;
  label: string;
  sublabel: string;
  avatar?: string;
}

const BOT_STEPS_STORAGE_KEY = "phi-bot-steps-v1";
const MAX_PERSISTED_STEP_MESSAGES = 60;

interface PersistedStep {
  stepIndex: number;
  state: string;
  toolName: string;
  summary: string;
  output?: string | null;
  durationMs?: number | null;
}

function readPersistedSteps(): Record<string, PersistedStep[]> {
  try {
    const raw = localStorage.getItem(BOT_STEPS_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, PersistedStep[]>) : {};
  } catch {
    return {};
  }
}

function writePersistedSteps(map: Record<string, PersistedStep[]>) {
  try {
    const keys = Object.keys(map);
    const trimmed =
      keys.length > MAX_PERSISTED_STEP_MESSAGES
        ? Object.fromEntries(
            keys.slice(-MAX_PERSISTED_STEP_MESSAGES).map((k) => [k, map[k]]),
          )
        : map;
    localStorage.setItem(BOT_STEPS_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // ignore storage errors
  }
}

export function BotChatPage({
  targetKind,
  bot,
  group,
  allBots,
  workspaces,
  preferredThreadId = null,
  embedded = false,
  lockedWorkspaceRoot = null,
  toolbarLeading,
  onEditBot,
  onEditGroup,
  onUpdateBotEngine,
  onOpenWorkspaceBoard,
  onOpenWorkspaceFiles,
  onOpenWorkspaceTerminal,
  onOpenWorker,
}: BotChatPageProps) {
  const { t } = useTranslation();
  const targetId = targetKind === "bot" ? (bot?.id ?? "") : (group?.id ?? "");
  const pageTitle =
    targetKind === "bot" ? (bot?.name ?? "") : (group?.name ?? "");
  const pageDesc =
    targetKind === "bot"
      ? (bot?.description ?? "")
      : (group?.description ?? "");
  const defaultWorkspace =
    lockedWorkspaceRoot ??
    (targetKind === "bot"
      ? (bot?.defaultWorkspace ?? null)
      : (group?.defaultWorkspace ?? null));

  const [threads, setThreads] = useState<BotThread[]>([]);
  const threadsRef = useRef<BotThread[]>([]);
  threadsRef.current = threads;
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [messages, setMessages] = useState<BotMessage[]>([]);
  const [loadingThread, setLoadingThread] = useState(false);
  const [, setInFlightTick] = useState(0);
  useEffect(() => {
    const onInFlight = () => setInFlightTick((n) => n + 1);
    const onCompleted = (completedId: string) => {
      if (activeThreadIdRef.current !== completedId) return;
      void botsApi
        .listMessages(completedId)
        .then((rows) => {
          if (activeThreadIdRef.current === completedId) {
            setMessages(mergePendingOptimistic(completedId, rows));
          }
        })
        .catch(() => {});
    };
    inFlightListeners.add(onInFlight);
    completedThreadListeners.add(onCompleted);
    return () => {
      inFlightListeners.delete(onInFlight);
      completedThreadListeners.delete(onCompleted);
    };
  }, []);
  const [draft, setDraft] = useState("");
  const draftDirtyRef = useRef(false);
  draftDirtyRef.current = draft.trim().length > 0;
  useEffect(() => {
    setDirtySource(
      `bot-chat:${targetKind}:${targetId}`,
      draft.trim().length > 0 ? "未发送的 Bot/群聊草稿" : null,
    );
    return () => {
      setDirtySource(`bot-chat:${targetKind}:${targetId}`, null);
    };
  }, [draft, targetKind, targetId]);
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!draftDirtyRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);
  const [streamingReply, setStreamingReply] = useState<{
    threadId: string;
    botId: string;
    botName: string;
    text: string;
  } | null>(null);
  const [streamSteps, setStreamSteps] = useState<
    Array<{
      threadId: string;
      stepIndex: number;
      state: string;
      toolName: string;
      summary: string;
      output?: string | null;
      durationMs?: number | null;
    }>
  >([]);
  const [expandedStepIdx, setExpandedStepIdx] = useState<number | null>(null);
  const [stepsDrawerOpen, setStepsDrawerOpen] = useState(false);
  const [persistedStepsMap, setPersistedStepsMap] =
    useState<Record<string, PersistedStep[]>>(readPersistedSteps);
  const [expandedMsgStepsId, setExpandedMsgStepsId] = useState<string | null>(
    null,
  );

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlistenDelta: (() => void) | null = null;
    let unlistenStep: (() => void) | null = null;
    void listen<{
      threadId: string;
      botId: string;
      botName: string;
      delta: string;
      fullText: string;
    }>("bot:stream-delta", (ev) => {
      if (disposed) return;
      const p = ev.payload;
      if (!p || p.threadId !== activeThreadIdRef.current) return;
      setStreamingReply({
        threadId: p.threadId,
        botId: p.botId,
        botName: p.botName,
        text: p.fullText,
      });
    })
      .then((fn) => {
        if (disposed) fn();
        else unlistenDelta = fn;
      })
      .catch(() => {});
    void listen<{
      threadId: string;
      botId: string;
      botName: string;
      stepIndex: number;
      state: string;
      toolName: string;
      summary: string;
      output?: string | null;
      durationMs?: number | null;
    }>("bot:stream-step", (ev) => {
      if (disposed) return;
      const p = ev.payload;
      if (!p) return;
      // 跨线程缓存步骤，避免用户切换会话后丢失运行中线程的工具过程记录
      const existing = stepsByThread.get(p.threadId) ?? [];
      const nextStep: CapturedThreadStep = {
        botId: p.botId,
        stepIndex: p.stepIndex,
        state: p.state,
        toolName: p.toolName,
        summary: p.summary,
        output: p.output,
        durationMs: p.durationMs,
      };
      const existingIdx = existing.findIndex(
        (s) => s.botId === p.botId && s.stepIndex === p.stepIndex,
      );
      const updatedList =
        existingIdx >= 0
          ? existing.map((item, i) => (i === existingIdx ? nextStep : item))
          : [...existing.slice(-79), nextStep];
      stepsByThread.set(p.threadId, updatedList);
      if (p.threadId !== activeThreadIdRef.current) return;
      setStreamSteps((prev) => {
        const filtered = prev.filter((s) => s.threadId === p.threadId);
        const idx = filtered.findIndex((s) => s.stepIndex === p.stepIndex);
        const nextItem = {
          threadId: p.threadId,
          stepIndex: p.stepIndex,
          state: p.state,
          toolName: p.toolName,
          summary: p.summary,
          output: p.output,
          durationMs: p.durationMs,
        };
        if (idx >= 0) {
          const copy = [...filtered];
          copy[idx] = nextItem;
          return copy;
        }
        return [...filtered.slice(-19), nextItem];
      });
    })
      .then((fn) => {
        if (disposed) fn();
        else unlistenStep = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlistenDelta?.();
      unlistenStep?.();
    };
  }, []);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [plansDrawerOpen, setPlansDrawerOpen] = useState(false);
  const [planSubmitting, setPlanSubmitting] = useState(false);
  const planSubmittingRef = useRef(false);
  const [taskPlanStates, setTaskPlanStates] =
    useState<Record<string, BlueprintCardStatus>>(loadTaskPlanStates);
  const updateTaskPlanState = useCallback(
    (id: string, status: BlueprintCardStatus | null) => {
      setTaskPlanStates((prev) => {
        const next = { ...prev };
        if (status) next[id] = status;
        else delete next[id];
        saveTaskPlanStates(next);
        return next;
      });
    },
    [],
  );
  const [memoryBotId, setMemoryBotId] = useState<string>("");
  const [memoryBotName, setMemoryBotName] = useState<string>("");
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [slashIndex, setSlashIndex] = useState(0);
  const [pendingTaskDraft, setPendingTaskDraft] =
    useState<ParsedTaskDraft | null>(null);
  const [pendingBlueprint, setPendingBlueprint] =
    useState<TeamBlueprint | null>(null);
  const [blueprintSubmitting, setBlueprintSubmitting] = useState(false);
  const [blueprintStates, setBlueprintStates] =
    useState<Record<string, BlueprintCardStatus>>(loadBlueprintStates);
  const updateBlueprintState = useCallback(
    (id: string, status: BlueprintCardStatus | null) => {
      setBlueprintStates((prev) => {
        const next = { ...prev };
        if (status) next[id] = status;
        else delete next[id];
        saveBlueprintStates(next);
        return next;
      });
    },
    [],
  );
  const [taskSubmitting, setTaskSubmitting] = useState(false);
  const [threadFilter, setThreadFilter] =
    useState<ThreadAttentionFilter>("active");
  const [pendingLocalCmd, setPendingLocalCmd] = useState<string | null>(null);
  const [runningLocalCmd, setRunningLocalCmd] = useState(false);
  const [distillState, setDistillState] = useState<{
    sourceText: string;
    draft: TaskDistillDraft;
    distilling: boolean;
    defaultAssigneeBotId: string | null;
  } | null>(null);
  const [distillSubmitting, setDistillSubmitting] = useState(false);
  const distillSeqRef = useRef(0);
  const [distillReceipt, setDistillReceipt] = useState<{
    id: string;
    title: string;
    held: boolean;
    autoStarted: boolean;
    startError?: string | null;
  } | null>(null);
  const [selectionMenu, setSelectionMenu] = useState<{
    x: number;
    y: number;
    text: string;
  } | null>(null);

  useEffect(() => {
    if (!selectionMenu) return;
    const close = () => setSelectionMenu(null);
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
    };
  }, [selectionMenu]);
  // 群聊每次发送任务的协作模式、接力跳数、点击弹出的选人浮层与同题竞跑参战 Bot
  const [composerMode, setComposerMode] = useState<GroupMode>(
    () => group?.mode ?? "mention",
  );
  const [composerMaxHops, setComposerMaxHops] = useState<number>(
    () => group?.maxHops ?? 2,
  );
  const [modePickerOpen, setModePickerOpen] = useState<
    "mention" | "arena" | null
  >(null);
  const [arenaBotIds, setArenaBotIds] = useState<string[]>([]);
  const composerDockRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setComposerMode(group?.mode ?? "mention");
    setComposerMaxHops(group?.maxHops ?? 2);
    setModePickerOpen(null);
    setArenaBotIds([]);
  }, [group?.id]);

  // 点击输入框区域外部或按 Escape 收起 @点名 / 同题竞跑选人弹层
  useEffect(() => {
    if (!modePickerOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        composerDockRef.current &&
        !composerDockRef.current.contains(e.target as Node)
      ) {
        setModePickerOpen(null);
      }
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        setModePickerOpen(null);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [modePickerOpen]);

  // 自动随草稿内容平滑撑开输入框高度（上限 192px，清空后自动回弹）
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 192)}px`;
  }, [draft]);

  // @mention 补全状态
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const streamEndRef = useRef<HTMLDivElement>(null);
  const messageListRef = useRef<HTMLDivElement>(null);
  const isPinnedToBottomRef = useRef(true);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const [editingThreadId, setEditingThreadId] = useState<string | null>(null);
  const [editingThreadTitle, setEditingThreadTitle] = useState("");
  const [confirmClearOtherThreads, setConfirmClearOtherThreads] =
    useState(false);
  const [threadQuery, setThreadQuery] = useState("");
  const [showAllThreads, setShowAllThreads] = useState(false);
  const [confirmDeleteThreadId, setConfirmDeleteThreadId] = useState<
    string | null
  >(null);
  const activeThreadIdRef = useRef<string | null>(null);
  const draftOwnerThreadRef = useRef<string | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const blueprintSeqRef = useRef(0);
  const blueprintSubmittingRef = useRef(false);
  const taskSubmittingRef = useRef(false);
  useEffect(() => {
    const id = draftOwnerThreadRef.current;
    if (!id || id !== activeThreadIdRef.current) return;
    if (draft) {
      draftsByThread.delete(id);
      draftsByThread.set(id, draft);
    } else {
      draftsByThread.delete(id);
    }
    persistDrafts(draftsByThread);
  }, [draft]);

  useEffect(() => {
    const id = draftOwnerThreadRef.current;
    if (!id || id !== activeThreadIdRef.current) return;
    if (attachments.length > 0) {
      attachmentsByThread.delete(id);
      attachmentsByThread.set(id, attachments);
      while (attachmentsByThread.size > MAX_CACHED_ATTACHMENTS_THREADS) {
        const oldestKey = attachmentsByThread.keys().next().value;
        if (oldestKey === undefined) break;
        attachmentsByThread.delete(oldestKey);
      }
    } else {
      attachmentsByThread.delete(id);
    }
  }, [attachments]);

  useEffect(() => {
    draftOwnerThreadRef.current = activeThreadId;
    blueprintSeqRef.current += 1;
    setPendingBlueprint(null);
    setPendingTaskDraft(null);
    const baseDraft = activeThreadId
      ? (draftsByThread.get(activeThreadId) ?? "")
      : "";
    // 仅在 activeThreadId 就绪后才消费 pending 草稿，避免挂载/切 Bot 期间
    // activeThreadId === null 提前消费并在 listThreads 返回后被 "" 覆盖丢失。
    const stashed =
      targetKind === "bot" && activeThreadId
        ? consumePendingBotDraft(targetId)
        : null;
    const restored = stashed
      ? baseDraft.trim()
        ? `${baseDraft.trimEnd()}\n\n${stashed}`
        : stashed
      : baseDraft;
    setDraft(restored);
    setAttachments(
      activeThreadId ? (attachmentsByThread.get(activeThreadId) ?? []) : [],
    );
  }, [activeThreadId, targetId, targetKind]);

  useEffect(() => {
    if (targetKind !== "bot") return;
    const onPrefill = (event: Event) => {
      const detail = (event as CustomEvent<{ botId: string; text: string }>)
        .detail;
      if (!detail || detail.botId !== targetId || !detail.text) return;
      if (!activeThreadId) return;
      const consumed = consumePendingBotDraft(targetId) ?? detail.text;
      setDraft((prev) =>
        prev.trim() ? `${prev.trimEnd()}\n\n${consumed}` : consumed,
      );
      requestAnimationFrame(() => textareaRef.current?.focus());
    };
    window.addEventListener(PREFILL_BOT_DRAFT_EVENT, onPrefill);
    return () => window.removeEventListener(PREFILL_BOT_DRAFT_EVENT, onPrefill);
  }, [activeThreadId, targetId, targetKind]);
  const appliedPreferredRef = useRef<string | null>(null);
  const [liveStatus, setLiveStatus] = useState<WorkspaceLiveStatus | null>(
    null,
  );
  const statusSeqRef = useRef(0);
  const targetSeqRef = useRef(0);

  const groupMembers = useMemo(() => {
    if (targetKind !== "group" || !group) return [];
    return group.memberBotIds
      .map((id) => allBots.find((b) => b.id === id))
      .filter((b): b is RouterAgent => Boolean(b));
  }, [targetKind, group, allBots]);

  const defaultArenaBotIds = useMemo(
    () => groupMembers.slice(0, MAX_ARENA_BOTS).map((m) => m.id),
    [groupMembers],
  );

  const activeArenaContenders = useMemo(() => {
    if (groupMembers.length < 2) return [];
    const selectedSet = new Set(arenaBotIds);
    const valid = groupMembers
      .filter((m) => selectedSet.has(m.id))
      .slice(0, MAX_ARENA_BOTS);
    if (valid.length >= 2) return valid;
    return groupMembers.slice(0, MAX_ARENA_BOTS);
  }, [groupMembers, arenaBotIds]);

  const isCustomArenaSelection = useMemo(() => {
    const activeIds = activeArenaContenders.map((b) => b.id);
    if (activeIds.length !== defaultArenaBotIds.length) return true;
    return activeIds.some((id, idx) => id !== defaultArenaBotIds[idx]);
  }, [activeArenaContenders, defaultArenaBotIds]);

  const toggleArenaBot = useCallback(
    (botId: string) => {
      const currentIds = activeArenaContenders.map((b) => b.id);
      const exists = currentIds.includes(botId);
      if (exists) {
        if (currentIds.length <= 2) return;
        setArenaBotIds(currentIds.filter((id) => id !== botId));
        return;
      }
      if (currentIds.length >= MAX_ARENA_BOTS) return;
      const nextSet = new Set([...currentIds, botId]);
      setArenaBotIds(
        groupMembers
          .filter((m) => nextSet.has(m.id))
          .slice(0, MAX_ARENA_BOTS)
          .map((m) => m.id),
      );
    },
    [activeArenaContenders, groupMembers],
  );

  // 输入框底层引擎选择器作用对象：单聊为当前 Bot；群组/工作区未显式指定时为群主 Lead Bot
  const activeEngineBot = useMemo(() => {
    if (targetKind === "bot") return bot;
    if (group) {
      return (
        groupMembers.find((m) => isLeadBot(m)) ??
        groupMembers.find((m) => m.id === group.leadBotId) ??
        allBots.find((b) => isLeadBot(b)) ??
        groupMembers[0] ??
        allBots[0] ??
        null
      );
    }
    return allBots.find((b) => isLeadBot(b)) ?? allBots[0] ?? null;
  }, [targetKind, bot, group, groupMembers, allBots]);

  const [engineOverrides, setEngineOverrides] = useState<
    Record<
      string,
      {
        appId: string;
        chatModel: string | null;
        reasoningEffort: RouterAgent["reasoningEffort"];
      }
    >
  >({});
  const [engineCatalog, setEngineCatalog] = useState<EngineCatalogEntry[]>([]);
  const [savingEngine, setSavingEngine] = useState(false);
  const [engineMenuOpen, setEngineMenuOpen] = useState(false);

  const activeEngineOverride = activeEngineBot
    ? engineOverrides[activeEngineBot.id]
    : undefined;
  const activeEngineId = activeEngineBot
    ? (
        activeEngineOverride?.appId ??
        activeEngineBot.appId ??
        "claude"
      ).trim() || "claude"
    : "claude";
  const { data: allMcpServers } = useAllMcpServers();
  const enabledMcpNames = useMemo(() => {
    if (!allMcpServers) return [] as string[];
    const servers = Object.values(allMcpServers);
    const key = activeEngineId as keyof (typeof servers)[number]["apps"];
    return servers
      .filter((srv) => Boolean(srv.apps?.[key]))
      .map((srv) => srv.name || srv.id);
  }, [allMcpServers, activeEngineId]);
  const readyMcpCount = allMcpServers
    ? Object.keys(allMcpServers).length === 0
      ? null
      : enabledMcpNames.length
    : null;
  const suggestedMcpNames = useMemo(
    () => suggestMcpToolsForDraft(draft, enabledMcpNames),
    [draft, enabledMcpNames],
  );
  const activeChatModel = activeEngineBot
    ? activeEngineOverride !== undefined
      ? activeEngineOverride.chatModel
      : activeEngineBot.chatModel?.trim() || null
    : null;
  const activeCatalogModel = useMemo(
    () =>
      engineCatalog.find((e) => e.id === activeEngineId)?.activeModel ?? null,
    [engineCatalog, activeEngineId],
  );
  const resolvedEngineModel = activeCatalogModel;
  const displayEngineModel = activeChatModel ?? resolvedEngineModel;
  const activeReasoningEffort = activeEngineBot
    ? activeEngineOverride !== undefined
      ? activeEngineOverride.reasoningEffort
      : (activeEngineBot.reasoningEffort ?? null)
    : null;
  const activeEngineEntry = useMemo(
    () => engineCatalog.find((e) => e.id === activeEngineId),
    [engineCatalog, activeEngineId],
  );
  const groupedActiveModels = useMemo(
    () =>
      groupVariantModels(
        activeEngineEntry?.availableModels ?? [],
        activeEngineId === "antigravity",
      ),
    [activeEngineEntry?.availableModels, activeEngineId],
  );
  const activeGroupedModel = useMemo(
    () => findGroupedEntryForModel(groupedActiveModels, displayEngineModel),
    [groupedActiveModels, displayEngineModel],
  );
  const parsedDisplaySuffix =
    activeEngineId === "antigravity"
      ? parseEffortSuffix(displayEngineModel)
      : null;
  const fixedEffortMatch =
    activeEngineId === "antigravity" && displayEngineModel
      ? displayEngineModel.match(/\((none|low|medium|high|xhigh|max)\)\s*$/i)
      : null;
  const hasVariantEffortPicker = Boolean(activeGroupedModel?.isGrouped);
  const modelHasFixedEffort =
    Boolean(fixedEffortMatch) && !hasVariantEffortPicker;
  const effectiveFixedEffort = fixedEffortMatch
    ? fixedEffortMatch[1].toLowerCase()
    : null;
  const triggerModelLabel =
    hasVariantEffortPicker && parsedDisplaySuffix
      ? parsedDisplaySuffix.baseName
      : displayEngineModel;
  const triggerEffortBadge = hasVariantEffortPicker
    ? (parsedDisplaySuffix?.effort ?? null)
    : modelHasFixedEffort
      ? null
      : activeReasoningEffort;

  const handleSelectReasoningEffort = useCallback(
    async (next: "low" | "medium" | "high" | "xhigh" | null) => {
      if (!activeEngineBot || savingEngine || modelHasFixedEffort) return;
      const targetBot = activeEngineBot;
      const prevOverride = engineOverrides[targetBot.id];
      const latestAppId = prevOverride?.appId ?? targetBot.appId ?? "claude";
      const latestChatModel =
        prevOverride !== undefined
          ? prevOverride.chatModel
          : targetBot.chatModel?.trim() || null;
      const prevEffort =
        prevOverride !== undefined
          ? prevOverride.reasoningEffort
          : (targetBot.reasoningEffort ?? null);
      if (prevEffort === next) return;

      setEngineOverrides((prev) => ({
        ...prev,
        [targetBot.id]: {
          appId: latestAppId,
          chatModel: latestChatModel,
          reasoningEffort: next,
        },
      }));
      setSavingEngine(true);
      try {
        await botsApi.saveBot({
          ...targetBot,
          appId: latestAppId,
          chatModel: latestChatModel,
          reasoningEffort: next,
        });
        toast.success(
          next
            ? t("bots.reasoningUpdated", { level: next.toUpperCase() })
            : t("bots.reasoningReset"),
        );
      } catch (err) {
        console.warn("[BotChatPage] update reasoningEffort failed", err);
        setEngineOverrides((prev) => ({
          ...prev,
          [targetBot.id]: {
            appId: latestAppId,
            chatModel: latestChatModel,
            reasoningEffort: prevEffort,
          },
        }));
        toast.error(
          err instanceof Error ? err.message : t("bots.reasoningUpdateFailed"),
        );
      } finally {
        setSavingEngine(false);
      }
    },
    [activeEngineBot, savingEngine, modelHasFixedEffort, engineOverrides, t],
  );

  const refreshEngineCatalog = useCallback(async () => {
    try {
      const list = await botsApi.engineCatalog();
      if (Array.isArray(list) && list.length > 0) {
        setEngineCatalog(list);
      }
    } catch (err) {
      // 瞬态 IPC 失败时保留上一次成功快照，避免误标为全部未配置
      console.warn("[BotChatPage] refresh engine catalog failed", err);
    }
  }, []);

  useEffect(() => {
    void refreshEngineCatalog();
  }, [activeEngineBot?.id, engineMenuOpen, refreshEngineCatalog]);

  useEffect(() => {
    const onFocus = () => {
      void refreshEngineCatalog();
    };
    window.addEventListener("focus", onFocus);
    let unlisten: (() => void) | undefined;
    if (isTauri()) {
      void listen("router:updated", () => {
        void refreshEngineCatalog();
      })
        .then((fn) => {
          unlisten = fn;
        })
        .catch((err) => {
          console.warn("[BotChatPage] listen router:updated failed", err);
        });
    }
    return () => {
      window.removeEventListener("focus", onFocus);
      unlisten?.();
    };
  }, [refreshEngineCatalog]);

  // 外部（如 BotEditorDialog）同步更新该 Bot 引擎、模型或推理等级后清理旧的乐观覆盖
  useEffect(() => {
    if (!activeEngineBot) return;
    const override = engineOverrides[activeEngineBot.id];
    const syncedAppId = (activeEngineBot.appId ?? "").trim();
    const syncedModel = activeEngineBot.chatModel?.trim() || null;
    const syncedEffort = activeEngineBot.reasoningEffort ?? null;
    if (
      override &&
      override.appId === syncedAppId &&
      override.chatModel === syncedModel &&
      override.reasoningEffort === syncedEffort
    ) {
      setEngineOverrides((prev) => {
        const next = { ...prev };
        delete next[activeEngineBot.id];
        return next;
      });
    }
  }, [
    activeEngineBot?.id,
    activeEngineBot?.appId,
    activeEngineBot?.chatModel,
    activeEngineBot?.reasoningEffort,
    engineOverrides,
  ]);

  const handleSelectComposerEngine = useCallback(
    async (
      nextAppId: string,
      nextChatModel?: string | null,
      closeMenu = false,
    ) => {
      if (!activeEngineBot || savingEngine) return;
      const targetBot = activeEngineBot;
      const prevOverride = engineOverrides[targetBot.id];
      const prevAppId = prevOverride?.appId ?? targetBot.appId ?? "claude";
      const prevChatModel =
        prevOverride !== undefined
          ? prevOverride.chatModel
          : targetBot.chatModel?.trim() || null;
      const prevEffort =
        prevOverride !== undefined
          ? prevOverride.reasoningEffort
          : (targetBot.reasoningEffort ?? null);
      const normalizedModel = nextChatModel?.trim() || null;
      if (nextAppId === prevAppId && normalizedModel === prevChatModel) return;

      setEngineOverrides((prev) => ({
        ...prev,
        [targetBot.id]: {
          appId: nextAppId,
          chatModel: normalizedModel,
          reasoningEffort: prevEffort,
        },
      }));
      if (closeMenu) {
        setEngineMenuOpen(false);
      }
      setSavingEngine(true);
      try {
        if (onUpdateBotEngine) {
          await onUpdateBotEngine(
            { ...targetBot, reasoningEffort: prevEffort },
            nextAppId,
            normalizedModel,
          );
        } else {
          await botsApi.saveBot({
            ...targetBot,
            appId: nextAppId,
            model: "",
            chatModel: normalizedModel,
            reasoningEffort: prevEffort,
          });
        }
        toast.success(
          normalizedModel
            ? t("bots.composerEngineModelUpdated", {
                bot: targetBot.name,
                engine: botEngineLabel(nextAppId),
                model: normalizedModel,
              })
            : t("bots.composerEngineUpdated", {
                bot: targetBot.name,
                engine: botEngineLabel(nextAppId),
              }),
        );
      } catch (err) {
        setEngineOverrides((prev) => ({
          ...prev,
          [targetBot.id]: {
            appId: prevAppId,
            chatModel: prevChatModel,
            reasoningEffort: prevEffort,
          },
        }));
        toast.error(String(err));
      } finally {
        setSavingEngine(false);
      }
    },
    [activeEngineBot, savingEngine, engineOverrides, onUpdateBotEngine, t],
  );

  // 当群组成员不足 2 人时，自动将 Arena 模式回退到 @点名，避免进入空竞跑态
  useEffect(() => {
    if (
      targetKind === "group" &&
      groupMembers.length < 2 &&
      composerMode === "arena"
    ) {
      setComposerMode("mention");
    }
  }, [targetKind, groupMembers.length, composerMode]);

  const activeThread = useMemo(
    () => threads.find((th) => th.id === activeThreadId) ?? threads[0] ?? null,
    [threads, activeThreadId],
  );
  activeThreadIdRef.current = activeThread?.id ?? null;
  useEffect(() => {
    setPendingLocalCmd(null);
  }, [activeThread?.id]);
  const activeInFlight = activeThread
    ? inFlightThreads.get(activeThread.id)
    : undefined;
  const sending = Boolean(activeInFlight);
  useEffect(() => {
    if (!sending) {
      setStreamingReply(null);
      setStreamSteps([]);
      setExpandedStepIdx(null);
      setStepsDrawerOpen(false);
    }
  }, [sending]);
  const sendingMode: GroupMode | null = activeInFlight?.mode ?? null;

  const mountedWorkspace = useMemo(() => {
    if (!activeThread?.workspaceRoot) return null;
    return (
      workspaces.find((ws) => ws.root === activeThread.workspaceRoot) ?? null
    );
  }, [activeThread?.workspaceRoot, workspaces]);

  // 切换目标 Bot/Group 时重置旧线程并加载/创建首个线程
  useEffect(() => {
    targetSeqRef.current += 1;
    if (!targetId) return;
    let cancelled = false;
    setLoadingThread(true);
    setThreads([]);
    setActiveThreadId(null);
    setMessages([]);
    setMentionQuery(null);
    appliedPreferredRef.current = null;

    void botsApi
      .listThreads(targetKind, targetId)
      .then(async (rawList) => {
        if (cancelled) return;
        const list = lockedWorkspaceRoot
          ? rawList.filter((item) =>
              sameWorkspaceRoot(item.workspaceRoot, lockedWorkspaceRoot),
            )
          : rawList;
        if (list.length > 0) {
          setThreads(list);
          if (
            preferredThreadId &&
            list.some((item) => item.id === preferredThreadId)
          ) {
            appliedPreferredRef.current = preferredThreadId;
            setActiveThreadId(preferredThreadId);
          } else {
            setActiveThreadId(list[0].id);
          }
        } else {
          const created = await botsApi.createThread(
            targetKind,
            targetId,
            "",
            defaultWorkspace,
          );
          if (cancelled) return;
          setThreads([created]);
          setActiveThreadId(created.id);
        }
      })
      .catch((err) => {
        if (!cancelled) toast.error(String(err));
      })
      .finally(() => {
        if (!cancelled) setLoadingThread(false);
      });

    return () => {
      cancelled = true;
      targetSeqRef.current += 1;
    };
  }, [targetKind, targetId, defaultWorkspace, lockedWorkspaceRoot]);

  // 仅在收到新的 preferredThreadId 时一次性选中，绝不劫持新建线程或手动切线程
  useEffect(() => {
    if (!preferredThreadId) {
      appliedPreferredRef.current = null;
      return;
    }
    if (
      appliedPreferredRef.current !== preferredThreadId &&
      threads.some((item) => item.id === preferredThreadId)
    ) {
      appliedPreferredRef.current = preferredThreadId;
      setActiveThreadId(preferredThreadId);
    }
  }, [preferredThreadId, threads]);

  const refreshLiveStatus = useCallback(
    (wsRoot: string | null, clearFirst: boolean) => {
      const seq = ++statusSeqRef.current;
      if (!wsRoot) {
        setLiveStatus(null);
        return;
      }
      if (clearFirst) {
        setLiveStatus(null);
      }
      void botsApi
        .workspaceStatus(wsRoot)
        .then((st) => {
          if (statusSeqRef.current === seq) {
            setLiveStatus(st);
          }
        })
        .catch(() => {
          if (statusSeqRef.current === seq) {
            setLiveStatus(null);
          }
        });
    },
    [],
  );

  // 加载当前挂载工作区的实时工程状态（Git 分支 / 变更数 / 待办任务数）
  useEffect(() => {
    refreshLiveStatus(activeThread?.workspaceRoot ?? null, true);
    return () => {
      statusSeqRef.current += 1;
    };
  }, [activeThread?.workspaceRoot, refreshLiveStatus]);

  // 监听远端/后台写入的线程更新事件（例如其他设备通过远程对话写入本机 Bot/群组），实时刷新线程与当前消息
  useEffect(() => {
    if (!isTauri() || !targetId) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<{
      threadId: string;
      targetKind: ThreadTargetKind;
      targetId: string;
    }>("bot:thread-updated", (ev) => {
      if (disposed) return;
      const p = ev.payload;
      if (!p || p.targetKind !== targetKind || p.targetId !== targetId) return;
      void botsApi
        .listThreads(targetKind, targetId)
        .then((rows) => {
          if (disposed) return;
          const visible = lockedWorkspaceRoot
            ? rows.filter((r) =>
                sameWorkspaceRoot(r.workspaceRoot, lockedWorkspaceRoot),
              )
            : rows;
          setThreads(visible);
          if (!activeThreadIdRef.current && visible[0]?.id) {
            setActiveThreadId(visible[0].id);
          }
        })
        .catch(() => {});
      if (p.threadId && p.threadId === activeThreadIdRef.current) {
        void botsApi
          .listMessages(p.threadId)
          .then((rows) => {
            if (!disposed && activeThreadIdRef.current === p.threadId) {
              setMessages(mergePendingOptimistic(p.threadId, rows));
            }
          })
          .catch(() => {});
      }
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
  }, [targetKind, targetId, lockedWorkspaceRoot]);

  // 加载当前线程的消息
  useEffect(() => {
    distillSeqRef.current += 1;
    setDistillState(null);
    setDistillReceipt(null);
    setSelectionMenu(null);
    if (!activeThread?.id) return;
    let cancelled = false;
    void botsApi
      .listMessages(activeThread.id)
      .then((list) => {
        if (!cancelled) {
          setMessages(mergePendingOptimistic(activeThread.id, list));
        }
      })
      .catch((err) => {
        if (!cancelled) toast.error(String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [activeThread?.id]);

  // 切换会话时重置贴底状态，避免上一个会话的滚动位置影响新会话
  useEffect(() => {
    isPinnedToBottomRef.current = true;
    setShowJumpToBottom(false);
  }, [activeThread?.id]);

  // 仅在贴近底部时自动跟随新消息滚动，避免打断用户回看历史内容
  useEffect(() => {
    if (!isPinnedToBottomRef.current) return;
    streamEndRef.current?.scrollIntoView?.({ behavior: "smooth" });
  }, [messages.length, sending]);

  const handleMessageListScroll = useCallback(() => {
    const el = messageListRef.current;
    if (!el) return;
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const pinned = distanceToBottom < 80;
    isPinnedToBottomRef.current = pinned;
    setShowJumpToBottom(!pinned);
  }, []);

  const jumpToBottom = useCallback(() => {
    isPinnedToBottomRef.current = true;
    setShowJumpToBottom(false);
    streamEndRef.current?.scrollIntoView?.({ behavior: "smooth" });
  }, []);

  const formatThreadTime = useCallback(
    (updatedAt: number) => {
      const diffMs = Math.max(0, Date.now() - updatedAt);
      const mins = Math.floor(diffMs / 60_000);
      if (mins < 1) return t("bots.threadTimeJustNow");
      if (mins < 60) return t("bots.threadTimeMinutes", { count: mins });
      const hours = Math.floor(mins / 60);
      if (hours < 24) return t("bots.threadTimeHours", { count: hours });
      const days = Math.floor(hours / 24);
      return t("bots.threadTimeDays", { count: days });
    },
    [t],
  );

  const handleNewThread = useCallback(async () => {
    if (!targetId) return;
    if (activeThread && messages.length === 0) {
      toast.info(t("bots.threadReused"));
      requestAnimationFrame(() => textareaRef.current?.focus());
      return;
    }
    const seq = targetSeqRef.current;
    try {
      const created = await botsApi.createThread(
        targetKind,
        targetId,
        "",
        lockedWorkspaceRoot ?? activeThread?.workspaceRoot ?? defaultWorkspace,
      );
      if (targetSeqRef.current !== seq) return;
      setThreads((prev) => [created, ...prev]);
      setActiveThreadId(created.id);
      setMessages([]);
      requestAnimationFrame(() => textareaRef.current?.focus());
    } catch (err) {
      if (targetSeqRef.current === seq) {
        toast.error(String(err));
      }
    }
  }, [
    targetId,
    targetKind,
    lockedWorkspaceRoot,
    activeThread,
    messages.length,
    defaultWorkspace,
    t,
  ]);

  const handleRenameThread = useCallback(
    async (threadId: string, rawTitle: string) => {
      const title = rawTitle.trim();
      if (!title) {
        setEditingThreadId(null);
        return;
      }
      try {
        const updated = await botsApi.renameThread(threadId, title);
        setThreads((prev) =>
          prev.map((th) => (th.id === threadId ? updated : th)),
        );
        setEditingThreadId(null);
        toast.success(t("bots.threadRenamed"));
      } catch (err) {
        toast.error(String(err));
      }
    },
    [t],
  );

  const handleDeleteThread = useCallback(
    async (threadId: string) => {
      const seq = targetSeqRef.current;
      try {
        await botsApi.deleteThread(threadId);
        draftsByThread.delete(threadId);
        attachmentsByThread.delete(threadId);
        persistDrafts(draftsByThread);
        if (targetSeqRef.current !== seq) return;
        const remaining = threadsRef.current.filter((th) => th.id !== threadId);
        setThreads((prev) => prev.filter((th) => th.id !== threadId));
        if (remaining.length > 0) {
          if (activeThreadIdRef.current === threadId) {
            setActiveThreadId(remaining[0].id);
          }
        } else if (targetId) {
          const fresh = await botsApi.createThread(
            targetKind,
            targetId,
            "",
            defaultWorkspace,
          );
          if (targetSeqRef.current !== seq) return;
          setThreads([fresh]);
          setActiveThreadId(fresh.id);
          setMessages([]);
        }
      } catch (err) {
        if (targetSeqRef.current === seq) {
          toast.error(String(err));
        }
      }
    },
    [targetId, targetKind, defaultWorkspace],
  );

  const handleClearOtherThreads = useCallback(async () => {
    const seq = targetSeqRef.current;
    const keepId = activeThreadIdRef.current;
    const otherIds = threadsRef.current
      .filter((th) => th.id !== keepId)
      .map((th) => th.id);
    if (otherIds.length === 0) return;
    try {
      const deleted = await botsApi.deleteThreads(otherIds);
      for (const id of otherIds) {
        draftsByThread.delete(id);
        attachmentsByThread.delete(id);
      }
      persistDrafts(draftsByThread);
      if (targetSeqRef.current !== seq) return;
      setThreads((prev) => prev.filter((th) => th.id === keepId));
      setConfirmClearOtherThreads(false);
      toast.success(`已清理 ${deleted} 个历史话题`);
    } catch (err) {
      if (targetSeqRef.current === seq) {
        toast.error(String(err));
      }
    }
  }, []);

  const handleMountWorkspace = useCallback(
    async (workspaceRoot: string | null) => {
      if (!activeThread) return;
      try {
        const updated = await botsApi.mountWorkspace(
          activeThread.id,
          workspaceRoot,
        );
        setThreads((prev) =>
          prev.map((th) => (th.id === updated.id ? updated : th)),
        );
        toast.success(
          workspaceRoot
            ? t("bots.workspaceMountedToast")
            : t("bots.workspaceUnmountedToast"),
        );
      } catch (err) {
        toast.error(String(err));
      }
    },
    [activeThread, t],
  );

  const handleSend = useCallback(
    async (overrideText?: string, continueRelay = false) => {
      if (!activeThread || inFlightThreads.has(activeThread.id)) return;
      const rawInput = (overrideText ?? draft).trim();
      if (!continueRelay && !rawInput && attachments.length === 0) return;

      // 显式 /team <场景> 进入自动治理系统「建队蓝图」确认卡（L1 草案 -> L2 用户确认落库）
      if (!overrideText && !continueRelay) {
        const localCmd = parseExplicitLocalCommand(rawInput);
        if (localCmd) {
          setPendingLocalCmd(localCmd);
          return;
        }
        const teamMatch = rawInput.match(/^[/／]team(?:\s+([\s\S]+))?$/i);
        if (teamMatch) {
          const scenario = (teamMatch[1] ?? "").trim();
          if (!scenario) {
            toast.info(
              "请输入场景描述，例如：/team 做一个 Rust + React 的 SaaS 产品",
            );
            return;
          }
          const seq = ++blueprintSeqRef.current;
          try {
            const bp = await autogovApi.draftBlueprint(
              scenario,
              activeThread.workspaceRoot ?? defaultWorkspace ?? null,
            );
            if (blueprintSeqRef.current === seq) {
              const cur = draftRef.current;
              if (cur.trim() === rawInput) setDraft("");
              setPendingBlueprint(bp);
            }
          } catch (err) {
            if (blueprintSeqRef.current === seq) toast.error(String(err));
          }
          return;
        }
        const parsed = parseSlashTaskInput(rawInput);
        if (parsed) {
          setPendingTaskDraft({
            ...parsed,
            prompt: [parsed.prompt, formatAttachmentsForPrompt(attachments)]
              .filter(Boolean)
              .join("\n\n"),
          });
          // 保留草稿与附件，避免用户取消 TaskConfirmCard 时丢失内容。
          return;
        }
      }

      const sentAttachments =
        !overrideText && !continueRelay ? [...attachments] : [];
      const attachBlock =
        !overrideText && !continueRelay
          ? formatAttachmentsForPrompt(sentAttachments)
          : "";
      const text = [rawInput, attachBlock].filter(Boolean).join("\n\n");
      if (!continueRelay && !text) return;
      if (!overrideText && !continueRelay && sentAttachments.length > 0) {
        setAttachments([]);
      }

      const sentThreadId = activeThread.id;
      const effectiveMode: GroupMode = continueRelay
        ? "relay"
        : composerMode === "arena" && groupMembers.length < 2
          ? "mention"
          : composerMode;
      inFlightThreads.set(sentThreadId, {
        mode: targetKind === "group" ? effectiveMode : null,
        startedAt: Date.now(),
      });
      notifyInFlightChange();
      if (!overrideText && !continueRelay) {
        setDraft("");
      }
      setMentionQuery(null);
      setModePickerOpen(null);

      // 乐观插入用户问题气泡，并写入模块级 map，避免切走再切回或思考期间问题「消失」
      const optimisticId =
        text && !continueRelay ? `optimistic-${Date.now()}` : null;
      stepsByThread.delete(sentThreadId);
      if (optimisticId && !continueRelay) {
        const optimisticMsg: BotMessage = {
          id: optimisticId,
          threadId: sentThreadId,
          senderKind: "user",
          senderBotId: null,
          senderName: "你",
          content: text,
          attachments: [],
          status: "done",
          hopIndex: 0,
          durationMs: null,
          createdAt: Date.now(),
        };
        pendingOptimisticByThread.set(sentThreadId, optimisticMsg);
        setMessages((prev) => [...prev, optimisticMsg]);
      }

      try {
        const attachedPaths = sentAttachments
          .filter((a) => a.kind === "file" || a.kind === "image")
          .map((a) => a.value);
        const sendOptions: {
          mode?: GroupMode;
          maxHops?: number;
          contenderBotIds?: string[];
          attachedPaths?: string[];
        } = {
          mode: effectiveMode,
          maxHops: effectiveMode === "relay" ? composerMaxHops : undefined,
          attachedPaths,
        };
        if (effectiveMode === "arena" && isCustomArenaSelection) {
          sendOptions.contenderBotIds = activeArenaContenders.map((b) => b.id);
        }
        const res =
          targetKind === "group"
            ? await botsApi.sendMessage(
                sentThreadId,
                text || null,
                continueRelay,
                sendOptions,
              )
            : await botsApi.sendMessage(
                sentThreadId,
                text || null,
                continueRelay,
                { attachedPaths },
              );
        setThreads((prev) =>
          prev.map((th) => (th.id === res.thread.id ? res.thread : th)),
        );
        recordLatestNotificationTarget({
          kind: targetKind,
          id: targetId,
          threadId: sentThreadId,
        });
        const hasErr = res.replies.some((r) => r.status === "error");
        const hasAwait = res.replies.some((r) => r.status === "awaiting-user");
        playNotifyChime(hasErr ? "error" : hasAwait ? "needsYou" : "done");
        // 即使组件在等待期间被卸载再切回，也通过 completedThreadListeners 通知当前视图拉取最新消息
        if (activeThreadIdRef.current === sentThreadId) {
          setMessages((prev) => {
            const shouldClearAwaiting =
              res.replies.some((r) => r.status !== "error") &&
              (continueRelay ||
                (targetKind === "group" && effectiveMode === "relay"));
            const clearedPrev = shouldClearAwaiting
              ? prev.map((m) =>
                  m.status === "awaiting-user"
                    ? {
                        ...m,
                        status: "done" as const,
                        attachments: m.attachments.map((att) =>
                          att.kind === "relay-handoff"
                            ? { ...att, awaitingUser: false }
                            : att,
                        ),
                      }
                    : m,
                )
              : prev;
            const basePrev = optimisticId
              ? clearedPrev.filter((m) => m.id !== optimisticId)
              : clearedPrev;
            const seenIds = new Set(basePrev.map((m) => m.id));
            const additions: BotMessage[] = [];
            if (res.userMessage && !seenIds.has(res.userMessage.id)) {
              seenIds.add(res.userMessage.id);
              additions.push(res.userMessage);
            }
            for (const reply of res.replies) {
              if (!seenIds.has(reply.id)) {
                seenIds.add(reply.id);
                additions.push(reply);
              }
            }
            return [...basePrev, ...additions];
          });
        }
        // 将本轮实时工具过程步骤按助手消息 id 持久化到本地；群聊按 senderBotId 精确归属
        const threadCaptured = stepsByThread.get(sentThreadId) ?? [];
        stepsByThread.delete(sentThreadId);
        if (threadCaptured.length > 0 && res.replies.length > 0) {
          const patch: Record<string, PersistedStep[]> = {};
          for (const reply of res.replies) {
            const matched = reply.senderBotId
              ? threadCaptured.filter((s) => s.botId === reply.senderBotId)
              : [];
            const chosen =
              matched.length > 0
                ? matched
                : res.replies.length === 1
                  ? threadCaptured
                  : [];
            if (chosen.length > 0) {
              patch[reply.id] = chosen.map(
                ({
                  stepIndex,
                  state,
                  toolName,
                  summary,
                  output,
                  durationMs,
                }) => ({
                  stepIndex,
                  state,
                  toolName,
                  summary,
                  output,
                  durationMs,
                }),
              );
            }
          }
          if (Object.keys(patch).length > 0) {
            setPersistedStepsMap((prev) => {
              const next = { ...prev, ...patch };
              writePersistedSteps(next);
              return next;
            });
          }
        }
        if (res.thread.workspaceRoot) {
          refreshLiveStatus(res.thread.workspaceRoot, false);
        }
      } catch (err) {
        const isCancelled = String(err).toLowerCase().includes("cancelled");
        stepsByThread.delete(sentThreadId);
        if (optimisticId) {
          pendingOptimisticByThread.delete(sentThreadId);
        }
        if (isCancelled) {
          if (activeThreadIdRef.current === sentThreadId) {
            void botsApi
              .listMessages(sentThreadId)
              .then((rows) => {
                if (activeThreadIdRef.current === sentThreadId) {
                  setMessages(rows);
                }
              })
              .catch(() => {});
          }
        } else {
          toast.error(humanizeError(err));
          if (optimisticId && activeThreadIdRef.current === sentThreadId) {
            setMessages((prev) => prev.filter((m) => m.id !== optimisticId));
          }
        }
        if (
          !overrideText &&
          !continueRelay &&
          activeThreadIdRef.current === sentThreadId
        ) {
          setDraft((prev) => (prev.trim() ? prev : rawInput));
          if (sentAttachments.length > 0) {
            setAttachments((prev) =>
              prev.length > 0 ? prev : sentAttachments,
            );
          }
        }
      } finally {
        if (optimisticId) {
          pendingOptimisticByThread.delete(sentThreadId);
        }
        inFlightThreads.delete(sentThreadId);
        notifyInFlightChange();
        notifyThreadCompleted(sentThreadId);
      }
    },
    [
      activeThread,
      attachments,
      draft,
      targetKind,
      composerMode,
      composerMaxHops,
      groupMembers.length,
      isCustomArenaSelection,
      activeArenaContenders,
      refreshLiveStatus,
    ],
  );

  const handlePickArenaWinner = useCallback(
    async (messageId: string, winnerBotId: string) => {
      try {
        const updated = await botsApi.selectArenaWinner(messageId, winnerBotId);
        setMessages((prev) =>
          prev.map((m) => (m.id === updated.id ? updated : m)),
        );
        toast.success(t("bots.arena.winnerSelected"));
      } catch (err) {
        toast.error(String(err));
      }
    },
    [t],
  );

  const handleDismissRelay = useCallback(async () => {
    if (!activeThread) return;
    const targetThreadId = activeThread.id;
    try {
      await botsApi.dismissRelayAwaiting(targetThreadId);
      if (activeThreadIdRef.current !== targetThreadId) return;
      setMessages((prev) =>
        prev.map((m) => ({
          ...m,
          status: m.status === "awaiting-user" ? "done" : m.status,
          attachments: m.attachments.map((att) =>
            att.kind === "relay-handoff"
              ? { ...att, awaitingUser: false }
              : att,
          ),
        })),
      );
      toast.success(t("bots.relay.dismissed"));
    } catch (err) {
      toast.error(String(err));
    }
  }, [activeThread, t]);

  const resolveDistillAssignee = useCallback(
    (sourceText: string, senderBotId: string | null): string | null => {
      if (targetKind === "bot") return bot?.id ?? senderBotId ?? null;
      const lower = sourceText.toLowerCase();
      const mentioned = allBots.find(
        (b) =>
          (b.name && lower.includes(`@${b.name.toLowerCase()}`)) ||
          lower.includes(`@${b.id.toLowerCase()}`),
      );
      if (mentioned) return mentioned.id;
      if (senderBotId) return senderBotId;
      return group?.memberBotIds[0] ?? allBots[0]?.id ?? null;
    },
    [allBots, bot?.id, group?.memberBotIds, targetKind],
  );

  const handlePromoteToTask = useCallback(
    async (content: string, assigneeBotId: string | null) => {
      const wsRoot = activeThread?.workspaceRoot ?? defaultWorkspace;
      if (!wsRoot) {
        toast.error("请先挂载工作区后再提炼为任务");
        return;
      }
      const trimmed = content.trim();
      if (!trimmed) return;
      const firstLine =
        trimmed
          .split("\n")
          .map((l) => l.trim().replace(/^#+\s*/, ""))
          .find((l) => l.length > 0) ?? pageTitle;
      const resolvedAssignee = resolveDistillAssignee(trimmed, assigneeBotId);
      const modelBotId =
        targetKind === "bot"
          ? (bot?.id ?? assigneeBotId)
          : (assigneeBotId ?? bot?.id ?? resolvedAssignee);
      const seq = ++distillSeqRef.current;

      setPendingTaskDraft(null);
      setDistillReceipt(null);
      setDistillState({
        sourceText: trimmed,
        draft: {
          title: firstLine.slice(0, 48),
          goal: trimmed.slice(0, 320),
          scope: "",
          nonGoals: "",
          acceptance: [],
          openQuestions: [],
          usedLlm: false,
        },
        distilling: trimmed.length >= 30,
        defaultAssigneeBotId: resolvedAssignee,
      });

      if (trimmed.length < 30) return;
      try {
        const draft = await botsApi.distillTask(trimmed, modelBotId);
        if (distillSeqRef.current !== seq) return;
        setDistillState((prev) =>
          prev ? { ...prev, draft, distilling: false } : null,
        );
      } catch {
        if (distillSeqRef.current !== seq) return;
        toast.info("智能提炼暂不可用，已使用本地草稿预填");
        setDistillState((prev) =>
          prev ? { ...prev, distilling: false } : null,
        );
      }
    },
    [
      activeThread?.workspaceRoot,
      bot?.id,
      defaultWorkspace,
      pageTitle,
      resolveDistillAssignee,
      targetKind,
    ],
  );

  const handleConfirmDistillTask = useCallback(
    async (payload: DistillTaskConfirmPayload) => {
      const wsRoot = activeThread?.workspaceRoot ?? defaultWorkspace;
      if (!wsRoot || !distillState) return;
      setDistillSubmitting(true);
      try {
        const res = await botsApi.promoteTaskStructured({
          workspaceRoot: wsRoot,
          title: payload.title,
          content: distillState.sourceText,
          goal: payload.goal || null,
          scope: payload.scope || null,
          nonGoals: payload.nonGoals || null,
          acceptance: payload.acceptance,
          openQuestions: payload.openQuestions,
          decisions: payload.decisions,
          assigneeBotId: payload.assigneeBotId,
          autoStart: payload.autoStart,
        });
        setDistillState(null);
        setDistillReceipt({
          id: res.detail.task.id,
          title: res.detail.task.title,
          held: res.heldForQuestions,
          autoStarted: res.autoStarted,
          startError: res.startError,
        });
        if (res.heldForQuestions) {
          toast.success(`已建卡 ${res.detail.task.id}，含待决问题已暂缓`);
        } else if (res.autoStarted) {
          toast.success(`已创建 ${res.detail.task.id}，正在后台执行`);
        } else {
          toast.success(
            t("bots.actions.promotedToTask", { id: res.detail.task.id }),
          );
        }
        refreshLiveStatus(wsRoot, false);
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        const stripped = raw.replace(/^(无效输入|配置错误):\s*/, "");
        toast.error(taskErrorMessage(stripped, t));
      } finally {
        setDistillSubmitting(false);
      }
    },
    [
      activeThread?.workspaceRoot,
      defaultWorkspace,
      distillState,
      refreshLiveStatus,
      t,
    ],
  );

  // @mention 候选列表
  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (targetKind !== "group" || mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    const list: MentionCandidate[] = [
      {
        id: "all",
        label: "@all",
        sublabel: t("bots.mentionAllDesc"),
      },
      ...groupMembers.map((m) => {
        const handle = botMentionHandle(m);
        return {
          id: handle,
          label: m.name,
          sublabel: `@${handle}`,
          avatar: m.avatar,
        };
      }),
    ];
    if (!q) return list;
    return list.filter(
      (item) =>
        item.id.toLowerCase().includes(q) ||
        item.label.toLowerCase().includes(q),
    );
  }, [targetKind, mentionQuery, groupMembers, t]);

  const applySlashCommandSelection = (command: string) => {
    setDraft(`${command} `);
    setSlashIndex(0);
    if (targetKind === "group") {
      const nextMode = groupModeForSlashCommand(command);
      if (nextMode && (nextMode !== "arena" || groupMembers.length >= 2)) {
        setComposerMode(nextMode);
      }
    }
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const handleDraftChange = (value: string) => {
    setDraft(value);
    setSlashIndex(0);
    if (modePickerOpen) {
      setModePickerOpen(null);
    }
    if (targetKind !== "group") {
      setMentionQuery(null);
      return;
    }
    // 用户直接键入 /arena、/relay、/task 后（带空格确认，兼容全角 ／），同步高亮底部协作模式按钮
    if (/^\s*[/／](arena|relay|task)\s/i.test(value)) {
      const nextMode = groupModeForSlashCommand(value);
      if (nextMode && (nextMode !== "arena" || groupMembers.length >= 2)) {
        setComposerMode(nextMode);
      }
    }
    const cursor = textareaRef.current?.selectionStart ?? value.length;
    const beforeCursor = value.slice(0, cursor);
    const match = beforeCursor.match(/(?:^|\s)[@＠]([^\s@＠]*)$/);
    if (match) {
      setMentionQuery(match[1]);
      setMentionIndex(0);
    } else {
      setMentionQuery(null);
    }
  };

  const insertMention = (candidate: MentionCandidate) => {
    const cursor = textareaRef.current?.selectionStart ?? draft.length;
    const before = draft.slice(0, cursor);
    const after = draft.slice(cursor);
    const replaced = before.replace(/[@＠]([^\s@＠]*)$/, `@${candidate.id} `);
    setDraft(`${replaced}${after}`);
    setMentionQuery(null);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  };

  const handleConfirmTask = useCallback(
    async (res: TaskConfirmResult) => {
      if (!targetId || taskSubmittingRef.current) return;
      const wsRoot = activeThread?.workspaceRoot ?? defaultWorkspace ?? null;
      const threadId = activeThreadIdRef.current;
      taskSubmittingRef.current = true;
      setTaskSubmitting(true);
      try {
        // 统一执行归属（消除双重跑）：
        // - 单次 + 已挂载工作区 + solo：直接落看板卡并交 super_agent 执行一次，不再重复建 once task_spec；
        // - 定时 / 信号 / 未挂载工作区 / 竞跑 / 接力：落 task_specs（syncToBoard: false 防双建双跑）。
        if (
          res.triggerKind === "once" &&
          wsRoot &&
          res.pattern === "solo" &&
          isTauri()
        ) {
          const assigneeId =
            res.participantBotIds[0] ??
            (targetKind === "bot" ? targetId : undefined);
          const assigneeName = assigneeId
            ? (allBots.find((b) => b.id === assigneeId)?.name ?? assigneeId)
            : undefined;
          const detail = await tasksApi.create(wsRoot, {
            title: res.title,
            description: res.prompt,
            assignees: assigneeId ? [assigneeId] : [],
          });
          setPendingTaskDraft(null);
          setDraft("");
          setAttachments([]);
          if (threadId) {
            try {
              await superAgentApi.linkOriginThread(
                wsRoot,
                detail.task.id,
                threadId,
              );
            } catch (linkErr) {
              toast.warning(
                `任务已创建，但绑定结果回流失败：${linkErr instanceof Error ? linkErr.message : String(linkErr)}`,
              );
            }
            try {
              await superAgentApi.postTaskCard(
                threadId,
                formatTaskCardMessage({
                  kind: "board",
                  root: wsRoot,
                  taskId: detail.task.id,
                  title: res.title,
                  assignee: assigneeName ?? null,
                }),
                "任务已派发",
              );
            } catch (cardErr) {
              toast.warning(
                `任务已创建，但写入会话任务卡失败：${cardErr instanceof Error ? cardErr.message : String(cardErr)}`,
              );
            }
          }
          toast.success(`已创建任务 ${detail.task.id}，正在启动…`);
          void superAgentApi.start(wsRoot, detail.task.id).catch((e) => {
            toast.error(e instanceof Error ? e.message : String(e));
          });
          return;
        }

        const spec = await taskSpecsApi.create({
          title: res.title,
          prompt: res.prompt,
          triggerKind: res.triggerKind,
          pattern: res.pattern,
          targetKind,
          targetId,
          participantBotIds: res.participantBotIds,
          workspaceRoot: wsRoot,
          syncToBoard: false,
          threadPolicy: res.threadPolicy,
          maxHops: res.maxHops,
          scheduleExpr: res.scheduleExpr,
          signalSource: res.signalSource,
          signalFilter: res.signalFilter,
        });
        setPendingTaskDraft(null);
        setDraft("");
        setAttachments([]);
        if (threadId && isTauri()) {
          try {
            await superAgentApi.postTaskCard(
              threadId,
              formatTaskCardMessage({
                kind: "spec",
                specId: spec.id,
                title: res.title,
                triggerKind: res.triggerKind,
                pattern: res.pattern,
              }),
              res.triggerKind === "once" ? "任务已派发" : "自动化规则",
            );
          } catch (cardErr) {
            toast.warning(
              `规则已创建，但写入会话卡片失败：${cardErr instanceof Error ? cardErr.message : String(cardErr)}`,
            );
          }
        }
        if (res.triggerKind === "once") {
          toast.success("已创建任务，正在执行…");
          void taskSpecsApi.runNow(spec.id).catch((e) => {
            toast.error(e instanceof Error ? e.message : String(e));
          });
        } else {
          toast.success(
            `已启用${res.triggerKind === "timer" ? "定时" : "信号"}任务规则`,
          );
        }
      } catch (e) {
        toast.error(e instanceof Error ? e.message : String(e));
      } finally {
        taskSubmittingRef.current = false;
        setTaskSubmitting(false);
      }
    },
    [
      activeThread?.workspaceRoot,
      allBots,
      defaultWorkspace,
      targetId,
      targetKind,
    ],
  );

  const slashMenuQuery =
    !pendingTaskDraft && /^[/／][a-zA-Z]*$/.test(draft.trimStart())
      ? normalizeLeadingSlash(draft.trimStart())
      : null;

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // 防护中文/日文 IME 组词上屏按 Enter 时误发消息
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (slashMenuQuery !== null) {
      const q = slashMenuQuery.trim().toLowerCase();
      const matched = SLASH_TASK_COMMANDS.filter(
        (c) =>
          c.command.startsWith(q) ||
          c.label.toLowerCase().includes(q.replace(/^\//, "")),
      );
      if (matched.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSlashIndex((i) => (i + 1) % matched.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSlashIndex((i) => (i - 1 + matched.length) % matched.length);
          return;
        }
        if (
          e.key === "Tab" ||
          (e.key === "Enter" && !e.shiftKey && !parseSlashTaskInput(draft))
        ) {
          e.preventDefault();
          const chosen = matched[slashIndex % matched.length];
          applySlashCommandSelection(chosen.command);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setDraft("");
          return;
        }
      }
    }
    if (
      e.shiftKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      draft.length === 0 &&
      activeEngineBot &&
      !modelHasFixedEffort &&
      (e.key === "ArrowUp" || e.key === "ArrowDown")
    ) {
      e.preventDefault();
      const levels: Array<"low" | "medium" | "high" | "xhigh" | null> = [
        null,
        "low",
        "medium",
        "high",
        "xhigh",
      ];
      if (activeReasoningEffort === "max") {
        if (e.key === "ArrowDown") {
          void handleSelectReasoningEffort("xhigh");
        }
        return;
      }
      const curIdx = levels.indexOf(
        activeReasoningEffort as (typeof levels)[number],
      );
      const baseIdx = curIdx >= 0 ? curIdx : 0;
      const nextIdx =
        e.key === "ArrowUp"
          ? Math.min(levels.length - 1, baseIdx + 1)
          : Math.max(0, baseIdx - 1);
      if (nextIdx !== baseIdx) {
        void handleSelectReasoningEffort(levels[nextIdx]);
      }
      return;
    }
    if (mentionQuery !== null && mentionCandidates.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex((i) => (i + 1) % mentionCandidates.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex(
          (i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length,
        );
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        insertMention(mentionCandidates[mentionIndex] ?? mentionCandidates[0]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionQuery(null);
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  const openMemoryFor = (targetBot: RouterAgent) => {
    setMemoryBotId(targetBot.id);
    setMemoryBotName(targetBot.name);
    setMemoryOpen(true);
  };

  if (targetKind === "bot" && !bot) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-caption text-fg-3">
        {t("bots.notFound")}
      </div>
    );
  }
  if (targetKind === "group" && !group) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-caption text-fg-3">
        {t("bots.groupNotFound")}
      </div>
    );
  }

  const modeBadge =
    targetKind === "group" && group ? (
      <button
        type="button"
        aria-label={t("bots.groupMembersLabel")}
        aria-haspopup="dialog"
        aria-expanded={modePickerOpen === "mention"}
        title={t("bots.mentionPickerTitle")}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={() => {
          setMentionQuery(null);
          if (modePickerOpen === "mention") {
            setModePickerOpen(null);
          } else {
            setComposerMode("mention");
            setModePickerOpen("mention");
          }
        }}
        className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-border bg-subtle px-2 text-[11px] font-medium text-fg-2 transition-colors hover:border-action hover:text-fg-1"
      >
        <span className="flex items-center -space-x-1.5">
          {groupMembers.slice(0, 3).map((member) => (
            <AgentAvatar
              key={member.id}
              agentId={member.id}
              avatar={member.avatar}
              size={20}
              className="rounded-full ring-1 ring-surface"
            />
          ))}
        </span>
        <span className="tabular-nums">{groupMembers.length}</span>
      </button>
    ) : null;

  const headerActions = (
    <div className="flex items-center gap-1.5">
      {/* 工作区动态挂载切换器（工作区锁定嵌入态下隐藏，避免重复） */}
      {!lockedWorkspaceRoot && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t("bots.workspaceMountLabel")}
              className={cn(
                "flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-caption transition-colors",
                activeThread?.workspaceRoot
                  ? "border-action bg-subtle text-fg-1"
                  : "border-border bg-surface text-fg-2 hover:text-fg-1",
              )}
            >
              {activeThread?.workspaceRoot ? (
                <Folder className="h-3.5 w-3.5 text-action" />
              ) : (
                <Globe className="h-3.5 w-3.5 text-fg-3" />
              )}
              <span className="max-w-[140px] truncate">
                {activeThread?.workspaceRoot
                  ? (mountedWorkspace?.projectName ??
                    mountedWorkspace?.name ??
                    workspaceBasename(activeThread.workspaceRoot))
                  : t("bots.workspaceUnmountedShort")}
              </span>
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-60">
            <DropdownMenuItem onSelect={() => void handleMountWorkspace(null)}>
              <Globe className="h-3.5 w-3.5" />
              <span className="flex-1 truncate">
                {t("bots.workspaceUnmounted")}
              </span>
              {!activeThread?.workspaceRoot && (
                <Check className="h-3.5 w-3.5 text-action" />
              )}
            </DropdownMenuItem>
            {workspaces.length > 0 && <DropdownMenuSeparator />}
            {workspaces.map((ws) => (
              <DropdownMenuItem
                key={ws.root}
                onSelect={() => void handleMountWorkspace(ws.root)}
              >
                <Folder className="h-3.5 w-3.5" />
                <span className="flex-1 truncate">
                  {ws.projectName ?? ws.name}
                </span>
                {activeThread?.workspaceRoot === ws.root && (
                  <Check className="h-3.5 w-3.5 text-action" />
                )}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {/* 仅在独立对话页挂载工作区后显示一键跳终端（嵌入工作区页签顶部已有终端入口，避免重复） */}
      {!embedded && activeThread?.workspaceRoot && onOpenWorkspaceTerminal && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 gap-1 px-2 text-caption"
          onClick={() =>
            onOpenWorkspaceTerminal(activeThread.workspaceRoot!, activeEngineId)
          }
        >
          <TerminalIcon className="h-3.5 w-3.5" />
          <span>{t("bots.openTerminal")}</span>
        </Button>
      )}

      {/* 上下文水位预警徽标（I-044）：仅在 >=300k warn / >=350k critical 时显示 */}
      {(() => {
        const wm = estimateContextWatermark(messages.map((m) => m.content));
        if (wm.level === "ok") return null;
        const k = Math.round(wm.estimatedTokens / 1000);
        return (
          <span
            title={`估算上下文约 ${k}k tokens，建议新建话题交接以节省费用`}
            className={cn(
              "inline-flex h-6 shrink-0 items-center rounded-full px-2 text-[10.5px] font-medium tabular-nums",
              wm.level === "critical"
                ? "bg-danger-soft text-danger-text"
                : "bg-warning-soft text-warning",
            )}
          >
            {k}k
          </span>
        );
      })()}

      {/* 双层记忆按钮（单 Bot 直接开，群组选成员开） */}
      {targetKind === "bot" && bot ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 gap-1 px-2 text-caption"
          onClick={() => openMemoryFor(bot)}
        >
          <BookOpen className="h-3.5 w-3.5" />
          <span>{t("bots.memory.button")}</span>
        </Button>
      ) : groupMembers.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-caption"
            >
              <BookOpen className="h-3.5 w-3.5" />
              <span>{t("bots.memory.button")}</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            {groupMembers.map((member) => (
              <DropdownMenuItem
                key={member.id}
                onSelect={() => openMemoryFor(member)}
              >
                <AgentAvatar
                  agentId={member.id}
                  avatar={member.avatar}
                  size={20}
                  className="rounded-[24%]"
                />
                <span className="truncate">{member.name}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      {/* 话题切换 / 新建 / 重命名 / 安全删除 */}
      <DropdownMenu
        onOpenChange={(open) => {
          if (!open) {
            setEditingThreadId(null);
            setConfirmDeleteThreadId(null);
            setThreadQuery("");
            setShowAllThreads(false);
          }
        }}
      >
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1 px-2 text-caption"
          >
            <MessageSquarePlus className="h-3.5 w-3.5" />
            <span>{t("bots.threads")}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="max-h-80 w-72 overflow-y-auto"
        >
          <DropdownMenuItem onSelect={() => void handleNewThread()}>
            <MessageSquarePlus className="h-3.5 w-3.5" />
            <span>{t("bots.newThread")}</span>
          </DropdownMenuItem>
          {!lockedWorkspaceRoot && (
            <DropdownMenuItem
              onSelect={() => {
                const seq = targetSeqRef.current;
                void botsApi
                  .createThread(targetKind, targetId, "", null)
                  .then((created) => {
                    if (targetSeqRef.current !== seq) return;
                    setThreadFilter("active");
                    setThreads((prev) => [created, ...prev]);
                    setActiveThreadId(created.id);
                    setMessages([]);
                    requestAnimationFrame(() => textareaRef.current?.focus());
                  })
                  .catch((err) => {
                    if (targetSeqRef.current === seq) {
                      toast.error(String(err));
                    }
                  });
              }}
            >
              <MessageSquarePlus className="h-3.5 w-3.5" />
              <span>{t("bots.quickChat")}</span>
            </DropdownMenuItem>
          )}
          {threads.length > 0 && <DropdownMenuSeparator />}
          {threads.length > 0 && (
            <ThreadAttentionTabs
              value={threadFilter}
              counts={{
                active: threads.filter(
                  (th) => classifyThreadAttention(th) === "active",
                ).length,
                snoozed: threads.filter(
                  (th) => classifyThreadAttention(th) === "snoozed",
                ).length,
                done: threads.filter(
                  (th) => classifyThreadAttention(th) === "done",
                ).length,
              }}
              onChange={setThreadFilter}
            />
          )}
          {threads.length > 2 && activeThread && (
            <div
              className="flex items-center justify-end px-1.5 pb-1"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                onClick={() => {
                  if (confirmClearOtherThreads) {
                    void handleClearOtherThreads();
                  } else {
                    setConfirmClearOtherThreads(true);
                  }
                }}
                onBlur={() => setConfirmClearOtherThreads(false)}
                className={cn(
                  "rounded px-1.5 py-0.5 text-[10.5px] transition-colors",
                  confirmClearOtherThreads
                    ? "bg-danger-soft text-danger-text font-medium"
                    : "text-fg-3 hover:bg-subtle hover:text-fg-1",
                )}
              >
                {confirmClearOtherThreads
                  ? `确认清理其余 ${threads.length - 1} 个话题？`
                  : `清理其余 ${threads.length - 1} 个话题`}
              </button>
            </div>
          )}
          {threads.length > 3 && (
            <div
              className="px-1.5 pb-1.5 pt-0.5"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <Input
                value={threadQuery}
                onChange={(e) => setThreadQuery(e.target.value)}
                placeholder={t("bots.searchThreads", {
                  defaultValue: "搜索话题…",
                })}
                aria-label={t("bots.searchThreads", {
                  defaultValue: "搜索话题",
                })}
                className="h-7 text-caption"
              />
            </div>
          )}
          {(() => {
            const q = threadQuery.trim().toLowerCase();
            const filtered = threads.filter((th) => {
              if (!q && classifyThreadAttention(th) !== threadFilter) {
                return false;
              }
              return q ? (th.title || "").toLowerCase().includes(q) : true;
            });
            const visible =
              q || showAllThreads || filtered.length <= 10
                ? filtered
                : filtered.slice(0, 10);
            return visible;
          })().map((th) => {
            const isRenaming = editingThreadId === th.id;
            const isConfirmingDelete = confirmDeleteThreadId === th.id;
            const wsLabel = th.workspaceRoot
              ? workspaceBasename(th.workspaceRoot)
              : null;
            return (
              <div
                key={th.id}
                role="none"
                className="flex items-center gap-0.5 rounded-sm px-1"
              >
                {isRenaming ? (
                  <div
                    className="flex min-w-0 flex-1 items-center gap-1 py-1"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => e.stopPropagation()}
                  >
                    <Input
                      autoFocus
                      value={editingThreadTitle}
                      placeholder={t("bots.renameThreadPlaceholder")}
                      onChange={(e) => setEditingThreadTitle(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229)
                          return;
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handleRenameThread(th.id, editingThreadTitle);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          setEditingThreadId(null);
                        }
                      }}
                      className="h-7 flex-1 px-2 text-caption"
                    />
                    <button
                      type="button"
                      aria-label={t("common.save")}
                      onClick={() =>
                        void handleRenameThread(th.id, editingThreadTitle)
                      }
                      className="rounded p-1 text-action hover:bg-subtle"
                    >
                      <Check className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label={t("common.cancel")}
                      onClick={() => setEditingThreadId(null)}
                      className="rounded p-1 text-fg-3 hover:bg-subtle hover:text-fg-1"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ) : (
                  <>
                    <DropdownMenuItem
                      onSelect={() => {
                        setConfirmDeleteThreadId(null);
                        setActiveThreadId(th.id);
                      }}
                      className="flex min-w-0 flex-1 flex-col items-start gap-0.5 py-1.5"
                    >
                      <div className="flex w-full min-w-0 items-center gap-1.5">
                        <span className="min-w-0 flex-1 truncate text-caption font-medium text-fg-1">
                          {th.title || t("bots.untitledThread")}
                        </span>
                        {th.id === activeThread?.id && (
                          <Check className="h-3.5 w-3.5 shrink-0 text-action" />
                        )}
                      </div>
                      <div className="flex w-full min-w-0 items-center gap-1.5 text-[10px] text-fg-3">
                        {wsLabel && (
                          <span className="inline-flex max-w-[120px] items-center gap-0.5 truncate rounded bg-subtle px-1 py-px text-fg-2">
                            <Folder className="h-2.5 w-2.5 shrink-0" />
                            <span className="truncate">{wsLabel}</span>
                          </span>
                        )}
                        <span className="shrink-0 tabular-nums">
                          {formatThreadTime(th.updatedAt)}
                        </span>
                      </div>
                    </DropdownMenuItem>
                    <ThreadAttentionActions
                      thread={th}
                      onSnooze={(tid, until) => {
                        void botsApi
                          .setThreadSnooze(tid, until)
                          .then((updated) => {
                            setThreads((prev) =>
                              prev.map((item) =>
                                item.id === tid ? updated : item,
                              ),
                            );
                          })
                          .catch((err) => toast.error(String(err)));
                      }}
                      onToggleDone={(tid, done) => {
                        void botsApi
                          .setThreadDone(tid, done)
                          .then((updated) => {
                            setThreads((prev) =>
                              prev.map((item) =>
                                item.id === tid ? updated : item,
                              ),
                            );
                          })
                          .catch((err) => toast.error(String(err)));
                      }}
                    />
                    <button
                      type="button"
                      aria-label={t("bots.renameThread")}
                      title={t("bots.renameThread")}
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmDeleteThreadId(null);
                        setEditingThreadId(th.id);
                        setEditingThreadTitle(th.title);
                      }}
                      className="rounded p-1 text-fg-3 transition-colors hover:bg-subtle hover:text-fg-1"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                    {threads.length > 1 && (
                      <button
                        type="button"
                        aria-label={
                          isConfirmingDelete
                            ? t("bots.deleteThreadConfirm")
                            : t("common.delete")
                        }
                        title={
                          isConfirmingDelete
                            ? t("bots.deleteThreadConfirm")
                            : t("common.delete")
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isConfirmingDelete) {
                            setConfirmDeleteThreadId(null);
                            void handleDeleteThread(th.id);
                          } else {
                            setConfirmDeleteThreadId(th.id);
                          }
                        }}
                        className={cn(
                          "me-0.5 rounded p-1 transition-colors",
                          isConfirmingDelete
                            ? "bg-danger-soft text-danger-text"
                            : "text-fg-3 hover:bg-subtle hover:text-danger-text",
                        )}
                      >
                        {isConfirmingDelete ? (
                          <Check className="h-3 w-3" />
                        ) : (
                          <Trash2 className="h-3 w-3" />
                        )}
                      </button>
                    )}
                  </>
                )}
              </div>
            );
          })}
          {!threadQuery.trim() && threads.length > 10 && (
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setShowAllThreads((prev) => !prev);
              }}
              className="mt-1 flex w-full items-center justify-center rounded-sm border-t border-border/60 px-2 py-1.5 text-[11px] font-medium text-fg-3 transition-colors hover:bg-subtle hover:text-fg-1"
            >
              {showAllThreads
                ? "收起历史话题"
                : `展开其余 ${threads.length - 10} 个历史话题`}
            </button>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 w-7 p-0"
        aria-label="编排计划"
        title="编排计划（查看/暂停/再跑一轮）"
        onClick={() => setPlansDrawerOpen((v) => !v)}
      >
        <Workflow className="h-3.5 w-3.5" />
      </Button>

      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 w-7 p-0"
        aria-label="定时与信号规则"
        title="定时与信号规则"
        onClick={() => setRulesOpen(true)}
      >
        <Clock className="h-3.5 w-3.5" />
      </Button>

      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 w-7 p-0"
        aria-label={t("common.edit")}
        onClick={() => {
          if (targetKind === "bot" && bot) onEditBot(bot);
          else if (group) onEditGroup(group);
        }}
      >
        <Pencil className="h-3.5 w-3.5" />
      </Button>
    </div>
  );

  const liveStatusPills =
    activeThread?.workspaceRoot &&
    liveStatus &&
    (liveStatus.branch ||
      liveStatus.openTasks > 0 ||
      liveStatus.dirtyCount > 0) ? (
      <div className="flex min-w-0 flex-nowrap items-center gap-1.5 overflow-hidden text-[11px] text-fg-2">
        {liveStatus.branch &&
          (onOpenWorkspaceFiles ? (
            <button
              type="button"
              title={`${liveStatus.branch} · 点击查看文件与 Git 变更`}
              onClick={() => onOpenWorkspaceFiles(activeThread.workspaceRoot!)}
              className="inline-flex max-w-[280px] shrink items-center gap-1 rounded-full border border-border bg-surface px-2 py-0.5 font-mono text-[11px] text-fg-1 transition-colors hover:border-action hover:text-fg-1"
            >
              <GitBranch className="h-3 w-3 shrink-0 text-fg-3" />
              <span className="truncate">{liveStatus.branch}</span>
            </button>
          ) : (
            <span
              title={liveStatus.branch}
              className="inline-flex max-w-[280px] shrink items-center gap-1 rounded-full border border-border bg-surface px-2 py-0.5 font-mono text-[11px] text-fg-1"
            >
              <GitBranch className="h-3 w-3 shrink-0 text-fg-3" />
              <span className="truncate">{liveStatus.branch}</span>
            </span>
          ))}
        {liveStatus.dirtyCount > 0 &&
          (onOpenWorkspaceFiles ? (
            <button
              type="button"
              title="点击查看变更文件与 Diff"
              onClick={() => onOpenWorkspaceFiles(activeThread.workspaceRoot!)}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-warning-soft px-2 py-0.5 text-warning-text transition-opacity hover:opacity-85"
            >
              {t("bots.liveStatus.dirty", { count: liveStatus.dirtyCount })}
            </button>
          ) : (
            <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-warning-soft px-2 py-0.5 text-warning-text">
              {t("bots.liveStatus.dirty", { count: liveStatus.dirtyCount })}
            </span>
          ))}
        {!embedded && liveStatus.openTasks > 0 && (
          <button
            type="button"
            onClick={() => onOpenWorkspaceBoard?.(activeThread.workspaceRoot!)}
            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-border bg-surface px-2 py-0.5 text-fg-2 transition-colors hover:border-action hover:text-fg-1"
          >
            <ListChecks className="h-3 w-3 shrink-0 text-action" />
            {t("bots.liveStatus.openTasks", { count: liveStatus.openTasks })}
          </button>
        )}
      </div>
    ) : null;

  useEffect(
    () =>
      registerComposerFileDropHandler((paths) => {
        const next = pathsToComposerAttachments(paths);
        if (next.length === 0) return;
        setAttachments((prev) => {
          const seen = new Set(prev.map((a) => a.value));
          const unique = next.filter((a) => !seen.has(a.value));
          return unique.length > 0 ? [...prev, ...unique] : prev;
        });
        requestAnimationFrame(() => textareaRef.current?.focus());
      }),
    [],
  );

  return (
    <div data-bot-chat-pane className="flex min-h-0 flex-1 flex-col">
      {embedded ? (
        <div
          data-tui-topbar
          className="flex h-[46px] shrink-0 items-center justify-between gap-2 border-b border-border/60 px-6"
        >
          <div className="flex min-w-0 items-center gap-2 overflow-hidden">
            {toolbarLeading}
            {modeBadge}
            {liveStatusPills && (
              <div className="hidden min-w-0 lg:flex">{liveStatusPills}</div>
            )}
          </div>
          {headerActions}
        </div>
      ) : (
        <AppPageHeader
          variant="app"
          truncateTitle
          title={
            <span className="flex min-w-0 items-center gap-2">
              {targetKind === "bot" && bot ? (
                <AgentAvatar
                  agentId={bot.id}
                  avatar={bot.avatar}
                  size={24}
                  className="rounded-[24%]"
                />
              ) : (
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[28%] bg-subtle text-fg-2">
                  <Users className="h-3.5 w-3.5" />
                </span>
              )}
              <span className="truncate">{pageTitle}</span>
            </span>
          }
          titleExtra={
            (modeBadge || liveStatusPills) && (
              <div className="flex min-w-0 items-center gap-2 overflow-hidden">
                {modeBadge}
                {liveStatusPills && (
                  <div className="hidden min-w-0 xl:flex">
                    {liveStatusPills}
                  </div>
                )}
              </div>
            )
          }
          actions={headerActions}
        />
      )}

      {/* 消息流主体 */}
      <div className="relative flex-1 min-h-0">
        <div
          ref={messageListRef}
          onScroll={() => {
            if (selectionMenu) setSelectionMenu(null);
            handleMessageListScroll();
          }}
          onContextMenu={(e) => {
            const selection = window.getSelection();
            const selected = selection?.toString().trim() ?? "";
            if (!selected || !selection?.anchorNode) return;
            const anchorEl =
              selection.anchorNode instanceof Element
                ? selection.anchorNode
                : selection.anchorNode.parentElement;
            if (!anchorEl?.closest("[data-message-body]")) return;
            e.preventDefault();
            const menuWidth = 148;
            const menuHeight = 82;
            const x = Math.min(e.clientX, window.innerWidth - menuWidth - 8);
            const y = Math.min(e.clientY, window.innerHeight - menuHeight - 8);
            setSelectionMenu({
              x: Math.max(8, x),
              y: Math.max(8, y),
              text: selected,
            });
          }}
          className="h-full overflow-y-auto px-6 py-5"
        >
          <div
            data-tui-stream
            className="mx-auto flex max-w-3xl flex-col gap-4"
          >
            {loadingThread ? (
              <div className="flex items-center justify-center gap-2 py-16 text-caption text-fg-3">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>{t("common.loading")}</span>
              </div>
            ) : messages.length === 0 ? (
              <div className="flex flex-col items-center gap-3.5 py-14 text-center">
                {targetKind === "bot" && bot ? (
                  <AgentAvatar
                    agentId={bot.id}
                    avatar={bot.avatar}
                    size={56}
                    className="rounded-[24%]"
                  />
                ) : (
                  <span className="flex h-12 w-12 items-center justify-center rounded-[28%] bg-subtle text-fg-2">
                    <Users className="h-6 w-6" />
                  </span>
                )}
                <div className="space-y-1">
                  <h2 className="text-heading-sm font-semibold text-fg-1">
                    {pageTitle}
                  </h2>
                  <p className="max-w-md text-caption text-fg-3">
                    {pageDesc ||
                      (activeThread?.workspaceRoot
                        ? t("bots.emptyScopeMounted", {
                            workspace:
                              mountedWorkspace?.projectName ??
                              mountedWorkspace?.name ??
                              activeThread.workspaceRoot,
                          })
                        : t("bots.emptyScopeGlobal"))}
                  </p>
                </div>
                <div className="mt-1 flex flex-wrap justify-center gap-1.5">
                  {[
                    activeThread?.workspaceRoot
                      ? t("bots.starters.auditWorkspace")
                      : t("bots.starters.planFeature"),
                    targetKind === "group" && composerMode === "arena"
                      ? t("bots.starters.compareOptions")
                      : t("bots.starters.reviewRisks"),
                    t("bots.starters.writeChecklist"),
                  ].map((starter) => (
                    <button
                      key={starter}
                      type="button"
                      onClick={() => {
                        setDraft(starter);
                        textareaRef.current?.focus();
                      }}
                      className="inline-flex items-center gap-1 rounded-full border border-border bg-subtle px-3 py-1 text-[12px] text-fg-2 transition-colors hover:border-action hover:text-fg-1"
                    >
                      <span>{starter}</span>
                    </button>
                  ))}
                  {targetKind === "bot" && bot && isLeadBot(bot) && (
                    <button
                      type="button"
                      onClick={() => {
                        setDraft("/team 做一个 Rust + React 的 SaaS 产品开发");
                        textareaRef.current?.focus();
                      }}
                      className="inline-flex items-center gap-1 rounded-full border border-action bg-action-soft px-3 py-1 text-[12px] font-medium text-action transition-colors hover:border-border-strong"
                    >
                      <span>✨ 自动治理 · 对话建队</span>
                    </button>
                  )}
                </div>
              </div>
            ) : (
              messages.map((msg, msgIdx) => {
                const savedSteps = persistedStepsMap[msg.id];
                const savedOpen = expandedMsgStepsId === msg.id;
                return (
                  <div
                    key={msg.id}
                    data-message-id={msg.id}
                    className="space-y-1.5"
                  >
                    {savedSteps && savedSteps.length > 0 && (
                      <div className="ps-9">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedMsgStepsId(savedOpen ? null : msg.id)
                          }
                          className="inline-flex items-center gap-1.5 rounded-full border border-border bg-subtle px-2.5 py-0.5 text-[11px] text-fg-2 transition-colors hover:bg-surface hover:text-fg-1"
                        >
                          <span>过程步骤 · {savedSteps.length} 步</span>
                          <ChevronDown
                            className={cn(
                              "h-3 w-3 shrink-0 transition-transform",
                              savedOpen && "rotate-180",
                            )}
                          />
                        </button>
                        {savedOpen && (
                          <div className="mt-1.5 space-y-1 rounded-card border border-border/80 bg-subtle px-3 py-2 text-[11.5px]">
                            {savedSteps.map((step) => (
                              <div key={step.stepIndex} className="space-y-1">
                                <div className="flex items-center gap-1.5 text-fg-2">
                                  <Check className="h-3 w-3 shrink-0 text-success" />
                                  <span className="shrink-0 font-mono text-[11px] text-fg-1">
                                    {step.toolName}
                                  </span>
                                  {step.summary && (
                                    <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-fg-3">
                                      {step.summary}
                                    </span>
                                  )}
                                  {step.durationMs != null && (
                                    <span className="shrink-0 tabular-nums text-[10.5px] text-fg-3">
                                      {(step.durationMs / 1000).toFixed(1)}s
                                    </span>
                                  )}
                                </div>
                                {step.output && (
                                  <pre className="max-h-32 overflow-auto rounded border border-border bg-surface p-2 font-mono text-[10.5px] text-fg-2">
                                    {step.output}
                                  </pre>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                    <MessageBubble
                      message={msg}
                      allBots={allBots}
                      mountedWorkspaceRoot={activeThread?.workspaceRoot ?? null}
                      sending={sending}
                      onSelectArenaWinner={handlePickArenaWinner}
                      onContinueRelay={(steering) =>
                        void handleSend(steering || undefined, true)
                      }
                      onDismissRelay={() => void handleDismissRelay()}
                      onPromoteToTask={(content, botId) =>
                        void handlePromoteToTask(content, botId)
                      }
                      onAppendMemory={(content, botId) => {
                        const targetBotId =
                          botId ?? (targetKind === "bot" ? targetId : null);
                        if (!targetBotId) return;
                        const summary = content
                          .replace(/\s+/g, " ")
                          .trim()
                          .slice(0, 400);
                        if (!summary) return;
                        const wsRoot = activeThread?.workspaceRoot ?? null;
                        void botsApi
                          .appendMemory(
                            targetBotId,
                            wsRoot ? "workspace" : "global",
                            wsRoot,
                            summary,
                          )
                          .then(() => toast.success("已记入 Bot 记忆"))
                          .catch((err) => toast.error(String(err)));
                      }}
                      onQuoteReply={(content) => {
                        const excerpt =
                          content
                            .split(/\r\n?|\n/)
                            .map((l) => l.trim())
                            .find((l) => l.length > 0)
                            ?.slice(0, 140) ?? "";
                        if (!excerpt) return;
                        setDraft((prev) =>
                          prev ? `${prev}\n> ${excerpt}\n` : `> ${excerpt}\n`,
                        );
                        requestAnimationFrame(() =>
                          textareaRef.current?.focus(),
                        );
                      }}
                      onRetry={() => {
                        const prevUser = [...messages.slice(0, msgIdx)]
                          .reverse()
                          .find((m) => m.senderKind === "user");
                        const isRelayRetry =
                          targetKind === "group" && msg.hopIndex > 0;
                        if (isRelayRetry) {
                          void handleSend(undefined, true);
                        } else if (prevUser) {
                          void handleSend(prevUser.content, false);
                        }
                      }}
                      blueprintStatus={blueprintStates[msg.id] ?? null}
                      blueprintSubmitting={blueprintSubmitting}
                      onSetBlueprintStatus={(s) =>
                        updateBlueprintState(msg.id, s)
                      }
                      onApplyBlueprint={(finalBp) => {
                        if (blueprintSubmittingRef.current) return;
                        blueprintSubmittingRef.current = true;
                        setBlueprintSubmitting(true);
                        void autogovApi
                          .applyBlueprint(finalBp)
                          .then((res) => {
                            updateBlueprintState(msg.id, "applied");
                            window.dispatchEvent(
                              new CustomEvent("phi:bots-updated"),
                            );
                            toast.success(
                              `自动治理组建完成：新建 ${res.createdBots.length} Bot · ${res.createdGroups.length} 群`,
                            );
                          })
                          .catch((err) => toast.error(humanizeError(err)))
                          .finally(() => {
                            blueprintSubmittingRef.current = false;
                            setBlueprintSubmitting(false);
                          });
                      }}
                      taskPlanStatus={taskPlanStates[msg.id] ?? null}
                      taskPlanSubmitting={planSubmitting}
                      onSetTaskPlanStatus={(s) =>
                        updateTaskPlanState(msg.id, s)
                      }
                      onApplyTaskPlan={(finalPlan) => {
                        if (planSubmittingRef.current) return;
                        planSubmittingRef.current = true;
                        setPlanSubmitting(true);
                        void taskPlanApi
                          .apply(finalPlan, msg.id)
                          .then((res) => {
                            updateTaskPlanState(msg.id, "applied");
                            if (res.alreadyApplied) {
                              toast.info("该计划已启动，未重复建卡");
                            } else {
                              toast.success(
                                `已启动计划「${res.plan.title}」（新建 ${res.createdTaskIds.length} 张任务卡）`,
                              );
                            }
                          })
                          .catch((err) => toast.error(humanizeError(err)))
                          .finally(() => {
                            planSubmittingRef.current = false;
                            setPlanSubmitting(false);
                          });
                      }}
                      onOpenWorkspaceBoard={onOpenWorkspaceBoard}
                      onOpenWorkspaceTerminal={onOpenWorkspaceTerminal}
                      onOpenWorker={onOpenWorker}
                    />
                  </div>
                );
              })
            )}

            {sending &&
              (() => {
                const threadSteps = streamSteps.filter(
                  (s) => s.threadId === activeThreadId,
                );
                const hasStreamText = Boolean(
                  streamingReply &&
                    streamingReply.threadId === activeThreadId &&
                    streamingReply.text,
                );
                const hasProcessOrStream =
                  hasStreamText || threadSteps.length > 0;
                const latestStep = threadSteps[threadSteps.length - 1];
                const activeCount = threadSteps.filter(
                  (s) => s.state !== "DONE",
                ).length;

                if (
                  targetKind === "group" &&
                  sendingMode === "arena" &&
                  activeArenaContenders.length >= 2
                ) {
                  return (
                    <div className="phi-glass-card flex items-center gap-3 rounded-card px-3.5 py-2.5 text-caption text-fg-2">
                      <span className="flex shrink-0 items-center -space-x-1.5">
                        {activeArenaContenders.map((m) => (
                          <AgentAvatar
                            key={m.id}
                            agentId={m.id}
                            avatar={m.avatar}
                            size={20}
                            className="animate-pulse rounded-full ring-1 ring-surface"
                          />
                        ))}
                      </span>
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-action" />
                      <span>
                        {t("bots.thinkingArena", {
                          count: activeArenaContenders.length,
                        })}
                      </span>
                    </div>
                  );
                }
                if (targetKind === "group" && sendingMode === "relay") {
                  return (
                    <div className="phi-glass-card flex items-center gap-3 rounded-card px-3.5 py-2.5 text-caption text-fg-2">
                      <Workflow className="h-4 w-4 shrink-0 text-action" />
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-action" />
                      <span>
                        {t("bots.thinkingRelay", { hops: composerMaxHops })}
                      </span>
                    </div>
                  );
                }
                if (!hasProcessOrStream) {
                  return (
                    <div className="phi-glass-card flex items-center gap-3 rounded-card px-3.5 py-2.5 text-caption text-fg-2">
                      {bot && (
                        <AgentAvatar
                          agentId={bot.id}
                          avatar={bot.avatar}
                          size={24}
                          className="shrink-0 rounded-[24%]"
                        />
                      )}
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-action" />
                      <span>{t("bots.thinking")}</span>
                    </div>
                  );
                }
                return (
                  <div className="flex items-start gap-2.5">
                    {bot && (
                      <AgentAvatar
                        agentId={streamingReply?.botId || bot.id}
                        avatar={bot.avatar}
                        size={28}
                        className="mt-0.5 shrink-0 rounded-[24%]"
                      />
                    )}
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-fg-3">
                        <span className="font-medium text-fg-2">
                          {streamingReply?.botName || bot?.name}
                        </span>
                        <Loader2 className="h-3 w-3 animate-spin text-action" />
                        {threadSteps.length > 0 && (
                          <button
                            type="button"
                            onClick={() => setStepsDrawerOpen((v) => !v)}
                            className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-subtle px-2.5 py-0.5 text-[11px] text-fg-2 transition-colors hover:bg-surface hover:text-fg-1"
                          >
                            <span className="truncate">
                              {activeCount > 0 && latestStep
                                ? `执行中 · ${latestStep.toolName}`
                                : `过程步骤 · ${threadSteps.length} 步`}
                            </span>
                            <ChevronDown
                              className={cn(
                                "h-3 w-3 shrink-0 transition-transform",
                                stepsDrawerOpen && "rotate-180",
                              )}
                            />
                          </button>
                        )}
                      </div>

                      {stepsDrawerOpen && threadSteps.length > 0 && (
                        <div
                          data-tui-steps
                          className="space-y-1 rounded-card border border-border/80 bg-subtle px-3 py-2 text-[11.5px]"
                        >
                          {threadSteps.map((step) => {
                            const done = step.state === "DONE";
                            const expanded = expandedStepIdx === step.stepIndex;
                            return (
                              <div
                                key={step.stepIndex}
                                data-tui-step-row
                                data-state={done ? "done" : "active"}
                                className="space-y-1"
                              >
                                <button
                                  type="button"
                                  onClick={() =>
                                    step.output
                                      ? setExpandedStepIdx(
                                          expanded ? null : step.stepIndex,
                                        )
                                      : undefined
                                  }
                                  className="flex w-full items-center gap-1.5 text-start text-fg-2 hover:text-fg-1"
                                >
                                  {done ? (
                                    <Check className="h-3 w-3 shrink-0 text-success" />
                                  ) : (
                                    <Loader2 className="h-3 w-3 shrink-0 animate-spin text-action" />
                                  )}
                                  <span className="shrink-0 font-mono text-[11px] text-fg-1">
                                    {step.toolName}
                                  </span>
                                  {step.summary && (
                                    <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-fg-3">
                                      {step.summary}
                                    </span>
                                  )}
                                  {step.durationMs != null && (
                                    <span className="shrink-0 tabular-nums text-[10.5px] text-fg-3">
                                      {(step.durationMs / 1000).toFixed(1)}s
                                    </span>
                                  )}
                                </button>
                                {expanded && step.output && (
                                  <pre className="max-h-36 overflow-auto rounded border border-border bg-surface p-2 font-mono text-[10.5px] text-fg-2">
                                    {step.output}
                                  </pre>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {hasStreamText && (
                        <div className="rounded-card border border-border bg-surface px-3.5 py-2.5 text-body text-fg-1">
                          <BotMarkdown
                            content={stripIncompleteTaskPlanTail(
                              stripStreamingBlueprintTail(streamingReply!.text),
                            )}
                          />
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()}
            <div ref={streamEndRef} />
          </div>
        </div>
        {(() => {
          const pendingAwaitMsg = showJumpToBottom
            ? [...messages]
                .reverse()
                .find(
                  (m) =>
                    m.status === "awaiting-user" ||
                    m.attachments?.some(
                      (att) =>
                        att.kind === "relay-handoff" &&
                        Boolean(att.awaitingUser),
                    ),
                )
            : undefined;
          if (!showJumpToBottom && !pendingAwaitMsg) return null;
          return (
            <div className="absolute bottom-3 end-6 z-10 flex items-center gap-2">
              {pendingAwaitMsg && (
                <button
                  type="button"
                  onClick={() => {
                    const safeId =
                      typeof CSS !== "undefined" &&
                      typeof CSS.escape === "function"
                        ? CSS.escape(pendingAwaitMsg.id)
                        : pendingAwaitMsg.id.replace(/["\\]/g, "\\$&");
                    const el = messageListRef.current?.querySelector(
                      `[data-message-id="${safeId}"]`,
                    );
                    if (el && typeof el.scrollIntoView === "function") {
                      el.scrollIntoView({
                        behavior: "smooth",
                        block: "center",
                      });
                    }
                  }}
                  aria-label="跳转到待确认问题"
                  title="跳转到待确认问题"
                  className="phi-glass-popover inline-flex h-8 items-center gap-1 rounded-full border border-warning bg-warning-soft px-3 text-caption font-medium text-warning-text transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-warning"
                >
                  待确认
                </button>
              )}
              {showJumpToBottom && (
                <button
                  type="button"
                  onClick={jumpToBottom}
                  aria-label={t("bots.actions.jumpToBottom")}
                  title={t("bots.actions.jumpToBottom")}
                  className="phi-glass-popover flex h-8 w-8 items-center justify-center rounded-full text-fg-2 transition-colors hover:text-fg-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action"
                >
                  <ArrowDown className="h-4 w-4" />
                </button>
              )}
            </div>
          );
        })()}
      </div>

      {/* 底部悬浮液态玻璃输入坞（支持 @点名直选、同题竞跑选人与按次切换协作模式） */}
      <div data-tui-dock className="shrink-0 px-5 pb-5 pt-2">
        <div
          ref={composerDockRef}
          data-tui-dock-inner
          className="relative mx-auto max-w-3xl"
        >
          {mentionQuery !== null && mentionCandidates.length > 0 && (
            <div
              role="listbox"
              aria-label={t("bots.mentionSuggestions")}
              className="phi-glass-popover absolute bottom-full start-0 z-20 mb-2 w-64 overflow-hidden rounded-card p-1"
            >
              {mentionCandidates.map((cand, idx) => (
                <button
                  key={cand.id}
                  type="button"
                  role="option"
                  aria-selected={idx === mentionIndex}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    insertMention(cand);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-start text-caption transition-colors",
                    idx === mentionIndex
                      ? "bg-subtle text-fg-1"
                      : "text-fg-2 hover:bg-subtle",
                  )}
                >
                  {cand.id === "all" ? (
                    <Users className="h-4 w-4 shrink-0 text-fg-2" />
                  ) : (
                    <AgentAvatar
                      agentId={cand.id}
                      avatar={cand.avatar}
                      size={22}
                      className="shrink-0 rounded-[24%]"
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {cand.label}
                  </span>
                  <span className="shrink-0 text-[11px] text-fg-3">
                    {cand.sublabel}
                  </span>
                </button>
              ))}
            </div>
          )}

          {/* 点击「@点名」直接弹出的成员选择框 */}
          {targetKind === "group" &&
            group &&
            modePickerOpen === "mention" &&
            mentionQuery === null && (
              <div
                role="dialog"
                aria-label={t("bots.mentionPickerTitle")}
                className="phi-glass-popover absolute bottom-full start-0 z-20 mb-2 w-72 overflow-hidden rounded-card p-2"
              >
                <div className="flex items-center justify-between gap-2 px-2 pb-1.5 pt-0.5">
                  <span className="text-[11px] font-medium text-fg-2">
                    {t("bots.mentionPickerTitle")}
                  </span>
                  <button
                    type="button"
                    aria-label={t("common.close")}
                    onClick={() => setModePickerOpen(null)}
                    className="rounded-control p-0.5 text-fg-3 transition-colors hover:bg-subtle hover:text-fg-1"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
                  {(() => {
                    const allSelected = hasMentionToken(draft, "all");
                    return (
                      <button
                        type="button"
                        onClick={() => {
                          setDraft((prev) => toggleMentionToken(prev, "all"));
                          setModePickerOpen(null);
                          requestAnimationFrame(() =>
                            textareaRef.current?.focus(),
                          );
                        }}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-start text-caption transition-colors",
                          allSelected
                            ? "bg-action-soft text-fg-1"
                            : "text-fg-2 hover:bg-subtle hover:text-fg-1",
                        )}
                      >
                        <Users className="h-4 w-4 shrink-0 text-action" />
                        <span className="min-w-0 flex-1 truncate font-medium">
                          @all
                        </span>
                        <span className="shrink-0 text-[11px] text-fg-3">
                          {t("bots.mentionAllDesc")}
                        </span>
                        {allSelected && (
                          <Check className="h-3.5 w-3.5 shrink-0 text-action" />
                        )}
                      </button>
                    );
                  })()}

                  {groupMembers.map((member) => {
                    const handle = botMentionHandle(member);
                    const mentioned =
                      hasMentionToken(draft, handle) ||
                      hasMentionToken(draft, member.id);
                    return (
                      <button
                        key={member.id}
                        type="button"
                        onClick={() => {
                          setDraft((prev) => {
                            if (
                              handle !== member.id &&
                              hasMentionToken(prev, member.id)
                            ) {
                              return toggleMentionToken(prev, member.id);
                            }
                            return toggleMentionToken(prev, handle);
                          });
                          requestAnimationFrame(() =>
                            textareaRef.current?.focus(),
                          );
                        }}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-start text-caption transition-colors",
                          mentioned
                            ? "bg-action-soft text-fg-1"
                            : "text-fg-2 hover:bg-subtle hover:text-fg-1",
                        )}
                      >
                        <AgentAvatar
                          agentId={member.id}
                          avatar={member.avatar}
                          size={24}
                          className="shrink-0 rounded-[24%]"
                        />
                        <span className="flex min-w-0 flex-1 items-center gap-1 truncate font-medium">
                          <span className="truncate">{member.name}</span>
                          {(isLeadBot(member) ||
                            group.leadBotId === member.id) && (
                            <Crown className="h-3 w-3 shrink-0 text-action" />
                          )}
                        </span>
                        <span className="shrink-0 font-mono text-[10.5px] text-fg-3">
                          @{handle}
                        </span>
                        {mentioned && (
                          <Check className="h-3.5 w-3.5 shrink-0 text-action" />
                        )}
                      </button>
                    );
                  })}
                </div>

                <div className="mt-1.5 flex items-center justify-end border-t border-border px-1 pt-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setModePickerOpen(null);
                      requestAnimationFrame(() => textareaRef.current?.focus());
                    }}
                    className="rounded-full bg-action px-2.5 py-0.5 text-[11px] font-medium text-action-fg transition-colors hover:bg-action-hover"
                  >
                    {t("bots.arenaPickerDone")}
                  </button>
                </div>
              </div>
            )}

          {/* 点击「同题竞跑」直接弹出的参战 Bot 多选框 */}
          {targetKind === "group" &&
            group &&
            modePickerOpen === "arena" &&
            groupMembers.length >= 2 && (
              <div
                role="dialog"
                aria-label={t("bots.arenaPickerTitle")}
                className="phi-glass-popover absolute bottom-full start-0 z-20 mb-2 w-72 overflow-hidden rounded-card p-2"
              >
                <div className="flex items-center justify-between gap-2 px-2 pb-1 pt-0.5">
                  <span className="text-[11px] font-medium text-fg-1">
                    {t("bots.arenaPickerTitle")}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <span className="rounded-full bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-fg-2">
                      {t("bots.arenaPickerCount", {
                        selected: activeArenaContenders.length,
                        max: Math.min(groupMembers.length, MAX_ARENA_BOTS),
                      })}
                    </span>
                    <button
                      type="button"
                      aria-label={t("common.close")}
                      onClick={() => setModePickerOpen(null)}
                      className="rounded-control p-0.5 text-fg-3 transition-colors hover:bg-subtle hover:text-fg-1"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                <p className="px-2 pb-1.5 text-[10.5px] text-fg-3">
                  {t("bots.arenaPickerHint")}
                </p>

                <div className="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
                  {groupMembers.map((member) => {
                    const checked = activeArenaContenders.some(
                      (b) => b.id === member.id,
                    );
                    const lockedMin =
                      checked && activeArenaContenders.length <= 2;
                    const lockedMax =
                      !checked &&
                      activeArenaContenders.length >= MAX_ARENA_BOTS;
                    return (
                      <button
                        key={member.id}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        disabled={lockedMin || lockedMax}
                        onClick={() => toggleArenaBot(member.id)}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-start text-caption transition-colors",
                          checked
                            ? "bg-action-soft text-fg-1"
                            : "text-fg-2 hover:bg-subtle hover:text-fg-1",
                          (lockedMin || lockedMax) &&
                            "cursor-not-allowed opacity-60",
                        )}
                      >
                        <span
                          aria-hidden
                          className={cn(
                            "flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors",
                            checked
                              ? "border-action bg-action text-action-fg"
                              : "border-border bg-surface",
                          )}
                        >
                          {checked && <Check className="h-3 w-3" />}
                        </span>
                        <AgentAvatar
                          agentId={member.id}
                          avatar={member.avatar}
                          size={24}
                          className="shrink-0 rounded-[24%]"
                        />
                        <span className="flex min-w-0 flex-1 items-center gap-1 truncate font-medium">
                          <span className="truncate">{member.name}</span>
                          {(isLeadBot(member) ||
                            group.leadBotId === member.id) && (
                            <Crown className="h-3 w-3 shrink-0 text-action" />
                          )}
                        </span>
                        <span className="shrink-0 text-[10.5px] text-fg-3">
                          {botEngineLabel(member.appId)}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <div className="mt-1.5 flex items-center justify-between border-t border-border px-1 pt-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      setArenaBotIds(
                        groupMembers.slice(0, MAX_ARENA_BOTS).map((m) => m.id),
                      )
                    }
                    className="rounded-control px-2 py-0.5 text-[11px] text-fg-2 transition-colors hover:bg-subtle hover:text-fg-1"
                  >
                    {t("bots.arenaSelectAll")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setModePickerOpen(null);
                      requestAnimationFrame(() => textareaRef.current?.focus());
                    }}
                    className="rounded-full bg-action px-2.5 py-0.5 text-[11px] font-medium text-action-fg transition-colors hover:bg-action-hover"
                  >
                    {t("bots.arenaPickerDone")}
                  </button>
                </div>
              </div>
            )}

          <div className="phi-composer flex flex-col rounded-[20px]">
            {pendingLocalCmd && activeThread && (
              <LocalCmdConfirmBar
                command={pendingLocalCmd}
                host="local"
                workspaceRoot={
                  lockedWorkspaceRoot ?? activeThread.workspaceRoot ?? null
                }
                isRemote={false}
                running={runningLocalCmd}
                onCancel={() => setPendingLocalCmd(null)}
                onConfirm={() => {
                  const cmd = pendingLocalCmd;
                  const targetTid = activeThread.id;
                  const ws =
                    lockedWorkspaceRoot ?? activeThread.workspaceRoot ?? null;
                  setRunningLocalCmd(true);
                  void botsApi
                    .runLocalCommand({
                      threadId: targetTid,
                      command: cmd,
                      workspaceRoot: ws,
                      isRemote: false,
                    })
                    .then(() => {
                      if (activeThreadIdRef.current === targetTid) {
                        setPendingLocalCmd(null);
                        if (draftRef.current.trim() === `!${cmd}`) setDraft("");
                      }
                      return botsApi.listMessages(targetTid);
                    })
                    .then((fresh) => {
                      if (fresh && activeThreadIdRef.current === targetTid) {
                        setMessages(fresh);
                      }
                    })
                    .catch((err) => toast.error(String(err)))
                    .finally(() => setRunningLocalCmd(false));
                }}
              />
            )}
            {slashMenuQuery !== null && (
              <div className="px-3 pt-2.5">
                <SlashCommandMenu
                  query={slashMenuQuery}
                  activeIndex={slashIndex}
                  onSelect={(def) => applySlashCommandSelection(def.command)}
                />
              </div>
            )}
            {distillReceipt && !distillState && (
              <div className="px-3 pt-2.5">
                <div className="flex items-center justify-between gap-2 rounded-control border border-border bg-subtle px-3 py-2 text-[12px]">
                  <div className="flex min-w-0 items-center gap-2">
                    <Check className="h-3.5 w-3.5 shrink-0 text-action-text" />
                    <span className="font-mono text-[11px] font-medium text-fg-1">
                      {distillReceipt.id}
                    </span>
                    <span className="truncate text-fg-2">
                      {distillReceipt.title}
                    </span>
                    <span className="shrink-0 rounded bg-surface px-1.5 py-0.5 text-[10.5px] text-fg-3">
                      {distillReceipt.held
                        ? "待补充问题"
                        : distillReceipt.autoStarted
                          ? "后台执行中"
                          : "已加入看板"}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setDistillReceipt(null)}
                    className="rounded p-0.5 text-fg-3 hover:bg-surface hover:text-fg-1"
                    aria-label="关闭提示"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              </div>
            )}
            {distillState && (
              <div className="px-3 pt-2.5">
                <DistillTaskCard
                  draft={distillState.draft}
                  distilling={distillState.distilling}
                  submitting={distillSubmitting}
                  availableBots={allBots.map((b) => ({
                    id: b.id,
                    name: b.name,
                  }))}
                  defaultAssigneeBotId={distillState.defaultAssigneeBotId}
                  onConfirm={(payload) =>
                    void handleConfirmDistillTask(payload)
                  }
                  onCancel={() => {
                    distillSeqRef.current++;
                    setDistillState(null);
                  }}
                />
              </div>
            )}
            {pendingBlueprint && (
              <div className="px-3 pt-2.5">
                <TeamBlueprintCard
                  key={pendingBlueprint.id}
                  blueprint={pendingBlueprint}
                  submitting={blueprintSubmitting}
                  onCancel={() => setPendingBlueprint(null)}
                  onConfirm={(finalBp) => {
                    if (blueprintSubmittingRef.current) return;
                    blueprintSubmittingRef.current = true;
                    const seq = blueprintSeqRef.current;
                    setBlueprintSubmitting(true);
                    void autogovApi
                      .applyBlueprint(finalBp)
                      .then((res) => {
                        if (blueprintSeqRef.current === seq)
                          setPendingBlueprint(null);
                        const parts = [
                          `新建 ${res.createdBots.length} 个 Bot`,
                          `${res.createdGroups.length} 个群组`,
                        ];
                        if (res.skippedExistingBots.length > 0)
                          parts.push(
                            `跳过 ${res.skippedExistingBots.length} 个重名`,
                          );
                        if (res.policyUpdated) parts.push("已更新定时日报");
                        window.dispatchEvent(
                          new CustomEvent("phi:bots-updated"),
                        );
                        toast.success(`自动治理组建完成：${parts.join(" · ")}`);
                      })
                      .catch((err) => toast.error(String(err)))
                      .finally(() => {
                        blueprintSubmittingRef.current = false;
                        setBlueprintSubmitting(false);
                      });
                  }}
                />
              </div>
            )}
            {pendingTaskDraft && (
              <div className="px-3 pt-2.5">
                <TaskConfirmCard
                  initial={pendingTaskDraft}
                  targetKind={targetKind}
                  availableBots={allBots.map((b) => ({
                    id: b.id,
                    name: b.name,
                  }))}
                  defaultTargetBotId={
                    targetKind === "bot" ? bot?.id : undefined
                  }
                  submitting={taskSubmitting}
                  onConfirm={(res) => void handleConfirmTask(res)}
                  onCancel={() => setPendingTaskDraft(null)}
                />
              </div>
            )}
            {selectionMenu &&
              createPortal(
                <div
                  className="fixed z-[9999] min-w-[148px] rounded-control border border-border bg-surface p-1 shadow-lg"
                  style={{ left: selectionMenu.x, top: selectionMenu.y }}
                  role="menu"
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="flex w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-[12px] text-fg-1 hover:bg-subtle"
                    onClick={() => {
                      const quoted = selectionMenu.text
                        .split(/\r\n?|\n/)
                        .map((l) => `> ${l}`)
                        .join("\n");
                      setSelectionMenu(null);
                      void navigator.clipboard?.writeText(quoted).then(
                        () => toast.success("已复制引用"),
                        () => toast.error(t("bots.actions.copyFailed")),
                      );
                    }}
                  >
                    <Copy className="h-3.5 w-3.5 text-fg-2" />
                    <span>复制引用</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="flex w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-[12px] text-fg-1 hover:bg-subtle"
                    onClick={() => {
                      const excerpt = selectionMenu.text
                        .split(/\r\n?|\n/)
                        .map((l) => l.trim())
                        .filter(Boolean)
                        .join("\n> ")
                        .slice(0, 600);
                      setSelectionMenu(null);
                      if (!excerpt) return;
                      setDraft((prev) =>
                        prev ? `${prev}\n> ${excerpt}\n` : `> ${excerpt}\n`,
                      );
                      requestAnimationFrame(() => textareaRef.current?.focus());
                    }}
                  >
                    <Quote className="h-3.5 w-3.5 text-fg-2" />
                    <span>引用追问</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="flex w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-[12px] font-medium text-fg-1 hover:bg-subtle"
                    onClick={() => {
                      const text = selectionMenu.text;
                      setSelectionMenu(null);
                      void handlePromoteToTask(text, null);
                    }}
                  >
                    <ListPlus className="h-3.5 w-3.5 text-action" />
                    <span>引用提炼任务</span>
                  </button>
                </div>,
                document.body,
              )}
            {attachments.length > 0 && (
              <div className="px-4 pt-2.5">
                <AttachmentChipsRow
                  attachments={attachments}
                  onRemove={(id) =>
                    setAttachments((prev) => prev.filter((x) => x.id !== id))
                  }
                />
              </div>
            )}
            {suggestedMcpNames.length > 0 && (
              <div className="px-4 pt-1 text-[10.5px] text-fg-3">
                已就绪可用工具：{suggestedMcpNames.join("、")}
              </div>
            )}
            <div data-tui-input-row className="flex items-start">
              <span data-tui-prompt aria-hidden className="hidden">
                &gt;
              </span>
              <textarea
                ref={textareaRef}
                rows={2}
                value={draft}
                disabled={sending || !activeThread}
                onChange={(e) => handleDraftChange(e.target.value)}
                onKeyDown={handleKeyDown}
                onPaste={(e) => {
                  const items = Array.from(e.clipboardData?.items ?? []);
                  const imageItem = items.find((item) =>
                    item.type.startsWith("image/"),
                  );
                  if (!imageItem) return;
                  const file = imageItem.getAsFile();
                  if (!file) return;
                  e.preventDefault();
                  if (file.size > 10 * 1024 * 1024) {
                    toast.error("粘贴的图片超过 10MB 限制");
                    return;
                  }
                  const ext =
                    file.type.split("/")[1]?.replace(/[^a-z0-9]/gi, "") ||
                    "png";
                  const filename = uniqueAttachmentFilename("paste", ext);
                  const pasteThreadId = activeThreadIdRef.current;
                  const reader = new FileReader();
                  reader.onload = () => {
                    const dataUrl =
                      typeof reader.result === "string" ? reader.result : "";
                    const commaIdx = dataUrl.indexOf(",");
                    if (commaIdx === -1) return;
                    const base64Data = dataUrl.slice(commaIdx + 1);
                    void botsApi
                      .saveTempAttachment(filename, base64Data)
                      .then((savedPath) => {
                        if (activeThreadIdRef.current !== pasteThreadId) return;
                        setAttachments((prev) => [
                          ...prev,
                          {
                            id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                            kind: "image",
                            name: filename,
                            value: savedPath,
                          },
                        ]);
                      })
                      .catch((err) => {
                        toast.error(
                          err instanceof Error
                            ? err.message
                            : "图片粘贴保存失败",
                        );
                      });
                  };
                  reader.readAsDataURL(file);
                }}
                placeholder={
                  targetKind === "group" && composerMode === "mention"
                    ? t("bots.composerPlaceholderMention")
                    : targetKind === "group" && composerMode === "arena"
                      ? isCustomArenaSelection
                        ? t("bots.composerPlaceholderArenaSelected", {
                            count: activeArenaContenders.length,
                          })
                        : t("bots.composerPlaceholderArena")
                      : targetKind === "group" && composerMode === "relay"
                        ? t("bots.composerPlaceholderRelay")
                        : t("bots.composerPlaceholderBot", { name: pageTitle })
                }
                className="max-h-48 min-h-[52px] w-full resize-none bg-transparent px-4 pb-2 pt-3.5 text-[14px] leading-relaxed text-fg-1 placeholder:text-fg-3 focus:outline-none disabled:opacity-60"
              />
            </div>

            <div
              data-tui-composer-bar
              className="flex items-center justify-between gap-2 px-3 pb-2.5 pt-1"
            >
              {/* 左侧：+ 菜单（文件/文件夹/技能/图片）+ 群聊模式切换胶囊 + 模型选择器 */}
              <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
                <ComposerPlusMenu
                  disabled={sending || !activeThread}
                  onAdd={(items) =>
                    setAttachments((prev) => {
                      const seen = new Set(prev.map((a) => a.value));
                      const unique = items.filter((a) => !seen.has(a.value));
                      return unique.length > 0 ? [...prev, ...unique] : prev;
                    })
                  }
                />
                {targetKind === "group" && group && (
                  <>
                    <div
                      role="radiogroup"
                      aria-label={t("bots.composerModeLabel")}
                      className="phi-glass-track inline-flex shrink-0 items-center gap-0.5 rounded-full p-0.5"
                    >
                      {(
                        [
                          {
                            mode: "mention" as const,
                            icon: AtSign,
                            label: t("bots.modes.mention"),
                            title: t("bots.modes.mentionDesc"),
                            disabled: false,
                          },
                          {
                            mode: "arena" as const,
                            icon: Swords,
                            label: t("bots.modes.arena"),
                            title:
                              groupMembers.length < 2
                                ? t("bots.groupEditor.arenaNeedsTwo")
                                : t("bots.modes.arenaDesc"),
                            disabled: groupMembers.length < 2,
                          },
                          {
                            mode: "relay" as const,
                            icon: Workflow,
                            label: t("bots.modes.relay"),
                            title: t("bots.modes.relayDesc"),
                            disabled: false,
                          },
                        ] as const
                      ).map(
                        ({ mode, icon: ModeIcon, label, title, disabled }) => {
                          const active = composerMode === mode;
                          return (
                            <button
                              key={mode}
                              type="button"
                              role="radio"
                              aria-label={label}
                              aria-checked={active}
                              aria-expanded={
                                mode === "mention" || mode === "arena"
                                  ? modePickerOpen === mode
                                  : undefined
                              }
                              disabled={disabled || sending}
                              title={title}
                              onClick={() => {
                                setMentionQuery(null);
                                setDraft((prev) =>
                                  syncDraftPrefixForGroupMode(prev, mode),
                                );
                                if (mode === "mention" || mode === "arena") {
                                  if (composerMode === mode) {
                                    setModePickerOpen((prev) =>
                                      prev === mode ? null : mode,
                                    );
                                  } else {
                                    setComposerMode(mode);
                                    setModePickerOpen(mode);
                                  }
                                } else {
                                  setComposerMode(mode);
                                  setModePickerOpen(null);
                                }
                              }}
                              className={cn(
                                "inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-[11px] font-medium transition-all",
                                active
                                  ? "phi-glass-pill text-fg-1"
                                  : "text-fg-2 hover:text-fg-1",
                                disabled && "cursor-not-allowed opacity-45",
                              )}
                            >
                              <ModeIcon
                                className={cn(
                                  "h-3 w-3 shrink-0",
                                  active && "text-action",
                                )}
                              />
                              <span>{label}</span>
                              {mode === "arena" &&
                                active &&
                                activeArenaContenders.length >= 2 && (
                                  <span
                                    aria-hidden="true"
                                    className="ms-0.5 rounded-full bg-subtle px-1.5 text-[10px] font-semibold text-action"
                                  >
                                    {activeArenaContenders.length}
                                  </span>
                                )}
                            </button>
                          );
                        },
                      )}
                    </div>

                    {composerMode === "relay" && (
                      <label className="phi-glass-pill inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-[11px] text-fg-2">
                        <span className="text-fg-3">
                          {t("bots.composerMaxHopsLabel")}
                        </span>
                        <select
                          aria-label={t("bots.composerMaxHopsLabel")}
                          value={composerMaxHops}
                          disabled={sending}
                          onChange={(e) =>
                            setComposerMaxHops(Number(e.target.value))
                          }
                          className="h-5 cursor-pointer appearance-none bg-transparent font-semibold text-fg-1 focus:outline-none"
                        >
                          {[1, 2, 3, 4, 5].map((n) => (
                            <option key={n} value={n}>
                              {n}x
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </>
                )}

                {activeEngineBot && (
                  <DropdownMenu
                    open={engineMenuOpen}
                    onOpenChange={setEngineMenuOpen}
                  >
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        disabled={sending || savingEngine}
                        aria-label={t("bots.composerEngineSelect")}
                        className="inline-flex h-6 min-w-0 max-w-full shrink items-center gap-1.5 rounded-full border border-border/70 bg-subtle px-2.5 text-[11px] font-medium text-fg-2 transition-colors hover:border-action hover:bg-subtle hover:text-fg-1 disabled:opacity-60"
                      >
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-action-hover" />
                        {targetKind === "group" && (
                          <span className="hidden max-w-[76px] shrink-0 truncate text-fg-3 xl:inline">
                            {activeEngineBot.name} ·
                          </span>
                        )}
                        <span className="shrink-0 whitespace-nowrap text-fg-1">
                          {botEngineLabel(activeEngineId)}
                        </span>
                        {triggerModelLabel && (
                          <span className="hidden min-w-0 truncate font-mono text-[10px] text-fg-3 lg:inline">
                            · {triggerModelLabel}
                          </span>
                        )}
                        {triggerEffortBadge && (
                          <span className="hidden rounded bg-action-soft px-1 text-[9.5px] font-semibold uppercase text-action sm:inline">
                            {triggerEffortBadge}
                          </span>
                        )}
                        <ChevronDown className="h-3 w-3 shrink-0 text-fg-3" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent
                      side="top"
                      align="start"
                      className="phi-glass-popover w-[320px] max-w-[calc(100vw-24px)] p-0"
                    >
                      {(() => {
                        const mapped = BOT_ENGINE_OPTIONS.map((opt) => ({
                          opt,
                          entry: engineCatalog.find(
                            (item) => item.id === opt.id,
                          ),
                        }));
                        const configuredList = mapped.filter(
                          (x) =>
                            Boolean(x.entry?.configured) ||
                            (x.entry && x.entry.availableModels.length > 0),
                        );
                        const unconfiguredList = mapped.filter(
                          (x) =>
                            !(
                              Boolean(x.entry?.configured) ||
                              (x.entry && x.entry.availableModels.length > 0)
                            ),
                        );
                        const activeEntry = activeEngineEntry;
                        const displayedEffort = hasVariantEffortPicker
                          ? (parsedDisplaySuffix?.effort ?? null)
                          : modelHasFixedEffort
                            ? effectiveFixedEffort
                            : activeReasoningEffort;
                        const activeGroupForChat = activeChatModel
                          ? findGroupedEntryForModel(
                              groupedActiveModels,
                              activeChatModel,
                            )
                          : null;
                        return (
                          <div className="flex flex-col">
                            {/* 第 1 步：底层引擎 */}
                            <div className="px-2.5 pb-2 pt-2">
                              <div className="mb-1.5 flex items-center justify-between text-[10.5px] font-medium text-fg-3">
                                <span>{t("bots.pickerStepEngine")}</span>
                                <span className="truncate font-normal text-fg-3">
                                  {targetKind === "group"
                                    ? t("bots.composerLeadEngineTitle", {
                                        name: activeEngineBot.name,
                                      })
                                    : activeEngineBot.name}
                                </span>
                              </div>
                              <div className="flex flex-col gap-0.5">
                                {configuredList.map(({ opt, entry }) => {
                                  const selected = activeEngineId === opt.id;
                                  return (
                                    <button
                                      key={opt.id}
                                      type="button"
                                      role="menuitemradio"
                                      aria-checked={selected}
                                      aria-label={opt.label}
                                      disabled={savingEngine}
                                      onClick={(e) => {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        void handleSelectComposerEngine(
                                          opt.id,
                                          null,
                                          false,
                                        );
                                      }}
                                      className={cn(
                                        "flex w-full items-center justify-between gap-2 rounded-control px-2 py-1.5 text-left text-caption transition-colors disabled:opacity-60",
                                        selected
                                          ? "bg-selected text-fg-1"
                                          : "text-fg-2 hover:bg-subtle hover:text-fg-1",
                                      )}
                                    >
                                      <span className="flex min-w-0 items-center gap-1.5">
                                        <span
                                          aria-hidden
                                          className={cn(
                                            "h-1.5 w-1.5 shrink-0 rounded-full",
                                            entry?.configured
                                              ? "bg-success-text"
                                              : "bg-control-off",
                                          )}
                                        />
                                        <span className="flex min-w-0 flex-col">
                                          <span className="truncate font-medium">
                                            {opt.label}
                                          </span>
                                          {entry?.configured && (
                                            <span className="max-w-[180px] truncate text-[9.5px] leading-tight text-fg-3">
                                              {entry.isRouted &&
                                              entry.routeLabel
                                                ? t("bots.engineRouted", {
                                                    route: entry.routeLabel,
                                                  })
                                                : t("bots.engineDirectLocal")}
                                            </span>
                                          )}
                                        </span>
                                      </span>
                                      {selected && (
                                        <Check className="h-3.5 w-3.5 shrink-0 text-action" />
                                      )}
                                    </button>
                                  );
                                })}
                              </div>
                              {unconfiguredList.length > 0 && (
                                <div className="mt-1.5 border-t border-border/60 pt-1.5">
                                  <div className="mb-0.5 px-1 text-[10px] font-medium text-fg-3">
                                    {t("bots.unconfiguredEnginesHeading")}
                                  </div>
                                  <div className="flex flex-wrap gap-1">
                                    {unconfiguredList.map(({ opt }) => (
                                      <button
                                        key={opt.id}
                                        type="button"
                                        role="menuitem"
                                        disabled
                                        data-disabled=""
                                        aria-label={opt.label}
                                        className="inline-flex cursor-not-allowed items-center gap-1 rounded-control px-1.5 py-0.5 text-[10.5px] text-fg-3 opacity-60"
                                      >
                                        <span
                                          aria-hidden
                                          className="h-1.5 w-1.5 rounded-full bg-control-off"
                                        />
                                        <span>{opt.label}</span>
                                        <span className="text-[9.5px]">
                                          · {t("bots.engineUnconfigured")}
                                        </span>
                                      </button>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>

                            <DropdownMenuSeparator className="my-0" />

                            {/* 第 2 步：模型（随所选引擎原地刷新，不飞出子菜单） */}
                            <div className="px-2.5 py-2">
                              <div className="mb-1 text-[10.5px] font-medium text-fg-3">
                                {t("bots.pickerStepModel")}
                              </div>
                              <div className="flex max-h-[168px] flex-col gap-0.5 overflow-y-auto scroll-stable">
                                <button
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={!activeChatModel}
                                  disabled={savingEngine}
                                  onClick={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    void handleSelectComposerEngine(
                                      activeEngineId,
                                      null,
                                      false,
                                    );
                                  }}
                                  className={cn(
                                    "flex w-full items-center justify-between gap-2 rounded-control px-2 py-1 text-left text-caption transition-colors disabled:opacity-60",
                                    !activeChatModel
                                      ? "bg-selected text-fg-1"
                                      : "text-fg-2 hover:bg-subtle hover:text-fg-1",
                                  )}
                                >
                                  <span className="flex min-w-0 items-center gap-1.5 truncate">
                                    <span className="shrink-0">
                                      {t("bots.composerEngineFollowDefault")}
                                    </span>
                                    {activeEntry?.activeModel && (
                                      <span className="truncate font-mono text-[10px] text-fg-3">
                                        · {activeEntry.activeModel}
                                      </span>
                                    )}
                                  </span>
                                  {!activeChatModel && (
                                    <Check className="h-3.5 w-3.5 shrink-0 text-action" />
                                  )}
                                </button>
                                {groupedActiveModels.map((groupEntry) => {
                                  const modelSelected = groupEntry.isGrouped
                                    ? activeGroupForChat?.baseName ===
                                      groupEntry.baseName
                                    : activeChatModel ===
                                      (groupEntry.rawModel ??
                                        groupEntry.baseName);
                                  const preferredEffort =
                                    parsedDisplaySuffix?.effort ??
                                    activeReasoningEffort ??
                                    "high";
                                  return (
                                    <button
                                      key={groupEntry.baseName}
                                      type="button"
                                      role="menuitemradio"
                                      aria-checked={modelSelected}
                                      aria-label={groupEntry.baseName}
                                      disabled={savingEngine}
                                      onClick={(e) => {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        const targetRaw = pickVariantModel(
                                          groupEntry,
                                          preferredEffort,
                                        );
                                        void handleSelectComposerEngine(
                                          activeEngineId,
                                          targetRaw,
                                          false,
                                        );
                                      }}
                                      className={cn(
                                        "flex w-full items-center justify-between gap-2 rounded-control px-2 py-1 text-left font-mono text-[11px] transition-colors disabled:opacity-60",
                                        modelSelected
                                          ? "bg-selected text-fg-1"
                                          : "text-fg-2 hover:bg-subtle hover:text-fg-1",
                                      )}
                                    >
                                      <span className="truncate">
                                        {groupEntry.baseName}
                                      </span>
                                      {modelSelected && (
                                        <Check className="h-3.5 w-3.5 shrink-0 text-action" />
                                      )}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>

                            <DropdownMenuSeparator className="my-0" />

                            {/* 第 3 步：推理级别（与所选模型实时联动） */}
                            <div className="px-2.5 pb-2.5 pt-2">
                              <div className="mb-1 text-[10.5px] font-medium text-fg-3">
                                {t("bots.pickerStepReasoning")}
                              </div>
                              <div className="grid grid-cols-5 gap-1">
                                {(
                                  [
                                    {
                                      value: null,
                                      label: t("bots.reasoningDefault"),
                                    },
                                    { value: "low", label: "Low" },
                                    { value: "medium", label: "Med" },
                                    { value: "high", label: "High" },
                                    { value: "xhigh", label: "XHigh" },
                                  ] as const
                                ).map((opt) => {
                                  const isActive =
                                    displayedEffort === opt.value ||
                                    (opt.value === "xhigh" &&
                                      displayedEffort === "max");
                                  const variantModel =
                                    hasVariantEffortPicker &&
                                    activeGroupedModel &&
                                    opt.value !== null
                                      ? (activeGroupedModel.variants[
                                          opt.value as VariantEffort
                                        ] ??
                                        (opt.value === "xhigh"
                                          ? activeGroupedModel.variants.max
                                          : undefined))
                                      : undefined;
                                  const disabled = hasVariantEffortPicker
                                    ? savingEngine ||
                                      (opt.value !== null && !variantModel)
                                    : savingEngine || modelHasFixedEffort;
                                  return (
                                    <button
                                      key={opt.value ?? "default"}
                                      type="button"
                                      disabled={disabled}
                                      onClick={(e) => {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        if (hasVariantEffortPicker) {
                                          if (opt.value === null) {
                                            void handleSelectComposerEngine(
                                              activeEngineId,
                                              null,
                                              false,
                                            );
                                          } else if (variantModel) {
                                            void handleSelectComposerEngine(
                                              activeEngineId,
                                              variantModel,
                                              false,
                                            );
                                          }
                                          return;
                                        }
                                        void handleSelectReasoningEffort(
                                          opt.value,
                                        );
                                      }}
                                      className={cn(
                                        "rounded-control px-1.5 py-1 text-[10.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45",
                                        isActive
                                          ? "bg-action text-white"
                                          : "bg-subtle text-fg-2 hover:text-fg-1",
                                      )}
                                    >
                                      {opt.label}
                                    </button>
                                  );
                                })}
                              </div>
                              {modelHasFixedEffort && (
                                <div className="mt-1 text-[10px] leading-snug text-fg-3">
                                  {t("bots.reasoningModelFixed")}
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })()}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
                {readyMcpCount !== null && (
                  <span
                    title={`当前引擎（${botEngineLabel(activeEngineId)}）已启用 ${readyMcpCount} 个 MCP 服务`}
                    className="hidden h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-border/60 bg-subtle px-2 text-[10.5px] font-medium text-fg-3 xl:inline-flex"
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "h-1.5 w-1.5 rounded-full",
                        readyMcpCount > 0
                          ? "bg-success-text"
                          : "bg-control-off",
                      )}
                    />
                    <span>MCP {readyMcpCount}</span>
                  </span>
                )}
              </div>

              {/* 右侧：高频快捷回复（条件展示）+ 语音输入 + 克制胶囊发送按钮（快捷键提示收敛至 tooltip） */}
              <div className="flex shrink-0 items-center">
                {(() => {
                  const lastMsg = messages[messages.length - 1];
                  const showQuickReplies =
                    !sending &&
                    Boolean(activeThread) &&
                    !draft.trim() &&
                    attachments.length === 0 &&
                    Boolean(
                      lastMsg &&
                        lastMsg.senderKind === "bot" &&
                        lastMsg.status === "done",
                    );
                  if (!showQuickReplies) return null;
                  return (
                    <div
                      className="mr-1.5 flex shrink-0 items-center gap-1"
                      role="group"
                      aria-label="快捷回复"
                    >
                      {(["继续", "同意"] as const).map((phrase) => (
                        <button
                          key={phrase}
                          type="button"
                          onClick={() => void handleSend(phrase)}
                          className="inline-flex h-7 items-center whitespace-nowrap rounded-full px-2.5 text-[11.5px] font-medium text-fg-3 transition-colors hover:bg-subtle hover:text-fg-1 active:scale-[0.97]"
                        >
                          {phrase}
                        </button>
                      ))}
                    </div>
                  );
                })()}
                <VoiceInputButton
                  disabled={sending || !activeThread}
                  onTranscribed={(text) =>
                    setDraft((prev) => (prev.trim() ? `${prev} ${text}` : text))
                  }
                />
                {(() => {
                  const canSend =
                    !sending &&
                    (Boolean(draft.trim()) || attachments.length > 0) &&
                    Boolean(activeThread);
                  return (
                    <button
                      type="button"
                      disabled={!canSend && !sending}
                      title={sending ? "停止生成" : "Enter · Shift+Enter"}
                      onClick={() => {
                        if (sending && activeThreadId) {
                          void botsApi
                            .cancelRun(activeThreadId)
                            .catch((err) =>
                              toast.error(
                                err instanceof Error ? err.message : "停止失败",
                              ),
                            );
                          return;
                        }
                        void handleSend();
                      }}
                      className={cn(
                        "inline-flex h-8 items-center gap-1.5 rounded-full px-3.5 text-caption font-medium transition-all",
                        sending
                          ? "border border-border bg-surface text-fg-1 hover:bg-subtle active:scale-[0.97]"
                          : canSend
                            ? "phi-glass-btn-solid bg-action text-action-fg hover:bg-action-hover active:scale-[0.97]"
                            : "cursor-not-allowed border border-border/60 bg-subtle text-fg-3",
                      )}
                    >
                      {sending ? (
                        <Square className="h-3 w-3 fill-current" />
                      ) : (
                        <ArrowUp className="h-3.5 w-3.5" />
                      )}
                      <span>{sending ? "停止" : t("bots.send")}</span>
                    </button>
                  );
                })()}
              </div>
            </div>
          </div>
        </div>
      </div>

      <BotMemoryDialog
        open={memoryOpen}
        botId={memoryBotId}
        botName={memoryBotName}
        workspaceRoot={activeThread?.workspaceRoot ?? null}
        onOpenChange={setMemoryOpen}
      />

      <TaskRulesSheet
        open={rulesOpen}
        onOpenChange={setRulesOpen}
        targetKind={targetKind}
        targetId={targetId}
        targetName={
          targetKind === "bot"
            ? (bot?.name ?? targetId)
            : (group?.name ?? targetId)
        }
      />

      {plansDrawerOpen && (
        <div className="fixed inset-y-0 right-0 z-40 shadow-lg">
          <TaskPlansDrawer
            threadId={activeThreadId}
            onClose={() => setPlansDrawerOpen(false)}
          />
        </div>
      )}
    </div>
  );
}

// ─── 单条消息与结构化卡片渲染 ───────────────────────────────────────────────

function MessageBubble({
  message,
  allBots,
  mountedWorkspaceRoot,
  sending,
  onSelectArenaWinner,
  onContinueRelay,
  onDismissRelay,
  onPromoteToTask,
  onAppendMemory,
  onQuoteReply,
  onRetry,
  blueprintStatus,
  blueprintSubmitting,
  onSetBlueprintStatus,
  onApplyBlueprint,
  taskPlanStatus,
  taskPlanSubmitting,
  onSetTaskPlanStatus,
  onApplyTaskPlan,
  onOpenWorkspaceBoard,
  onOpenWorkspaceTerminal,
  onOpenWorker,
}: {
  message: BotMessage;
  allBots: RouterAgent[];
  mountedWorkspaceRoot: string | null;
  sending: boolean;
  onSelectArenaWinner: (messageId: string, winnerBotId: string) => void;
  onContinueRelay: (steering?: string) => void;
  onDismissRelay: () => void;
  onPromoteToTask: (content: string, assigneeBotId: string | null) => void;
  onAppendMemory?: (content: string, botId: string | null) => void;
  onQuoteReply: (content: string) => void;
  onRetry: () => void;
  blueprintStatus?: BlueprintCardStatus | null;
  blueprintSubmitting?: boolean;
  onSetBlueprintStatus?: (status: BlueprintCardStatus | null) => void;
  onApplyBlueprint?: (bp: TeamBlueprint) => void;
  taskPlanStatus?: BlueprintCardStatus | null;
  taskPlanSubmitting?: boolean;
  onSetTaskPlanStatus?: (status: BlueprintCardStatus | null) => void;
  onApplyTaskPlan?: (plan: TaskPlanDraft) => void;
  onOpenWorkspaceBoard?: (workspaceRoot: string) => void;
  onOpenWorkspaceTerminal?: (workspaceRoot: string, appId?: string) => void;
  onOpenWorker?: (root: string, taskId: string) => void | Promise<unknown>;
}) {
  const { t } = useTranslation();
  const [steerText, setSteerText] = useState("");
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const mountedRef = useRef(true);
  const arenaAtt = message.attachments.find(
    (a): a is Extract<BotAttachment, { kind: "arena-compare" }> =>
      a.kind === "arena-compare",
  );
  const inlineTaskCard = parseTaskCardMessage(message.content);
  const inlineTaskResult = parseTaskResultMessage(message.content);
  const inlinePlanGate = parseInlinePlanGate(message.content);
  const rawContentForBp = arenaAtt?.winnerBotId
    ? (arenaAtt.candidates.find((c) => c.botId === arenaAtt.winnerBotId)
        ?.content ?? message.content)
    : message.content;
  const inlineBlueprint = useMemo(
    () =>
      message.senderKind !== "user" && message.status !== "error"
        ? parseBlueprintFromText(rawContentForBp)
        : null,
    [message.senderKind, message.status, rawContentForBp],
  );
  const inlineTaskPlan = useMemo(
    () =>
      message.senderKind !== "user" && message.status !== "error"
        ? parseTaskPlanFromText(rawContentForBp)
        : null,
    [message.senderKind, message.status, rawContentForBp],
  );
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  if (message.senderKind === "user") {
    const localCmdAtt = message.attachments.find(
      (a): a is Extract<BotAttachment, { kind: "local-command" }> =>
        a.kind === "local-command",
    );
    const snapshotRefs = message.attachments.filter(
      (a): a is Extract<BotAttachment, { kind: "snapshot-ref" }> =>
        a.kind === "snapshot-ref",
    );
    if (localCmdAtt) {
      return (
        <div data-tui-user-row className="flex justify-end">
          <LocalCmdResultCard
            initial={{
              handleId: localCmdAtt.handleId,
              command: localCmdAtt.command,
              cwd: localCmdAtt.cwd,
              host: localCmdAtt.host,
              status: localCmdAtt.status,
              pid: localCmdAtt.pid ?? null,
              exitCode: localCmdAtt.exitCode ?? null,
              durationMs: localCmdAtt.durationMs,
              stdout: localCmdAtt.stdout,
              stderr: localCmdAtt.stderr,
              truncated: localCmdAtt.truncated,
              logPath: localCmdAtt.logPath,
            }}
          />
        </div>
      );
    }
    return (
      <div data-tui-user-row className="flex justify-end">
        <div
          data-message-body
          data-tui-user-msg
          className="max-w-[82%] space-y-1.5 whitespace-pre-wrap rounded-card bg-action px-3.5 py-2.5 text-body text-action-fg shadow-v7-xs"
        >
          <div>{message.content}</div>
          {snapshotRefs.length > 0 && (
            <div className="flex flex-wrap gap-1 pt-0.5">
              {snapshotRefs.map((ref) => (
                <AttachmentSnapshotBadge
                  key={ref.attachmentId}
                  attachmentId={ref.attachmentId}
                  origName={ref.origName}
                  sha256={ref.sha256}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  const bot = message.senderBotId
    ? allBots.find((b) => b.id === message.senderBotId)
    : undefined;

  const arenaAttachment = message.attachments.find(
    (a): a is Extract<BotAttachment, { kind: "arena-compare" }> =>
      a.kind === "arena-compare",
  );
  const relayAttachment = message.attachments.find(
    (a): a is Extract<BotAttachment, { kind: "relay-handoff" }> =>
      a.kind === "relay-handoff",
  );
  const routingNote = message.attachments.find(
    (a): a is Extract<BotAttachment, { kind: "routing-note" }> =>
      a.kind === "routing-note",
  );
  const executionMeta = message.attachments.find(
    (a): a is Extract<BotAttachment, { kind: "execution-meta" }> =>
      a.kind === "execution-meta",
  );

  const actionableContent = stripTaskPlanBlock(
    stripBlueprintBlock(
      arenaAttachment && arenaAttachment.winnerBotId
        ? (arenaAttachment.candidates.find(
            (c) => c.botId === arenaAttachment.winnerBotId,
          )?.content ?? message.content)
        : message.content,
    ),
  );
  const actionableBotId =
    arenaAttachment?.winnerBotId ?? message.senderBotId ?? null;
  const showActionBar =
    message.status !== "error" &&
    !inlineTaskCard &&
    !inlineTaskResult &&
    !inlinePlanGate &&
    actionableContent.trim().length > 0 &&
    (!arenaAttachment || Boolean(arenaAttachment.winnerBotId));

  const handleCopyMessage = async () => {
    if (!navigator.clipboard?.writeText) {
      toast.error(t("bots.actions.copyFailed"));
      return;
    }
    try {
      await navigator.clipboard.writeText(actionableContent);
      if (!mountedRef.current) return;
      setCopied(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopied(false);
        copyTimerRef.current = null;
      }, 1500);
    } catch {
      if (!mountedRef.current) return;
      setCopied(false);
      toast.error(t("bots.actions.copyFailed"));
    }
  };

  return (
    <div data-tui-bot-row className="group/msg flex items-start gap-2.5">
      {bot ? (
        <AgentAvatar
          agentId={bot.id}
          avatar={bot.avatar}
          size={34}
          className="mt-0.5 shrink-0 rounded-[24%]"
        />
      ) : (
        <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-[28%] bg-subtle text-fg-2">
          <Swords className="h-3.5 w-3.5" />
        </span>
      )}

      <div className="min-w-0 flex-1 space-y-2">
        <div
          data-tui-bot-header
          className="flex flex-wrap items-center gap-2 text-caption"
        >
          <span className="font-semibold text-fg-1">
            {message.senderName || bot?.name || "Bot"}
          </span>
          {message.hopIndex > 0 && (
            <span className="rounded bg-subtle px-1.5 py-px text-[10px] font-medium text-fg-2">
              Hop #{message.hopIndex}
            </span>
          )}
          {executionMeta &&
            (() => {
              const trimmedModel = executionMeta.model.trim();
              const nodeLabel =
                executionMeta.nodeName.trim() || executionMeta.nodeId;
              const nodeTitle = t("bots.executionNodeTitle", {
                node: nodeLabel,
              });
              return (
                <span
                  title={nodeTitle}
                  aria-label={`${botEngineLabel(executionMeta.engineId)}${trimmedModel ? ` ${trimmedModel}` : ""} · ${nodeTitle}`}
                  className="inline-flex max-w-[240px] items-center gap-1 truncate rounded-full border border-border/60 bg-subtle px-2 py-px font-mono text-[10px] text-fg-3"
                >
                  <span className="shrink-0">
                    {botEngineLabel(executionMeta.engineId)}
                  </span>
                  {trimmedModel && (
                    <span className="truncate">· {trimmedModel}</span>
                  )}
                </span>
              );
            })()}
          {message.durationMs != null && message.durationMs > 0 && (
            <span className="text-[11px] tabular-nums text-fg-3">
              {(message.durationMs / 1000).toFixed(1)}s
            </span>
          )}
        </div>

        {routingNote && (
          <div className="inline-flex items-center gap-1 rounded-control bg-subtle px-2 py-0.5 text-[11px] text-fg-3">
            <span>{routingNote.note}</span>
          </div>
        )}

        {arenaAttachment ? (
          <div className="space-y-2">
            <ArenaCompareCard
              messageId={message.id}
              candidates={arenaAttachment.candidates}
              winnerBotId={arenaAttachment.winnerBotId}
              mountedWorkspaceRoot={mountedWorkspaceRoot}
              onSelectWinner={onSelectArenaWinner}
              onOpenWorkspaceBoard={onOpenWorkspaceBoard}
            />
            {message.status === "error" && (
              <div className="flex items-center justify-between gap-3 rounded-card border border-danger bg-danger-soft px-3 py-2 text-caption text-danger-text">
                <div className="flex items-center gap-2">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span>{message.content}</span>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={sending}
                  onClick={onRetry}
                  className="h-7 shrink-0 gap-1 px-2 text-caption"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>{t("bots.retry")}</span>
                </Button>
              </div>
            )}
          </div>
        ) : inlineTaskCard ? (
          <TaskRunCard
            card={inlineTaskCard}
            onOpenWorkspaceBoard={onOpenWorkspaceBoard}
            onOpenWorkspaceTerminal={onOpenWorkspaceTerminal}
            onOpenWorker={onOpenWorker}
          />
        ) : inlineTaskResult ? (
          <TaskResultCard
            result={inlineTaskResult}
            onOpenWorkspaceBoard={onOpenWorkspaceBoard}
            onQuoteReply={onQuoteReply}
          />
        ) : inlinePlanGate ? (
          <PlanGateCard gate={inlinePlanGate} />
        ) : message.status === "error" ? (
          <div className="flex items-start justify-between gap-3 rounded-card border border-danger bg-danger-soft p-3 text-caption text-danger-text">
            <div className="flex items-start gap-2">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="whitespace-pre-wrap">{message.content}</span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={sending}
              onClick={onRetry}
              className="h-7 shrink-0 gap-1 px-2 text-caption"
            >
              <RotateCcw className="h-3 w-3" />
              <span>{t("bots.retry")}</span>
            </Button>
          </div>
        ) : (
          <div
            data-message-body
            data-tui-bot-body
            className="phi-glass-card rounded-card px-3.5 py-2.5"
          >
            <BotMarkdown
              content={stripTaskPlanBlock(stripBlueprintBlock(message.content))}
            />
          </div>
        )}

        {inlineTaskPlan &&
          onApplyTaskPlan &&
          (taskPlanStatus ? (
            <div className="flex items-center justify-between gap-2 rounded-control border border-border bg-subtle px-3 py-1.5 text-[11.5px] text-fg-2">
              <span className="truncate">
                {taskPlanStatus === "applied"
                  ? `已启动任务计划：${inlineTaskPlan.title}`
                  : `已收起任务计划：${inlineTaskPlan.title}`}
              </span>
              <button
                type="button"
                onClick={() => onSetTaskPlanStatus?.(null)}
                className="shrink-0 font-medium text-action hover:underline"
              >
                {taskPlanStatus === "applied" ? "展开计划" : "重新展开"}
              </button>
            </div>
          ) : (
            <TaskPlanCard
              key={inlineTaskPlan.id}
              plan={inlineTaskPlan}
              bots={allBots.map((b) => ({ id: b.id, name: b.name }))}
              defaultWorkspaceRoot={mountedWorkspaceRoot}
              defaultThreadId={message.threadId}
              submitting={Boolean(taskPlanSubmitting)}
              onCancel={() => onSetTaskPlanStatus?.("dismissed")}
              onConfirm={onApplyTaskPlan}
            />
          ))}

        {inlineBlueprint &&
          onApplyBlueprint &&
          (blueprintStatus ? (
            <div className="flex items-center justify-between gap-2 rounded-control border border-border bg-subtle px-3 py-1.5 text-[11.5px] text-fg-2">
              <span className="truncate">
                {blueprintStatus === "applied"
                  ? `已组建完成：${inlineBlueprint.summary}`
                  : `已收起建队方案：${inlineBlueprint.summary}`}
              </span>
              <button
                type="button"
                onClick={() => onSetBlueprintStatus?.(null)}
                className="shrink-0 font-medium text-action hover:underline"
              >
                {blueprintStatus === "applied" ? "展开方案" : "重新展开"}
              </button>
            </div>
          ) : (
            <TeamBlueprintCard
              key={inlineBlueprint.id}
              blueprint={inlineBlueprint}
              submitting={Boolean(blueprintSubmitting)}
              onCancel={() => onSetBlueprintStatus?.("dismissed")}
              onConfirm={onApplyBlueprint}
            />
          ))}

        {showActionBar && (
          <div className="flex flex-wrap items-center gap-1 text-[11px] text-fg-3 opacity-55 transition-opacity focus-within:opacity-100 group-hover/msg:opacity-100">
            <button
              type="button"
              onClick={handleCopyMessage}
              className="inline-flex items-center gap-1 rounded-control px-2 py-0.5 transition-colors hover:bg-subtle hover:text-fg-1"
            >
              {copied ? (
                <Check className="h-3 w-3 text-success-text" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              <span>
                {copied ? t("bots.actions.copied") : t("bots.actions.copy")}
              </span>
            </button>

            <button
              type="button"
              onClick={() => onQuoteReply(actionableContent)}
              className="inline-flex items-center gap-1 rounded-control px-2 py-0.5 transition-colors hover:bg-subtle hover:text-fg-1"
            >
              <Quote className="h-3 w-3" />
              <span>{t("bots.actions.quote")}</span>
            </button>

            {onAppendMemory && (
              <button
                type="button"
                onClick={() =>
                  onAppendMemory(actionableContent, actionableBotId)
                }
                className="inline-flex items-center gap-1 rounded-control px-2 py-0.5 transition-colors hover:bg-subtle hover:text-fg-1"
              >
                <BookOpen className="h-3 w-3" />
                <span>记入记忆</span>
              </button>
            )}

            {mountedWorkspaceRoot && (
              <button
                type="button"
                onClick={() =>
                  onPromoteToTask(actionableContent, actionableBotId)
                }
                className="inline-flex items-center gap-1 rounded-control px-2 py-0.5 font-medium text-fg-2 transition-colors hover:bg-subtle hover:text-fg-1"
              >
                <ListPlus className="h-3 w-3 text-action" />
                <span>{t("bots.actions.promoteToTask")}</span>
              </button>
            )}
          </div>
        )}

        {relayAttachment && (
          <div
            className={cn(
              "space-y-2 rounded-control border px-3 py-2 text-caption",
              relayAttachment.awaitingUser
                ? "border-warning bg-warning-soft text-fg-1"
                : "border-border bg-subtle text-fg-2",
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Workflow className="h-3.5 w-3.5 shrink-0 text-fg-2" />
                <span>
                  Hop {relayAttachment.hop}/{relayAttachment.maxHops}
                </span>
                {relayAttachment.toBotId && (
                  <>
                    <ArrowRight className="h-3 w-3 text-fg-3" />
                    <span className="font-medium">
                      @{relayAttachment.toBotId}
                    </span>
                  </>
                )}
                <span className="text-fg-3">· {relayAttachment.note}</span>
              </div>
              {relayAttachment.awaitingUser && (
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={sending}
                    onClick={onDismissRelay}
                    className="h-7 gap-1 px-2 text-caption text-fg-2"
                  >
                    <X className="h-3 w-3" />
                    <span>{t("bots.relay.dismiss")}</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={sending}
                    onClick={() => {
                      const guidance = steerText.trim();
                      setSteerText("");
                      onContinueRelay(guidance || undefined);
                    }}
                    className="h-7 gap-1 px-2.5 text-caption"
                  >
                    <Play className="h-3 w-3" />
                    <span>{t("bots.relay.continue")}</span>
                  </Button>
                </div>
              )}
            </div>

            {relayAttachment.awaitingUser && (
              <Input
                value={steerText}
                disabled={sending}
                placeholder={t("bots.relay.steerPlaceholder")}
                onChange={(e) => setSteerText(e.target.value)}
                className="h-8 text-caption"
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function ArenaCompareCard({
  messageId,
  candidates,
  winnerBotId,
  mountedWorkspaceRoot,
  onSelectWinner,
  onOpenWorkspaceBoard,
}: {
  messageId: string;
  candidates: ArenaCandidateReply[];
  winnerBotId: string | null;
  mountedWorkspaceRoot: string | null;
  onSelectWinner: (messageId: string, winnerBotId: string) => void;
  onOpenWorkspaceBoard?: (workspaceRoot: string) => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="space-y-2.5">
      <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
        {candidates.map((cand) => {
          const isWinner = winnerBotId === cand.botId;
          return (
            <div
              key={cand.botId}
              className={cn(
                "phi-glass-card flex flex-col gap-2 rounded-card p-3 transition-all",
                isWinner && "ring-2 ring-action",
              )}
            >
              <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-2">
                <div className="flex min-w-0 items-center gap-2">
                  <AgentAvatar
                    agentId={cand.botId}
                    avatar={cand.botAvatar}
                    size={28}
                    className="shrink-0 rounded-[24%]"
                  />
                  <div className="min-w-0">
                    <div className="truncate text-caption font-semibold text-fg-1">
                      {cand.botName}
                    </div>
                    <div className="truncate text-[10px] text-fg-3">
                      {cand.model || "default"}
                      {cand.durationMs > 0
                        ? ` · ${(cand.durationMs / 1000).toFixed(1)}s`
                        : ""}
                    </div>
                  </div>
                </div>
                {isWinner ? (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-action-soft px-2 py-0.5 text-[11px] font-medium text-action">
                    <Crown className="h-3 w-3" />
                    <span>{t("bots.arena.adopted")}</span>
                  </span>
                ) : !cand.error ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 shrink-0 px-2 text-[11px]"
                    onClick={() => onSelectWinner(messageId, cand.botId)}
                  >
                    {t("bots.arena.adopt")}
                  </Button>
                ) : null}
              </div>

              {cand.error ? (
                <div className="rounded bg-danger-soft p-2 text-caption text-danger-text">
                  {cand.error}
                </div>
              ) : (
                <div className="max-h-72 overflow-y-auto">
                  <BotMarkdown
                    content={stripBlueprintBlock(cand.content)}
                    className="text-caption"
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>

      {mountedWorkspaceRoot && onOpenWorkspaceBoard && (
        <div className="flex items-center justify-between rounded-control border border-border/70 bg-subtle px-3 py-1.5 text-[11px] text-fg-2">
          <span>{t("bots.arena.worktreeHint")}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-[11px]"
            onClick={() => onOpenWorkspaceBoard(mountedWorkspaceRoot)}
          >
            {t("bots.arena.openWorkspaceBoard")}
          </Button>
        </div>
      )}
    </div>
  );
}
