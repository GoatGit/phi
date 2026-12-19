import { isWindows } from "@/lib/platform";
import type { McpApps, McpServer, McpServerSpec } from "@/types";

/**
 * 工具箱「连接器」目录（对标 Orca 体验 + 开源全量聚合网关）。
 *
 * 设计原则：
 * - 所有连接器最终落盘为 PHI 统一的 `McpServer` 记录，与 `MCP` 页签共享 SSOT，
 *   配置一次即可同步给 Claude Code / Codex / Gemini CLI / Antigravity / OpenCode 等引擎。
 * - 「全量聚合网关」层支持一键接入 OpenConnector（1,500+ 开源自托管）、Composio/Rube（2,000+ 云端）、
 *   Activepieces（770+ MIT 开源）与 1MCP/MCPHub（本地/私有 MCP 汇总）。
 * - 「高频精选」层覆盖 GitHub、Telegram、飞书、钉钉、Slack、Linear、Notion、Google、Figma、PostgreSQL。
 */

export type ConnectorCategoryId =
  | "all"
  | "connected"
  | "hub"
  | "code"
  | "messaging"
  | "docs"
  | "data";

export interface ConnectorFieldSpec {
  key: string;
  labelZh: string;
  labelEn: string;
  placeholderZh: string;
  placeholderEn: string;
  required?: boolean;
  secret?: boolean;
  defaultValue?: string;
}

export interface ConnectorDefinition {
  /** 稳定 ID，同时作为 McpServer.id（确保 SSOT 一一对应） */
  id: string;
  kind: "hub" | "direct";
  category: Exclude<ConnectorCategoryId, "all" | "connected">;
  nameZh: string;
  nameEn: string;
  summaryZh: string;
  summaryEn: string;
  /** 徽章文案，如 "1,500+"、"MIT"、"双向" */
  badgeZh?: string;
  badgeEn?: string;
  /** 是否支持反向事件/消息唤起 Bot（参考 Orca 双向连接器模型） */
  bidirectional?: boolean;
  /** 是否开源自托管 */
  openSource?: boolean;
  /** 传输协议 */
  transport: "http" | "sse" | "stdio";
  /** 图标主色（用于圆角首字母徽章） */
  accentHex: string;
  monogram: string;
  docsUrl: string;
  tags: readonly string[];
  fields: readonly ConnectorFieldSpec[];
  buildSpec: (values: Record<string, string>) => McpServerSpec;
  /** 从已有 McpServer 反向回填表单，方便编辑已连接项 */
  readValues: (server: McpServer) => Record<string, string>;
}

const createNpx = (
  pkg: string,
  extraArgs: string[] = [],
): { command: string; args: string[] } => {
  if (isWindows()) {
    return { command: "cmd", args: ["/c", "npx", ...extraArgs, pkg] };
  }
  return { command: "npx", args: [...extraArgs, pkg] };
};

function bearerHeaders(token: string | undefined): Record<string, string> | undefined {
  const clean = (token ?? "").trim();
  if (!clean) return undefined;
  return { Authorization: `Bearer ${clean}` };
}

function readBearerToken(server: McpServer): string {
  const headers = server.server?.headers;
  const raw =
    (typeof headers?.Authorization === "string" ? headers.Authorization : "") ||
    (typeof headers?.authorization === "string" ? headers.authorization : "");
  return raw.replace(/^Bearer\s+/i, "").trim();
}

export const CONNECTOR_CATEGORIES: readonly {
  id: ConnectorCategoryId;
  labelZh: string;
  labelEn: string;
}[] = [
  { id: "all", labelZh: "全部", labelEn: "All" },
  { id: "connected", labelZh: "已连接", labelEn: "Connected" },
  { id: "hub", labelZh: "聚合网关", labelEn: "Gateways" },
  { id: "code", labelZh: "研发协作", labelEn: "Engineering" },
  { id: "messaging", labelZh: "消息通讯", labelEn: "Messaging" },
  { id: "docs", labelZh: "文档知识", labelEn: "Docs & Notes" },
  { id: "data", labelZh: "数据工具", labelEn: "Data" },
] as const;

