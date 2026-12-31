import { http, HttpResponse } from "msw";
import type { AppId } from "@/lib/api/types";
import { MODELS_DEV_API_URL } from "@/lib/modelsDev";
import type { McpServer, Provider, Settings } from "@/types";
import {
  addProvider,
  deleteProvider,
  deleteSession,
  getCurrentProviderId,
  getLiveProviderIds,
  getSessionMessages,
  getProviders,
  listProviders,
  listSessions,
  resetProviderState,
  setCurrentProviderId,
  updateProvider,
  updateSortOrder,
  getSettings,
  setSettings,
  getAppConfigDirOverride,
  setAppConfigDirOverrideState,
  getMcpConfig,
  setMcpServerEnabled,
  upsertMcpServer,
  deleteMcpServer,
} from "./state";

const TAURI_ENDPOINT = "http://tauri.local";

const withJson = async <T>(request: Request): Promise<T> => {
  try {
    const body = await request.text();
    if (!body) return {} as T;
    return JSON.parse(body) as T;
  } catch {
    return {} as T;
  }
};

const success = <T>(payload: T) => HttpResponse.json(payload as any);

/** 自动调度的默认设置：关着、影子模式、没有任何运行态。 */
export const defaultRouterSettings = {
  enabled: false,
  shadow: true,
  triggerStatus: "In Progress",
  concurrency: 2,
  dispatchesPerTick: 2,
  dispatchesPerDay: 40,
  judgeCallsPerDay: 200,
  attentionThreshold: 8,
  workerApps: ["claude"],
  agents: [],
  routerAvatar: "",
  maxAttempts: 3,
  stallSeconds: 3600,
  monitorIntervalSeconds: 120,
  needsYouSeconds: 3600,
  trustExitZero: true,
  leaseSeconds: 90,
  cooldownSeconds: 120,
  judgeModel: "jev-latest",
  episodeModel: "",
};

