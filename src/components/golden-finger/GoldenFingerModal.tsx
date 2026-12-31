import { useTranslation } from "react-i18next";
import { taskCreated } from "@/lib/firstDiff";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import {
  Check,
  ChevronRight,
  Copy,
  FolderGit2,
  GitBranch,
  GoldenFinger,
  Loader2,
  MonitorSmartphone,
  RefreshCw,
} from "@/components/icons/phiIconSet";
import { VoiceInputButton } from "@/components/bots/VoiceInputButton";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { X } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { shortMachineName } from "@/hooks/useRemoteNodes";
import {
  botsApi,
  type TaskDecision,
  type TaskDistillBatchItem,
  type TaskDistillDraft,
} from "@/lib/api/bots";
import { githubTrackerApi } from "@/lib/api/githubTracker";
import {
  formatRemotePeerError,
  netApi,
  type RemoteWorkspaceItem,
} from "@/lib/api/net";
import { superAgentApi, type RouterAgent } from "@/lib/api/superAgent";
import {
  taskErrorMessage,
  tasksApi,
  type TaskWorkspace,
} from "@/lib/api/tasks";
import { readClipboardText } from "@/lib/clipboard";
import { reportFrontendError } from "@/lib/frontendLogger";
import {
  buildEnvelopeDistillInput,
  deriveQuickTitle,
  formatFileAnchorLabel,
  GOLDEN_FINGER_EVENT,
  GOLDEN_FINGER_PROMOTED_EVENT,
  type GoldenFingerPromotedDetail,
  sourceKindMeta,
  type GoldenFingerSourceKind,
  type TaskCaptureEnvelope,
} from "@/lib/goldenFinger";
import { isMac } from "@/lib/platform";
import { cn } from "@/lib/utils";

export interface GoldenFingerContextValue {
  openGoldenFinger: (envelope?: Partial<TaskCaptureEnvelope>) => void;
  openFlashCapture: () => void;
}

const GoldenFingerContext = createContext<GoldenFingerContextValue>({
  openGoldenFinger: () => {},
  openFlashCapture: () => {},
});

export function useGoldenFinger(): GoldenFingerContextValue {
  return useContext(GoldenFingerContext);
}

interface WorkspaceOption {
  key: string;
  nodeId: string | null;
  nodeName: string | null;
  root: string;
  label: string;
  autoRegister: boolean;
}

interface BotOption {
  id: string;
  name: string;
  disabled?: boolean;
}

const EMPTY_DRAFT: TaskDistillDraft = {
  title: "",
  goal: "",
  scope: "",
  nonGoals: "",
  acceptance: [],
  openQuestions: [],
  usedLlm: false,
};

function linesToList(raw: string): string[] {
  return raw
    .split("\n")
    .map((line) => line.replace(/^[-*•\d.)、\s]+/, "").trim())
    .filter(Boolean);
}

function baseNameOfPath(rawPath: string): string {
  const clean = rawPath.replace(/[\\/]+$/, "");
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return idx >= 0 ? clean.slice(idx + 1) || clean : clean;
}

function normalizeEntityOriginTag(
  tag: string | null | undefined,
): string | null {
  if (!tag) return null;
  const trimmed = tag.trim();
  return /^(github|linear|jira|sentry):\S+$/.test(trimmed) ? trimmed : null;
}

function formatLinkedStatus(
  raw: string,
  t: import("i18next").TFunction,
): string {
  const lower = raw.trim().toLowerCase();
  if (
    lower.includes("progress") ||
    lower.includes("doing") ||
    lower === "running"
  ) {
    return t("quickTask.running");
  }
  if (lower.includes("review")) return t("quickTask.review");
  if (lower.includes("done") || lower.includes("complete"))
    return t("quickTask.done");
  if (lower.includes("block") || lower.includes("hold"))
    return t("quickTask.waiting");
  return t("quickTask.queued");
}

function pickPreferredBotId(
  preferredId: string | null | undefined,
  bots: ReadonlyArray<BotOption>,
): string {
  if (preferredId) {
    const exact = bots.find((b) => b.id === preferredId);
    if (exact && !exact.disabled) return exact.id;
  }
  const activeLead = bots.find((b) => b.id === "lead" && !b.disabled);
  if (activeLead) return activeLead.id;
  const firstActive = bots.find((b) => !b.disabled);
  if (firstActive) return firstActive.id;
  return preferredId || bots[0]?.id || "lead";
}

/**
 * 嗅探当前界面选中的文本与所在容器携带的 `data-gf-*` 上下文属性。
 */
function inspectDomSelectionCapture(): Partial<TaskCaptureEnvelope> | null {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return null;
  }

  let selectedText = "";
  let contextEl: HTMLElement | null = null;

  const active = document.activeElement;
  if (
    active instanceof HTMLTextAreaElement ||
    (active instanceof HTMLInputElement &&
      active.type !== "password" &&
      active.type !== "hidden")
  ) {
    const start = active.selectionStart ?? 0;
    const end = active.selectionEnd ?? 0;
    if (end > start) {
      selectedText = active.value.slice(start, end).trim();
      contextEl = active;
    }
  }

  if (!selectedText) {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) {
      selectedText = sel.toString().trim();
      const node = sel.anchorNode;
      contextEl =
        node instanceof HTMLElement ? node : (node?.parentElement ?? null);
    }
  }

  if (selectedText.length < 4) return null;

  const gfHost = contextEl?.closest<HTMLElement>("[data-gf-source]") ?? null;
  const rawKind = gfHost?.dataset.gfSource as
    | GoldenFingerSourceKind
    | undefined;
  const sourceKind: GoldenFingerSourceKind = rawKind || "chat";
  const sourceLabel =
    gfHost?.dataset.gfLabel || sourceKindMeta(sourceKind).badge;
  const workspaceRoot = gfHost?.dataset.gfRoot || undefined;
  const nodeId = gfHost?.dataset.gfNodeId || null;
  const filePath = gfHost?.dataset.gfFilePath;
  const parsedStart = Number.parseInt(gfHost?.dataset.gfStartLine ?? "", 10);
  const parsedEnd = Number.parseInt(gfHost?.dataset.gfEndLine ?? "", 10);
  const startLine =
    Number.isFinite(parsedStart) && parsedStart > 0 ? parsedStart : undefined;
  const endLine =
    Number.isFinite(parsedEnd) && parsedEnd > 0 ? parsedEnd : undefined;
  const baseBranch = gfHost?.dataset.gfBaseBranch || null;
  const baseRemote = gfHost?.dataset.gfBaseRemote || null;
  const sourceUrl = gfHost?.dataset.gfSourceUrl || null;
  const originTag = gfHost?.dataset.gfOriginTag || null;
  const trusted = gfHost?.dataset.gfTrusted !== "false";

  return {
    sourceKind,
    sourceLabel,
    rawContent: selectedText,
    trusted,
    workspaceRoot,
    nodeId,
    fileAnchor: filePath ? { path: filePath, startLine, endLine } : null,
    gitOrigin: baseBranch || baseRemote ? { baseBranch, baseRemote } : null,
    sourceUrl,
    originTag,
  };
}

export type GoldenFingerLocalWorkspace = Pick<TaskWorkspace, "root" | "name">;
export type GoldenFingerRemoteWorkspace = Pick<
  RemoteWorkspaceItem,
  "nodeId" | "nodeName" | "root" | "name"
>;
export type GoldenFingerLocalBot = Pick<RouterAgent, "id" | "name">;

export interface GoldenFingerProviderProps {
  children: ReactNode;
  localWorkspaces: ReadonlyArray<GoldenFingerLocalWorkspace>;
  remoteWorkspaces?: ReadonlyArray<GoldenFingerRemoteWorkspace>;
  localBots: ReadonlyArray<GoldenFingerLocalBot>;
  activeWorkspaceRoot?: string | null;
  activeRemoteWorkspace?: {
    nodeId: string;
    nodeName?: string;
    root: string;
  } | null;
  onOpenWorkspaceBoard?: (root: string, nodeId?: string | null) => void;
  onWorkspacesChanged?: () => void;
}

