import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  AtSign,
  Camera,
  ChevronRight,
  FileText,
  Folder,
  Image as ImageIcon,
  Mic,
  Plus,
  Sparkles,
  Square,
  X,
} from "./icons/phiIconSet";
import { BottomSheet, OptionSheet } from "./BottomSheet";
import {
  mobileApi,
  readMobileCache,
  writeMobileCache,
  type RemoteBot,
  type RemoteGroup,
  type RemoteMessage,
  type RemoteSkill,
  type RemoteWorkspace,
  type TrustedNode,
} from "../lib/api";
import {
  formatMobileError,
  generateRequestId,
  hasAwaitUserSignal,
  parseApprovalPrompt,
  resolveBotMentions,
  splitUserMessageAttachments,
  stripAwaitUserMarker,
} from "../lib/pairing";
import { SimpleMarkdown, renderInlineNodes } from "./SimpleMarkdown";
import {
  transcribeMobileAudio,
  useVoiceRecorder,
  type RecordedAudio,
} from "../lib/useVoiceRecorder";
import { VoiceWaveformBar } from "./VoiceWaveformBar";

export interface ChatTarget {
  wakeThreadId?: string;
  kind: "bot" | "group";
  id: string;
  name: string;
  appId?: string;
  mode?: string;
  maxHops?: number;
  memberBotIds?: string[];
}

interface AttachmentChip {
  id: string;
  kind: "file" | "skill" | "image";
  name: string;
  value: string;
}

const MAX_MOBILE_IMAGE_BYTES = 2_500_000;
const MAX_MOBILE_IMAGE_DIM = 1600;

function uniqueImageFilename(prefix: string, ext: string): string {
  const safeExt = ext.replace(/[^a-z0-9]/gi, "").toLowerCase() || "jpg";
  const rand = Math.random().toString(16).slice(2, 8);
  return `${prefix}-${Date.now()}-${rand}.${safeExt}`;
}

function readBlobAsBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = dataUrl.indexOf(",");
      if (commaIdx === -1) {
        reject(new Error("图片读取失败"));
        return;
      }
      resolve(dataUrl.slice(commaIdx + 1));
    };
    reader.onerror = () => reject(new Error("图片读取失败"));
    reader.readAsDataURL(blob);
  });
}

async function encodeImageForMesh(file: File, prefix: string): Promise<{ filename: string; base64Data: string }> {
  const rawExt = file.type.split("/")[1] || "jpg";
  if (file.size <= 600_000 && (file.type === "image/png" || file.type === "image/webp" || file.type === "image/gif")) {
    const base64Data = await readBlobAsBase64(file);
    return { filename: uniqueImageFilename(prefix, rawExt), base64Data };
  }
  try {
    const bitmapUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("decode-failed"));
        el.src = bitmapUrl;
      });
      const scale = Math.min(1, MAX_MOBILE_IMAGE_DIM / Math.max(img.width || 1, img.height || 1));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("canvas-unavailable");
      ctx.drawImage(img, 0, 0, w, h);
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("encode-failed"))), "image/jpeg", 0.82),
      );
      if (blob.size > MAX_MOBILE_IMAGE_BYTES) {
        throw new Error("图片压缩后仍超过 2.5MB 上限");
      }
      const base64Data = await readBlobAsBase64(blob);
      return { filename: uniqueImageFilename(prefix, "jpg"), base64Data };
    } finally {
      URL.revokeObjectURL(bitmapUrl);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("2.5MB")) throw err;
    if (file.size > MAX_MOBILE_IMAGE_BYTES) {
      throw new Error("图片超过 2.5MB 上限，请缩小后重试");
    }
    const base64Data = await readBlobAsBase64(file);
    return { filename: uniqueImageFilename(prefix, rawExt), base64Data };
  }
}

const GROUP_MODE_OPTIONS = [
  ["mention", "@点名"],
  ["arena", "同题竞跑"],
  ["relay", "自动接力"],
] as const;

