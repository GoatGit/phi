import { invoke } from "@tauri-apps/api/core";

export interface NodePermissions {
  chat: boolean;
  tasks: boolean;
  terminal: boolean;
  connectors: boolean;
}

export interface TrustedNode {
  nodeId: string;
  displayName: string;
  platform: string;
  pairedAtMs: number;
  permissions: NodePermissions;
  lastSeenMs?: number | null;
  lastRttMs?: number | null;
  lastPath?: string | null;
}

export interface NetStatus {
  running: boolean;
  nodeId: string;
  displayName: string;
  platform: string;
  brokerOrigin: string;
  trustedCount: number;
  lastError?: string | null;
}

export interface PingResult {
  nodeId: string;
  ok: boolean;
  rttMs?: number | null;
  path: string;
  error?: string | null;
}

export interface MobilePrefs {
  displayName?: string | null;
  brokerOrigin?: string | null;
  pushToken?: string | null;
  pushEnabled: boolean;
  systemToken?: boolean;
  nativePushAvailable?: boolean;
}

export interface WakeEvent {
  id: string;
  fromNodeId: string;
  targetNodeId: string;
  kind: "await_user" | "task_done" | "task_failed" | "group_reply";
  createdAt: number;
}

export interface RemoteBot {
  id: string;
  name: string;
  avatar?: string;
  appId: string;
  description?: string;
}

export interface RemoteGroup {
  id: string;
  name: string;
  description?: string;
  mode: string;
  memberBotIds: string[];
  maxHops?: number;
}

export interface RemoteSkill {
  id: string;
  name: string;
  description?: string;
  directory?: string;
}

export interface RemoteThread {
  id: string;
  title?: string;
  workspaceRoot?: string | null;
  updatedAt?: number;
}

export interface RemoteMessage {
  id: string;
  senderKind: "user" | "bot" | "system";
  senderName: string;
  content: string;
  status?: string;
  createdAt?: number;
}

export interface RemoteWorkspace {
  root: string;
  name: string;
  openTasks: number;
  doneTasks: number;
}

export interface RemoteTask {
  id: string;
  title: string;
  status: string;
  assignees?: string[];
  updatedAt?: number;
}

export interface RemoteTaskSpec {
  id: string;
  title: string;
  enabled: boolean;
  triggerKind?: string;
  workspaceRoot?: string | null;
  lastStatus?: string | null;
  lastError?: string | null;
}

export interface RemoteGitDiff {
  isRepo?: boolean;
  status?: string;
  diff: string;
  truncated?: boolean;
}

export interface RemoteTerminalResult {
  exitCode?: number | null;
  stdout: string;
  stderr: string;
  truncated?: boolean;
}

const CACHE_KEY_PREFIX = "phi-mobile-cache:";

export function readMobileCache<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(`${CACHE_KEY_PREFIX}${key}`);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function writeMobileCache<T>(key: string, value: T): void {
  try {
    localStorage.setItem(`${CACHE_KEY_PREFIX}${key}`, JSON.stringify(value));
  } catch {
    // 忽略配额或隐私模式异常
  }
}

export function removeMobileCache(key: string): void {
  try {
    localStorage.removeItem(`${CACHE_KEY_PREFIX}${key}`);
  } catch {
    // 忽略配额或隐私模式异常
  }
}

