import { invoke } from "@tauri-apps/api/core";
import type { ThreadTargetKind } from "./bots";

/**
 * 与 `src-tauri/src/connectors.rs` 一一对应的连接器 V2 DTO。
 */

export interface ConnectorProbeResult {
  url: string;
  reachable: boolean;
  statusCode: number | null;
  latencyMs: number;
  detail: string;
}

export interface RemoteConnectorTool {
  name: string;
  description: string;
}

export interface RemoteToolsResult {
  url: string;
  ok: boolean;
  total: number;
  tools: RemoteConnectorTool[];
  detail: string;
}

export interface OpenConnectorStatus {
  installed: boolean;
  binaryPath: string | null;
  managedRunning: boolean;
  managedPid: number | null;
  endpointUrl: string;
  reachable: boolean;
  latencyMs: number | null;
  message: string;
}

export type InboundChannel = "telegram" | "feishu" | "github";

export interface InboundRouteRule {
  id: string;
  channel: InboundChannel;
  targetKind: ThreadTargetKind;
  targetId: string;
  workspaceRoot: string | null;
  enabled: boolean;
}

export interface InboundRouteConfig {
  enabled: boolean;
  port: number;
  secretToken: string;
  routes: InboundRouteRule[];
}

export interface InboundEventLog {
  id: string;
  channel: string;
  summary: string;
  targetKind: string | null;
  targetId: string | null;
  threadId: string | null;
  status: string;
  timestampMs: number;
}

export interface InboundRouterStatus {
  running: boolean;
  listenAddr: string | null;
  lastError: string | null;
  config: InboundRouteConfig;
  recentEvents: InboundEventLog[];
}

export const connectorsApi = {
  async probeEndpoint(url: string): Promise<ConnectorProbeResult> {
    return await invoke("connector_probe_endpoint", { url });
  },

  async listRemoteTools(
    url: string,
    token?: string,
  ): Promise<RemoteToolsResult> {
    return await invoke("connector_list_remote_tools", {
      url,
      token: token ?? null,
    });
  },

  async openConnectorStatus(endpointUrl?: string): Promise<OpenConnectorStatus> {
    return await invoke("openconnector_status", {
      endpointUrl: endpointUrl ?? null,
    });
  },

  async openConnectorStart(port?: number): Promise<OpenConnectorStatus> {
    return await invoke("openconnector_start", { port: port ?? null });
  },

  async openConnectorStop(): Promise<OpenConnectorStatus> {
    return await invoke("openconnector_stop");
  },

  async inboundStatus(): Promise<InboundRouterStatus> {
    return await invoke("connector_inbound_status");
  },

  async inboundSave(config: InboundRouteConfig): Promise<InboundRouterStatus> {
    return await invoke("connector_inbound_save", { config });
  },
};
