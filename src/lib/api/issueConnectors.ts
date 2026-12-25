import { invoke } from "@tauri-apps/api/core";

export type IssueProviderKind = "linear" | "jira" | "sentry";

export interface IssueProviderStatus {
  provider: IssueProviderKind;
  configured: boolean;
  source: "local" | "env" | "none" | string;
  endpointHint: string;
  orgOrUserHint: string;
  hasToken: boolean;
}

export interface IssueConnectorsStatusResponse {
  configPath: string;
  providers: IssueProviderStatus[];
}

export interface SaveIssueConnectorInput {
  provider: IssueProviderKind;
  token?: string | null;
  endpointOrUrl?: string | null;
  emailOrOrg?: string | null;
  query?: string | null;
  clear?: boolean;
}

export interface ExternalIssueItem {
  provider: IssueProviderKind;
  id: string;
  key: string;
  title: string;
  status: string;
  priority: string;
  author: string;
  updatedAt: string;
  url: string;
  summary: string;
  originTag: string;
  distillSource: string;
}

export interface ExternalIssueListResponse {
  provider: IssueProviderKind;
  configured: boolean;
  items: ExternalIssueItem[];
  message?: string | null;
}

export const issueConnectorsApi = {
  status: () =>
    invoke<IssueConnectorsStatusResponse>("issue_connectors_status"),
  saveConfig: (input: SaveIssueConnectorInput) =>
    invoke<IssueConnectorsStatusResponse>("issue_connectors_save_config", {
      input,
    }),
  listItems: (params: {
    provider: IssueProviderKind;
    query?: string;
    limit?: number;
  }) =>
    invoke<ExternalIssueListResponse>("issue_connectors_list_items", {
      provider: params.provider,
      query: params.query?.trim() || null,
      limit: params.limit ?? 20,
    }),
};