export const CONNECTOR_CATALOG: readonly ConnectorDefinition[] = [
  // ─── 一、全量聚合网关（一次接入全部） ───────────────────────────
  {
    id: "connector-openconnector",
    kind: "hub",
    category: "hub",
    nameZh: "OpenConnector",
    nameEn: "OpenConnector",
    summaryZh: "开源单二进制 OAuth 网关，一次接入 1,500+ SaaS 应用与工具",
    summaryEn: "Open-source single-binary OAuth hub with 1,500+ SaaS connectors",
    badgeZh: "1,500+ · 开源",
    badgeEn: "1,500+ · OSS",
    openSource: true,
    transport: "http",
    accentHex: "#EA580C",
    monogram: "OC",
    docsUrl: "https://github.com/oomol-lab/open-connector",
    tags: ["openconnector", "oauth", "hub", "gateway", "开源", "聚合", "全部"],
    fields: [
      {
        key: "url",
        labelZh: "MCP Endpoint URL",
        labelEn: "MCP Endpoint URL",
        placeholderZh: "例如：http://127.0.0.1:3000/mcp",
        placeholderEn: "e.g. http://127.0.0.1:3000/mcp",
        required: true,
        defaultValue: "http://127.0.0.1:3000/mcp",
      },
      {
        key: "token",
        labelZh: "Access Token（可选）",
        labelEn: "Access Token (optional)",
        placeholderZh: "本地部署无鉴权可留空",
        placeholderEn: "Leave blank if local auth is disabled",
        secret: true,
      },
    ],
    buildSpec: (values) => ({
      type: "http",
      url: values.url.trim(),
      ...(bearerHeaders(values.token)
        ? { headers: bearerHeaders(values.token) }
        : {}),
    }),
    readValues: (server) => ({
      url: typeof server.server?.url === "string" ? server.server.url : "",
      token: readBearerToken(server),
    }),
  },
  {
    id: "connector-composio",
    kind: "hub",
    category: "hub",
    nameZh: "Composio / Rube",
    nameEn: "Composio / Rube",
    summaryZh: "云端免部署聚合网关，填入 URL 即可调用 2,000+ 应用（与 Orca 同源）",
    summaryEn: "Zero-setup cloud gateway connecting 2,000+ apps over one MCP URL",
    badgeZh: "2,000+ · 免部署",
    badgeEn: "2,000+ · Cloud",
    transport: "http",
    accentHex: "#7C3AED",
    monogram: "CP",
    docsUrl: "https://composio.dev",
    tags: ["composio", "rube", "saas", "hub", "云端", "orca", "聚合"],
    fields: [
      {
        key: "url",
        labelZh: "MCP Server URL",
        labelEn: "MCP Server URL",
        placeholderZh: "粘贴 Composio / Rube 生成的 MCP 地址",
        placeholderEn: "Paste your Composio / Rube MCP URL",
        required: true,
      },
      {
        key: "token",
        labelZh: "API Key（可选）",
        labelEn: "API Key (optional)",
        placeholderZh: "若 URL 已带鉴权参数可留空",
        placeholderEn: "Leave blank if auth is embedded in URL",
        secret: true,
      },
    ],
    buildSpec: (values) => ({
      type: "http",
      url: values.url.trim(),
      ...(bearerHeaders(values.token)
        ? { headers: bearerHeaders(values.token) }
        : {}),
    }),
    readValues: (server) => ({
      url: typeof server.server?.url === "string" ? server.server.url : "",
      token: readBearerToken(server),
    }),
  },
  {
    id: "connector-activepieces",
    kind: "hub",
    category: "hub",
    nameZh: "Activepieces",
    nameEn: "Activepieces",
    summaryZh: "MIT 开源自动化平台，一个 MCP URL 暴露 770+ 现成连接器",
    summaryEn: "MIT open-source automation hub exposing 770+ apps via one MCP URL",
    badgeZh: "770+ · MIT",
    badgeEn: "770+ · MIT",
    openSource: true,
    transport: "sse",
    accentHex: "#2563EB",
    monogram: "AP",
    docsUrl: "https://www.activepieces.com/docs/ai/mcp",
    tags: ["activepieces", "mit", "oss", "automation", "开源", "聚合"],
    fields: [
      {
        key: "url",
        labelZh: "Activepieces MCP URL",
        labelEn: "Activepieces MCP URL",
        placeholderZh: "例如：https://cloud.activepieces.com/api/v1/mcp/...",
        placeholderEn: "e.g. https://cloud.activepieces.com/api/v1/mcp/...",
        required: true,
      },
    ],
    buildSpec: (values) => ({
      type: "sse",
      url: values.url.trim(),
    }),
    readValues: (server) => ({
      url: typeof server.server?.url === "string" ? server.server.url : "",
    }),
  },
  {
    id: "connector-mcphub",
    kind: "hub",
    category: "hub",
    nameZh: "1MCP / MCPHub",
    nameEn: "1MCP / MCPHub",
    summaryZh: "把你已有的多个本地或远程 MCP 服务合并为一个统一入口",
    summaryEn: "Aggregate multiple local or remote MCP servers behind one endpoint",
    badgeZh: "统一路由",
    badgeEn: "Router",
    openSource: true,
    transport: "http",
    accentHex: "#0D9488",
    monogram: "1M",
    docsUrl: "https://github.com/samanhappy/mcphub",
    tags: ["1mcp", "mcphub", "aggregator", "gateway", "聚合", "网关"],
    fields: [
      {
        key: "url",
        labelZh: "聚合网关 URL",
        labelEn: "Gateway URL",
        placeholderZh: "例如：http://127.0.0.1:3050/mcp",
        placeholderEn: "e.g. http://127.0.0.1:3050/mcp",
        required: true,
      },
      {
        key: "token",
        labelZh: "Bearer Token（可选）",
        labelEn: "Bearer Token (optional)",
        placeholderZh: "网关开启鉴权时填写",
        placeholderEn: "Required if gateway auth is enabled",
        secret: true,
      },
    ],
    buildSpec: (values) => ({
      type: "http",
      url: values.url.trim(),
      ...(bearerHeaders(values.token)
        ? { headers: bearerHeaders(values.token) }
        : {}),
    }),
    readValues: (server) => ({
      url: typeof server.server?.url === "string" ? server.server.url : "",
      token: readBearerToken(server),
    }),
  },

  // ─── 二、高频精选连接器（对标 Orca + 本土高频） ─────────────────
  {
    id: "connector-github",
    kind: "direct",
    category: "code",
    nameZh: "GitHub",
    nameEn: "GitHub",
    summaryZh: "读取仓库、检索代码、创建/评审 PR 与跟踪 Issues",
    summaryEn: "Browse repos, search code, manage PRs and track Issues",
    badgeZh: "双向",
    badgeEn: "2-Way",
    bidirectional: true,
    openSource: true,
    transport: "stdio",
    accentHex: "#334155",
    monogram: "GH",
    docsUrl: "https://github.com/github/github-mcp-server",
    tags: ["github", "git", "pr", "issue", "repo", "代码"],
    fields: [
      {
        key: "GITHUB_PERSONAL_ACCESS_TOKEN",
        labelZh: "Personal Access Token",
        labelEn: "Personal Access Token",
        placeholderZh: "ghp_... 或 github_pat_...",
        placeholderEn: "ghp_... or github_pat_...",
        required: true,
        secret: true,
      },
    ],
    buildSpec: (values) => ({
      type: "stdio",
      ...createNpx("@modelcontextprotocol/server-github", ["-y"]),
      env: {
        GITHUB_PERSONAL_ACCESS_TOKEN:
          values.GITHUB_PERSONAL_ACCESS_TOKEN.trim(),
      },
    }),
    readValues: (server) => ({
      GITHUB_PERSONAL_ACCESS_TOKEN:
        typeof server.server?.env?.GITHUB_PERSONAL_ACCESS_TOKEN === "string"
          ? server.server.env.GITHUB_PERSONAL_ACCESS_TOKEN
          : "",
    }),
  },
  {
    id: "connector-linear",
    kind: "direct",
    category: "code",
    nameZh: "Linear",
    nameEn: "Linear",
    summaryZh: "同步需求、Issue 状态、项目排期与迭代进度",
    summaryEn: "Sync issues, cycles, projects, and roadmap status",
    transport: "http",
    accentHex: "#4F46E5",
    monogram: "LN",
    docsUrl: "https://linear.app/docs/mcp",
    tags: ["linear", "issue", "project", "需求", "排期"],
    fields: [
      {
        key: "token",
        labelZh: "Linear API Key",
        labelEn: "Linear API Key",
        placeholderZh: "lin_api_...",
        placeholderEn: "lin_api_...",
        required: true,
        secret: true,
      },
    ],
    buildSpec: (values) => ({
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: { Authorization: `Bearer ${values.token.trim()}` },
    }),
    readValues: (server) => ({
      token: readBearerToken(server),
    }),
  },
  {
    id: "connector-figma",
    kind: "direct",
    category: "code",
    nameZh: "Figma",
    nameEn: "Figma",
    summaryZh: "读取设计稿图层、样式变量与组件结构，辅助前端还原",
    summaryEn: "Read design frames, tokens, and components for UI work",
    transport: "http",
    accentHex: "#E11D48",
    monogram: "FG",
    docsUrl: "https://help.figma.com/hc/en-us/articles/32132100833559",
    tags: ["figma", "design", "ui", "设计稿"],
    fields: [
      {
        key: "url",
        labelZh: "Figma MCP URL",
        labelEn: "Figma MCP URL",
        placeholderZh: "例如：http://127.0.0.1:3845/mcp",
        placeholderEn: "e.g. http://127.0.0.1:3845/mcp",
        required: true,
        defaultValue: "http://127.0.0.1:3845/mcp",
      },
    ],
    buildSpec: (values) => ({
      type: "http",
      url: values.url.trim(),
    }),
    readValues: (server) => ({
      url: typeof server.server?.url === "string" ? server.server.url : "",
    }),
  },
  {
    id: "connector-telegram",
    kind: "direct",
    category: "messaging",
    nameZh: "Telegram",
    nameEn: "Telegram",
    summaryZh: "通过 Bot 收发消息、推送任务结果并支持手机端派活",
    summaryEn: "Send updates and receive prompts from mobile via Telegram Bot",
    badgeZh: "双向",
    badgeEn: "2-Way",
    bidirectional: true,
    openSource: true,
    transport: "stdio",
    accentHex: "#0284C7",
    monogram: "TG",
    docsUrl: "https://core.telegram.org/bots/api",
    tags: ["telegram", "bot", "chat", "消息", "手机"],
    fields: [
      {
        key: "TELEGRAM_BOT_TOKEN",
        labelZh: "Bot Token",
        labelEn: "Bot Token",
        placeholderZh: "从 @BotFather 获取",
        placeholderEn: "Obtained from @BotFather",
        required: true,
        secret: true,
      },
    ],
    buildSpec: (values) => ({
      type: "stdio",
      ...createNpx("@chaindead/telegram-mcp", ["-y"]),
      env: { TELEGRAM_BOT_TOKEN: values.TELEGRAM_BOT_TOKEN.trim() },
    }),
    readValues: (server) => ({
      TELEGRAM_BOT_TOKEN:
        typeof server.server?.env?.TELEGRAM_BOT_TOKEN === "string"
          ? server.server.env.TELEGRAM_BOT_TOKEN
          : "",
    }),
  },
  {
    id: "connector-feishu",
    kind: "direct",
    category: "messaging",
    nameZh: "飞书 / Lark",
    nameEn: "Feishu / Lark",
    summaryZh: "读写云文档、多维表格与群聊消息，支持本机长连接协作",
    summaryEn: "Access Docs, Bitable, and group chats over local connection",
    badgeZh: "双向",
    badgeEn: "2-Way",
    bidirectional: true,
    openSource: true,
    transport: "stdio",
    accentHex: "#059669",
    monogram: "飞",
    docsUrl: "https://github.com/larksuite/lark-openapi-mcp",
    tags: ["feishu", "lark", "飞书", "文档", "多维表格", "消息"],
    fields: [
      {
        key: "APP_ID",
        labelZh: "App ID",
        labelEn: "App ID",
        placeholderZh: "cli_...",
        placeholderEn: "cli_...",
        required: true,
      },
      {
        key: "APP_SECRET",
        labelZh: "App Secret",
        labelEn: "App Secret",
        placeholderZh: "飞书开放平台应用密钥",
        placeholderEn: "Feishu / Lark app secret",
        required: true,
        secret: true,
      },
    ],
    buildSpec: (values) => ({
      type: "stdio",
      ...createNpx("@larksuiteoapi/lark-mcp", [
        "-y",
        "mcp",
        "-a",
        values.APP_ID.trim(),
        "-s",
        values.APP_SECRET.trim(),
      ]),
    }),
    readValues: (server) => {
      const args = Array.isArray(server.server?.args) ? server.server.args : [];
      const aIdx = args.indexOf("-a");
      const sIdx = args.indexOf("-s");
      return {
        APP_ID: aIdx >= 0 && typeof args[aIdx + 1] === "string" ? args[aIdx + 1] : "",
        APP_SECRET:
          sIdx >= 0 && typeof args[sIdx + 1] === "string" ? args[sIdx + 1] : "",
      };
    },
  },
  {
    id: "connector-dingtalk",
    kind: "direct",
    category: "messaging",
    nameZh: "钉钉",
    nameEn: "DingTalk",
    summaryZh: "接入钉钉群机器人、待办与知识库通知",
    summaryEn: "Connect DingTalk bots, notifications, and workspace updates",
    badgeZh: "双向",
    badgeEn: "2-Way",
    bidirectional: true,
    transport: "http",
    accentHex: "#0369A1",
    monogram: "钉",
    docsUrl: "https://open.dingtalk.com",
    tags: ["dingtalk", "钉钉", "群消息", "通知", "待办"],
    fields: [
      {
        key: "url",
        labelZh: "DingTalk MCP URL",
        labelEn: "DingTalk MCP URL",
        placeholderZh: "填写钉钉百炼/自托管 MCP 服务地址",
        placeholderEn: "Enter DingTalk MCP server URL",
        required: true,
      },
      {
        key: "token",
        labelZh: "Token（可选）",
        labelEn: "Token (optional)",
        placeholderZh: "鉴权 Token",
        placeholderEn: "Auth token",
        secret: true,
      },
    ],
    buildSpec: (values) => ({
      type: "http",
      url: values.url.trim(),
      ...(bearerHeaders(values.token)
        ? { headers: bearerHeaders(values.token) }
        : {}),
    }),
    readValues: (server) => ({
      url: typeof server.server?.url === "string" ? server.server.url : "",
      token: readBearerToken(server),
    }),
  },
  {
    id: "connector-slack",
    kind: "direct",
    category: "messaging",
    nameZh: "Slack",
    nameEn: "Slack",
    summaryZh: "检索频道讨论、回复线程与同步工作进展",
    summaryEn: "Search channels, reply in threads, and post updates",
    badgeZh: "双向",
    badgeEn: "2-Way",
    bidirectional: true,
    openSource: true,
    transport: "stdio",
    accentHex: "#9333EA",
    monogram: "SL",
    docsUrl: "https://github.com/modelcontextprotocol/servers",
    tags: ["slack", "chat", "channel", "消息", "协作"],
    fields: [
      {
        key: "SLACK_BOT_TOKEN",
        labelZh: "Bot Token",
        labelEn: "Bot Token",
        placeholderZh: "xoxb-...",
        placeholderEn: "xoxb-...",
        required: true,
        secret: true,
      },
      {
        key: "SLACK_TEAM_ID",
        labelZh: "Team ID",
        labelEn: "Team ID",
        placeholderZh: "T01234567",
        placeholderEn: "T01234567",
        required: true,
      },
    ],
    buildSpec: (values) => ({
      type: "stdio",
      ...createNpx("@modelcontextprotocol/server-slack", ["-y"]),
      env: {
        SLACK_BOT_TOKEN: values.SLACK_BOT_TOKEN.trim(),
        SLACK_TEAM_ID: values.SLACK_TEAM_ID.trim(),
      },
    }),
    readValues: (server) => ({
      SLACK_BOT_TOKEN:
        typeof server.server?.env?.SLACK_BOT_TOKEN === "string"
          ? server.server.env.SLACK_BOT_TOKEN
          : "",
      SLACK_TEAM_ID:
        typeof server.server?.env?.SLACK_TEAM_ID === "string"
          ? server.server.env.SLACK_TEAM_ID
          : "",
    }),
  },
  {
    id: "connector-notion",
    kind: "direct",
    category: "docs",
    nameZh: "Notion",
    nameEn: "Notion",
    summaryZh: "查询知识库页面、整理会议纪要并更新数据库条目",
    summaryEn: "Search pages, draft notes, and update Notion databases",
    openSource: true,
    transport: "stdio",
    accentHex: "#52525B",
    monogram: "NT",
    docsUrl: "https://github.com/makenotion/notion-mcp-server",
    tags: ["notion", "docs", "wiki", "知识库", "笔记"],
    fields: [
      {
        key: "OPENAPI_MCP_HEADERS",
        labelZh: "Integration Token",
        labelEn: "Integration Token",
        placeholderZh: "ntn_... 或 secret_...",
        placeholderEn: "ntn_... or secret_...",
        required: true,
        secret: true,
      },
    ],
    buildSpec: (values) => ({
      type: "stdio",
      ...createNpx("@notionhq/notion-mcp-server", ["-y"]),
      env: {
        OPENAPI_MCP_HEADERS: JSON.stringify({
          Authorization: `Bearer ${values.OPENAPI_MCP_HEADERS.trim()}`,
          "Notion-Version": "2022-06-28",
        }),
      },
    }),
    readValues: (server) => {
      const raw = server.server?.env?.OPENAPI_MCP_HEADERS;
      if (typeof raw !== "string") return { OPENAPI_MCP_HEADERS: "" };
      try {
        const parsed = JSON.parse(raw) as { Authorization?: string };
        return {
          OPENAPI_MCP_HEADERS: (parsed.Authorization ?? "")
            .replace(/^Bearer\s+/i, "")
            .trim(),
        };
      } catch {
        return { OPENAPI_MCP_HEADERS: "" };
      }
    },
  },
  {
    id: "connector-google",
    kind: "direct",
    category: "docs",
    nameZh: "Google Workspace",
    nameEn: "Google Workspace",
    summaryZh: "连接 Gmail、日历、Drive 云盘与在线文档表格",
    summaryEn: "Connect Gmail, Calendar, Drive, Docs, and Sheets",
    transport: "http",
    accentHex: "#DC2626",
    monogram: "GW",
    docsUrl: "https://github.com/taylorwilsdon/google_workspace_mcp",
    tags: ["google", "gmail", "calendar", "drive", "docs", "邮件", "日历"],
    fields: [
      {
        key: "url",
        labelZh: "Workspace MCP URL",
        labelEn: "Workspace MCP URL",
        placeholderZh: "例如：http://127.0.0.1:8000/mcp",
        placeholderEn: "e.g. http://127.0.0.1:8000/mcp",
        required: true,
        defaultValue: "http://127.0.0.1:8000/mcp",
      },
      {
        key: "token",
        labelZh: "Token（可选）",
        labelEn: "Token (optional)",
        placeholderZh: "本地 OAuth 无需可留空",
        placeholderEn: "Leave blank for local OAuth",
        secret: true,
      },
    ],
    buildSpec: (values) => ({
      type: "http",
      url: values.url.trim(),
      ...(bearerHeaders(values.token)
        ? { headers: bearerHeaders(values.token) }
        : {}),
    }),
    readValues: (server) => ({
      url: typeof server.server?.url === "string" ? server.server.url : "",
      token: readBearerToken(server),
    }),
  },
  {
    id: "connector-postgres",
    kind: "direct",
    category: "data",
    nameZh: "PostgreSQL",
    nameEn: "PostgreSQL",
    summaryZh: "安全连接数据库做结构查看与只读 SQL 分析",
    summaryEn: "Inspect schemas and run read-only SQL analysis safely",
    openSource: true,
    transport: "stdio",
    accentHex: "#1D4ED8",
    monogram: "PG",
    docsUrl: "https://github.com/modelcontextprotocol/servers",
    tags: ["postgres", "postgresql", "sql", "db", "数据库"],
    fields: [
      {
        key: "url",
        labelZh: "连接字符串",
        labelEn: "Connection URL",
        placeholderZh: "postgresql://readonly:pass@localhost:5432/mydb",
        placeholderEn: "postgresql://readonly:pass@localhost:5432/mydb",
        required: true,
        secret: true,
      },
    ],
    buildSpec: (values) => ({
      type: "stdio",
      ...createNpx("@modelcontextprotocol/server-postgres", [
        "-y",
        values.url.trim(),
      ]),
    }),
    readValues: (server) => {
      const args = Array.isArray(server.server?.args) ? server.server.args : [];
      const found = args.find(
        (a) => typeof a === "string" && a.startsWith("postgres"),
      );
      return { url: typeof found === "string" ? found : "" };
    },
  },
] as const;

