import { invoke } from "@tauri-apps/api/core";
import type { RouterAgent } from "./superAgent";
import type { TaskDetail } from "./tasks";

/**
 * 与 `src-tauri/src/bots/model.rs` 一一对应的全局 Bots & 群组协作 DTO。
 *
 * Bot 实体复用 `RouterAgent`（单一事实来源 SSOT），避免侧栏与看板设置出现两张皮。
 */

/** 全局内置默认 Lead Bot ID（置顶展示，且自动担任所有群组的群主/主持人）。 */
export const LEAD_BOT_ID = "lead";

export function isLeadBot(
  botOrId: RouterAgent | string | null | undefined,
): boolean {
  if (!botOrId) return false;
  return (typeof botOrId === "string" ? botOrId : botOrId.id) === LEAD_BOT_ID;
}

export type GroupMode = "mention" | "arena" | "relay";

export type ThreadTargetKind = "bot" | "group";

export type MessageSenderKind = "user" | "bot" | "system";

export type MessageStatus = "streaming" | "done" | "error" | "awaiting-user";

export interface BotGroup {
  id: string;
  name: string;
  description: string;
  avatar: string;
  mode: GroupMode;
  memberBotIds: string[];
  leadBotId: string | null;
  maxHops: number;
  defaultWorkspace: string | null;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface BotThread {
  id: string;
  targetKind: ThreadTargetKind;
  targetId: string;
  title: string;
  workspaceRoot: string | null;
  snoozedUntil?: number | null;
  doneAt?: number | null;
  snoozeNotifiedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export type AttachmentIntegrityStatus =
  | "ok"
  | "missing"
  | "mismatch"
  | "deleted"
  | "expired";

export interface AttachmentSnapshot {
  id: string;
  threadId: string;
  origName: string;
  mime: string;
  sha256: string;
  sizeBytes: number;
  snapshotPath: string;
  sourcePath: string | null;
  derivedFromId: string | null;
  deletedReason: string | null;
  createdAt: number;
  retentionUntil: number | null;
}

export interface AttachmentIntegrityReport {
  snapshot: AttachmentSnapshot;
  status: AttachmentIntegrityStatus;
  actualSha256: string | null;
  actualSizeBytes: number | null;
}

export interface AttachmentStorageUsage {
  totalBytes: number;
  activeCount: number;
  deletedCount: number;
  referencedThreadCount: number;
}

export interface AttachmentWorkingCopy {
  snapshotId: string;
  scopeKey: string;
  path: string;
  sha256: string;
  sizeBytes: number;
}

export type LocalCmdStatus = "running" | "done" | "failed" | "cancelled";

export interface LocalCmdResult {
  handleId: string;
  command: string;
  cwd: string;
  host: string;
  status: LocalCmdStatus;
  pid: number | null;
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  logPath: string;
}

export interface ArenaCandidateReply {
  botId: string;
  botName: string;
  botAvatar: string;
  model: string;
  content: string;
  durationMs: number;
  error: string | null;
}

export type BotAttachment =
  | {
      kind: "arena-compare";
      candidates: ArenaCandidateReply[];
      winnerBotId: string | null;
      worktreeArenaTaskId: string | null;
    }
  | {
      kind: "relay-handoff";
      fromBotId: string;
      toBotId: string | null;
      hop: number;
      maxHops: number;
      note: string;
      awaitingUser: boolean;
    }
  | {
      kind: "routing-note";
      note: string;
    }
  | {
      kind: "terminal-link";
      sessionId: string;
      appId: string;
      workspaceRoot: string;
    }
  | {
      kind: "execution-meta";
      nodeId: string;
      nodeName: string;
      engineId: string;
      model: string;
      workspaceKey: string | null;
    }
  | {
      kind: "snapshot-ref";
      attachmentId: string;
      origName: string;
      mime: string;
      sha256: string;
      sizeBytes: number;
      snapshotPath: string;
      derivedFromId?: string | null;
    }
  | {
      kind: "local-command";
      handleId: string;
      command: string;
      cwd: string;
      host: string;
      status: LocalCmdStatus;
      pid?: number | null;
      exitCode?: number | null;
      durationMs: number;
      stdout: string;
      stderr: string;
      truncated: boolean;
      logPath: string;
    };

export interface BotMessage {
  id: string;
  threadId: string;
  senderKind: MessageSenderKind;
  senderBotId: string | null;
  senderName: string;
  content: string;
  attachments: BotAttachment[];
  status: MessageStatus;
  hopIndex: number;
  durationMs: number | null;
  createdAt: number;
}

export interface SendMessageResult {
  thread: BotThread;
  userMessage: BotMessage | null;
  replies: BotMessage[];
  awaitingUser: boolean;
}

export interface WorkspaceLiveStatus {
  isGitRepo: boolean;
  branch: string | null;
  dirtyCount: number;
  openTasks: number;
}

export interface LocalNodeIdentity {
  nodeId: string;
  displayName: string;
  platform: string;
  arch: string;
  protocolVersion: number;
}

export interface EngineCatalogEntry {
  id: string;
  label: string;
  activeModel: string | null;
  availableModels: string[];
  configured: boolean;
  nodeId: string;
  isRouted?: boolean;
  routeLabel?: string | null;
}

export interface BotDualMemory {
  botId: string;
  globalPersona: string;
  globalMemory: string;
  globalDir: string;
  workspaceRoot: string | null;
  workspacePersona: string;
  workspaceMemory: string;
  workspaceDir: string | null;
  injectLimit?: number;
}

export interface TaskDistillDraft {
  title: string;
  goal: string;
  scope: string;
  nonGoals: string;
  acceptance: string[];
  openQuestions: string[];
  usedLlm: boolean;
}

export interface TaskDecision {
  question: string;
  answer: string;
}

export interface PromoteTaskInput {
  workspaceRoot: string;
  title: string;
  content?: string;
  goal?: string | null;
  scope?: string | null;
  nonGoals?: string | null;
  acceptance?: string[] | null;
  openQuestions?: string[] | null;
  decisions?: TaskDecision[] | null;
  assigneeBotId?: string | null;
  autoStart: boolean;
  extraLabels?: string[] | null;
  baseBranch?: string | null;
  baseRemote?: string | null;
  sourceUrl?: string | null;
}

export interface PromoteTaskResult {
  detail: TaskDetail;
  heldForQuestions: boolean;
  autoStarted: boolean;
  startError?: string | null;
}

export interface TaskDistillBatchItem {
  key: string;
  title: string;
  goal: string;
  scope: string;
  acceptance: string[];
  dependsOnKeys: string[];
  assigneeBotId?: string | null;
}

export interface TaskDistillBatchDraft {
  items: TaskDistillBatchItem[];
  usedLlm: boolean;
}

export interface PromoteTaskBatchItemInput {
  key: string;
  title: string;
  goal?: string | null;
  scope?: string | null;
  acceptance?: string[] | null;
  dependsOnKeys: string[];
  assigneeBotId?: string | null;
}

export interface PromoteTaskBatchInput {
  workspaceRoot: string;
  content?: string;
  items: PromoteTaskBatchItemInput[];
  autoStart: boolean;
  extraLabels?: string[] | null;
  baseBranch?: string | null;
  baseRemote?: string | null;
  sourceUrl?: string | null;
}

export interface PromoteTaskBatchItemResult {
  key: string;
  detail: TaskDetail;
  dependencyIds: string[];
  autoStarted: boolean;
  startError?: string | null;
}

export interface PromoteTaskBatchResult {
  items: PromoteTaskBatchItemResult[];
  batchTag: string;
}

export const botsApi = {
  listBots(): Promise<RouterAgent[]> {
    return invoke("bots_list");
  },
  saveBot(bot: RouterAgent): Promise<RouterAgent> {
    return invoke("bots_save", { bot });
  },
  deleteBot(id: string): Promise<void> {
    return invoke("bots_delete", { id });
  },
  listGroups(): Promise<BotGroup[]> {
    return invoke("bot_groups_list");
  },
  saveGroup(group: BotGroup): Promise<BotGroup> {
    return invoke("bot_groups_save", { group });
  },
  deleteGroup(id: string): Promise<void> {
    return invoke("bot_groups_delete", { id });
  },
  listThreads(
    targetKind: ThreadTargetKind,
    targetId: string,
  ): Promise<BotThread[]> {
    return invoke("bot_threads_list", { targetKind, targetId });
  },
  createThread(
    targetKind: ThreadTargetKind,
    targetId: string,
    title?: string | null,
    workspaceRoot?: string | null,
  ): Promise<BotThread> {
    return invoke("bot_threads_create", {
      targetKind,
      targetId,
      title: title ?? null,
      workspaceRoot: workspaceRoot ?? null,
    });
  },
  renameThread(threadId: string, title: string): Promise<BotThread> {
    return invoke("bot_threads_rename", { threadId, title });
  },
  deleteThread(threadId: string): Promise<void> {
    return invoke("bot_threads_delete", { threadId });
  },
  deleteThreads(threadIds: string[]): Promise<number> {
    return invoke("bot_threads_delete_batch", { threadIds });
  },
  mountWorkspace(
    threadId: string,
    workspaceRoot: string | null,
  ): Promise<BotThread> {
    return invoke("bot_threads_mount_workspace", { threadId, workspaceRoot });
  },
  listMessages(threadId: string): Promise<BotMessage[]> {
    return invoke("bot_messages_list", { threadId });
  },
  searchMessages(
    query: string,
    limit?: number,
  ): Promise<BotMessageSearchHit[]> {
    return invoke("bot_messages_search", { query, limit: limit ?? null });
  },
  cancelRun(threadId: string): Promise<boolean> {
    return invoke("bot_cancel", { threadId });
  },
  sendMessage(
    threadId: string,
    content?: string | null,
    continueRelay = false,
    options?: {
      mode?: GroupMode;
      maxHops?: number;
      contenderBotIds?: string[];
      attachedPaths?: string[];
    },
  ): Promise<SendMessageResult> {
    return invoke("bot_send_message", {
      threadId,
      content: content ?? null,
      continueRelay,
      mode: options?.mode ?? null,
      maxHops: options?.maxHops ?? null,
      contenderBotIds: options?.contenderBotIds ?? null,
      attachedPaths: options?.attachedPaths ?? null,
    });
  },
  selectArenaWinner(
    messageId: string,
    winnerBotId: string,
  ): Promise<BotMessage> {
    return invoke("bot_arena_select_winner", { messageId, winnerBotId });
  },
  getMemory(
    botId: string,
    workspaceRoot?: string | null,
  ): Promise<BotDualMemory> {
    return invoke("bot_memory_get", {
      botId,
      workspaceRoot: workspaceRoot ?? null,
    });
  },
  saveMemory(
    botId: string,
    scope: "global" | "workspace",
    workspaceRoot: string | null,
    persona: string,
    memory: string,
  ): Promise<BotDualMemory> {
    return invoke("bot_memory_save", {
      botId,
      scope,
      workspaceRoot,
      persona,
      memory,
    });
  },
  listThreadsForWorkspace(workspaceRoot: string): Promise<BotThread[]> {
    return invoke("bot_threads_for_workspace", { workspaceRoot });
  },
  promoteToTask(
    workspaceRoot: string,
    title: string,
    content: string,
    assigneeBotId?: string | null,
  ): Promise<TaskDetail> {
    return invoke("bot_promote_to_task", {
      workspaceRoot,
      title,
      content,
      assigneeBotId: assigneeBotId ?? null,
    });
  },
  distillTask(
    content: string,
    botId?: string | null,
  ): Promise<TaskDistillDraft> {
    return invoke("bot_distill_task", {
      content,
      botId: botId ?? null,
    });
  },
  promoteTaskStructured(input: PromoteTaskInput): Promise<PromoteTaskResult> {
    return invoke("bot_promote_task_structured", { input });
  },
  distillTaskBatch(
    content: string,
    botId?: string | null,
  ): Promise<TaskDistillBatchDraft> {
    return invoke("bot_distill_task_batch", {
      content,
      botId: botId ?? null,
    });
  },
  promoteTaskBatch(
    input: PromoteTaskBatchInput,
  ): Promise<PromoteTaskBatchResult> {
    return invoke("bot_promote_task_batch", { input });
  },
  appendMemory(
    botId: string,
    scope: "global" | "workspace",
    workspaceRoot: string | null,
    entry: string,
  ): Promise<BotDualMemory> {
    return invoke("bot_memory_append", {
      botId,
      scope,
      workspaceRoot,
      entry,
    });
  },
  dismissRelayAwaiting(threadId: string): Promise<number> {
    return invoke("bot_relay_dismiss", { threadId });
  },
  workspaceStatus(workspaceRoot: string): Promise<WorkspaceLiveStatus> {
    return invoke("bot_workspace_status", { workspaceRoot });
  },
  nodeIdentity(): Promise<LocalNodeIdentity> {
    return invoke("bot_node_identity");
  },
  engineCatalog(): Promise<EngineCatalogEntry[]> {
    return invoke("bot_engine_catalog");
  },
  saveTempAttachment(filename: string, base64Data: string): Promise<string> {
    return invoke("bot_save_temp_attachment", { filename, base64Data });
  },
  setThreadSnooze(
    threadId: string,
    snoozedUntil: number | null,
  ): Promise<BotThread> {
    return invoke("bot_thread_set_snooze", { threadId, snoozedUntil });
  },
  setThreadDone(threadId: string, done: boolean): Promise<BotThread> {
    return invoke("bot_thread_set_done", { threadId, done });
  },
  claimDueSnoozedThreads(): Promise<BotThread[]> {
    return invoke("bot_threads_claim_due_snoozed");
  },
  deleteQuickChatThreads(): Promise<number> {
    return invoke("bot_threads_delete_quick_chats");
  },
  saveAttachmentSnapshot(params: {
    threadId: string;
    filename: string;
    base64Data: string;
    mime?: string;
    derivedFromId?: string | null;
    retentionDays?: number | null;
  }): Promise<AttachmentSnapshot> {
    return invoke("bot_attachment_snapshot_save", params);
  },
  verifyAttachmentSnapshot(
    snapshotId: string,
  ): Promise<AttachmentIntegrityReport> {
    return invoke("bot_attachment_snapshot_verify", { snapshotId });
  },
  listThreadAttachments(
    threadId: string,
  ): Promise<AttachmentIntegrityReport[]> {
    return invoke("bot_attachment_snapshot_list", { threadId });
  },
  prepareAttachmentWorkingCopy(
    snapshotId: string,
    scopeKey: string,
  ): Promise<AttachmentWorkingCopy> {
    return invoke("bot_attachment_working_copy", { snapshotId, scopeKey });
  },
  deleteAttachmentSnapshot(snapshotId: string): Promise<AttachmentSnapshot> {
    return invoke("bot_attachment_snapshot_delete", { snapshotId });
  },
  attachmentStorageUsage(): Promise<AttachmentStorageUsage> {
    return invoke("bot_attachment_storage_usage");
  },
  runLocalCommand(params: {
    threadId: string;
    command: string;
    workspaceRoot: string | null;
    isRemote?: boolean;
    waitThresholdMs?: number;
  }): Promise<LocalCmdResult> {
    return invoke("bot_run_local_command", params);
  },
  pollLocalCommand(handleId: string): Promise<LocalCmdResult> {
    return invoke("bot_poll_local_command", { handleId });
  },
  cancelLocalCommand(handleId: string): Promise<boolean> {
    return invoke("bot_cancel_local_command", { handleId });
  },
};

export function createEmptyBot(appId = "claude"): RouterAgent {
  return {
    id: "",
    name: "",
    avatar: "",
    description: "",
    appId,
    prompt: "",
    model: "",
    arguments: [],
    outcome: "",
    boundary: "",
    askUserWhen: [],
    steps: [],
    constraints: [],
    completion: { result: "", evidence: [] },
    pinned: true,
    defaultWorkspace: null,
  };
}

export function createEmptyGroup(memberBotIds: string[] = []): BotGroup {
  const uniqueMembers = Array.from(
    new Set([LEAD_BOT_ID, ...memberBotIds.filter(Boolean)]),
  ).slice(0, 8);
  return {
    id: "",
    name: "",
    description: "",
    avatar: "",
    mode: "mention",
    memberBotIds: uniqueMembers,
    leadBotId: LEAD_BOT_ID,
    maxHops: 2,
    defaultWorkspace: null,
    pinned: true,
    createdAt: 0,
    updatedAt: 0,
  };
}

/** 跨 Bot / 群组话题全文搜索命中条目（I-006）。 */
export interface BotMessageSearchHit {
  messageId: string;
  threadId: string;
  targetKind: ThreadTargetKind;
  targetId: string;
  threadTitle: string;
  workspaceRoot: string | null;
  senderName: string;
  snippet: string;
  createdAt: number;
}