export function GoldenFingerProvider({
  children,
  localWorkspaces,
  remoteWorkspaces = [],
  localBots,
  activeWorkspaceRoot = null,
  activeRemoteWorkspace = null,
  onOpenWorkspaceBoard,
  onWorkspacesChanged,
}: GoldenFingerProviderProps) {
  const [open, setOpen] = useState(false);
  const [envelope, setEnvelope] = useState<TaskCaptureEnvelope | null>(null);
  const openRef = useRef(false);
  openRef.current = open;

  const resolveDefaultTarget = useCallback(
    (
      partial?: Partial<TaskCaptureEnvelope>,
    ): { workspaceRoot: string | null; nodeId: string | null } => {
      if (partial?.workspaceRoot) {
        return {
          workspaceRoot: partial.workspaceRoot,
          nodeId: partial.nodeId ?? null,
        };
      }
      if (activeRemoteWorkspace?.root) {
        return {
          workspaceRoot: activeRemoteWorkspace.root,
          nodeId: activeRemoteWorkspace.nodeId,
        };
      }
      if (activeWorkspaceRoot) {
        return { workspaceRoot: activeWorkspaceRoot, nodeId: null };
      }
      if (localWorkspaces.length > 0) {
        return { workspaceRoot: localWorkspaces[0].root, nodeId: null };
      }
      if (remoteWorkspaces.length > 0) {
        return {
          workspaceRoot: remoteWorkspaces[0].root,
          nodeId: remoteWorkspaces[0].nodeId,
        };
      }
      return { workspaceRoot: null, nodeId: null };
    },
    [
      activeRemoteWorkspace,
      activeWorkspaceRoot,
      localWorkspaces,
      remoteWorkspaces,
    ],
  );

  const openGoldenFinger = useCallback(
    (partial?: Partial<TaskCaptureEnvelope>) => {
      const snapped = partial ?? inspectDomSelectionCapture() ?? undefined;
      const target = resolveDefaultTarget(snapped);
      const rawContent = snapped?.rawContent ?? "";
      const hasCapturedContent = rawContent.trim().length > 0;
      const sourceKind: GoldenFingerSourceKind =
        snapped?.sourceKind ?? (hasCapturedContent ? "chat" : "flash");
      const anchorLabel = formatFileAnchorLabel(snapped?.fileAnchor);
      const sourceLabel =
        snapped?.sourceLabel?.trim() ||
        anchorLabel ||
        sourceKindMeta(sourceKind).badge;

      setEnvelope({
        sourceKind,
        sourceLabel,
        rawContent,
        trusted: snapped?.trusted ?? true,
        workspaceRoot: target.workspaceRoot,
        nodeId: target.nodeId,
        fileAnchor: snapped?.fileAnchor ?? null,
        gitOrigin: snapped?.gitOrigin ?? null,
        sourceUrl: snapped?.sourceUrl ?? null,
        originTag: snapped?.originTag ?? null,
        preferredBotId: snapped?.preferredBotId ?? null,
      });
      setOpen(true);
    },
    [resolveDefaultTarget],
  );

  const openFlashCapture = useCallback(() => {
    openGoldenFinger({
      sourceKind: "flash",
      sourceLabel: "闪念成卡",
      rawContent: "",
      trusted: true,
    });
  }, [openGoldenFinger]);

  // 全局 ⌘⇧T / Ctrl+Shift+T 与 GOLDEN_FINGER_EVENT 监听
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.isComposing || e.altKey) return;
      if (
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        e.key.toLowerCase() === "t"
      ) {
        if (openRef.current) return;
        if (document.querySelector('[role="dialog"], [role="alertdialog"]')) {
          return;
        }
        e.preventDefault();
        openGoldenFinger();
      }
    };

    const onCustomEvent = (ev: Event) => {
      const detail = (
        ev as CustomEvent<Partial<TaskCaptureEnvelope> | undefined>
      ).detail;
      openGoldenFinger(detail);
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener(GOLDEN_FINGER_EVENT, onCustomEvent);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener(GOLDEN_FINGER_EVENT, onCustomEvent);
    };
  }, [openGoldenFinger]);

  const ctxValue = useMemo<GoldenFingerContextValue>(
    () => ({
      openGoldenFinger,
      openFlashCapture,
    }),
    [openFlashCapture, openGoldenFinger],
  );

  return (
    <GoldenFingerContext.Provider value={ctxValue}>
      {children}
      <GoldenFingerModal
        open={open}
        envelope={envelope}
        onOpenChange={setOpen}
        localWorkspaces={localWorkspaces}
        remoteWorkspaces={remoteWorkspaces}
        localBots={localBots}
        onOpenWorkspaceBoard={onOpenWorkspaceBoard}
        onWorkspacesChanged={onWorkspacesChanged}
      />
    </GoldenFingerContext.Provider>
  );
}