export function ChatTab({
  node,
  onConnected,
  selectedTarget,
  onSelectTarget,
  onTargetsLoaded,
  wakeEventId,
  onWakeResolved,
  newChatToken,
}: {
  node: TrustedNode;
  onConnected?: () => void;
  selectedTarget?: ChatTarget | null;
  onSelectTarget?: (target: ChatTarget) => void;
  onTargetsLoaded?: (bots: RemoteBot[], groups: RemoteGroup[]) => void;
  wakeEventId?: string;
  onWakeResolved?: () => void;
  newChatToken?: number;
}) {
  const cacheKey = `chat-targets:${node.nodeId}`;
  const [bots, setBots] = useState<RemoteBot[]>(
    () => readMobileCache<{ bots: RemoteBot[] }>(cacheKey)?.bots ?? [],
  );
  const wsListCacheKey = `workspaces:${node.nodeId}`;
  const [workspaces, setWorkspaces] = useState<RemoteWorkspace[]>(
    () => readMobileCache<RemoteWorkspace[]>(wsListCacheKey) ?? [],
  );
  const [selectedWs, setSelectedWs] = useState<string>("");
  const [internalSelected, setInternalSelected] = useState<ChatTarget | null>(null);
  const selected = selectedTarget !== undefined ? selectedTarget : internalSelected;
  const setSelected = useCallback(
    (next: ChatTarget) => {
      if (onSelectTarget) onSelectTarget(next);
      else setInternalSelected(next);
    },
    [onSelectTarget],
  );

  const [threadId, setThreadId] = useState<string | null>(null);
  const [messages, setMessages] = useState<RemoteMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [engineOverride, setEngineOverride] = useState<string>("");
  const [remoteEngines, setRemoteEngines] = useState<
    Array<{ id: string; label?: string; activeModel?: string | null; configured?: boolean }>
  >([]);
  const draftDirtyRef = useRef<{ key: string; value: string } | null>(null);
  const [loadedDraftKey, setLoadedDraftKey] = useState<string | null>(null);
  const draftCacheKey = selected
    ? `phi-mobile:draft:${node.nodeId}:${selected.kind}:${selected.id}` + (selected.wakeThreadId ? ":thread:" + selected.wakeThreadId : "")
    : null;

  // I-065：切换目标时恢复草稿；用 React state 标记已提交的目标 key，
  // 避免同一 commit 内 sibling effect 把上一目标的旧草稿写入新目标 key
  useEffect(() => {
    if (!draftCacheKey) {
      setLoadedDraftKey(null);
      setDraft("");
      return;
    }
    try {
      const saved = localStorage.getItem(draftCacheKey);
      setLoadedDraftKey(draftCacheKey);
      setDraft(saved ?? "");
    } catch {
      setLoadedDraftKey(draftCacheKey);
      setDraft("");
    }
  }, [draftCacheKey]);

  // 切换 PC 节点时重置远端引擎列表与引擎覆盖，防止跨节点提交旧引擎 ID
  useEffect(() => {
    setRemoteEngines([]);
    setEngineOverride("");
  }, [node.nodeId]);

  useEffect(() => {
    if (!draftCacheKey || loadedDraftKey !== draftCacheKey) return;
    const flush = () => {
      const pending = draftDirtyRef.current;
      if (!pending) return;
      try {
        if (pending.value) {
          localStorage.setItem(pending.key, pending.value);
        } else {
          localStorage.removeItem(pending.key);
        }
        draftDirtyRef.current = null;
      } catch {
        // 写入失败保留脏标记，等待下次输入或切后台时重试
      }
    };
    draftDirtyRef.current = { key: draftCacheKey, value: draft };
    flush();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [draftCacheKey, draft, loadedDraftKey]);
  const voiceRecorder = useVoiceRecorder();
  const [transcribing, setTranscribing] = useState(false);
  const [voiceQuotaOpen, setVoiceQuotaOpen] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const transcribeAbortRef = useRef<AbortController | null>(null);
  const voiceTargetKeyRef = useRef<string | null>(null);

  useEffect(() => {
    voiceTargetKeyRef.current = selected ? `${selected.kind}:${selected.id}` : null;
    transcribeAbortRef.current?.abort();
    transcribeAbortRef.current = null;
    voiceRecorder.cancel();
    setVoiceError(null);
    setTranscribing(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.kind, selected?.id, node.nodeId]);

  useEffect(
    () => () => {
      transcribeAbortRef.current?.abort();
      transcribeAbortRef.current = null;
    },
    [],
  );

  const runVoiceTranscribe = async (audio: RecordedAudio, autoSend = false) => {
    const reqKey = voiceTargetKeyRef.current;
    transcribeAbortRef.current?.abort();
    const controller = new AbortController();
    transcribeAbortRef.current = controller;
    setTranscribing(true);
    setVoiceError(null);
    try {
      const text = await transcribeMobileAudio(audio, node.nodeId, controller.signal);
      if (controller.signal.aborted || voiceTargetKeyRef.current !== reqKey) return;
      if (text) {
        if (autoSend) {
          const prev = draftRef.current.trim();
          const combined = prev ? `${prev} ${text}` : text;
          const sent = await handleSend(combined, false, () => setDraft(""));
          if (!sent) {
            setDraft((cur) => (cur.trim() ? `${cur} ${text}` : text));
          }
        } else {
          setDraft((prev) => (prev.trim() ? `${prev} ${text}` : text));
        }
      } else {
        setVoiceError("未识别到清晰语音");
      }
    } catch (err) {
      if (controller.signal.aborted || voiceTargetKeyRef.current !== reqKey) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("aborted")) return;
      if (msg.includes("quota_exhausted") || msg.includes("not_configured")) {
        setVoiceQuotaOpen(true);
      } else if (msg.includes("rate_limited")) {
        setVoiceError("请求过于频繁，请稍后再试");
      } else if (msg.includes("budget_paused")) {
        setVoiceError("免费语音通道暂时繁忙，请在桌面端配置自有 Key");
      } else if (msg.includes("transcribe_timeout")) {
        setVoiceError("语音转写超时，请检查网络后重试");
      } else {
        setVoiceError("语音转写失败，请稍后重试");
      }
    } finally {
      if (transcribeAbortRef.current === controller) {
        transcribeAbortRef.current = null;
        setTranscribing(false);
      }
    }
  };

  const stopVoiceWithAction = async (autoSend: boolean) => {
    setVoiceError(null);
    const audio = voiceRecorder.stop();
    if (audio) await runVoiceTranscribe(audio, autoSend);
  };

  const toggleVoiceInput = async () => {
    setVoiceError(null);
    if (voiceRecorder.recording) {
      await stopVoiceWithAction(false);
      return;
    }
    try {
      await voiceRecorder.start((audio) => {
        void runVoiceTranscribe(audio);
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("microphone_unavailable") || msg.includes("NotFoundError")) {
        setVoiceError("当前设备未检测到可用麦克风");
      } else if (msg.includes("NotReadableError")) {
        setVoiceError("麦克风正被其他应用占用");
      } else {
        setVoiceError("无法访问麦克风，请在系统设置中授权");
      }
    }
  };
  const [groupMode, setGroupMode] = useState<"mention" | "arena" | "relay">("mention");
  const [maxHops, setMaxHops] = useState(2);
  const [attachments, setAttachments] = useState<AttachmentChip[]>([]);
  const [uploadingImage, setUploadingImage] = useState(false);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [panel, setPanel] = useState<"none" | "plus" | "ws" | "files" | "skills">("none");
  const [mentionOpen, setMentionOpen] = useState(false);
  const [skills, setSkills] = useState<RemoteSkill[]>([]);
  const [skillQuery, setSkillQuery] = useState("");
  const [fsDir, setFsDir] = useState("");
  const [fsEntries, setFsEntries] = useState<Array<{ name: string; isDir: boolean; size?: number }>>([]);
  const [panelLoading, setPanelLoading] = useState(false);
  const [panelError, setPanelError] = useState<string | null>(null);

  const activeRequestIdRef = useRef<string | null>(null);
  const threadSeqRef = useRef(0);
  const panelSeqRef = useRef(0);
  const targetKeyRef = useRef<string | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const streamRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const forceScrollRef = useRef(true);
  const [showJumpBottom, setShowJumpBottom] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastNewChatTokenRef = useRef(newChatToken ?? 0);

  const selectedKey = selected ? `${selected.kind}:${selected.id}` : null;
  const wsCacheKey = selectedKey ? `chat-ws:${node.nodeId}:${selectedKey}` : null;

  const resetActiveRun = useCallback(() => {
    const reqId = activeRequestIdRef.current;
    if (reqId) {
      void mobileApi.cancelRun(node.nodeId, reqId).catch(() => undefined);
    }
    activeRequestIdRef.current = null;
    setSending(false);
  }, [node.nodeId]);

  useEffect(() => {
    targetKeyRef.current = selectedKey;
  }, [selectedKey]);

  // 响应抽屉 / 顶栏「新对话」动作
  useEffect(() => {
    if (newChatToken === undefined || newChatToken === lastNewChatTokenRef.current) return;
    lastNewChatTokenRef.current = newChatToken;
    wakeHandled.current = true;
    threadSeqRef.current++;
    resetActiveRun();
    isNearBottomRef.current = true;
    forceScrollRef.current = true;
    setShowJumpBottom(false);
    setThreadId(null);
    setMessages([]);
    setAttachments([]);
    setError(null);
    setPanel("none");
    setMentionOpen(false);
    textareaRef.current?.focus();
  }, [newChatToken, resetActiveRun]);

  const targetsSeq = useRef(0);
  const wakeHandled = useRef(false);
  const onResolved = useRef(onWakeResolved);
  onResolved.current = onWakeResolved;
  const loadTargets = useCallback(async () => {
    const seq = ++targetsSeq.current;
    setLoading(true);
    setError(null);
    try {
      const [bRes, gRes, wRes] = await Promise.all([
        mobileApi.remoteBots(node.nodeId, wakeEventId),
        mobileApi.remoteGroups(node.nodeId),
        mobileApi.remoteWorkspaces(node.nodeId).catch((e) => {
          setError(formatMobileError(e));
          return null;
        }),
      ]);
      if (seq !== targetsSeq.current) return;
      const nextBots = bRes.bots ?? [];
      const nextGroups = gRes.groups ?? [];
      setBots(nextBots);
      if (wRes) {
        const nextWs = wRes.workspaces ?? [];
        setWorkspaces(nextWs);
        writeMobileCache(wsListCacheKey, nextWs);
        // 清理已从 PC 移除的过期工作区缓存，防止持续请求不存在路径
        setSelectedWs((prev) => {
          if (!prev) return prev;
          const stillExists = nextWs.some((w) => w.root === prev);
          if (!stillExists) {
            const activeKey = targetKeyRef.current
              ? `chat-ws:${node.nodeId}:${targetKeyRef.current}`
              : null;
            if (activeKey) writeMobileCache(activeKey, "");
            return "";
          }
          return prev;
        });
      }
      writeMobileCache(cacheKey, { bots: nextBots, groups: nextGroups });
      onTargetsLoaded?.(nextBots, nextGroups);
      onConnected?.();
      if (!targetKeyRef.current) {
        if (wakeEventId) {
          const focus = bRes.focus;
          const bot = focus?.kind === "bot" && nextBots.find((item) => item.id === focus.id);
          const group = focus?.kind === "group" && nextGroups.find((item) => item.id === focus.id);
          if (!focus?.threadId || (!bot && !group)) {
            setError("未找到通知对应的对话。请重试，或手动选择对话。");
          } else if (bot) {
            setSelected({ kind: "bot", id: bot.id, name: bot.name, appId: bot.appId, wakeThreadId: focus.threadId });
          } else if (group) {
            setSelected({ kind: "group", id: group.id, name: group.name, mode: group.mode,
              maxHops: group.maxHops, memberBotIds: group.memberBotIds, wakeThreadId: focus.threadId });
          }
          return;
        }
        if (nextBots[0]) {
          setSelected({ kind: "bot", id: nextBots[0].id, name: nextBots[0].name, appId: nextBots[0].appId });
        } else if (nextGroups[0]) {
          setSelected({
            kind: "group",
            id: nextGroups[0].id,
            name: nextGroups[0].name,
            mode: nextGroups[0].mode,
            maxHops: nextGroups[0].maxHops,
            memberBotIds: nextGroups[0].memberBotIds,
          });
        }
      }
    } catch (e) {
      setError(formatMobileError(e));
    } finally {
      setLoading(false);
    }
  }, [node.nodeId, cacheKey, wsListCacheKey, onConnected, onTargetsLoaded, setSelected, wakeEventId]);

  useEffect(() => {
    void loadTargets();
    return () => { ++targetsSeq.current; };
  }, [loadTargets]);

  useEffect(() => {
    resetActiveRun();
    isNearBottomRef.current = true;
    forceScrollRef.current = true;
    setShowJumpBottom(false);
    setThreadId(null);
    setMessages([]);
    setMentionOpen(false);
    setPanel("none");
    setAttachments([]);
    setError(null);
    panelSeqRef.current++;
    if (!selected) return;
    if (selected.kind === "group") {
      const m = selected.mode;
      setGroupMode(m === "arena" || m === "relay" ? m : "mention");
      setMaxHops(Math.min(5, Math.max(1, selected.maxHops ?? 2)));
    }
    const cachedWs = readMobileCache<string>(`chat-ws:${node.nodeId}:${selected.kind}:${selected.id}`);
    setSelectedWs(cachedWs ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey, node.nodeId]);

  const loadThread = useCallback(
    async (target: ChatTarget) => {
      const seq = ++threadSeqRef.current;
      const targetWsKey = `chat-ws:${node.nodeId}:${target.kind}:${target.id}`;
      try {
        const tRes = await mobileApi.remoteThreads(node.nodeId, target.kind, target.id);
        if (seq !== threadSeqRef.current) return;
        const first = target.wakeThreadId
          ? tRes.threads?.find((thread) => thread.id === target.wakeThreadId)
          : tRes.threads?.[0];
        if (!first && target.wakeThreadId) {
          setError("通知对应的话题已不可用，请重试或选择其他对话。");
          return;
        }
        if (!first) {
          setThreadId(null);
          setMessages([]);
          return;
        }

        const cachedOverride = readMobileCache<string>(targetWsKey);
        if (target.wakeThreadId) setSelectedWs(first.workspaceRoot ?? "");
        else if (first.workspaceRoot && cachedOverride === null) {
          setSelectedWs(first.workspaceRoot);
        }
        const mRes = await mobileApi.remoteMessages(node.nodeId, first.id);
        if (seq !== threadSeqRef.current) return;
        setThreadId(first.id);
        setMessages(mRes.messages ?? []);
        if (target.wakeThreadId) {
          wakeHandled.current = true;
          onResolved.current?.();
        }
      } catch (e) {
        if (seq === threadSeqRef.current) setError(formatMobileError(e));
      }
    },
    [node.nodeId],
  );

  useEffect(() => {
    if (selected) void loadThread(selected);
    return () => { ++threadSeqRef.current; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey, selected?.wakeThreadId, loadThread]);

  const draftRef = useRef(draft);
  draftRef.current = draft;

  useEffect(() => {
    if (!endRef.current) return;
    // 尊重用户阅读与输入状态：未主动发送时，不在离底或输入草稿期间强制滚底（I-066）
    if (
      !forceScrollRef.current &&
      (!isNearBottomRef.current || draftRef.current.trim().length > 0)
    ) {
      return;
    }
    forceScrollRef.current = false;
    // 统一使用瞬时锚定，避免移动端 WebView 高频更新时 smooth 动画产生来回跳动
    endRef.current.scrollIntoView({ behavior: "auto", block: "end" });
  }, [messages.length, sending]);

  const handleStreamScroll = useCallback(() => {
    const el = streamRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = dist < 80;
    isNearBottomRef.current = near;
    setShowJumpBottom((prev) => (prev === !near ? prev : !near));
  }, []);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(120, Math.max(36, el.scrollHeight))}px`;
  }, [draft]);

  const handleWorkspaceChange = (root: string) => {
    if (root === selectedWs) {
      setPanel("none");
      return;
    }
    threadSeqRef.current++;
    resetActiveRun();
    isNearBottomRef.current = true;
    forceScrollRef.current = true;
    setShowJumpBottom(false);
    setSelectedWs(root);
    if (wsCacheKey) writeMobileCache(wsCacheKey, root);
    panelSeqRef.current++;
    setThreadId(null);
    setMessages([]);
    setAttachments((prev) => prev.filter((a) => a.kind !== "file"));
    setFsDir("");
    setPanelError(null);
    setPanel("none");
  };

  const openWorkspaces = async () => {
    setMentionOpen(false);
    setPanel("ws");
    if (workspaces.length > 0) return;
    const seq = ++panelSeqRef.current;
    try {
      const res = await mobileApi.remoteWorkspaces(node.nodeId);
      if (seq !== panelSeqRef.current) return;
      const nextWs = res.workspaces ?? [];
      setWorkspaces(nextWs);
      writeMobileCache(wsListCacheKey, nextWs);
    } catch (e) {
      if (seq === panelSeqRef.current) setError(formatMobileError(e));
    }
  };

  const openSkills = async () => {
    const seq = ++panelSeqRef.current;
    setMentionOpen(false);
    setPanel("skills");
    setSkillQuery("");
    setPanelError(null);
    setPanelLoading(true);
    try {
      const res = await mobileApi.remoteSkills(node.nodeId);
      if (seq !== panelSeqRef.current) return;
      setSkills(res.skills ?? []);
    } catch (e) {
      if (seq !== panelSeqRef.current) return;
      setPanelError(formatMobileError(e));
      setSkills([]);
    } finally {
      if (seq === panelSeqRef.current) setPanelLoading(false);
    }
  };

  const openFiles = async (dir = "") => {
    if (!selectedWs) {
      setPanel("none");
      setError("请先在「+」中选择工作区");
      return;
    }
    const seq = ++panelSeqRef.current;
    const reqWs = selectedWs;
    setMentionOpen(false);
    setPanel("files");
    setFsDir(dir);
    setPanelError(null);
    setPanelLoading(true);
    try {
      const res = await mobileApi.remoteFsList(node.nodeId, reqWs, dir || undefined);
      if (seq !== panelSeqRef.current) return;
      setFsEntries(res.entries ?? []);
    } catch (e) {
      if (seq !== panelSeqRef.current) return;
      setPanelError(formatMobileError(e));
      setFsEntries([]);
    } finally {
      if (seq === panelSeqRef.current) setPanelLoading(false);
    }
  };

  const groupMembers = useMemo(() => {
    if (selected?.kind !== "group") return [];
    const ids = new Set(selected.memberBotIds ?? []);
    return ids.size > 0 ? bots.filter((b) => ids.has(b.id)) : bots;
  }, [selected, bots]);

  const handleImageFile = useCallback(
    async (file: File, prefix: "camera" | "photo" | "paste") => {
      if (!file.type.startsWith("image/")) {
        setError("仅支持上传图片文件");
        return;
      }
      setUploadingImage(true);
      setError(null);
      try {
        const { filename, base64Data } = await encodeImageForMesh(file, prefix);
        const saved = await mobileApi.saveTempAttachment(node.nodeId, filename, base64Data);
        setAttachments((prev) => [
          ...prev,
          {
            id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            kind: "image",
            name: saved.name || filename,
            value: saved.path,
          },
        ]);
        setPanel("none");
      } catch (err) {
        setError(formatMobileError(err));
      } finally {
        setUploadingImage(false);
      }
    },
    [node.nodeId],
  );

  const handleSend = async (
    overrideText?: string,
    continueRelay = false,
    onAccepted?: () => void,
  ): Promise<boolean> => {
    if (!selected || sending || (selected.wakeThreadId && !wakeHandled.current)) return false;
    const bodyText = (overrideText ?? draft).trim();
    if (!bodyText && attachments.length === 0 && !continueRelay) return false;
    onAccepted?.();
    const sentAttachments = !overrideText ? [...attachments] : [];
    const prefix =
      sentAttachments.length > 0
        ? sentAttachments
            .map((a) =>
              a.kind === "file"
                ? `[引用文件: ${a.value}]`
                : a.kind === "image"
                  ? `[引用图片: ${a.value}]`
                  : `[引用技能: ${a.name}]`,
            )
            .join("\n") + (bodyText ? "\n\n" : "")
        : "";
    const text = `${prefix}${bodyText}`.trim();
    if (!overrideText) {
      setDraft("");
      setAttachments([]);
    }
    setMentionOpen(false);
    setPanel("none");
    const reqTargetKey = `${selected.kind}:${selected.id}`;
    const requestId = generateRequestId();
    activeRequestIdRef.current = requestId;
    setSending(true);
    setError(null);
    const optimisticId = `local-${Date.now()}`;
    if (text) {
      setMessages((prev) => [
        ...prev,
        { id: optimisticId, senderKind: "user", senderName: "我", content: text },
      ]);
    }
    try {
      const workspaceRoot = selectedWs || null;
      if (selected.kind === "bot") {
        const res = await mobileApi.sendBot({
          nodeId: node.nodeId,
          appId: engineOverride || selected.appId || "claude",
          botId: selected.id,
          prompt: text,
          threadId,
          workspaceRoot,
          requestId,
        });
        if (activeRequestIdRef.current !== requestId || targetKeyRef.current !== reqTargetKey) return true;
        if (res.threadId) setThreadId(res.threadId);
        setMessages((prev) => [
          ...prev,
          { id: `bot-${Date.now()}`, senderKind: "bot", senderName: selected.name, content: res.text },
        ]);
      } else {
        const res = await mobileApi.sendGroup({
          nodeId: node.nodeId,
          groupId: selected.id,
          threadId,
          workspaceRoot,
          content: text || undefined,
          mode: groupMode,
          maxHops: groupMode === "relay" ? maxHops : undefined,
          continueRelay,
          requestId,
        });
        if (activeRequestIdRef.current !== requestId || targetKeyRef.current !== reqTargetKey) return true;
        setThreadId(res.threadId);
        setMessages((prev) => [
          ...prev,
          ...res.replies.map((r) => ({
            id: r.id,
            senderKind: "bot" as const,
            senderName: r.senderName,
            content: r.content,
          })),
        ]);
      }
      return true;
    } catch (e) {
      if (activeRequestIdRef.current !== requestId) return true;
      if (targetKeyRef.current === reqTargetKey) {
        setMessages((prev) => prev.filter((m) => m.id !== optimisticId));
        if ((!overrideText || onAccepted) && bodyText) setDraft(bodyText);
        if (!overrideText && sentAttachments.length > 0) setAttachments(sentAttachments);
        setError(formatMobileError(e));
      }
      return true;
    } finally {
      if (activeRequestIdRef.current === requestId) {
        activeRequestIdRef.current = null;
        setSending(false);
      }
    }
  };

  const awaitingMsg = useMemo(() => {
    const latest = [...messages]
      .reverse()
      .find((m) => m.senderKind !== "system");
    if (!latest || latest.senderKind !== "bot") return undefined;
    return hasAwaitUserSignal(latest.content) ? latest : undefined;
  }, [messages]);

  const fmtMention = useCallback(
    (tok: string) => resolveBotMentions(tok, bots),
    [bots],
  );

  const filteredSkills = skills.filter((s) => {
    const q = skillQuery.trim().toLowerCase();
    return !q || s.name.toLowerCase().includes(q) || (s.description ?? "").toLowerCase().includes(q);
  });

  const insertMention = (token: string) => {
    const el = textareaRef.current;
    if (el && typeof el.selectionStart === "number") {
      const start = el.selectionStart;
      const end = el.selectionEnd ?? start;
      const before = draft.slice(0, start);
      const after = draft.slice(end);
      const replaceStart = before.endsWith("@") ? before.length - 1 : before.length;
      const lead = replaceStart > 0 && !/\s/.test(draft[replaceStart - 1] ?? "") ? " " : "";
      setDraft(`${draft.slice(0, replaceStart)}${lead}${token} ${after}`);
    } else {
      setDraft((prev) =>
        prev.endsWith("@")
          ? `${prev.slice(0, -1)}${token} `
          : `${prev}${prev && !prev.endsWith(" ") ? " " : ""}${token} `,
      );
    }
    setMentionOpen(false);
    textareaRef.current?.focus();
  };

  const activeWsName = workspaces.find((w) => w.root === selectedWs)?.name;
  const activeModeLabel =
    selected?.kind === "group" && groupMode !== "mention"
      ? `${GROUP_MODE_OPTIONS.find(([id]) => id === groupMode)?.[1]}${groupMode === "relay" ? ` ${maxHops}跳` : ""}`
      : null;

  return (
    <div className="pm-chat-canvas">
      {/* 对话主视口：全屏无边框阅读体验 */}
      <div className="pm-chat-stream" ref={streamRef} onScroll={handleStreamScroll}>
        {error && (
          <div className="pm-card" role="alert" style={{ borderColor: "var(--danger)", marginBottom: 8 }}>
            <span style={{ color: "var(--danger-text)", fontSize: 12 }}>{error}</span>
          </div>
        )}

        {!selected && !loading ? (
          <div className="pm-hero-empty">
            <div className="pm-hero-title">准备就绪</div>
            <div className="pm-muted">点左上角菜单选择要指挥的 Bot 或群组</div>
          </div>
        ) : messages.length === 0 ? (
          <div className="pm-hero-empty">
            <div className="pm-hero-title">{selected ? `询问 ${selected.name}` : "正在加载…"}</div>
            <div className="pm-muted">
              {activeWsName ? `当前工作区：${activeWsName}` : "点「+」可选择工作区、文件或技能"}
            </div>
          </div>
        ) : (
          <div className="pm-msg-list">
            {messages.map((m) => {
              const stripped = stripAwaitUserMarker(m.content);
              if (m.senderKind === "user") {
                const { attachments: msgAtts, body } = splitUserMessageAttachments(stripped);
                return (
                  <div key={m.id} className="pm-msg pm-msg-user">
                    {msgAtts.length > 0 && (
                      <div className="pm-user-atts">
                        {msgAtts.map((a, idx) => (
                          <span key={idx} className="pm-user-att-pill">
                            {a.kind === "file" ? (
                              <FileText size={13} />
                            ) : a.kind === "image" ? (
                              <ImageIcon size={13} />
                            ) : (
                              <Sparkles size={13} />
                            )}
                            <span>{a.label}</span>
                          </span>
                        ))}
                      </div>
                    )}
                    {body && <div className="pm-user-text">{renderInlineNodes(body, `u-${m.id}`, fmtMention)}</div>}
                  </div>
                );
              }
              return (
                <div key={m.id} className="pm-msg pm-msg-bot">
                  <div
                    className="pm-msg-author"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <span>{m.senderName}</span>
                    {stripped.trim() && (
                      <button
                        type="button"
                        aria-label="引用回复"
                        onClick={() => {
                          const firstLine = stripped
                            .trim()
                            .split("\n")
                            .find((l) => l.trim().length > 0)
                            ?.slice(0, 120);
                          if (!firstLine) return;
                          setDraft((prev) => {
                            const quote = `> ${firstLine}\n\n`;
                            return prev.trim() ? `${prev}\n${quote}` : quote;
                          });
                          textareaRef.current?.focus();
                        }}
                        style={{
                          background: "transparent",
                          border: "none",
                          color: "var(--fg-3)",
                          fontSize: 11,
                          padding: "0 4px",
                          cursor: "pointer",
                        }}
                      >
                        引用
                      </button>
                    )}
                  </div>
                  <SimpleMarkdown text={stripped} transformText={fmtMention} />
                </div>
              );
            })}
            {awaitingMsg && (() => {
              const approval = parseApprovalPrompt(awaitingMsg.content);
              return (
                <div
                  className="pm-card pm-stack"
                  style={{
                    borderColor: approval.highRisk ? "var(--danger, #e5484d)" : "var(--warning)",
                    background: approval.highRisk ? "var(--danger-soft, var(--warning-soft))" : "var(--warning-soft)",
                    gap: 8,
                  }}
                >
                  <div className="pm-row" style={{ justifyContent: "space-between", gap: 8 }}>
                    <div className="pm-row" style={{ gap: 6 }}>
                      <Sparkles
                        size={17}
                        color={approval.highRisk ? "var(--danger, #e5484d)" : "var(--warning-text)"}
                      />
                      <span className="pm-title" style={{ fontSize: 13 }}>
                        {approval.highRisk ? "高风险操作待确认" : "操作授权确认"}
                      </span>
                    </div>
                    {approval.highRisk && (
                      <span
                        style={{
                          fontSize: 10.5,
                          fontWeight: 600,
                          color: "var(--danger, #e5484d)",
                          padding: "2px 6px",
                          borderRadius: 6,
                          border: "1px solid var(--danger, #e5484d)",
                        }}
                      >
                        需谨慎
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: 12.5, lineHeight: 1.45, color: "var(--fg-1)" }}>
                    {approval.summary}
                  </div>
                  {approval.command && (
                    <pre
                      className="pm-mono"
                      style={{
                        margin: 0,
                        padding: "6px 8px",
                        borderRadius: 8,
                        background: "var(--surface)",
                        border: "1px solid var(--border)",
                        fontSize: 11.5,
                        lineHeight: 1.45,
                        overflowX: "auto",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-all",
                      }}
                    >
                      {approval.command}
                    </pre>
                  )}
                  <div className="pm-row" style={{ flexWrap: "wrap", gap: 8 }}>
                    <button
                      type="button"
                      className="pm-btn pm-btn-primary pm-btn-sm"
                      onClick={() =>
                        void handleSend("允许执行，请按方案继续", selected?.kind === "group")
                      }
                    >
                      允许继续
                    </button>
                    <button
                      type="button"
                      className="pm-btn pm-btn-sm"
                      onClick={() =>
                        void handleSend("拒绝执行该操作，请停止并说明替代方案", selected?.kind === "group")
                      }
                    >
                      拒绝
                    </button>
                    <button
                      type="button"
                      className="pm-btn pm-btn-sm"
                      onClick={() => {
                        setDraft("先暂停，补充一点修改意见：");
                        textareaRef.current?.focus();
                      }}
                    >
                      暂缓补充
                    </button>
                  </div>
                </div>
              );
            })()}
            {sending && <div className="pm-msg pm-msg-bot pm-muted">正在思考…</div>}
            <div ref={endRef} />
          </div>
        )}
      </div>

      {/* 底部悬浮区：精简状态条 + 扁平 @提及弹出条 + ChatGPT 同款悬浮胶囊输入栏 */}
      <div className="pm-pill-dock">
        {showJumpBottom && messages.length > 0 && (
          <div className="pm-jump-wrap">
            <button
              type="button"
              className="pm-jump-btn"
              aria-label="回到底部"
              onClick={() => {
                isNearBottomRef.current = true;
                setShowJumpBottom(false);
                endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
              }}
            >
              <ArrowDown size={18} strokeWidth={2.1} />
            </button>
          </div>
        )}
        {mentionOpen && selected?.kind === "group" && (
          <div className="pm-mention-popover">
            <div className="pm-mention-head">
              <span className="pm-muted">提及</span>
              <button type="button" className="pm-link-btn" onClick={() => setMentionOpen(false)}>
                关闭
              </button>
            </div>
            <div className="pm-mention-list">
              <button
                type="button"
                className="pm-mention-item"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => insertMention("@全体")}
              >
                <span className="pm-mention-name">@全体</span>
                <span className="pm-mention-sub">群内所有成员</span>
              </button>
              {groupMembers.map((b) => (
                <button
                  key={b.id}
                  type="button"
                  className="pm-mention-item"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => insertMention(`@${b.name}`)}
                >
                  <span className="pm-mention-name">@{b.name}</span>
                  {b.description && <span className="pm-mention-sub">{b.description}</span>}
                </button>
              ))}
            </div>
          </div>
        )}

        {!voiceRecorder.recording && transcribing && (
          <div className="pm-voice-status" role="status">
            <span className="pm-muted">
              正在识别语音
              <span className="pm-voice-dots" aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
            </span>
          </div>
        )}
        {!voiceRecorder.recording && !transcribing && (
          <>
            {voiceError && (
              <div className="pm-voice-status" role="alert">
                <span className="pm-voice-err">{voiceError}</span>
              </div>
            )}
          </>
        )}

        <BottomSheet
          open={panel === "plus"}
          title="上下文与模式"
          onClose={() => {
            panelSeqRef.current++;
            setPanel("none");
          }}
        >
          <div className="pm-group">
            <button
              type="button"
              className="pm-group-row pm-group-btn"
              onClick={() => void openWorkspaces()}
            >
              <span className="pm-row">
                <Folder size={19} className="pm-row-icon" />
                <span>工作区</span>
              </span>
              <span className="pm-row" style={{ gap: 4 }}>
                <span className="pm-muted pm-truncate" style={{ maxWidth: 140 }}>
                  {activeWsName || "默认"}
                </span>
                <ChevronRight size={18} className="pm-row-icon" />
              </span>
            </button>
            <button
              type="button"
              className="pm-group-row pm-group-btn"
              onClick={() => void openFiles("")}
            >
              <span className="pm-row">
                <FileText size={19} className="pm-row-icon" />
                <span>引用文件</span>
              </span>
              <ChevronRight size={18} className="pm-row-icon" />
            </button>
            <button
              type="button"
              className="pm-group-row pm-group-btn"
              onClick={() => void openSkills()}
            >
              <span className="pm-row">
                <Sparkles size={19} className="pm-row-icon" />
                <span>引用技能</span>
              </span>
              <ChevronRight size={18} className="pm-row-icon" />
            </button>
            <button
              type="button"
              className="pm-group-row pm-group-btn"
              disabled={uploadingImage}
              onClick={() => cameraInputRef.current?.click()}
            >
              <span className="pm-row">
                <Camera size={19} className="pm-row-icon" />
                <span>{uploadingImage ? "正在上传图片…" : "拍照直传"}</span>
              </span>
              <ChevronRight size={18} className="pm-row-icon" />
            </button>
            <button
              type="button"
              className="pm-group-row pm-group-btn"
              disabled={uploadingImage}
              onClick={() => photoInputRef.current?.click()}
            >
              <span className="pm-row">
                <ImageIcon size={19} className="pm-row-icon" />
                <span>选择图片</span>
              </span>
              <ChevronRight size={18} className="pm-row-icon" />
            </button>
          </div>
          <input
            ref={cameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void handleImageFile(file, "camera");
            }}
          />
          <input
            ref={photoInputRef}
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void handleImageFile(file, "photo");
            }}
          />

          {selected?.kind === "group" && (
            <div className="pm-sheet-section">
              <div className="pm-section-label">协作模式</div>
              <div className="pm-segmented" role="radiogroup" aria-label="群组协作模式">
                {GROUP_MODE_OPTIONS.map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={groupMode === id}
                    className={`pm-seg-btn ${groupMode === id ? "pm-seg-btn-active" : ""}`}
                    onClick={() => setGroupMode(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {groupMode === "relay" && (
                <div className="pm-row-between" style={{ marginTop: 10 }}>
                  <span className="pm-muted">最大接力跳数</span>
                  <div className="pm-hop-stepper" role="radiogroup" aria-label="接力跳数">
                    {[1, 2, 3, 4, 5].map((n) => (
                      <button
                        key={n}
                        type="button"
                        role="radio"
                        aria-checked={maxHops === n}
                        className={`pm-hop-btn ${maxHops === n ? "pm-hop-btn-active" : ""}`}
                        onClick={() => setMaxHops(n)}
                      >
                        {n}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
          {selected?.kind === "bot" && (
              <div className="pm-group" style={{ marginTop: 10 }}>
                <div className="pm-group-row pm-row-between" style={{ gap: 8 }}>
                  <span className="pm-muted" style={{ fontSize: 12 }}>引擎 / 供应商</span>
                  <select
                    aria-label="切换引擎或供应商"
                    value={engineOverride || selected.appId || "claude"}
                    onFocus={() => {
                      if (remoteEngines.length === 0) {
                        void mobileApi
                          .remoteEngines(node.nodeId)
                          .then((res) => setRemoteEngines(res.engines ?? []))
                          .catch(() => {});
                      }
                    }}
                    onChange={(e) => setEngineOverride(e.target.value)}
                    style={{
                      background: "var(--surface)",
                      color: "var(--fg-1)",
                      border: "1px solid var(--border)",
                      borderRadius: 6,
                      fontSize: 12,
                      padding: "3px 6px",
                    }}
                  >
                    {remoteEngines.length > 0 ? (
                      remoteEngines.map((eng) => (
                        <option key={eng.id} value={eng.id}>
                          {eng.label || eng.id}
                          {eng.activeModel ? ` · ${eng.activeModel}` : ""}
                        </option>
                      ))
                    ) : (
                      <>
                        <option value="claude">Claude Code</option>
                        <option value="codex">Codex</option>
                        <option value="gemini">Gemini CLI</option>
                        <option value="antigravity">Antigravity</option>
                        <option value="opencode">OpenCode</option>
                      </>
                    )}
                  </select>
                </div>
              </div>
            )}
        </BottomSheet>

        <OptionSheet
          open={panel === "ws"}
          title="选择工作区"
          value={workspaces.some((w) => w.root === selectedWs) ? selectedWs : ""}
          options={[
            { value: "", label: "默认工作区" },
            ...workspaces.map((ws) => ({ value: ws.root, label: ws.name })),
          ]}
          onSelect={handleWorkspaceChange}
          onClose={() => setPanel("none")}
        />

        <BottomSheet
          open={panel === "files"}
          title={fsDir ? fsDir : "引用文件"}
          onClose={() => {
            panelSeqRef.current++;
            setPanel("none");
          }}
        >
          <div className="pm-option-list">
            {fsDir && (
              <button
                type="button"
                className="pm-option-row"
                onClick={() => void openFiles(fsDir.split("/").slice(0, -1).join("/"))}
              >
                <span className="pm-row">
                  <Folder size={19} className="pm-row-icon" />
                  <span className="pm-option-label">.. 上一级</span>
                </span>
              </button>
            )}
            {panelError ? (
              <div className="pm-banner pm-banner-err">{panelError}</div>
            ) : panelLoading ? (
              <div className="pm-sheet-empty">加载中…</div>
            ) : fsEntries.length === 0 ? (
              <div className="pm-sheet-empty">目录为空</div>
            ) : (
              fsEntries.map((entry) => {
                const fullRel = fsDir ? `${fsDir}/${entry.name}` : entry.name;
                return (
                  <div key={fullRel} className="pm-option-row" style={{ gap: 8 }}>
                    <button
                      type="button"
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        minWidth: 0,
                        flex: 1,
                        background: "transparent",
                        border: "none",
                        color: "inherit",
                        padding: 0,
                        textAlign: "left",
                        cursor: "pointer",
                      }}
                      onClick={() => {
                        if (entry.isDir) void openFiles(fullRel);
                        else {
                          setAttachments((prev) => [
                            ...prev,
                            { id: `file-${Date.now()}-${entry.name}`, kind: "file", name: entry.name, value: fullRel },
                          ]);
                          setPanel("none");
                        }
                      }}
                    >
                      <span className="pm-row" style={{ minWidth: 0, flex: 1 }}>
                        {entry.isDir ? (
                          <Folder size={19} className="pm-row-icon" />
                        ) : (
                          <FileText size={19} className="pm-row-icon" />
                        )}
                        <span className="pm-option-label pm-truncate">{entry.name}</span>
                      </span>
                      {entry.isDir && <ChevronRight size={18} className="pm-row-icon" />}
                    </button>
                    {entry.isDir ? null : (
                      <button
                        type="button"
                        aria-label={`下载 ${entry.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          void mobileApi
                            .remoteFsRead(node.nodeId, selectedWs, fullRel)
                            .then((res) => {
                              const content = res.content ?? "";
                              const blob = new Blob([content], {
                                type: "text/plain;charset=utf-8",
                              });
                              const url = URL.createObjectURL(blob);
                              const link = document.createElement("a");
                              link.href = url;
                              link.download = entry.name;
                              document.body.appendChild(link);
                              link.click();
                              link.remove();
                              setTimeout(() => URL.revokeObjectURL(url), 1000);
                              if (res.truncated) {
                                setPanelError("文件较大，已按安全上限截断下载");
                              }
                            })
                            .catch((err) => setPanelError(formatMobileError(err)));
                        }}
                        style={{
                          background: "transparent",
                          border: "1px solid var(--border)",
                          borderRadius: 6,
                          color: "var(--fg-2)",
                          fontSize: 11,
                          padding: "2px 8px",
                          flexShrink: 0,
                          cursor: "pointer",
                        }}
                      >
                        下载
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </BottomSheet>

        <BottomSheet
          open={panel === "skills"}
          title="引用技能"
          onClose={() => {
            panelSeqRef.current++;
            setPanel("none");
          }}
        >
          <input
            className="pm-input"
            placeholder="搜索技能…"
            value={skillQuery}
            onChange={(e) => setSkillQuery(e.target.value)}
            style={{ marginBottom: 8 }}
          />
          <div className="pm-option-list">
            {panelError ? (
              <div className="pm-banner pm-banner-err">{panelError}</div>
            ) : panelLoading ? (
              <div className="pm-sheet-empty">加载中…</div>
            ) : filteredSkills.length === 0 ? (
              <div className="pm-sheet-empty">没有匹配技能</div>
            ) : (
              filteredSkills.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className="pm-option-row"
                  onClick={() => {
                    setAttachments((prev) => [
                      ...prev,
                      { id: `skill-${s.id}-${Date.now()}`, kind: "skill", name: s.name, value: s.directory || s.id },
                    ]);
                    setPanel("none");
                  }}
                >
                  <span className="pm-option-main">
                    <span className="pm-option-label">{s.name}</span>
                    {s.description && <span className="pm-option-meta">{s.description}</span>}
                  </span>
                </button>
              ))
            )}
          </div>
        </BottomSheet>

        {(activeWsName || activeModeLabel || attachments.length > 0) && (
          <div className="pm-chips">
            {activeWsName && (
              <button
                type="button"
                className="pm-attach-chip"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setPanel("plus")}
              >
                <Folder size={13} />
                <span>{activeWsName}</span>
              </button>
            )}
            {activeModeLabel && (
              <button
                type="button"
                className="pm-attach-chip"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setPanel("plus")}
              >
                <span>{activeModeLabel}</span>
              </button>
            )}
            {attachments.map((att) => (
              <span key={att.id} className="pm-attach-chip">
                {att.kind === "file" ? (
                  <FileText size={13} />
                ) : att.kind === "image" ? (
                  <ImageIcon size={13} />
                ) : (
                  <Sparkles size={13} />
                )}
                <span>{att.name}</span>
                <button
                  type="button"
                  aria-label={`移除 ${att.name}`}
                  onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                >
                  <X size={12} strokeWidth={2.2} />
                </button>
              </span>
            ))}
          </div>
        )}

        <div className="pm-pill-composer">
          {voiceRecorder.recording ? (
            <VoiceWaveformBar
              levelsRef={voiceRecorder.levelsRef}
              elapsedSeconds={voiceRecorder.elapsedSeconds}
              disabled={!selected || transcribing}
              onCancel={() => voiceRecorder.cancel()}
              onStopToDraft={() => void stopVoiceWithAction(false)}
              onStopAndSend={() => void stopVoiceWithAction(true)}
            />
          ) : (
            <>
              <button
                type="button"
                className="pm-pill-icon"
            aria-label="添加工作区、文件或技能"
            onClick={() => {
              textareaRef.current?.blur();
              setMentionOpen(false);
              setPanelError(null);
              setPanel((p) => (p === "none" ? "plus" : "none"));
            }}
          >
            <Plus size={23} strokeWidth={2} />
          </button>
          {selected?.kind === "group" && (
            <button
              type="button"
              className="pm-pill-icon pm-pill-icon-sub"
              aria-label="提及成员"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setPanel("none");
                setMentionOpen((o) => !o);
              }}
            >
              <AtSign size={20} strokeWidth={2} />
            </button>
          )}
          <textarea
            ref={textareaRef}
            className="pm-pill-input"
            placeholder={selected ? `询问 ${selected.name}` : "先打开菜单选择对象"}
            value={draft}
            onChange={(e) => {
              const val = e.target.value;
              setDraft(val);
              const caret = e.target.selectionStart ?? val.length;
              const beforeCaret = val.slice(0, caret);
              if (selected?.kind === "group" && /(^|[\s([（，。；：、！？])@$/.test(beforeCaret)) {
                setMentionOpen(true);
              }
            }}
            enterKeyHint="send"
            onPaste={(e) => {
              const items = Array.from(e.clipboardData?.items ?? []);
              const imageItem = items.find((item) => item.type.startsWith("image/"));
              if (!imageItem) return;
              const file = imageItem.getAsFile();
              if (!file) return;
              e.preventDefault();
              void handleImageFile(file, "paste");
            }}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing &&
                e.keyCode !== 229
              ) {
                e.preventDefault();
                void handleSend();
              }
            }}
            rows={1}
          />
          {sending ? (
            <button
              type="button"
              className="pm-pill-send pm-pill-stop"
              aria-label="停止回复"
              onClick={() => {
                if (activeRequestIdRef.current) {
                  void mobileApi.cancelRun(node.nodeId, activeRequestIdRef.current).catch(() => undefined);
                }
                activeRequestIdRef.current = null;
                setSending(false);
              }}
            >
              <Square size={15} fill="currentColor" />
            </button>
          ) : draft.trim() || attachments.length > 0 ? (
            <button
              type="button"
              className="pm-pill-send"
              aria-label="发送消息"
              disabled={!selected}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void handleSend()}
            >
              <ArrowUp size={18} strokeWidth={2.2} />
            </button>
          ) : (
            <>
              <button
                type="button"
                className="pm-pill-icon pm-pill-icon-sub"
                aria-label={transcribing ? "正在转写语音" : "语音输入"}
                disabled={!selected || transcribing}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void toggleVoiceInput()}
              >
                <Mic size={22} strokeWidth={1.95} />
              </button>
            </>
          )}
            </>
          )}
        </div>
      </div>

      <BottomSheet
        open={voiceQuotaOpen}
        title="语音转写暂不可用"
        onClose={() => setVoiceQuotaOpen(false)}
      >
        <div style={{ padding: "8px 16px 20px", fontSize: 13, lineHeight: 1.6 }}>
          免费语音体验额度已用完（或中转服务尚未部署）。请在桌面端配置兼容 OpenAI
          的语音转写端点后继续使用。
        </div>
      </BottomSheet>
    </div>
  );
}
