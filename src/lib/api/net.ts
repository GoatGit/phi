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
  lastSeenMs: number | null;
  lastRttMs: number | null;
  lastPath: string | null;
}

export interface NetStatus {
  running: boolean;
  nodeId: string;
  displayName: string;
  platform: string;
  brokerOrigin: string;
  trustedCount: number;
  lastError: string | null;
}

export interface PairCreateResult {
  code: string;
  expiresAt: number;
  expiresIn: number;
}

export interface PairPollResult {
  status: "pending" | "paired" | "expired" | string;
  peer: TrustedNode | null;
}

export interface PingResult {
  nodeId: string;
  ok: boolean;
  rttMs: number | null;
  path: string;
  error: string | null;
}

export interface RemoteEngineEntry {
  id: string;
  label: string;
  activeModel: string | null;
  availableModels: string[];
  configured: boolean;
  nodeId: string;
  isRouted?: boolean;
  routeLabel?: string | null;
}

export interface RemoteEngineCatalog {
  nodeId: string;
  displayName: string;
  platform: string;
  ok: boolean;
  engines: RemoteEngineEntry[];
  error: string | null;
}

export interface RemoteBotInvokeResult {
  nodeId: string;
  nodeName: string;
  engineId: string;
  model: string;
  text: string;
  elapsedMs: number;
  threadId?: string | null;
}

export interface RemoteWorkspaceItem {
  nodeId: string;
  nodeName: string;
  root: string;
  name: string;
  portableKey: string;
  openTasks: number;
  doneTasks: number;
}

export interface RemoteWorkspaceList {
  nodeId: string;
  displayName: string;
  ok: boolean;
  workspaces: RemoteWorkspaceItem[];
  error: string | null;
}

export interface RemoteBotItem {
  nodeId: string;
  nodeName: string;
  id: string;
  name: string;
  avatar: string;
  appId: string;
  description: string;
}

export interface RemoteBotList {
  nodeId: string;
  displayName: string;
  ok: boolean;
  bots: RemoteBotItem[];
  error: string | null;
}

export interface RemoteGroupItem {
  nodeId: string;
  nodeName: string;
  id: string;
  name: string;
  description: string;
  avatar: string;
  mode: "mention" | "arena" | "relay" | string;
  memberBotIds: string[];
  leadBotId: string | null;
  maxHops: number;
}

export interface RemoteGroupList {
  nodeId: string;
  displayName: string;
  ok: boolean;
  groups: RemoteGroupItem[];
  error: string | null;
}

export interface RemoteGroupReply {
  id: string;
  senderBotId: string | null;
  senderName: string;
  content: string;
  status: string;
  durationMs: number | null;
  hopIndex: number;
}

export interface RemoteGroupSendResult {
  nodeId: string;
  nodeName: string;
  threadId: string;
  replies: RemoteGroupReply[];
  awaitingUser: boolean;
}