export function GoldenFingerModal({
  open,
  envelope,
  onOpenChange,
  localWorkspaces,
  remoteWorkspaces,
  localBots,
  onOpenWorkspaceBoard,
  onWorkspacesChanged,
}: {
  open: boolean;
  envelope: TaskCaptureEnvelope | null;
  onOpenChange: (open: boolean) => void;
  localWorkspaces: ReadonlyArray<GoldenFingerLocalWorkspace>;
  remoteWorkspaces: ReadonlyArray<GoldenFingerRemoteWorkspace>;
  localBots: ReadonlyArray<GoldenFingerLocalBot>;
  onOpenWorkspaceBoard?: (root: string, nodeId?: string | null) => void;
  onWorkspacesChanged?: () => void;
}) {
  const { t } = useTranslation();
  const isFlashMode = !envelope || !envelope.rawContent.trim();

  const workspaceOptions = useMemo<WorkspaceOption[]>(() => {
    const list: WorkspaceOption[] = localWorkspaces.map((ws) => ({
      key: `local::${ws.root}`,
      nodeId: null,
      nodeName: null,
      root: ws.root,
      label: `${t("quickTask.local")} · ${ws.name || baseNameOfPath(ws.root)}`,
      autoRegister: false,
    }));
    for (const rws of remoteWorkspaces) {
      const mName = shortMachineName(rws.nodeName || rws.nodeId);
      list.push({
        key: `${rws.nodeId}::${rws.root}`,
        nodeId: rws.nodeId,
        nodeName: mName,
        root: rws.root,
        label: `${mName} · ${rws.name || baseNameOfPath(rws.root)}`,
        autoRegister: false,
      });
    }
    if (envelope?.workspaceRoot && !envelope.nodeId) {
      const exists = list.some(
        (opt) => opt.nodeId === null && opt.root === envelope.workspaceRoot,
      );
      if (!exists) {
        list.unshift({
          key: `local::${envelope.workspaceRoot}`,
          nodeId: null,
          nodeName: null,
          root: envelope.workspaceRoot,
          label: `${t("quickTask.local")} · ${baseNameOfPath(envelope.workspaceRoot)} (${t("quickTask.mount")})`,
          autoRegister: true,
        });
      }
    }
    return list;
  }, [
    envelope?.nodeId,
    envelope?.workspaceRoot,
    localWorkspaces,
    remoteWorkspaces,
    t,
  ]);

  const [selectedWsKey, setSelectedWsKey] = useState<string>("");
  const selectedWs = useMemo(
    () =>
      workspaceOptions.find((w) => w.key === selectedWsKey) ??
      workspaceOptions[0] ??
      null,
    [selectedWsKey, workspaceOptions],
  );

  const [flashInput, setFlashInput] = useState("");
  const [userNote, setUserNote] = useState("");
  const [showRawPreview, setShowRawPreview] = useState(false);

  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [scope, setScope] = useState("");
  const [nonGoals, setNonGoals] = useState("");
  const [acceptanceText, setAcceptanceText] = useState("");
  const [questions, setQuestions] = useState<string[]>([]);
  const [answers, setAnswers] = useState<string[]>([]);
  const [autoStartPref, setAutoStartPref] = useState(true);
  const [editingDetails, setEditingDetails] = useState(false);

  const [availableBots, setAvailableBots] = useState<BotOption[]>(() =>
    localBots.length > 0
      ? localBots.map((b) => ({ id: b.id, name: b.name }))
      : [{ id: "lead", name: "Lead" }],
  );
  const [assigneeBotId, setAssigneeBotId] = useState<string>("lead");
  const [linkedTask, setLinkedTask] = useState<{
    id: string;
    status: string;
  } | null>(null);

  const [distilling, setDistilling] = useState(false);
  const [hasStructuredDraft, setHasStructuredDraft] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // 1 → N 批量拆卡模式状态
  const [batchMode, setBatchMode] = useState(false);
  const [batchLoading, setBatchLoading] = useState(false);
  const [batchDepMode, setBatchDepMode] = useState<"serial" | "parallel">(
    "serial",
  );
  const [batchItems, setBatchItems] = useState<
    Array<TaskDistillBatchItem & { enabled: boolean }>
  >([]);

  const distillSeqRef = useRef(0);
  const batchSeqRef = useRef(0);
  const botsSeqRef = useRef(0);
  const dirtyFieldsRef = useRef<
    Set<"title" | "goal" | "scope" | "nonGoals" | "acceptance">
  >(new Set());
  const flashTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);

  const runDistill = useCallback(
    async (
      targetEnvelope: TaskCaptureEnvelope,
      targetNodeId: string | null,
      targetBotId: string,
      extraNote?: string,
    ) => {
      const seq = ++distillSeqRef.current;
      const sourceText = buildEnvelopeDistillInput(targetEnvelope, extraNote);
      if (sourceText.trim().length < 24) {
        const quick = deriveQuickTitle(
          extraNote || targetEnvelope.rawContent,
          targetEnvelope.sourceLabel,
        );
        if (!dirtyFieldsRef.current.has("title")) {
          setTitle((prev) => prev || quick);
        }
        if (!dirtyFieldsRef.current.has("goal")) {
          setGoal(
            (prev) => prev || (extraNote || targetEnvelope.rawContent).trim(),
          );
        }
        setHasStructuredDraft(true);
        setDistilling(false);
        return;
      }

      setDistilling(true);
      setSubmitError(null);
      try {
        const draft = await githubTrackerApi.distill({
          content: sourceText,
          botId: targetBotId || "lead",
          nodeId: targetNodeId,
        });
        if (seq !== distillSeqRef.current) return;
        const anchorScope = formatFileAnchorLabel(targetEnvelope.fileAnchor);
        const dirty = dirtyFieldsRef.current;
        if (!dirty.has("title")) {
          setTitle(draft.title.slice(0, 100));
        }
        if (!dirty.has("goal")) {
          setGoal(draft.goal);
        }
        if (!dirty.has("scope")) {
          setScope(draft.scope || anchorScope);
        }
        if (!dirty.has("nonGoals")) {
          setNonGoals(draft.nonGoals);
        }
        if (!dirty.has("acceptance")) {
          setAcceptanceText(draft.acceptance.join("\n"));
        }
        setQuestions(draft.openQuestions);
        setAnswers(draft.openQuestions.map(() => ""));
        setHasStructuredDraft(true);
      } catch (err) {
        if (seq !== distillSeqRef.current) return;
        reportFrontendError("GoldenFingerModal.runDistill", err);
        toast.info(t("quickTask.timeout"));
      } finally {
        if (seq === distillSeqRef.current) {
          setDistilling(false);
        }
      }
    },
    [availableBots],
  );

  // 打开面板时初始化工作区、字段预填并（在有现场内容时）自动启动提炼
  useEffect(() => {
    if (!open || !envelope) {
      distillSeqRef.current++;
      batchSeqRef.current++;
      botsSeqRef.current++;
      return;
    }
    distillSeqRef.current++;
    batchSeqRef.current++;
    dirtyFieldsRef.current.clear();
    setSubmitError(null);
    setSubmitting(false);
    setShowRawPreview(false);
    setLinkedTask(null);
    setUserNote("");
    setBatchMode(false);
    setBatchLoading(false);
    setBatchDepMode("serial");
    setBatchItems([]);
    setHasStructuredDraft(false);

    const desiredKey = envelope.workspaceRoot
      ? `${envelope.nodeId ?? "local"}::${envelope.workspaceRoot}`
      : (workspaceOptions[0]?.key ?? "");
    setSelectedWsKey(desiredKey);

    const anchorScope = formatFileAnchorLabel(envelope.fileAnchor);
    const hasCaptured = envelope.rawContent.trim().length > 0;
    setFlashInput("");
    setAutoStartPref(true);
    setEditingDetails(false);
    setQuestions([]);
    setAnswers([]);
    setAcceptanceText("");
    setNonGoals("");
    setScope(anchorScope);

    if (hasCaptured) {
      const quickTitle = deriveQuickTitle(
        envelope.rawContent,
        envelope.sourceLabel,
      );
      setTitle(quickTitle);
      setGoal(envelope.rawContent.trim().slice(0, 320));
      void runDistill(
        envelope,
        envelope.nodeId ?? null,
        envelope.preferredBotId || "lead",
      );
      requestAnimationFrame(() => titleInputRef.current?.focus());
    } else {
      setTitle(EMPTY_DRAFT.title);
      setGoal(EMPTY_DRAFT.goal);
      setDistilling(false);
      requestAnimationFrame(() => flashTextareaRef.current?.focus());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, envelope]);

  // 随所选工作区（本机 / 远端）同步可用 Bots、派发白名单与重复卡标记
  useEffect(() => {
    if (!open) return;
    const seq = ++botsSeqRef.current;
    const targetNodeId = selectedWs?.nodeId ?? null;
    const targetRoot = selectedWs?.root ?? null;
    const originTag = normalizeEntityOriginTag(envelope?.originTag);
    setLinkedTask(null);

    const syncNodeContext = async () => {
      try {
        if (targetNodeId) {
          const [botsRes, routerRes, tasksRes] = await Promise.all([
            netApi.peerCall<{ bots?: Array<{ id: string; name: string }> }>(
              targetNodeId,
              "bot.list",
              {},
            ),
            netApi
              .peerCall<{
                workerApps?: string[];
              }>(targetNodeId, "router.status", {})
              .catch(() => null),
            originTag && targetRoot
              ? netApi
                  .peerCall<{
                    tasks?: Array<{
                      id: string;
                      status: string;
                      labels?: string[];
                    }>;
                  }>(targetNodeId, "task.list", { root: targetRoot })
                  .catch(() => null)
              : Promise.resolve(null),
          ]);
          if (seq !== botsSeqRef.current) return;
          const rawBots =
            Array.isArray(botsRes.bots) && botsRes.bots.length > 0
              ? botsRes.bots
              : [{ id: "lead", name: "Lead" }];
          const hasAllowlist = Array.isArray(routerRes?.workerApps);
          const allowed = hasAllowlist ? (routerRes?.workerApps ?? []) : [];
          const nextBots: BotOption[] = rawBots.map((b) => ({
            id: b.id,
            name: b.name || b.id,
            disabled: hasAllowlist && !allowed.includes(b.id),
          }));
          setAvailableBots(nextBots);
          setAssigneeBotId((prev) =>
            pickPreferredBotId(envelope?.preferredBotId ?? prev, nextBots),
          );
          setBatchItems((prev) =>
            prev.length === 0
              ? prev
              : prev.map((row) => ({
                  ...row,
                  assigneeBotId: pickPreferredBotId(
                    row.assigneeBotId,
                    nextBots,
                  ),
                })),
          );

          if (originTag && tasksRes?.tasks) {
            const hit = tasksRes.tasks.find((t) =>
              (t.labels ?? []).includes(originTag),
            );
            setLinkedTask(hit ? { id: hit.id, status: hit.status } : null);
          } else {
            setLinkedTask(null);
          }
        } else {
          const [list, routerSettings, board] = await Promise.all([
            localBots.length > 0
              ? Promise.resolve(localBots)
              : botsApi.listBots(),
            superAgentApi.settings().catch(() => null),
            originTag && targetRoot && !selectedWs?.autoRegister
              ? tasksApi.board(targetRoot).catch(() => null)
              : Promise.resolve(null),
          ]);
          if (seq !== botsSeqRef.current) return;
          const rawBots =
            list.length > 0 ? list : [{ id: "lead", name: "Lead" }];
          const hasAllowlist = Array.isArray(routerSettings?.workerApps);
          const allowed = hasAllowlist
            ? (routerSettings?.workerApps ?? [])
            : [];
          const nextBots: BotOption[] = rawBots.map((b) => ({
            id: b.id,
            name: b.name || b.id,
            disabled: hasAllowlist && !allowed.includes(b.id),
          }));
          setAvailableBots(nextBots);
          setAssigneeBotId((prev) =>
            pickPreferredBotId(envelope?.preferredBotId ?? prev, nextBots),
          );
          setBatchItems((prev) =>
            prev.length === 0
              ? prev
              : prev.map((row) => ({
                  ...row,
                  assigneeBotId: pickPreferredBotId(
                    row.assigneeBotId,
                    nextBots,
                  ),
                })),
          );

          if (originTag && board?.columns) {
            let found: { id: string; status: string } | null = null;
            for (const col of board.columns) {
              for (const t of col.tasks ?? []) {
                if ((t.labels ?? []).includes(originTag)) {
                  found = { id: t.id, status: t.status || col.status };
                  break;
                }
              }
              if (found) break;
            }
            setLinkedTask(found);
          } else {
            setLinkedTask(null);
          }
        }
      } catch (err) {
        if (seq !== botsSeqRef.current) return;
        setLinkedTask(null);
        reportFrontendError("GoldenFingerModal.syncNodeContext", err);
      }
    };

    void syncNodeContext();
  }, [
    envelope?.originTag,
    envelope?.preferredBotId,
    localBots,
    open,
    selectedWs?.autoRegister,
    selectedWs?.nodeId,
    selectedWs?.root,
  ]);

  const handlePasteClipboard = async () => {
    try {
      const clip = (await readClipboardText()).trim();
      if (!clip) {
        toast.info(t("quickTask.emptyClip"));
        return;
      }
      setFlashInput(clip);
      // 闪念极简态下不提前写入隐藏的 title，防止用户清空/改写输入后仍提交旧剪贴板标题
      if (hasStructuredDraft && !title.trim()) {
        setTitle(deriveQuickTitle(clip, t("quickTask.clipboardTitle")));
      }
      // 闪念粘贴文本可能来自外部不可信源，不预填进裸 goal，确保提交时走 <untrusted_external> 完整落盘
    } catch (err) {
      reportFrontendError("GoldenFingerModal.pasteClipboard", err);
      toast.error(t("quickTask.pasteError"));
    }
  };

  const handleFlashDistill = () => {
    const raw = flashInput.trim();
    if (!raw) {
      toast.info(t("quickTask.needIdea"));
      return;
    }
    dirtyFieldsRef.current.clear();
    const flashEnv: TaskCaptureEnvelope = {
      ...(envelope ?? {
        sourceKind: "flash",
        sourceLabel: "闪念成卡",
        trusted: false,
      }),
      rawContent: raw,
      trusted: false,
      workspaceRoot: selectedWs?.root ?? null,
      nodeId: selectedWs?.nodeId ?? null,
    };
    setTitle(
      (prev) => prev.trim() || deriveQuickTitle(raw, t("quickTask.quickTitle")),
    );
    void runDistill(
      flashEnv,
      selectedWs?.nodeId ?? null,
      assigneeBotId,
      undefined,
    );
  };

  const acceptance = useMemo(
    () => linesToList(acceptanceText),
    [acceptanceText],
  );

  const { answeredDecisions, unansweredQuestions } = useMemo(() => {
    const decisions: TaskDecision[] = [];
    const unanswered: string[] = [];
    questions.forEach((q, idx) => {
      const cleanQ = q.trim();
      if (!cleanQ) return;
      const ans = (answers[idx] ?? "").trim();
      if (ans) decisions.push({ question: cleanQ, answer: ans });
      else unanswered.push(cleanQ);
    });
    return { answeredDecisions: decisions, unansweredQuestions: unanswered };
  }, [answers, questions]);

  const runBatchDistill = useCallback(
    async (
      targetEnvelope: TaskCaptureEnvelope,
      targetNodeId: string | null,
      targetBotId: string,
      extraNote?: string,
    ) => {
      const seq = ++batchSeqRef.current;
      const sourceText = buildEnvelopeDistillInput(targetEnvelope, extraNote);
      if (!sourceText.trim()) {
        toast.info(t("quickTask.needPlan"));
        return;
      }
      setBatchLoading(true);
      setSubmitError(null);
      try {
        const draft = await githubTrackerApi.distillBatch({
          content: sourceText,
          botId: targetBotId || "lead",
          nodeId: targetNodeId,
        });
        if (seq !== batchSeqRef.current) return;
        const rows = (draft.items ?? []).map((it) => ({
          ...it,
          assigneeBotId: pickPreferredBotId(
            it.assigneeBotId || targetBotId || "lead",
            availableBots,
          ),
          enabled: true,
        }));
        setBatchItems(rows);
        const hasAnyDeps = rows.some((r) => r.dependsOnKeys.length > 0);
        setBatchDepMode(hasAnyDeps ? "serial" : "parallel");
      } catch (err) {
        if (seq !== batchSeqRef.current) return;
        reportFrontendError("GoldenFingerModal.runBatchDistill", err);
        toast.error(t("quickTask.splitError"));
      } finally {
        if (seq === batchSeqRef.current) {
          setBatchLoading(false);
        }
      }
    },
    [availableBots],
  );

  const flashBatchSourceRef = useRef<string>("");

  const toggleBatchMode = (nextBatch: boolean) => {
    setBatchMode(nextBatch);
    if (!nextBatch || !envelope) return;
    const trimmedFlash = flashInput.trim();
    const staleFlash =
      isFlashMode && flashBatchSourceRef.current !== trimmedFlash;
    if (batchItems.length > 0 && !staleFlash) return;
    if (staleFlash) {
      setBatchItems([]);
    }
    const activeEnv: TaskCaptureEnvelope = isFlashMode
      ? {
          ...envelope,
          rawContent: trimmedFlash,
          trusted: false,
        }
      : envelope;
    if (!activeEnv.rawContent.trim()) {
      toast.info(t("quickTask.pastePlan"));
      setBatchMode(false);
      return;
    }
    if (isFlashMode) {
      flashBatchSourceRef.current = trimmedFlash;
    }
    void runBatchDistill(
      activeEnv,
      selectedWs?.nodeId ?? null,
      assigneeBotId,
      isFlashMode ? undefined : userNote,
    );
  };

  const enabledBatchItems = useMemo(
    () => batchItems.filter((it) => it.enabled && it.title.trim().length > 0),
    [batchItems],
  );

  const showDraftCard =
    !isFlashMode ||
    batchMode ||
    distilling ||
    hasStructuredDraft ||
    questions.length > 0;

  const hasUnanswered = unansweredQuestions.length > 0;
  const effectiveTitle = showDraftCard
    ? title.trim() || (isFlashMode ? deriveQuickTitle(flashInput, "") : "")
    : deriveQuickTitle(flashInput, "");
  const canSubmit = batchMode
    ? !submitting &&
      !batchLoading &&
      Boolean(selectedWs?.root) &&
      enabledBatchItems.length > 0
    : !submitting &&
      Boolean(selectedWs?.root) &&
      effectiveTitle.length > 0 &&
      (showDraftCard || flashInput.trim().length > 0);

  const selectedBot = availableBots.find((b) => b.id === assigneeBotId) ?? null;

  const handleSubmitBatch = async () => {
    if (!selectedWs || !envelope || enabledBatchItems.length === 0) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      let targetWorkspaceRoot = selectedWs.root;
      if (!selectedWs.nodeId && selectedWs.autoRegister) {
        const registered = await tasksApi.registerWorkspace(selectedWs.root);
        if (registered?.root) {
          targetWorkspaceRoot = registered.root;
        }
        onWorkspacesChanged?.();
      }
      const activeEnvelope: TaskCaptureEnvelope = isFlashMode
        ? { ...envelope, rawContent: flashInput.trim(), trusted: false }
        : envelope;
      const fullContent = buildEnvelopeDistillInput(
        activeEnvelope,
        isFlashMode ? undefined : userNote,
      );
      const extraLabels: string[] = [`gf:${activeEnvelope.sourceKind}`];
      if (activeEnvelope.originTag) extraLabels.push(activeEnvelope.originTag);

      const enabledKeySet = new Set(enabledBatchItems.map((row) => row.key));
      const payloadItems = enabledBatchItems.map((it) => {
        const preservedDeps = (it.dependsOnKeys ?? []).filter(
          (k) => k !== it.key && enabledKeySet.has(k),
        );
        return {
          key: it.key,
          title: it.title.trim(),
          goal: it.goal.trim() || null,
          scope: it.scope.trim() || null,
          acceptance: it.acceptance,
          dependsOnKeys:
            batchDepMode === "parallel"
              ? []
              : Array.from(new Set(preservedDeps)),
          assigneeBotId: it.assigneeBotId || assigneeBotId || null,
        };
      });

      const res = await githubTrackerApi.promoteBatch({
        nodeId: selectedWs.nodeId,
        input: {
          workspaceRoot: targetWorkspaceRoot,
          content: fullContent,
          items: payloadItems,
          autoStart: autoStartPref,
          extraLabels,
          baseBranch: activeEnvelope.gitOrigin?.baseBranch ?? null,
          baseRemote: activeEnvelope.gitOrigin?.baseRemote ?? null,
          sourceUrl: activeEnvelope.sourceUrl ?? null,
        },
      });

      const startedCount = res.items.filter((r) => r.autoStarted).length;
      if (!selectedWs.nodeId)
        for (const row of res.items)
          taskCreated(targetWorkspaceRoot, row.detail.task.id);
      const startFailures = res.items.filter((r) => r.startError);
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent<GoldenFingerPromotedDetail>(
            GOLDEN_FINGER_PROMOTED_EVENT,
            {
              detail: {
                workspaceRoot: targetWorkspaceRoot,
                nodeId: selectedWs.nodeId,
                taskId: res.items[0]?.detail.task.id ?? "",
              },
            },
          ),
        );
      }
      onWorkspacesChanged?.();
      onOpenChange(false);

      const actionOpt = onOpenWorkspaceBoard
        ? {
            label: t("quickTask.board"),
            onClick: () =>
              onOpenWorkspaceBoard(targetWorkspaceRoot, selectedWs.nodeId),
          }
        : undefined;
      if (startFailures.length > 0) {
        toast.warning(
          t("quickTask.batchFailed", {
            n: res.items.length,
            failed: startFailures.length,
            error: taskErrorMessage(startFailures[0].startError || "", t),
          }),
          { action: actionOpt },
        );
      } else {
        toast.success(
          startedCount > 0
            ? t("quickTask.batchStarted", {
                n: res.items.length,
                started: startedCount,
              })
            : t(
                batchDepMode === "serial"
                  ? "quickTask.batchSerial"
                  : "quickTask.batchParallel",
                { n: res.items.length },
              ),
          { action: actionOpt },
        );
      }
    } catch (err) {
      reportFrontendError("GoldenFingerModal.submitBatch", err);
      const msg = selectedWs.nodeId
        ? formatRemotePeerError(err, t("quickTask.remoteBatchError"))
        : taskErrorMessage(
            (err instanceof Error ? err.message : String(err)).replace(
              /^(无效输入|配置错误):\s*/,
              "",
            ),
            t,
          );
      setSubmitError(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async (forceSkipQuestions = false) => {
    if (batchMode) {
      await handleSubmitBatch();
      return;
    }
    if (!canSubmit || !selectedWs || !envelope) return;
    setSubmitting(true);
    setSubmitError(null);

    try {
      // 若外部历史会话目录尚未登记为本机工作区，先调用 registerWorkspace 自动挂载并拿到规范化路径
      let targetWorkspaceRoot = selectedWs.root;
      if (!selectedWs.nodeId && selectedWs.autoRegister) {
        const registered = await tasksApi.registerWorkspace(selectedWs.root);
        if (registered?.root) {
          targetWorkspaceRoot = registered.root;
        }
        onWorkspacesChanged?.();
      }

      const activeEnvelope: TaskCaptureEnvelope = isFlashMode
        ? {
            ...envelope,
            rawContent: flashInput.trim(),
            trusted: false,
          }
        : envelope;

      const fullContent = buildEnvelopeDistillInput(
        activeEnvelope,
        isFlashMode ? undefined : userNote,
      );
      const effectiveGoal = (() => {
        // 闪念模式未经过 AI 提炼且未手改目标时，不把裸文本填进 goal，确保完整走 <untrusted_external> 落盘
        const baseGoal = goal.trim();
        const extra = !isFlashMode ? userNote.trim() : "";
        if (baseGoal && extra && !baseGoal.includes(extra)) {
          return `${baseGoal}\n补充要求：${extra}`;
        }
        return baseGoal || extra;
      })();

      const extraLabels: string[] = [`gf:${activeEnvelope.sourceKind}`];
      if (activeEnvelope.originTag) {
        extraLabels.push(activeEnvelope.originTag);
      }

      const shouldAutoStart =
        autoStartPref && (forceSkipQuestions || !hasUnanswered);

      const result = await githubTrackerApi.promote({
        nodeId: selectedWs.nodeId,
        input: {
          workspaceRoot: targetWorkspaceRoot,
          title: effectiveTitle,
          content: fullContent || effectiveTitle,
          goal: effectiveGoal || null,
          scope:
            scope.trim() ||
            formatFileAnchorLabel(activeEnvelope.fileAnchor) ||
            null,
          nonGoals: nonGoals.trim() || null,
          acceptance,
          openQuestions: forceSkipQuestions ? [] : unansweredQuestions,
          decisions: answeredDecisions,
          assigneeBotId: assigneeBotId.trim() || null,
          autoStart: shouldAutoStart,
          extraLabels,
          baseBranch: activeEnvelope.gitOrigin?.baseBranch ?? null,
          baseRemote: activeEnvelope.gitOrigin?.baseRemote ?? null,
          sourceUrl: activeEnvelope.sourceUrl ?? null,
        },
      });

      const taskId = result.detail.task.id;
      const wsRoot = targetWorkspaceRoot;
      const wsNodeId = selectedWs.nodeId;
      if (!wsNodeId) taskCreated(wsRoot, taskId);
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent<GoldenFingerPromotedDetail>(
            GOLDEN_FINGER_PROMOTED_EVENT,
            {
              detail: {
                workspaceRoot: wsRoot,
                nodeId: wsNodeId,
                taskId,
              },
            },
          ),
        );
      }
      onWorkspacesChanged?.();
      onOpenChange(false);
      const actionOpt = onOpenWorkspaceBoard
        ? {
            label: t("quickTask.board"),
            onClick: () => onOpenWorkspaceBoard(wsRoot, wsNodeId),
          }
        : undefined;

      if (result.heldForQuestions) {
        toast.success(t("quickTask.held", { value: taskId }), {
          action: actionOpt,
        });
      } else if (result.autoStarted) {
        toast.success(
          activeEnvelope.gitOrigin?.baseBranch
            ? t("quickTask.branchStarted", {
                id: taskId,
                branch: activeEnvelope.gitOrigin.baseBranch,
              })
            : t("quickTask.started", { value: taskId }),
          { action: actionOpt },
        );
      } else if (result.startError) {
        toast.warning(
          t("quickTask.startFailed", {
            id: taskId,
            error: taskErrorMessage(result.startError, t),
          }),
          { action: actionOpt },
        );
      } else {
        toast.success(t("quickTask.created", { value: taskId }), {
          action: actionOpt,
        });
      }
    } catch (err) {
      reportFrontendError("GoldenFingerModal.submit", err);
      const msg = selectedWs.nodeId
        ? formatRemotePeerError(err, t("quickTask.remoteError"))
        : taskErrorMessage(
            (err instanceof Error ? err.message : String(err)).replace(
              /^(无效输入|配置错误):\s*/,
              "",
            ),
            t,
          );
      setSubmitError(msg);
    } finally {
      setSubmitting(false);
    }
  };

  if (!envelope) return null;
  const meta = sourceKindMeta(envelope.sourceKind);
  const shortcutLabel = isMac() ? "⌘⇧T" : "Ctrl+Shift+T";
  const submitShortcut = isMac() ? "⌘↵" : "Ctrl+Enter";

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && submitting) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        className="max-w-[580px] overflow-hidden p-0"
        onInteractOutside={(e) => {
          if (submitting) e.preventDefault();
        }}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          if (isFlashMode) {
            flashTextareaRef.current?.focus();
          } else {
            titleInputRef.current?.focus();
          }
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            if (canSubmit && !distilling) {
              void handleSubmit(false);
            }
          }
        }}
      >
        <DialogHeader className="border-b border-border bg-subtle px-4 py-3">
          <div className="flex items-center justify-between gap-2 pe-6">
            <div className="flex min-w-0 items-center gap-2">
              <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-control border border-action bg-action-soft text-action">
                <GoldenFinger className="h-3.5 w-3.5" />
              </span>
              <DialogTitle className="truncate text-[14px] font-semibold text-fg-1">
                {t("quickTask.name")}
              </DialogTitle>
              <span className="rounded border border-action bg-action-soft px-1.5 py-0.5 text-[10.5px] font-medium text-action">
                {t(`quickTask.origin.${envelope.sourceKind}.badge`, {
                  defaultValue: meta.badge,
                })}
              </span>
              {linkedTask && (
                <span className="inline-flex items-center gap-0.5 rounded border border-border bg-surface px-1.5 py-0.5 text-[10.5px] text-fg-2">
                  <Check className="h-2.5 w-2.5 text-action" />
                  {t("quickTask.linked")} {linkedTask.id} ·{" "}
                  {formatLinkedStatus(linkedTask.status, t)}
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <kbd className="shrink-0 rounded border border-border bg-surface px-1.5 py-0.5 font-mono text-[10px] text-fg-3">
                {shortcutLabel}
              </kbd>
              <DialogClose
                aria-label={t("quickTask.close")}
                disabled={submitting}
                className="inline-flex h-6 w-6 items-center justify-center rounded-control text-fg-3 transition-colors hover:bg-surface hover:text-fg-1 disabled:opacity-50"
              >
                <X className="h-3.5 w-3.5" />
              </DialogClose>
            </div>
          </div>
          <DialogDescription className="mt-1 text-[11.5px] text-fg-3">
            {t(`quickTask.origin.${envelope.sourceKind}.hint`, {
              defaultValue: meta.hint,
            })}
          </DialogDescription>

          {/* 现场吸附条：来源锚点 + 分支检出提示 + 目标工作区切换 */}
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-control border border-border bg-surface px-2.5 py-1.5 text-[11.5px]">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <span
                className="truncate font-mono text-[11px] text-fg-2"
                title={
                  envelope.sourceLabel === meta.badge
                    ? t("quickTask.source")
                    : envelope.sourceLabel
                }
              >
                {envelope.sourceLabel === meta.badge
                  ? t("quickTask.source")
                  : envelope.sourceLabel}
              </span>
              {envelope.gitOrigin?.baseBranch && (
                <span
                  className="inline-flex shrink-0 items-center gap-1 rounded border border-border bg-subtle px-1.5 py-0 text-[10.5px] font-mono text-fg-2"
                  title={t("quickTask.branch", {
                    value: envelope.gitOrigin.baseBranch,
                  })}
                >
                  <GitBranch className="h-2.5 w-2.5 text-action" />
                  {envelope.gitOrigin.baseBranch}
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {selectedWs?.nodeId ? (
                <MonitorSmartphone className="h-3.5 w-3.5 text-action" />
              ) : (
                <FolderGit2 className="h-3.5 w-3.5 text-fg-3" />
              )}
              {workspaceOptions.length > 0 ? (
                <select
                  aria-label={t("quickTask.workspace")}
                  value={selectedWs?.key ?? ""}
                  disabled={submitting}
                  onChange={(e) => setSelectedWsKey(e.target.value)}
                  className="h-6 max-w-[210px] truncate rounded border border-border bg-subtle px-1.5 text-[11px] text-fg-1 focus:border-border-strong focus:outline-none"
                >
                  {workspaceOptions.map((opt) => (
                    <option key={opt.key} value={opt.key}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="text-[11px] text-danger-text">
                  {t("quickTask.addWorkspace")}
                </span>
              )}
            </div>
          </div>
        </DialogHeader>

        <DialogBody className="max-h-[64vh] space-y-3 overflow-y-auto px-4 py-3.5">
          {/* 闪念模式：剪贴板 / 语音 / 自由输入 */}
          {isFlashMode ? (
            <div className="space-y-1.5">
              <Textarea
                ref={flashTextareaRef}
                aria-label={t("quickTask.input")}
                value={flashInput}
                disabled={submitting}
                onChange={(e) => {
                  const val = e.target.value;
                  setFlashInput(val);
                  if (!title.trim() && val.trim().length <= 72) {
                    // 短输入无需重复填两遍标题，提交时自动推导
                  }
                }}
                rows={3}
                placeholder={t("quickTask.placeholder")}
                className="min-h-[82px] resize-y text-[12.5px] leading-relaxed"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="compact"
                    variant="outline"
                    disabled={submitting}
                    onClick={() => void handlePasteClipboard()}
                  >
                    <Copy className="me-1 h-3 w-3" />
                    {t("quickTask.paste")}
                  </Button>
                  <VoiceInputButton
                    disabled={submitting}
                    onTranscribed={(spoken) => {
                      const clean = spoken.trim();
                      if (!clean) return;
                      setFlashInput((prev) =>
                        prev.trim() ? `${prev.trim()}\n${clean}` : clean,
                      );
                    }}
                  />
                </div>
                <Button
                  type="button"
                  size="compact"
                  variant="ghost"
                  disabled={submitting || distilling || !flashInput.trim()}
                  onClick={handleFlashDistill}
                  className="text-action hover:text-action"
                >
                  {distilling ? (
                    <Loader2 className="me-1 h-3 w-3 animate-spin" />
                  ) : (
                    <GoldenFinger className="me-1 h-3 w-3" />
                  )}
                  {t("quickTask.distill")}
                </Button>
              </div>
              {!showDraftCard && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
                  <label className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px] text-fg-3">
                    <span>{t("quickTask.owner")}</span>
                    <select
                      aria-label={t("quickTask.bot")}
                      value={assigneeBotId}
                      disabled={submitting}
                      onChange={(e) => setAssigneeBotId(e.target.value)}
                      className={cn(
                        "h-6 rounded-control border border-border bg-subtle px-1.5 text-[11.5px]",
                        selectedBot?.disabled
                          ? "text-warning-text"
                          : "text-fg-1",
                      )}
                    >
                      {availableBots.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.disabled
                            ? `${b.name} (${t("quickTask.disabled")})`
                            : b.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    disabled={submitting || !flashInput.trim()}
                    onClick={() => toggleBatchMode(true)}
                    className="rounded-control border border-border bg-subtle px-2 py-0.5 text-[11px] text-fg-2 transition-colors hover:border-border-strong hover:text-fg-1 disabled:opacity-45"
                  >
                    {t("quickTask.split")}
                  </button>
                </div>
              )}
            </div>
          ) : (
            /* 现场模式：补充一句指令（支持语音）+ 可折叠原文核对 */
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5">
                <Input
                  aria-label={t("quickTask.note")}
                  value={userNote}
                  disabled={submitting}
                  onChange={(e) => setUserNote(e.target.value)}
                  placeholder={t("quickTask.noteExample")}
                  className="h-7 flex-1 text-[12px]"
                />
                <VoiceInputButton
                  disabled={submitting}
                  onTranscribed={(spoken) => {
                    const clean = spoken.trim();
                    if (!clean) return;
                    setUserNote((prev) =>
                      prev.trim() ? `${prev.trim()} ${clean}` : clean,
                    );
                  }}
                />
                {userNote.trim() && (
                  <Button
                    type="button"
                    size="compact"
                    variant="outline"
                    disabled={submitting || distilling}
                    onClick={() => {
                      dirtyFieldsRef.current.clear();
                      void runDistill(
                        envelope,
                        selectedWs?.nodeId ?? null,
                        assigneeBotId,
                        userNote,
                      );
                    }}
                    title={t("quickTask.retryHint")}
                  >
                    <RefreshCw
                      className={cn(
                        "me-1 h-3 w-3",
                        distilling && "animate-spin",
                      )}
                    />
                    {t("quickTask.retry")}
                  </Button>
                )}
              </div>

              <button
                type="button"
                onClick={() => setShowRawPreview((v) => !v)}
                className="inline-flex items-center gap-1 text-[11px] text-fg-3 hover:text-fg-1"
              >
                <ChevronRight
                  className={cn(
                    "h-3 w-3 transition-transform",
                    showRawPreview && "rotate-90",
                  )}
                />
                <span>
                  {showRawPreview
                    ? t("quickTask.hide")
                    : t("quickTask.original", {
                        value: envelope.rawContent.length,
                      })}
                </span>
              </button>
              {showRawPreview && (
                <pre className="max-h-32 overflow-auto rounded-control border border-border bg-subtle px-2.5 py-2 font-mono text-[11px] leading-snug text-fg-2 whitespace-pre-wrap break-words">
                  {envelope.rawContent}
                </pre>
              )}
            </div>
          )}

          {/* 结构化任务草稿区：闪念模式下默认隐藏，仅在现场模式 / 主动 AI 提炼 / 1→N 拆多卡时展开 */}
          {showDraftCard && (
            <div className="space-y-2.5 rounded-panel border border-border bg-subtle p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div
                  role="tablist"
                  aria-label={t("quickTask.mode")}
                  className="inline-flex rounded-control border border-border bg-surface p-0.5"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={!batchMode}
                    disabled={submitting}
                    onClick={() => toggleBatchMode(false)}
                    className={cn(
                      "rounded px-2 py-0.5 text-[11px] transition-colors",
                      !batchMode
                        ? "bg-subtle font-medium text-fg-1"
                        : "text-fg-3 hover:text-fg-1",
                    )}
                  >
                    {t("quickTask.single")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={batchMode}
                    disabled={submitting}
                    onClick={() => toggleBatchMode(true)}
                    className={cn(
                      "rounded px-2 py-0.5 text-[11px] transition-colors",
                      batchMode
                        ? "bg-action-soft font-medium text-action"
                        : "text-fg-3 hover:text-fg-1",
                    )}
                  >
                    {t("quickTask.split")}
                  </button>
                </div>

                {batchMode && (
                  <div className="flex items-center gap-1.5">
                    <div className="inline-flex rounded-control border border-border bg-surface p-0.5 text-[10.5px]">
                      <button
                        type="button"
                        onClick={() => setBatchDepMode("serial")}
                        className={cn(
                          "rounded px-1.5 py-0.5 transition-colors",
                          batchDepMode === "serial"
                            ? "bg-subtle font-medium text-fg-1"
                            : "text-fg-3 hover:text-fg-1",
                        )}
                      >
                        {t("quickTask.serial")}
                      </button>
                      <button
                        type="button"
                        onClick={() => setBatchDepMode("parallel")}
                        className={cn(
                          "rounded px-1.5 py-0.5 transition-colors",
                          batchDepMode === "parallel"
                            ? "bg-subtle font-medium text-fg-1"
                            : "text-fg-3 hover:text-fg-1",
                        )}
                      >
                        {t("quickTask.parallel")}
                      </button>
                    </div>
                    <button
                      type="button"
                      disabled={batchLoading || submitting}
                      onClick={() => {
                        const activeEnv: TaskCaptureEnvelope = isFlashMode
                          ? {
                              ...envelope,
                              rawContent: flashInput.trim(),
                              trusted: false,
                            }
                          : envelope;
                        void runBatchDistill(
                          activeEnv,
                          selectedWs?.nodeId ?? null,
                          assigneeBotId,
                          isFlashMode ? undefined : userNote,
                        );
                      }}
                      className="rounded border border-border bg-surface px-1.5 py-0.5 text-[10.5px] text-fg-2 hover:text-fg-1"
                    >
                      {t("quickTask.resplit")}
                    </button>
                  </div>
                )}
              </div>

              {batchMode ? (
                <div className="space-y-1.5">
                  {batchLoading ? (
                    <div className="flex items-center gap-2 py-4 text-[12px] text-fg-2">
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-action" />
                      <span>{t("quickTask.splitting")}</span>
                    </div>
                  ) : batchItems.length === 0 ? (
                    <div className="py-4 text-center text-[11.5px] text-fg-3">
                      {t("quickTask.empty")}
                    </div>
                  ) : (
                    batchItems.map((it, idx) => (
                      <div
                        key={it.key}
                        className={cn(
                          "flex flex-wrap items-center gap-2 rounded-control border border-border bg-surface px-2.5 py-1.5",
                          !it.enabled && "opacity-55",
                        )}
                      >
                        <input
                          type="checkbox"
                          checked={it.enabled}
                          aria-label={t("quickTask.enable", { value: idx + 1 })}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setBatchItems((prev) =>
                              prev.map((row) =>
                                row.key === it.key
                                  ? { ...row, enabled: checked }
                                  : row,
                              ),
                            );
                          }}
                          className="rounded border-border"
                        />
                        <span className="shrink-0 font-mono text-[10.5px] text-fg-3">
                          #{idx + 1}
                        </span>
                        <Input
                          value={it.title}
                          aria-label={t("quickTask.subTitle", {
                            value: idx + 1,
                          })}
                          disabled={submitting}
                          onChange={(e) => {
                            const nextTitle = e.target.value;
                            setBatchItems((prev) =>
                              prev.map((row) =>
                                row.key === it.key
                                  ? { ...row, title: nextTitle }
                                  : row,
                              ),
                            );
                          }}
                          className="h-7 min-w-[160px] flex-1 border-transparent bg-subtle text-[12px] focus:border-border-strong"
                        />
                        <select
                          aria-label={t("quickTask.subBot", { value: idx + 1 })}
                          value={it.assigneeBotId || assigneeBotId}
                          disabled={submitting}
                          onChange={(e) => {
                            const nextBot = e.target.value;
                            setBatchItems((prev) =>
                              prev.map((row) =>
                                row.key === it.key
                                  ? { ...row, assigneeBotId: nextBot }
                                  : row,
                              ),
                            );
                          }}
                          className="h-7 rounded border border-border bg-subtle px-1.5 text-[11px] text-fg-1"
                        >
                          {availableBots.map((b) => (
                            <option key={b.id} value={b.id}>
                              {b.disabled
                                ? `${b.name} (${t("quickTask.disabled")})`
                                : b.name}
                            </option>
                          ))}
                        </select>
                        {(() => {
                          const rowNumberByKey = new Map<string, number>();
                          batchItems.forEach((row, i) => {
                            if (row.enabled && row.title.trim().length > 0) {
                              rowNumberByKey.set(row.key, i + 1);
                            }
                          });
                          const validDepNums = Array.from(
                            new Set(
                              (it.dependsOnKeys ?? [])
                                .filter((k) => k !== it.key)
                                .map((k) => rowNumberByKey.get(k))
                                .filter(
                                  (n): n is number => typeof n === "number",
                                ),
                            ),
                          );
                          const isParallel =
                            batchDepMode === "parallel" ||
                            !it.enabled ||
                            validDepNums.length === 0;
                          const label = !it.enabled
                            ? t("quickTask.skip")
                            : batchDepMode === "parallel"
                              ? t("quickTask.parallelTree")
                              : validDepNums.length === 0
                                ? t("quickTask.first")
                                : t("quickTask.depends", {
                                    value: validDepNums
                                      .map((n) => `#${n}`)
                                      .join(","),
                                  });
                          return (
                            <span
                              className={cn(
                                "shrink-0 rounded border px-1.5 py-0 text-[10px]",
                                it.enabled && isParallel
                                  ? "border-action bg-action-soft text-action"
                                  : "border-border bg-subtle text-fg-3",
                              )}
                            >
                              {label}
                            </span>
                          );
                        })()}
                      </div>
                    ))
                  )}
                  <div className="flex items-center justify-end pt-0.5">
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-fg-3">
                      <input
                        type="checkbox"
                        checked={autoStartPref}
                        disabled={submitting}
                        onChange={(e) => setAutoStartPref(e.target.checked)}
                        className="rounded border-border"
                      />
                      <span>{t("quickTask.startRoots")}</span>
                    </label>
                  </div>
                </div>
              ) : (
                <>
                  {distilling ? (
                    <div className="flex items-center justify-between gap-2 py-1 text-[12px] text-fg-2">
                      <span className="inline-flex items-center gap-2">
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-action" />
                        {t("quickTask.busy")}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          distillSeqRef.current++;
                          setDistilling(false);
                        }}
                        className="text-[11px] text-fg-3 underline hover:text-fg-1"
                      >
                        {t("quickTask.editNow")}
                      </button>
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      ref={titleInputRef}
                      aria-label={t("quickTask.title")}
                      value={title}
                      disabled={submitting}
                      onChange={(e) => {
                        dirtyFieldsRef.current.add("title");
                        setTitle(e.target.value);
                      }}
                      placeholder={
                        isFlashMode
                          ? t("quickTask.titleHelp")
                          : t("quickTask.title")
                      }
                      className="h-8 min-w-[220px] flex-1 bg-surface text-[13px] font-medium"
                    />
                    <label className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px] text-fg-3">
                      <span>{t("quickTask.owner")}</span>
                      <select
                        aria-label={t("quickTask.bot")}
                        value={assigneeBotId}
                        disabled={submitting}
                        onChange={(e) => setAssigneeBotId(e.target.value)}
                        className={cn(
                          "h-8 rounded-control border border-border bg-surface px-2 text-[12px]",
                          selectedBot?.disabled
                            ? "text-warning-text"
                            : "text-fg-1",
                        )}
                      >
                        {availableBots.map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.disabled
                              ? `${b.name} (${t("quickTask.disabled")})`
                              : b.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {!editingDetails && goal.trim() && (
                    <p className="m-0 line-clamp-2 text-[12px] leading-relaxed text-fg-2">
                      {goal.trim()}
                    </p>
                  )}

                  {/* 待决问题：逐条回答解锁自动执行 */}
                  {questions.length > 0 && (
                    <div className="space-y-2 rounded-control border border-border bg-surface px-2.5 py-2">
                      <div className="flex items-center justify-between text-[11px]">
                        <span
                          className={cn(
                            "font-medium",
                            hasUnanswered ? "text-warning-text" : "text-action",
                          )}
                        >
                          {hasUnanswered
                            ? t("quickTask.unanswered", {
                                value: `${unansweredQuestions.length}/${questions.length}`,
                              })
                            : t("quickTask.answered", {
                                value: answeredDecisions.length,
                              })}
                        </span>
                      </div>
                      {questions.map((q, idx) => (
                        <div
                          key={`${idx}-${q.slice(0, 12)}`}
                          className="space-y-1"
                        >
                          <div className="text-[11.5px] leading-snug text-fg-1">
                            {idx + 1}. {q}
                          </div>
                          <input
                            value={answers[idx] ?? ""}
                            disabled={submitting}
                            placeholder={t("quickTask.decision")}
                            aria-label={t("quickTask.answer", {
                              value: idx + 1,
                            })}
                            onChange={(e) => {
                              const val = e.target.value;
                              setAnswers((prev) => {
                                const next = [...prev];
                                next[idx] = val;
                                return next;
                              });
                            }}
                            className="h-7 w-full rounded-control border border-border bg-subtle px-2 text-[11.5px] text-fg-1 outline-none placeholder:text-fg-3 focus:border-ring"
                          />
                        </div>
                      ))}
                    </div>
                  )}

                  {/* 渐进展开的细节编辑 */}
                  <div className="flex items-center justify-between pt-0.5">
                    <button
                      type="button"
                      onClick={() => setEditingDetails((v) => !v)}
                      className="inline-flex items-center gap-1 text-[11.5px] text-fg-3 hover:text-fg-1"
                    >
                      <ChevronRight
                        className={cn(
                          "h-3 w-3 transition-transform",
                          editingDetails && "rotate-90",
                        )}
                      />
                      <span>
                        {editingDetails
                          ? t("quickTask.hideDetails")
                          : [
                              t("quickTask.editDetails"),
                              scope.trim()
                                ? t("quickTask.scopeSummary", {
                                    value: scope.trim().slice(0, 28),
                                  })
                                : "",
                              acceptance.length > 0
                                ? t("quickTask.checks", {
                                    value: acceptance.length,
                                  })
                                : "",
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                      </span>
                    </button>

                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-fg-3">
                      <input
                        type="checkbox"
                        checked={autoStartPref}
                        disabled={submitting}
                        onChange={(e) => setAutoStartPref(e.target.checked)}
                        className="rounded border-border"
                      />
                      <span>{t("quickTask.start")}</span>
                    </label>
                  </div>

                  {editingDetails && (
                    <div className="space-y-2 border-t border-border pt-2.5 text-[12px]">
                      <div className="space-y-1">
                        <span className="text-[11px] text-fg-3">
                          {t("quickTask.goal")}
                        </span>
                        <Textarea
                          aria-label={t("quickTask.taskGoal")}
                          value={goal}
                          disabled={submitting}
                          onChange={(e) => {
                            dirtyFieldsRef.current.add("goal");
                            setGoal(e.target.value);
                          }}
                          rows={2}
                          className="min-h-[52px] resize-y bg-surface text-[12px]"
                        />
                      </div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <div className="space-y-1">
                          <span className="text-[11px] text-fg-3">
                            {t("quickTask.scope")}
                          </span>
                          <Input
                            aria-label={t("quickTask.taskScope")}
                            value={scope}
                            disabled={submitting}
                            onChange={(e) => {
                              dirtyFieldsRef.current.add("scope");
                              setScope(e.target.value);
                            }}
                            placeholder={t("quickTask.example")}
                            className="h-7 bg-surface text-[11.5px]"
                          />
                        </div>
                        <div className="space-y-1">
                          <span className="text-[11px] text-fg-3">
                            {t("quickTask.exclude")}
                          </span>
                          <Input
                            aria-label={t("quickTask.taskExclude")}
                            value={nonGoals}
                            disabled={submitting}
                            onChange={(e) => {
                              dirtyFieldsRef.current.add("nonGoals");
                              setNonGoals(e.target.value);
                            }}
                            placeholder={t("quickTask.optional")}
                            className="h-7 bg-surface text-[11.5px]"
                          />
                        </div>
                      </div>
                      <div className="space-y-1">
                        <span className="text-[11px] text-fg-3">
                          {t("quickTask.criteriaHelp")}
                        </span>
                        <Textarea
                          aria-label={t("quickTask.criteria")}
                          value={acceptanceText}
                          disabled={submitting}
                          onChange={(e) => {
                            dirtyFieldsRef.current.add("acceptance");
                            setAcceptanceText(e.target.value);
                          }}
                          rows={3}
                          className="min-h-[60px] resize-y bg-surface text-[11.5px]"
                        />
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </DialogBody>

        {submitError && (
          <div className="shrink-0 border-t border-border bg-surface px-4 py-2">
            <div
              role="alert"
              className="rounded-control border border-danger-text bg-danger-soft px-3 py-2 text-[12px] leading-snug text-danger-text"
            >
              {submitError}
              {t("quickTask.kept")}
            </div>
          </div>
        )}

        <DialogFooter className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-subtle px-4 py-2.5">
          <span className="min-w-0 break-words text-[11px] text-fg-3">
            {!selectedWs
              ? t("quickTask.noWorkspace")
              : !autoStartPref
                ? t("quickTask.saveOnly")
                : !batchMode && hasUnanswered
                  ? t("quickTask.hold")
                  : envelope.gitOrigin?.baseBranch
                    ? t("quickTask.runBranch", {
                        value: envelope.gitOrigin.baseBranch,
                      })
                    : selectedWs.nodeId
                      ? t("quickTask.runRemote", { value: selectedWs.nodeName })
                      : t("quickTask.localRun")}
          </span>

          <div className="flex flex-wrap items-center gap-1.5">
            {!batchMode && hasUnanswered && autoStartPref && (
              <Button
                type="button"
                variant="ghost"
                size="compact"
                disabled={!canSubmit || distilling}
                onClick={() => void handleSubmit(true)}
              >
                {t("quickTask.skipRun")}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="compact"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              {t("quickTask.cancel")}
            </Button>
            <Button
              type="button"
              variant="solid"
              size="compact"
              disabled={!canSubmit || distilling || batchLoading}
              onClick={() => void handleSubmit(false)}
            >
              {submitting ? (
                <Loader2 className="me-1 h-3 w-3 animate-spin" />
              ) : (
                <Check className="me-1 h-3 w-3" />
              )}
              {batchMode
                ? t("quickTask.batch", { value: enabledBatchItems.length })
                : !autoStartPref || hasUnanswered
                  ? t("quickTask.create")
                  : t("quickTask.run")}
              <kbd className="ms-1.5 font-mono text-[10px] opacity-80">
                {submitShortcut}
              </kbd>
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