export const mobileApi = {
  status: () => invoke<NetStatus>("mobile_status"),
  start: () => invoke<NetStatus>("mobile_start"),
  setDisplayName: (name: string) =>
    invoke<string>("mobile_set_display_name", { name }),
  pairAccept: (input: string, origin?: string) =>
    invoke<TrustedNode>("mobile_pair_accept", { input, origin }),
  listNodes: () => invoke<TrustedNode[]>("mobile_nodes_list"),
  renameNode: (nodeId: string, name: string) =>
    invoke<TrustedNode>("mobile_node_rename", { nodeId, name }),
  revokeNode: (nodeId: string) =>
    invoke<boolean>("mobile_node_revoke", { nodeId }),
  pingNode: (nodeId: string) =>
    invoke<PingResult>("mobile_ping_node", { nodeId }),
  reconnectAll: () => invoke<PingResult[]>("mobile_reconnect_all"),

  remoteBots: (nodeId: string, wakeEventId?: string) =>
    invoke<{ bots?: RemoteBot[]; focus?: { kind: "bot" | "group"; id: string; threadId: string } | null }>("mobile_remote_bots", { nodeId, wakeEventId }),
  remoteGroups: (nodeId: string) =>
    invoke<{ groups?: RemoteGroup[] }>("mobile_remote_groups", { nodeId }),
  remoteSkills: (nodeId: string) =>
    invoke<{ skills?: RemoteSkill[] }>("mobile_remote_skills", { nodeId }),
  remoteThreads: (nodeId: string, targetKind: "bot" | "group", targetId: string) =>
    invoke<{ threads?: RemoteThread[] }>("mobile_remote_threads", {
      nodeId,
      targetKind,
      targetId,
    }),
  remoteMessages: (nodeId: string, threadId: string) =>
    invoke<{ messages?: RemoteMessage[] }>("mobile_remote_messages", {
      nodeId,
      threadId,
    }),
  sendBot: (params: {
    nodeId: string;
    appId: string;
    botId?: string;
    prompt: string;
    threadId?: string | null;
    workspaceRoot?: string | null;
    requestId?: string;
  }) =>
    invoke<{ text: string; threadId?: string; model?: string }>(
      "mobile_remote_bot_send",
      params,
    ),
  sendGroup: (params: {
    nodeId: string;
    groupId: string;
    threadId?: string | null;
    workspaceRoot?: string | null;
    content?: string;
    mode?: string;
    maxHops?: number;
    continueRelay?: boolean;
    requestId?: string;
  }) =>
    invoke<{
      threadId: string;
      replies: Array<{ id: string; senderName: string; content: string }>;
      awaitingUser: boolean;
    }>("mobile_remote_group_send", params),
  cancelRun: (nodeId: string, requestId: string) =>
    invoke("mobile_remote_run_cancel", { nodeId, requestId }),

  remoteWorkspaces: (nodeId: string, wakeEventId?: string) =>
    invoke<{ workspaces?: RemoteWorkspace[]; focus?: { root: string; taskId: string } | null }>("mobile_remote_workspaces", {
      wakeEventId: wakeEventId ?? null,
      nodeId,
    }),
  remoteTasks: (nodeId: string, root: string) =>
    invoke<{ tasks?: RemoteTask[] }>("mobile_remote_tasks", { nodeId, root }),
  createTask: (nodeId: string, root: string, title: string, description?: string) =>
    invoke("mobile_remote_task_create", { nodeId, root, title, description }),
  promoteTask: (
    nodeId: string,
    input: {
      workspaceRoot: string;
      title: string;
      content: string;
      goal?: string | null;
      autoStart: boolean;
      extraLabels?: string[];
    },
  ) =>
    invoke<{
      detail?: { task?: { id: string; title: string; status: string } };
      heldForQuestions?: boolean;
      autoStarted?: boolean;
      startError?: string | null;
    }>("mobile_remote_promote_task", { nodeId, input }),
  updateTaskStatus: (
    nodeId: string,
    root: string,
    taskId: string,
    status: string,
  ) =>
    invoke("mobile_remote_task_update_status", {
      nodeId,
      root,
      taskId,
      status,
    }),
  remoteTaskSpecs: (nodeId: string, targetKind?: string, targetId?: string) =>
    invoke<{ specs?: RemoteTaskSpec[] }>("mobile_remote_task_specs", {
      nodeId,
      targetKind,
      targetId,
    }),
  toggleTaskSpec: (nodeId: string, id: string, enabled: boolean) =>
    invoke("mobile_remote_task_spec_toggle", { nodeId, id, enabled }),
  runTaskSpec: (nodeId: string, id: string) =>
    invoke("mobile_remote_task_spec_run", { nodeId, id }),

  remoteGitDiff: (nodeId: string, root: string) =>
    invoke<RemoteGitDiff>("mobile_remote_git_diff", { nodeId, root }),
  remoteFsList: (nodeId: string, root: string, path?: string) =>
    invoke<{ entries?: Array<{ name: string; isDir: boolean; size?: number }> }>(
      "mobile_remote_fs_list",
      { nodeId, root, path },
    ),
  remoteFsRead: (nodeId: string, root: string, path: string) =>
    invoke<{ content?: string; truncated?: boolean }>("mobile_remote_fs_read", {
      nodeId,
      root,
      path,
    }),
  saveTempAttachment: (nodeId: string, filename: string, base64Data: string) =>
    invoke<{ path: string; name: string }>("mobile_save_temp_attachment", {
      nodeId,
      filename,
      base64Data,
    }),
  remoteEngines: (nodeId: string) =>
    invoke<{
      engines?: Array<{
        id: string;
        label?: string;
        activeModel?: string | null;
        configured?: boolean;
      }>;
    }>("mobile_remote_engines", { nodeId }),

  remoteTerminalExec: (nodeId: string, command: string, cwd?: string) =>
    invoke<RemoteTerminalResult>("mobile_remote_terminal_exec", {
      nodeId,
      command,
      cwd,
    }),

  getPrefs: () => invoke<MobilePrefs>("mobile_get_prefs"),
  registerPushToken: (token: string, enabled: boolean, systemToken = false, previousToken?: string) =>
    invoke<MobilePrefs>("mobile_register_push_token", { token, enabled, systemToken, previousToken }),
  pollWakeInbox: () => invoke<WakeEvent[]>("mobile_poll_wake_inbox"),
};
