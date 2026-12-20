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

export const netApi = {
  async status(): Promise<NetStatus> {
    return await invoke("net_status");
  },
  async start(): Promise<NetStatus> {
    return await invoke("net_start");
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
};
