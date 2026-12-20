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

export interface GhAuthStatus {
  installed: boolean;
  loggedIn: boolean;
  account: string | null;
}

export interface OAuthStartResult {
  started: boolean;
  authUrl: string | null;
  callbackUrl: string | null;
  mode: string;
  message: string;
}

export interface EmbeddedCatalogAction {
  id: string;
  name: string;
  description: string;
  operationType: string;
}

export interface EmbeddedCatalogCredentialField {
  key: string;
  label: string;
  inputType?: string;
  required?: boolean;
  secret?: boolean;
  placeholder?: string;
  description?: string;
}

export interface EmbeddedCatalogAuthField {
  type: string;
  label: string;
  placeholder: string;
  description: string;
  fields?: EmbeddedCatalogCredentialField[];
}

export interface EmbeddedCatalogItem {
  service: string;
  displayName: string;
  categories: string[];
  authTypes: string[];
  auth: EmbeddedCatalogAuthField[];
  homepageUrl: string | null;
  actionCount: number;
  connected: boolean;
  featured?: boolean;
}

export interface EmbeddedCatalogPage {
  ready: boolean;
  origin: string;
  mcpUrl: string;
  totalProviders: number;
  filteredTotal: number;
  connectedCount: number;
  items: EmbeddedCatalogItem[];
  message: string;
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

  async openConnectorEnsureEmbedded(): Promise<EmbeddedCatalogPage> {
    return await invoke("openconnector_ensure_embedded");
  },

  async openConnectorCatalog(params: {
    query?: string;
    filter?: string;
    offset?: number;
    limit?: number;
  }): Promise<EmbeddedCatalogPage> {
    return await invoke("openconnector_catalog", {
      query: params.query ?? null,
      filter: params.filter ?? null,
      offset: params.offset ?? 0,
      limit: params.limit ?? 36,
    });
  },

  async openConnectorProviderActions(
    service: string,
  ): Promise<EmbeddedCatalogAction[]> {
    return await invoke("openconnector_provider_actions", { service });
  },

  async openConnectorConnectCredential(params: {
    service: string;
    authType: "api_key" | "custom_credential";
    values: Record<string, string>;
  }): Promise<string> {
    return await invoke("openconnector_connect_credential", {
      service: params.service,
      authType: params.authType,
      values: params.values,
    });
  },

  async openConnectorStatus(
    endpointUrl?: string,
  ): Promise<OpenConnectorStatus> {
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

  async detectGhAuth(): Promise<GhAuthStatus> {
    return await invoke("connector_detect_gh_auth");
  },

  async connectGithubViaGh(): Promise<string> {
    return await invoke("connector_connect_github_via_gh", { apps: null });
  },

  async startBrokerOAuth(
    provider: string,
    brokerOrigin?: string,
  ): Promise<OAuthStartResult> {
    return await invoke("connector_oauth_broker_start", {
      provider,
      brokerOrigin: brokerOrigin ?? null,
      apps: null,
    });
  },

  async startMcpDcrOAuth(
    connectorId: string,
    mcpUrl: string,
  ): Promise<OAuthStartResult> {
    return await invoke("connector_mcp_dcr_oauth_start", {
      connectorId,
      mcpUrl,
      apps: null,
    });
  },
};