export const netApi = {
  async status(): Promise<NetStatus> {
    return await invoke("net_status");
  },
  async start(): Promise<NetStatus> {
    return await invoke("net_start");
  },
  async stop(): Promise<NetStatus> {
    return await invoke("net_stop");
  },
  async pairCreate(origin?: string): Promise<PairCreateResult> {
    return await invoke("net_pair_create", { origin: origin ?? null });
  },
  async pairAccept(code: string, origin?: string): Promise<TrustedNode> {
    return await invoke("net_pair_accept", { code, origin: origin ?? null });
  },
  async pairPoll(code: string, origin?: string): Promise<PairPollResult> {
    return await invoke("net_pair_poll", { code, origin: origin ?? null });
  },
  async listNodes(): Promise<TrustedNode[]> {
    return await invoke("net_nodes_list");
  },
  async renameNode(nodeId: string, name: string): Promise<TrustedNode> {
    return await invoke("net_node_rename", { nodeId, name });
  },
  async updatePermissions(
    nodeId: string,
    permissions: NodePermissions,
  ): Promise<TrustedNode> {
    return await invoke("net_node_update_permissions", { nodeId, permissions });
  },
  async revokeNode(nodeId: string): Promise<boolean> {
    return await invoke("net_node_revoke", { nodeId });
  },
  async pingNode(nodeId: string): Promise<PingResult> {
    return await invoke("net_ping_node", { nodeId });
  },
  async getRelayConfig(): Promise<{
    url: string | null;
    envOverride: string | null;
    effective: string;
  }> {
    return await invoke("net_get_relay_config");
  },
  async setRelayConfig(url: string | null): Promise<{
    url: string | null;
    envOverride: string | null;
    effective: string;
  }> {
    return await invoke("net_set_relay_config", { url });
  },
  async remoteEngines(nodeId: string): Promise<RemoteEngineCatalog> {
    return await invoke("net_remote_engines", { nodeId });
  },
  async allRemoteEngines(): Promise<RemoteEngineCatalog[]> {
    return await invoke("net_all_remote_engines");
  },
  async remoteBotInvoke(params: {
    nodeId: string;
    appId: string;
    botId?: string;
    model?: string | null;
    system?: string;
    prompt: string;
    requestId?: string;
    threadId?: string | null;
    workspaceRoot?: string | null;
  }): Promise<RemoteBotInvokeResult> {
    return await invoke("net_remote_bot_invoke", {
      nodeId: params.nodeId,
      appId: params.appId,
      botId: params.botId ?? null,
      model: params.model ?? null,
      system: params.system ?? null,
      prompt: params.prompt,
      requestId: params.requestId ?? null,
      threadId: params.threadId ?? null,
      workspaceRoot: params.workspaceRoot ?? null,
    });
  },
  async remoteWorkspaces(nodeId: string): Promise<RemoteWorkspaceList> {
    return await invoke("net_remote_workspaces", { nodeId });
  },
  async allRemoteBots(): Promise<RemoteBotList[]> {
    return await invoke("net_all_remote_bots");
  },
  async allRemoteGroups(): Promise<RemoteGroupList[]> {
    return await invoke("net_all_remote_groups");
  },
  async remoteGroupSend(params: {
    nodeId: string;
    groupId: string;
    threadId?: string | null;
    workspaceRoot?: string | null;
    content?: string | null;
    mode?: string | null;
    maxHops?: number | null;
    continueRelay?: boolean;
    requestId?: string;
  }): Promise<RemoteGroupSendResult> {
    return await invoke("net_remote_group_send", {
      nodeId: params.nodeId,
      groupId: params.groupId,
      threadId: params.threadId ?? null,
      workspaceRoot: params.workspaceRoot ?? null,
      content: params.content ?? null,
      mode: params.mode ?? null,
      maxHops: params.maxHops ?? null,
      continueRelay: params.continueRelay ?? false,
      requestId: params.requestId ?? null,
    });
  },
  async allRemoteWorkspaces(): Promise<RemoteWorkspaceList[]> {
    return await invoke("net_all_remote_workspaces");
  },
  async remoteTaskList(nodeId: string, root: string): Promise<unknown[]> {
    return await invoke("net_remote_task_list", { nodeId, root });
  },
  async remoteTaskCreate(params: {
    nodeId: string;
    root: string;
    title: string;
    description?: string;
    assignees?: string[];
  }): Promise<unknown> {
    return await invoke("net_remote_task_create", {
      nodeId: params.nodeId,
      root: params.root,
      title: params.title,
      description: params.description ?? null,
      assignees: params.assignees ?? null,
    });
  },
  async remoteTaskUpdateStatus(params: {
    nodeId: string;
    root: string;
    taskId: string;
    status: string;
    expectedFingerprint?: string | null;
  }): Promise<unknown> {
    return await invoke("net_remote_task_update_status", {
      nodeId: params.nodeId,
      root: params.root,
      taskId: params.taskId,
      status: params.status,
      expectedFingerprint: params.expectedFingerprint ?? null,
    });
  },
  async remoteConnectors(
    nodeId: string,
  ): Promise<
    Array<{ id: string; name: string; tags: string[]; homepage: string | null }>
  > {
    return await invoke("net_remote_connectors", { nodeId });
  },
  async remoteTerminalExec(params: {
    nodeId: string;
    cwd?: string;
    command: string;
  }): Promise<{
    exitCode: number | null;
    stdout: string;
    stderr: string;
    elapsedMs: number;
    truncated?: boolean;
  }> {
    return await invoke("net_remote_terminal_exec", {
      nodeId: params.nodeId,
      cwd: params.cwd ?? null,
      command: params.command,
    });
  },
  async remoteRunCancel(nodeId: string, requestId: string): Promise<boolean> {
    return await invoke("net_remote_run_cancel", { nodeId, requestId });
  },
  async remoteThreadList(
    nodeId: string,
    targetKind: "bot" | "group",
    targetId: string,
  ): Promise<
    Array<{
      id: string;
      title: string;
      workspaceRoot?: string | null;
      updatedAt: number;
    }>
  > {
    return await invoke("net_remote_thread_list", {
      nodeId,
      targetKind,
      targetId,
    });
  },
  async remoteThreadMessages(
    nodeId: string,
    threadId: string,
  ): Promise<
    Array<{
      id: string;
      senderKind: string;
      senderBotId?: string | null;
      senderName: string;
      content: string;
      status: string;
      durationMs?: number | null;
    }>
  > {
    return await invoke("net_remote_thread_messages", { nodeId, threadId });
  },
  async remoteTaskRead(
    nodeId: string,
    root: string,
    taskId: string,
  ): Promise<{
    task?: { id: string; title: string; status: string; priority?: string };
    body?: string;
  }> {
    return await invoke("net_remote_task_read", { nodeId, root, taskId });
  },
  async remoteTaskDelete(
    nodeId: string,
    root: string,
    taskId: string,
  ): Promise<boolean> {
    return await invoke("net_remote_task_delete", { nodeId, root, taskId });
  },
  async remoteFsList(
    nodeId: string,
    root: string,
    path?: string,
  ): Promise<
    Array<{ name: string; path: string; isDir: boolean; size: number }>
  > {
    return await invoke("net_remote_fs_list", {
      nodeId,
      root,
      path: path ?? null,
    });
  },
  async remoteFsRead(
    nodeId: string,
    root: string,
    path: string,
  ): Promise<{
    path: string;
    content: string;
    size: number;
    truncated: boolean;
    isBinary?: boolean;
  }> {
    return await invoke("net_remote_fs_read", { nodeId, root, path });
  },
  async remoteGitDiff(
    nodeId: string,
    root: string,
  ): Promise<{
    status: string;
    diff: string;
    truncated: boolean;
    isRepo?: boolean;
  }> {
    return await invoke("net_remote_git_diff", { nodeId, root });
  },
  async remoteTerminalStream(params: {
    nodeId: string;
    cwd?: string;
    command: string;
    streamId: string;
  }): Promise<{
    exitCode?: number | null;
    elapsedMs?: number;
    cancelled?: boolean;
  }> {
    return await invoke("net_remote_terminal_stream", {
      nodeId: params.nodeId,
      cwd: params.cwd ?? null,
      command: params.command,
      streamId: params.streamId,
    });
  },
  async remotePtyOpen(params: {
    nodeId: string;
    cwd?: string;
    sessionId: string;
  }): Promise<boolean> {
    return await invoke("net_remote_pty_open", {
      nodeId: params.nodeId,
      cwd: params.cwd ?? null,
      sessionId: params.sessionId,
    });
  },
  async remotePtyWrite(sessionId: string, data: string): Promise<boolean> {
    return await invoke("net_remote_pty_write", { sessionId, data });
  },
  async remotePtyClose(sessionId: string): Promise<boolean> {
    return await invoke("net_remote_pty_close", { sessionId });
  },
  async peerCall<T = Record<string, unknown>>(
    nodeId: string,
    op: string,
    payload?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> {
    return await invoke("net_peer_call", {
      nodeId,
      op,
      payload: payload ?? {},
      timeoutMs: timeoutMs ?? null,
    });
  },
};

/**
 * 将 Tauri `invoke` 抛出的字符串或 Error 转为对用户可读的远端错误提示，
 * 避免 `err instanceof Error` 吞掉 `unsupported-op:...` / `permission-denied:...` 等原始原因。
 */
export function formatRemotePeerError(err: unknown, fallback: string): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : String(err ?? "");
  const clean = raw.trim();
  if (!clean) return fallback;
  if (clean.includes("unsupported-op:")) {
    return "对端 PHI 版本过旧（暂不支持此功能），请升级对端至 v2.0.3+";
  }
  if (clean.includes("permission-denied:")) {
    return `${fallback}：对端未开启对应权限`;
  }
  return clean;
}