export function isZhLocale(lang?: string): boolean {
  return (lang ?? "zh").toLowerCase().startsWith("zh");
}

export function buildDefaultConnectorApps(
  overrides?: Partial<McpApps>,
): McpApps {
  return {
    claude: true,
    codex: true,
    gemini: true,
    antigravity: true,
    opencode: false,
    openclaw: false,
    hermes: false,
    ...overrides,
  };
}

export function getConnectorName(
  connector: ConnectorDefinition,
  lang?: string,
): string {
  return isZhLocale(lang) ? connector.nameZh : connector.nameEn;
}

export function getConnectorSummary(
  connector: ConnectorDefinition,
  lang?: string,
): string {
  return isZhLocale(lang) ? connector.summaryZh : connector.summaryEn;
}

export function getConnectorBadge(
  connector: ConnectorDefinition,
  lang?: string,
): string | undefined {
  return isZhLocale(lang) ? connector.badgeZh : connector.badgeEn;
}

export function getConnectorCategoryLabel(
  id: ConnectorCategoryId,
  lang?: string,
): string {
  const matched = CONNECTOR_CATEGORIES.find((c) => c.id === id);
  if (!matched) return id;
  return isZhLocale(lang) ? matched.labelZh : matched.labelEn;
}

export function countEnabledApps(apps: McpApps | undefined): number {
  if (!apps) return 0;
  return Object.values(apps).filter(Boolean).length;
}