export const handlers = [
  http.post(`${TAURI_ENDPOINT}/task_inbox`, () => success([])),
  http.post(`${TAURI_ENDPOINT}/list_plugins`, () =>
    success({ root: "", plugins: [], errors: [] }),
  ),
  http.post(`${TAURI_ENDPOINT}/net_nodes_list`, () => success([])),
  http.post(`${TAURI_ENDPOINT}/list_tool_installations`, () => success([])),
  http.post(`${TAURI_ENDPOINT}/get_tool_versions`, () => success([])),
  http.post(`${TAURI_ENDPOINT}/take_pending_deeplinks`, () => success([])),
  http.post(`${TAURI_ENDPOINT}/set_window_theme`, () => success(null)),
  http.get(MODELS_DEV_API_URL, () => success({})),
  http.post(`${TAURI_ENDPOINT}/get_migration_result`, () => success(false)),
  http.post(`${TAURI_ENDPOINT}/get_skills_migration_result`, () =>
    success(null),
  ),
  http.post(`${TAURI_ENDPOINT}/list_profiles`, () => success([])),
  http.post(`${TAURI_ENDPOINT}/get_providers`, async ({ request }) => {
    const { app } = await withJson<{ app: AppId }>(request);
    return success(getProviders(app));
  }),

  http.post(`${TAURI_ENDPOINT}/get_current_provider`, async ({ request }) => {
    const { app } = await withJson<{ app: AppId }>(request);
    return success(getCurrentProviderId(app));
  }),

  http.post(
    `${TAURI_ENDPOINT}/update_providers_sort_order`,
    async ({ request }) => {
      const { updates = [], app } = await withJson<{
        updates: { id: string; sortIndex: number }[];
        app: AppId;
      }>(request);
      updateSortOrder(app, updates);
      return success(true);
    },
  ),

  http.post(`${TAURI_ENDPOINT}/update_tray_menu`, () => success(true)),
  // 自动调度：默认是「关着、没有任何运行态」，组件测试想验标记时再按需覆盖。
  http.post(`${TAURI_ENDPOINT}/router_status`, () =>
    success({
      settings: defaultRouterSettings,
      runs: [],
      traces: [],
      today: { dispatches: 0, judgeCalls: 0 },
    }),
  ),
  http.post(`${TAURI_ENDPOINT}/router_settings`, () =>
    success(defaultRouterSettings),
  ),
  http.post(`${TAURI_ENDPOINT}/router_save_settings`, async ({ request }) => {
    const body = await withJson<{ settings: unknown }>(request);
    return success(body.settings ?? defaultRouterSettings);
  }),
  http.post(`${TAURI_ENDPOINT}/bots_list`, () =>
    success(defaultRouterSettings.agents),
  ),
  http.post(`${TAURI_ENDPOINT}/bot_groups_list`, () => success([])),
  http.post(`${TAURI_ENDPOINT}/bot_workspace_status`, () =>
    success({ isGitRepo: false, branch: null, dirtyCount: 0, openTasks: 0 }),
  ),
  http.post(`${TAURI_ENDPOINT}/router_plan`, () => success([])),
  // 指派默认成功；组件测试要验守卫时再按需覆盖。
  http.post(`${TAURI_ENDPOINT}/router_assign_task`, async ({ request }) => {
    const body = await withJson<{ agentId: string | null; start: boolean }>(
      request,
    );
    return success({
      assignees: body.agentId ? [body.agentId] : [],
      started: body.start,
      detail: null,
    });
  }),
  http.post(`${TAURI_ENDPOINT}/router_agent_suggestions`, () => success([])),
  // 工作室：默认给一段「说明 + 完整草稿」，组件测试想验坏 JSON 时再覆盖。
  http.post(`${TAURI_ENDPOINT}/router_agent_draft`, () =>
    success({
      reply: "我先按文档岗收了一版，缺对外承诺的处理方式。",
      draft: {
        id: "",
        name: "文档写手",
        description: "改文档",
        appId: "claude",
        prompt: "",
        model: "",
        arguments: [],
        outcome: "交付改动过的文档",
        boundary: "不动代码",
        askUserWhen: ["涉及对外承诺"],
        steps: ["读卡", "改写"],
        constraints: ["不删结论"],
        completion: { result: "改完", evidence: ["列出章节"] },
      },
    }),
  ),
  // 手动「开始会话」的指令由 Rust 侧生成；这里给一个已转义的样例。
  http.post(`${TAURI_ENDPOINT}/task_session_arguments`, () =>
    success("'读 backlog/tasks/TASK-1.md 这张任务卡，完成任务。'"),
  ),
  // 调度模型的下拉要读网关目录；默认给一份空目录，组件测试想验选项时再覆盖。
  http.post(`${TAURI_ENDPOINT}/get_gateway_catalog`, () =>
    success({ revision: 0, suppliers: [], policies: [], groups: [] }),
  ),

  http.post(`${TAURI_ENDPOINT}/get_opencode_live_provider_ids`, () =>
    success(getLiveProviderIds("opencode")),
  ),

  http.post(`${TAURI_ENDPOINT}/get_openclaw_live_provider_ids`, () =>
    success(getLiveProviderIds("openclaw")),
  ),

  http.post(`${TAURI_ENDPOINT}/get_openclaw_default_model`, () =>
    success({ primary: null, fallback: [] }),
  ),

  http.post(`${TAURI_ENDPOINT}/scan_openclaw_config_health`, () => success([])),

  http.post(`${TAURI_ENDPOINT}/switch_provider`, async ({ request }) => {
    const { id, app } = await withJson<{ id: string; app: AppId }>(request);
    const providers = listProviders(app);
    if (!providers[id]) {
      return HttpResponse.json(false, { status: 404 });
    }
    setCurrentProviderId(app, id);
    return success(true);
  }),

  http.post(`${TAURI_ENDPOINT}/add_provider`, async ({ request }) => {
    const { provider, app } = await withJson<{
      provider: Provider & { id?: string };
      app: AppId;
    }>(request);

    const newId = provider.id ?? `mock-${Date.now()}`;
    addProvider(app, { ...provider, id: newId });
    return success(true);
  }),

  // 编辑器显示：测试里没有真实的 live 文件，关键字段直接取这一行（等于切到它之后的
  // 样子），不列出不生效的字段。
  http.post(
    `${TAURI_ENDPOINT}/get_provider_editor_view`,
    async ({ request }) => {
      const { settingsConfig = {} } = await withJson<{
        settingsConfig?: Record<string, unknown>;
      }>(request);
      return success({ settings: settingsConfig, inactive: [] });
    },
  ),

  http.post(`${TAURI_ENDPOINT}/update_provider`, async ({ request }) => {
    const { provider, app } = await withJson<{
      provider: Provider;
      app: AppId;
    }>(request);
    updateProvider(app, provider);
    return success(true);
  }),

  http.post(`${TAURI_ENDPOINT}/delete_provider`, async ({ request }) => {
    const { id, app } = await withJson<{ id: string; app: AppId }>(request);
    deleteProvider(app, id);
    return success(true);
  }),

  http.post(`${TAURI_ENDPOINT}/remove_provider_from_live_config`, () =>
    success(true),
  ),

  http.post(`${TAURI_ENDPOINT}/import_default_config`, async () => {
    resetProviderState();
    return success(true);
  }),

  http.post(`${TAURI_ENDPOINT}/open_external`, () => success(true)),

  http.post(`${TAURI_ENDPOINT}/list_sessions`, () => success(listSessions())),

  http.post(`${TAURI_ENDPOINT}/get_session_messages`, async ({ request }) => {
    const { providerId, sourcePath } = await withJson<{
      providerId: string;
      sourcePath: string;
    }>(request);
    return success(getSessionMessages(providerId, sourcePath));
  }),

  http.post(`${TAURI_ENDPOINT}/delete_session`, async ({ request }) => {
    const { providerId, sessionId, sourcePath } = await withJson<{
      providerId: string;
      sessionId: string;
      sourcePath: string;
    }>(request);
    return success(deleteSession(providerId, sessionId, sourcePath));
  }),

  http.post(`${TAURI_ENDPOINT}/delete_sessions`, async ({ request }) => {
    const { items = [] } = await withJson<{
      items?: {
        providerId: string;
        sessionId: string;
        sourcePath: string;
      }[];
    }>(request);

    return success(
      items.map((item) => ({
        providerId: item.providerId,
        sessionId: item.sessionId,
        sourcePath: item.sourcePath,
        success: deleteSession(
          item.providerId,
          item.sessionId,
          item.sourcePath,
        ),
      })),
    );
  }),

  // MCP APIs
  http.post(`${TAURI_ENDPOINT}/get_mcp_config`, async ({ request }) => {
    const { app } = await withJson<{ app: AppId }>(request);
    return success(getMcpConfig(app));
  }),

  http.post(`${TAURI_ENDPOINT}/import_mcp_from_claude`, () => success(1)),
  http.post(`${TAURI_ENDPOINT}/import_mcp_from_codex`, () => success(1)),
  http.post(`${TAURI_ENDPOINT}/resync_mcp_to_apps`, async ({ request }) => {
    const { apps } = await withJson<{ apps?: AppId[] | null }>(request);
    const targets = apps?.length
      ? apps
      : [
          "claude",
          "codex",
          "gemini",
          "grokbuild",
          "opencode",
          "hermes",
          "mcode",
        ];
    return success(targets.map((app) => ({ app, ok: true })));
  }),

  // Skills / 用量：新加的只读或重投影命令，测试里默认都成功
  http.post(`${TAURI_ENDPOINT}/resync_skills_to_apps`, () => success([])),
  http.post(`${TAURI_ENDPOINT}/get_phi_skills_dir`, () =>
    success("/home/test/.phi/skills"),
  ),
  http.post(`${TAURI_ENDPOINT}/open_phi_skills_dir`, () => success(true)),
  http.post(`${TAURI_ENDPOINT}/get_session_usage_last_sync`, () =>
    success(null),
  ),

  http.post(`${TAURI_ENDPOINT}/set_mcp_enabled`, async ({ request }) => {
    const { app, id, enabled } = await withJson<{
      app: AppId;
      id: string;
      enabled: boolean;
    }>(request);
    setMcpServerEnabled(app, id, enabled);
    return success(true);
  }),

  http.post(
    `${TAURI_ENDPOINT}/upsert_mcp_server_in_config`,
    async ({ request }) => {
      const { app, id, spec } = await withJson<{
        app: AppId;
        id: string;
        spec: McpServer;
      }>(request);
      upsertMcpServer(app, id, spec);
      return success(true);
    },
  ),

  http.post(
    `${TAURI_ENDPOINT}/delete_mcp_server_in_config`,
    async ({ request }) => {
      const { app, id } = await withJson<{ app: AppId; id: string }>(request);
      deleteMcpServer(app, id);
      return success(true);
    },
  ),

  http.post(`${TAURI_ENDPOINT}/restart_app`, () => success(true)),

  http.post(`${TAURI_ENDPOINT}/get_settings`, () => success(getSettings())),

  http.post(`${TAURI_ENDPOINT}/check_env_conflicts`, () => success([])),

  http.post(`${TAURI_ENDPOINT}/save_settings`, async ({ request }) => {
    const { settings } = await withJson<{ settings: Settings }>(request);
    setSettings(settings);
    return success(true);
  }),

  http.post(
    `${TAURI_ENDPOINT}/set_app_config_dir_override`,
    async ({ request }) => {
      const { path } = await withJson<{ path: string | null }>(request);
      setAppConfigDirOverrideState(path ?? null);
      return success(true);
    },
  ),

  http.post(`${TAURI_ENDPOINT}/get_app_config_dir_override`, () =>
    success(getAppConfigDirOverride()),
  ),

  http.post(
    `${TAURI_ENDPOINT}/apply_claude_plugin_config`,
    async ({ request }) => {
      const { official } = await withJson<{ official: boolean }>(request);
      setSettings({ enableClaudePluginIntegration: !official });
      return success(true);
    },
  ),

  http.post(`${TAURI_ENDPOINT}/apply_claude_onboarding_skip`, () =>
    success(true),
  ),

  http.post(`${TAURI_ENDPOINT}/clear_claude_onboarding_skip`, () =>
    success(true),
  ),

  http.post(`${TAURI_ENDPOINT}/get_config_dir`, async ({ request }) => {
    const { app } = await withJson<{ app: AppId }>(request);
    return success(app === "claude" ? "/default/claude" : "/default/codex");
  }),

  http.post(`${TAURI_ENDPOINT}/is_portable_mode`, () => success(false)),

  http.post(
    `${TAURI_ENDPOINT}/select_config_directory`,
    async ({ request }) => {
      const { defaultPath, default_path } = await withJson<{
        defaultPath?: string;
        default_path?: string;
      }>(request);
      const initial = defaultPath ?? default_path;
      return success(initial ? `${initial}/picked` : "/mock/selected-dir");
    },
  ),

  http.post(`${TAURI_ENDPOINT}/pick_directory`, async ({ request }) => {
    const { defaultPath, default_path } = await withJson<{
      defaultPath?: string;
      default_path?: string;
    }>(request);
    const initial = defaultPath ?? default_path;
    return success(initial ? `${initial}/picked` : "/mock/selected-dir");
  }),

  http.post(`${TAURI_ENDPOINT}/open_file_dialog`, () =>
    success("/mock/import-settings.json"),
  ),

  http.post(
    `${TAURI_ENDPOINT}/import_config_from_file`,
    async ({ request }) => {
      const { filePath } = await withJson<{ filePath: string }>(request);
      if (!filePath) {
        return success({ success: false, message: "Missing file" });
      }
      setSettings({ language: "en" });
      return success({ success: true, backupId: "backup-123" });
    },
  ),

  http.post(`${TAURI_ENDPOINT}/export_config_to_file`, async ({ request }) => {
    const { filePath } = await withJson<{ filePath: string }>(request);
    if (!filePath) {
      return success({ success: false, message: "Invalid destination" });
    }
    return success({ success: true, filePath });
  }),

  http.post(`${TAURI_ENDPOINT}/save_file_dialog`, () =>
    success("/mock/export-settings.json"),
  ),

  // Sync current providers live (no-op success)
  http.post(`${TAURI_ENDPOINT}/sync_current_providers_live`, () =>
    success({ success: true }),
  ),

  http.post(`${TAURI_ENDPOINT}/get_pi_current_state`, () =>
    success({
      enabledProviderIds: [],
      defaultProviderId: null,
    }),
  ),

  // Proxy status (for SettingsPage / ProxyPanel hooks)
  http.post(`${TAURI_ENDPOINT}/get_proxy_status`, () =>
    success({
      running: false,
      address: "127.0.0.1",
      port: 0,
      active_connections: 0,
      total_requests: 0,
      success_requests: 0,
      failed_requests: 0,
      success_rate: 0,
      uptime_seconds: 0,
      current_provider: null,
      current_provider_id: null,
      last_request_at: null,
      last_error: null,
      failover_count: 0,
      active_targets: [],
    }),
  ),

  http.post(`${TAURI_ENDPOINT}/get_direct_provider`, () => success(null)),

  http.post(`${TAURI_ENDPOINT}/get_proxy_stack`, () =>
    success({ active: false, members: [] }),
  ),

  http.post(`${TAURI_ENDPOINT}/set_proxy_stack_member`, () => success(null)),

  http.post(`${TAURI_ENDPOINT}/restart_codex_app_server_daemon`, () =>
    success("restarted"),
  ),

  http.post(`${TAURI_ENDPOINT}/acknowledge_codex_stale_clients`, () =>
    success(null),
  ),

  http.post(`${TAURI_ENDPOINT}/get_proxy_takeover_status`, () =>
    success({
      claude: false,
      codex: false,
      gemini: false,
      grokbuild: false,
    }),
  ),

  http.post(`${TAURI_ENDPOINT}/is_live_takeover_active`, () => success(false)),

  // Failover / circuit breaker defaults
  http.post(`${TAURI_ENDPOINT}/get_auto_failover_enabled`, () =>
    success(false),
  ),
  http.post(`${TAURI_ENDPOINT}/get_failover_queue`, () => success([])),

  // 模式行：默认都在直连，直连那家就是当前供应商
  http.post(`${TAURI_ENDPOINT}/get_app_mode`, async ({ request }) => {
    const { appType } = await withJson<{ appType: AppId }>(request);
    return success({
      mode: "direct",
      attached: false,
      routeProviderId: null,
      directProviderId: getCurrentProviderId(appType) || null,
    });
  }),
  http.post(`${TAURI_ENDPOINT}/set_proxy_route`, () => success(null)),
  http.post(`${TAURI_ENDPOINT}/take_startup_attach_failures`, () =>
    success([]),
  ),
  http.post(`${TAURI_ENDPOINT}/take_tray_navigation`, () => success(null)),
  http.post(`${TAURI_ENDPOINT}/tray_app_page_seen`, () => success(null)),
  http.post(`${TAURI_ENDPOINT}/get_available_providers_for_failover`, () =>
    success([]),
  ),
  http.post(`${TAURI_ENDPOINT}/add_to_failover_queue`, () => success(true)),
  http.post(`${TAURI_ENDPOINT}/remove_from_failover_queue`, () =>
    success(true),
  ),
  http.post(`${TAURI_ENDPOINT}/reorder_failover_queue`, () => success(true)),
  http.post(`${TAURI_ENDPOINT}/set_failover_item_enabled`, () => success(true)),

  http.post(`${TAURI_ENDPOINT}/get_circuit_breaker_config`, () =>
    success({
      failureThreshold: 3,
      successThreshold: 2,
      timeoutSeconds: 60,
      errorRateThreshold: 50,
      minRequests: 5,
    }),
  ),
  http.post(`${TAURI_ENDPOINT}/update_circuit_breaker_config`, () =>
    success(true),
  ),
  http.post(`${TAURI_ENDPOINT}/get_provider_health`, () =>
    success({
      provider_id: "mock-provider",
      app_type: "claude",
      is_healthy: true,
      consecutive_failures: 0,
      last_success_at: null,
      last_failure_at: null,
      last_error: null,
      updated_at: new Date().toISOString(),
    }),
  ),
  http.post(`${TAURI_ENDPOINT}/reset_circuit_breaker`, () => success(true)),
  http.post(`${TAURI_ENDPOINT}/get_circuit_breaker_stats`, () => success(null)),

  // 侧栏：今日花费、授权中心提醒；「应用」页：Claude Desktop 接入状态
  http.post(`${TAURI_ENDPOINT}/get_usage_summary`, () =>
    success({
      totalRequests: 0,
      totalCost: "0",
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheCreationTokens: 0,
      totalCacheReadTokens: 0,
      successRate: 0,
      realTotalTokens: 0,
      cacheHitRate: 0,
    }),
  ),
  // 会话阅读页头部：没有导入过用量时不显示
  http.post(`${TAURI_ENDPOINT}/get_session_usage_summary`, () =>
    success({
      totalRequests: 0,
      totalCost: "0",
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheCreationTokens: 0,
      totalCacheReadTokens: 0,
      successRate: 0,
      realTotalTokens: 0,
      cacheHitRate: 0,
    }),
  ),
  http.post(`${TAURI_ENDPOINT}/auth_get_status`, async ({ request }) => {
    const { authProvider } = await withJson<{ authProvider: string }>(request);
    return success({
      provider: authProvider,
      authenticated: false,
      default_account_id: null,
      accounts: [],
    });
  }),
  // 应用页页头的「提示词：X ›」会读各应用的提示词列表
  http.post(`${TAURI_ENDPOINT}/get_prompts`, () => success({})),
  http.post(
    `${TAURI_ENDPOINT}/get_prompt_file_location`,
    async ({ request }) => {
      const { app } = await withJson<{ app: AppId }>(request);
      const file =
        app === "claude"
          ? "CLAUDE.md"
          : app === "gemini"
            ? "GEMINI.md"
            : app === "hermes"
              ? "SOUL.md"
              : "AGENTS.md";
      return success({
        path: `/home/test/.${app}/${file}`,
        displayPath: `~/.${app}/${file}`,
      });
    },
  ),
  http.post(`${TAURI_ENDPOINT}/get_claude_desktop_status`, () =>
    success({
      supported: true,
      configured: false,
      proxyRunning: false,
      staleRawModels: false,
      missingRouteMappings: false,
      gatewayTokenConfigured: false,
    }),
  ),
  http.post(`${TAURI_ENDPOINT}/get_hermes_memory`, async ({ request }) => {
    const { kind } = await withJson<{ kind: string }>(request);
    return success(kind === "user" ? "user profile" : "agent notes");
  }),
  http.post(`${TAURI_ENDPOINT}/bot_node_identity`, () =>
    success({
      nodeId: "node-local-test",
      displayName: "local-mac",
      platform: "macos",
      arch: "aarch64",
      protocolVersion: 1,
    }),
  ),
  http.post(`${TAURI_ENDPOINT}/bot_engine_catalog`, () =>
    success([
      {
        id: "claude",
        label: "Claude Code",
        activeModel: "claude-sonnet-4-5",
        availableModels: ["claude-sonnet-4-5"],
        configured: true,
        nodeId: "node-local-test",
      },
      {
        id: "codex",
        label: "Codex",
        activeModel: "GLM-5.3-Flash",
        availableModels: ["GLM-5.3-Flash"],
        configured: true,
        nodeId: "node-local-test",
      },
      {
        id: "gemini",
        label: "Gemini CLI",
        activeModel: null,
        availableModels: [],
        configured: false,
        nodeId: "node-local-test",
      },
      {
        id: "antigravity",
        label: "Antigravity",
        activeModel: null,
        availableModels: [],
        configured: false,
        nodeId: "node-local-test",
      },
      {
        id: "opencode",
        label: "OpenCode",
        activeModel: null,
        availableModels: [],
        configured: false,
        nodeId: "node-local-test",
      },
    ]),
  ),
  http.post(`${TAURI_ENDPOINT}/router_agent_models`, () =>
    success({
      models: [],
      overridable: true,
    }),
  ),
  http.post(`${TAURI_ENDPOINT}/get_hermes_memory_limits`, () =>
    success({
      memory: 2200,
      user: 1375,
      memoryEnabled: true,
      userEnabled: true,
    }),
  ),
];
