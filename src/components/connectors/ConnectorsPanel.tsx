import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  Activity,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Square,
  Trash2,
  Unplug,
  Webhook,
  X,
} from "lucide-react";
import { toast } from "@/lib/toast";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { PageHeaderBackButton } from "@/components/shell/PageHeaderBackButton";
import { APP_DISPLAY_NAME } from "@/components/shell/AppGlyph";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  useAllMcpServers,
  useDeleteMcpServer,
  useUpsertMcpServer,
} from "@/hooks/useMcp";
import { useQueryClient } from "@tanstack/react-query";
import { MCP_APP_IDS, type McpAppId } from "@/config/appConfig";
import {
  CONNECTOR_CATALOG,
  CONNECTOR_CATEGORIES,
  buildDefaultConnectorApps,
  countEnabledApps,
  getConnectorBadge,
  getConnectorCategoryLabel,
  getConnectorName,
  getConnectorSummary,
  isZhLocale,
  type ConnectorCategoryId,
  type ConnectorDefinition,
} from "@/config/connectors";
import { extractErrorMessage } from "@/utils/errorUtils";
import {
  connectorsApi,
  type GhAuthStatus,
  type InboundChannel,
  type InboundRouteConfig,
  type InboundRouteRule,
  type InboundRouterStatus,
  type OpenConnectorStatus,
  type RemoteToolsResult,
} from "@/lib/api/connectors";
import { botsApi, type BotGroup } from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import { copyText } from "@/lib/clipboard";
import type { McpApps, McpServer } from "@/types";
import { cn } from "@/lib/utils";
import { EmbeddedConnectorCatalog } from "./EmbeddedConnectorCatalog";
import { ConnectorLogo } from "./ConnectorLogo";

const QUICK_ENABLE_APPS: readonly McpAppId[] = [
  "claude",
  "codex",
  "gemini",
  "antigravity",
  "opencode",
  "hermes",
] as const;

export interface ConnectorsPanelProps {
  /** 工具箱共用页头页签 */
  tabs?: ReactNode;
  /** 从应用页下钻进来时的返回入口 */
  onBack?: () => void;
  /** 写入进行中锁住导航，避免中途切走 */
  onBusyChange?: (busy: boolean) => void;
}

export function ConnectorsPanel({
  tabs,
  onBack,
  onBusyChange,
}: ConnectorsPanelProps) {
  const { t, i18n } = useTranslation();
  const zh = isZhLocale(i18n.language);
  const queryClient = useQueryClient();
  const { data: servers = {}, isLoading } = useAllMcpServers();
  const upsertMutation = useUpsertMcpServer();
  const deleteMutation = useDeleteMcpServer();
  const [ghAuth, setGhAuth] = useState<GhAuthStatus | null>(null);
  const [oauthBusyId, setOauthBusyId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void connectorsApi
      .detectGhAuth()
      .then((res) => {
        if (active) setGhAuth(res);
      })
      .catch(() => {
        if (active) setGhAuth(null);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleConnectGithubViaGh = async () => {
    setOauthBusyId("connector-github");
    try {
      const account = await connectorsApi.connectGithubViaGh();
      await queryClient.invalidateQueries({ queryKey: ["mcp", "all"] });
      toast.success(
        zh
          ? `已自动复用本机 gh 登录态（${account}）连接 GitHub`
          : `Connected GitHub via local gh auth (${account})`,
      );
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setOauthBusyId(null);
    }
  };

  const handleOneClickOAuth = async (connector: ConnectorDefinition) => {
    setOauthBusyId(connector.id);
    try {
      const dcrUrl =
        connector.id === "connector-linear"
          ? "https://mcp.linear.app/mcp"
          : connector.id === "connector-notion"
            ? "https://mcp.notion.com/mcp"
            : null;
      if (dcrUrl) {
        const res = await connectorsApi.startMcpDcrOAuth(connector.id, dcrUrl);
        if (res.started) {
          toast.success(res.message);
          return;
        }
      }
      const provider = connector.id.replace("connector-", "");
      const brokerRes = await connectorsApi.startBrokerOAuth(provider);
      if (brokerRes.started) {
        toast.success(brokerRes.message);
      } else {
        toast.info(brokerRes.message);
      }
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setOauthBusyId(null);
    }
  };

  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<ConnectorCategoryId>("all");
  const [editing, setEditing] = useState<ConnectorDefinition | null>(null);
  const [disconnecting, setDisconnecting] =
    useState<ConnectorDefinition | null>(null);
  const [ocStatus, setOcStatus] = useState<OpenConnectorStatus | null>(null);
  const [ocBusy, setOcBusy] = useState(false);
  const [inboundOpen, setInboundOpen] = useState(false);
  const [toolsPreview, setToolsPreview] = useState<{
    connector: ConnectorDefinition;
    loading: boolean;
    result: RemoteToolsResult | null;
  } | null>(null);

  const ocConfiguredUrl =
    typeof servers["connector-openconnector"]?.server?.url === "string"
      ? servers["connector-openconnector"].server.url
      : undefined;

  const openRemoteTools = async (connector: ConnectorDefinition) => {
    const existing = servers[connector.id];
    const url =
      typeof existing?.server?.url === "string"
        ? existing.server.url
        : ocConfiguredUrl ?? "http://127.0.0.1:3000/mcp";
    const rawAuth = existing?.server?.headers?.Authorization;
    const token =
      typeof rawAuth === "string"
        ? rawAuth.replace(/^Bearer\s+/i, "").trim()
        : undefined;
    setToolsPreview({ connector, loading: true, result: null });
    try {
      const result = await connectorsApi.listRemoteTools(url, token);
      setToolsPreview({ connector, loading: false, result });
    } catch (error) {
      setToolsPreview({
        connector,
        loading: false,
        result: {
          url,
          ok: false,
          total: 0,
          tools: [],
          detail: extractErrorMessage(error),
        },
      });
    }
  };

  const refreshOpenConnector = async (url?: string, notify = false) => {
    setOcBusy(true);
    try {
      const next = await connectorsApi.openConnectorStatus(url ?? ocConfiguredUrl);
      setOcStatus(next);
      if (notify) {
        if (next.reachable) {
          toast.success(next.message);
        } else {
          toast.error(next.message);
        }
      }
    } catch (error) {
      if (notify) {
        toast.error(extractErrorMessage(error));
      }
    } finally {
      setOcBusy(false);
    }
  };

  useEffect(() => {
    void refreshOpenConnector(ocConfiguredUrl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ocConfiguredUrl]);

  const handleStartOpenConnector = async () => {
    setOcBusy(true);
    try {
      const next = await connectorsApi.openConnectorStart(3000);
      setOcStatus(next);
      if (next.reachable || next.managedRunning) {
        toast.success(next.message);
      } else {
        toast.info(next.message);
      }
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setOcBusy(false);
    }
  };

  const handleStopOpenConnector = async () => {
    setOcBusy(true);
    try {
      const next = await connectorsApi.openConnectorStop();
      setOcStatus(next);
      toast.success(zh ? "已停止托管的 OpenConnector" : "Stopped managed OpenConnector");
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setOcBusy(false);
    }
  };

  const connectedCount = useMemo(
    () => CONNECTOR_CATALOG.filter((item) => Boolean(servers[item.id])).length,
    [servers],
  );

  const filteredConnectors = useMemo(() => {
    const q = query.trim().toLowerCase();
    return CONNECTOR_CATALOG.filter((item) => {
      const isConnected = Boolean(servers[item.id]);
      if (category === "connected" && !isConnected) return false;
      if (
        category !== "all" &&
        category !== "connected" &&
        item.category !== category
      ) {
        return false;
      }
      if (!q) return true;
      return (
        item.nameZh.toLowerCase().includes(q) ||
        item.nameEn.toLowerCase().includes(q) ||
        item.summaryZh.toLowerCase().includes(q) ||
        item.summaryEn.toLowerCase().includes(q) ||
        item.tags.some((tag) => tag.toLowerCase().includes(q))
      );
    });
  }, [category, query, servers]);

  const directConnectors = useMemo(
    () => filteredConnectors.filter((c) => c.kind === "direct"),
    [filteredConnectors],
  );

  const handleConfirmDisconnect = async () => {
    if (!disconnecting) return;
    const target = disconnecting;
    onBusyChange?.(true);
    try {
      await deleteMutation.mutateAsync(target.id);
      toast.success(
        t("connectors.disconnectedToast", {
          name: getConnectorName(target, i18n.language),
        }),
      );
      setDisconnecting(null);
    } catch (error) {
      toast.error(
        t("connectors.disconnectFailed", {
          error: extractErrorMessage(error),
        }),
      );
    } finally {
      onBusyChange?.(false);
    }
  };

  const renderCard = (connector: ConnectorDefinition) => {
    const existing = servers[connector.id];
    const connected = Boolean(existing);
    const enabledCount = countEnabledApps(existing?.apps);
    const badge = getConnectorBadge(connector, i18n.language);

    const isOc = connector.id === "connector-openconnector";
    const ocOffline = isOc && connected && ocStatus !== null && !ocStatus.reachable;
    const ocOnline = isOc && connected && ocStatus?.reachable === true;
    const ocConsoleUrl = (ocConfiguredUrl ?? "http://127.0.0.1:3000/mcp").replace(
      /\/mcp\/?$/i,
      "/",
    );
    const dockerCmd =
      'docker run -d --name open-connector -p 127.0.0.1:3000:3000 -v open-connector-data:/app/data -e OOMOL_CONNECT_ADMIN_TOKEN="change-me-admin" -e OOMOL_CONNECT_ENCRYPTION_KEY="change-me-32-chars-minimum-key!!" ghcr.io/oomol-lab/open-connector:latest';

    return (
      <div
        key={connector.id}
        className={cn(
          "flex flex-col gap-3 rounded-panel border bg-surface p-3.5 transition-colors",
          ocOffline
            ? "border-warning"
            : connected
              ? "border-action"
              : "border-border hover:border-fg-3",
        )}
      >
        <div className="flex items-start gap-3">
          <ConnectorLogo
            id={connector.id}
            name={getConnectorName(connector, i18n.language)}
            homepageUrl={connector.docsUrl}
            monogram={connector.monogram}
            accentHex={connector.accentHex}
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-[13.5px] font-semibold text-fg-1">
                {getConnectorName(connector, i18n.language)}
              </span>
              {connected ? (
                ocOffline ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-[10.5px] font-medium text-warning-text">
                    <span className="h-1.5 w-1.5 rounded-full bg-warning" />
                    {zh ? "已配置 · 未在线" : "Configured · Offline"}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full bg-success-soft px-2 py-0.5 text-[10.5px] font-medium text-success-text">
                    <span className="h-1.5 w-1.5 rounded-full bg-success" />
                    {ocOnline
                      ? zh
                        ? "在线 · 已连接"
                        : "Online · Connected"
                      : t("connectors.statusConnected")}
                  </span>
                )
              ) : (
                badge && (
                  <span className="rounded-full bg-subtle px-2 py-0.5 text-[10.5px] font-medium text-fg-2">
                    {badge}
                  </span>
                )
              )}
            </div>
            <p className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-fg-2">
              {getConnectorSummary(connector, i18n.language)}
            </p>
          </div>
        </div>

        {isOc && ocStatus && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-subtle px-2.5 py-1.5 text-[11px]">
            <span className="flex min-w-0 items-center gap-1.5 text-fg-2">
              <span
                className={cn(
                  "h-1.5 w-1.5 shrink-0 rounded-full",
                  ocStatus.reachable
                    ? "bg-success"
                    : ocStatus.managedRunning
                      ? "bg-warning"
                      : "bg-fg-3",
                )}
              />
              <span className="truncate">{ocStatus.message}</span>
            </span>
            <span className="flex shrink-0 flex-wrap items-center gap-1">
              <button
                type="button"
                disabled={ocBusy}
                onClick={() => void refreshOpenConnector(undefined, true)}
                className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-surface px-2 text-[11px] text-fg-2 hover:text-fg-1 disabled:opacity-50"
              >
                <RefreshCw className={cn("h-3 w-3", ocBusy && "animate-spin")} />
                {zh ? "探测" : "Probe"}
              </button>
              {ocStatus.reachable ? (
                <>
                  <button
                    type="button"
                    onClick={() => void openRemoteTools(connector)}
                    className="inline-flex h-6 items-center gap-1 rounded-md border border-action bg-action-soft px-2 text-[11px] font-medium text-action"
                  >
                    {zh ? "浏览工具" : "Browse Tools"}
                  </button>
                  <a
                    href={ocConsoleUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-surface px-2 text-[11px] text-fg-2 hover:text-fg-1"
                  >
                    <ExternalLink className="h-3 w-3" />
                    {zh ? "控制台" : "Console"}
                  </a>
                </>
              ) : ocStatus.managedRunning ? (
                <button
                  type="button"
                  disabled={ocBusy}
                  onClick={() => void handleStopOpenConnector()}
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-surface px-2 text-[11px] text-danger-text hover:bg-danger-soft disabled:opacity-50"
                >
                  <Square className="h-2.5 w-2.5" />
                  {zh ? "停止" : "Stop"}
                </button>
              ) : ocStatus.installed ? (
                <button
                  type="button"
                  disabled={ocBusy}
                  onClick={() => void handleStartOpenConnector()}
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-action bg-action-soft px-2 text-[11px] font-medium text-action disabled:opacity-50"
                >
                  <Play className="h-2.5 w-2.5" />
                  {zh ? "一键启动" : "Start"}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    void copyText(dockerCmd);
                    toast.success(
                      zh
                        ? "已复制 Docker 启动命令，在终端运行后再点「探测」"
                        : "Docker command copied. Run it, then click Probe.",
                    );
                  }}
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-action bg-action-soft px-2 text-[11px] font-medium text-action"
                >
                  <Copy className="h-3 w-3" />
                  {zh ? "复制 Docker 启动命令" : "Copy Docker Command"}
                </button>
              )}
            </span>
          </div>
        )}

        <div className="mt-auto flex items-center justify-between gap-2 pt-1">
          <span className="truncate text-[11px] text-fg-3">
            {connected
              ? t("connectors.syncedApps", { count: enabledCount })
              : connector.kind === "hub"
                ? t("connectors.hubHint")
                : connector.transport.toUpperCase()}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {connected ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-[12px]"
                  onClick={() => setEditing(connector)}
                >
                  {t("connectors.configure")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-[12px] text-danger-text hover:text-danger-text"
                  onClick={() => setDisconnecting(connector)}
                >
                  <Unplug className="me-1 h-3.5 w-3.5" />
                  {t("connectors.disconnect")}
                </Button>
              </>
            ) : (
              <>
                {connector.id === "connector-github" && ghAuth?.loggedIn && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={oauthBusyId === connector.id}
                    className="h-7 px-2.5 text-[11.5px] border-action text-action"
                    onClick={() => void handleConnectGithubViaGh()}
                  >
                    {zh
                      ? `复用 gh (${ghAuth.account ?? "已登录"})`
                      : `Use gh (${ghAuth.account ?? "auth"})`}
                  </Button>
                )}
                {(connector.id === "connector-linear" ||
                  connector.id === "connector-notion" ||
                  connector.id === "connector-figma" ||
                  connector.id === "connector-slack" ||
                  connector.id === "connector-google") && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={oauthBusyId === connector.id}
                    className="h-7 px-2.5 text-[11.5px] border-action text-action"
                    onClick={() => void handleOneClickOAuth(connector)}
                  >
                    {zh ? "浏览器授权" : "Sign In"}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  className="h-7 px-3 text-[12px]"
                  onClick={() => setEditing(connector)}
                >
                  <Plug className="me-1 h-3.5 w-3.5" />
                  {t("connectors.connect")}
                </Button>
              </>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AppPageHeader
        title={tabs ?? t("connectors.title")}
        leading={onBack ? <PageHeaderBackButton onClick={onBack} /> : undefined}
        actions={
          <span className="inline-flex items-center gap-1.5 rounded-full bg-subtle px-2.5 py-1 text-[11.5px] font-medium tabular-nums text-fg-2">
            <Plug className="h-3.5 w-3.5 text-action" />
            {t("connectors.connectedSummary", { count: connectedCount })}
          </span>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto flex max-w-5xl flex-col gap-5">
          {/* 内嵌全量 OpenConnector 目录（免 Docker，自动拉起，开箱即看 1,500+ 连接器） */}
          <EmbeddedConnectorCatalog />

          {/* 顶部说明与搜索过滤 */}
          <div className="flex flex-col gap-3">
            <p className="text-[12.5px] leading-relaxed text-fg-2">
              {t("connectors.subtitle")}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[220px] flex-1 sm:max-w-xs">
                <Search className="pointer-events-none absolute start-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t("connectors.searchPlaceholder")}
                  aria-label={t("connectors.searchPlaceholder")}
                  className="h-8 rounded-control border-border bg-surface ps-8 pe-8 text-[12.5px]"
                />
                {query && (
                  <button
                    type="button"
                    aria-label={t("common.clear")}
                    onClick={() => setQuery("")}
                    className="absolute end-2 top-1/2 -translate-y-1/2 text-fg-3 hover:text-fg-1"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1">
                {CONNECTOR_CATEGORIES.map((cat) => {
                  const active = category === cat.id;
                  const label = getConnectorCategoryLabel(
                    cat.id,
                    i18n.language,
                  );
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      onClick={() => setCategory(cat.id)}
                      className={cn(
                        "rounded-full px-2.5 py-1 text-[11.5px] font-medium transition-colors",
                        active
                          ? "bg-action text-action-fg"
                          : "bg-subtle text-fg-2 hover:text-fg-1",
                      )}
                    >
                      {label}
                      {cat.id === "connected" && connectedCount > 0 && (
                        <span className="ms-1 tabular-nums opacity-85">
                          {connectedCount}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {isLoading ? (
            <div className="py-12 text-center text-[12.5px] text-fg-3">
              {t("common.loading")}
            </div>
          ) : directConnectors.length === 0 ? (
            <div className="rounded-panel border border-dashed border-border bg-subtle px-4 py-12 text-center">
              <p className="text-[13px] font-medium text-fg-1">
                {t("connectors.emptyTitle")}
              </p>
              <p className="mt-1 text-[12px] text-fg-3">
                {t("connectors.emptyHint")}
              </p>
            </div>
          ) : (
            <section className="space-y-2.5">
              <h2 className="text-[12.5px] font-semibold text-fg-1">
                {t("connectors.directSectionTitle")}
              </h2>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
                {directConnectors.map(renderCard)}
              </div>
            </section>
          )}

          {/* 双向入站消息路由（Telegram / 飞书 / GitHub → 指定 Bot / 群组） */}
          <InboundRoutingSection
            open={inboundOpen}
            onToggle={() => setInboundOpen((v) => !v)}
          />

          <p className="pb-2 text-[11.5px] leading-relaxed text-fg-3">
            {zh
              ? "提示：所有连接器底层与「MCP」页签共享同一配置数据源，启用后会自动同步至所选引擎；凭据仅存储在本地配置中，不会进入搜索索引。"
              : "Note: Connectors share the same configuration store as the MCP tab and sync automatically to selected engines. Credentials stay local and are never indexed."}
          </p>
        </div>
      </div>

      {editing && (
        <ConnectorConfigDialog
          connector={editing}
          existingServer={servers[editing.id] ?? null}
          saving={upsertMutation.isPending}
          onClose={() => setEditing(null)}
          onSave={async (server) => {
            onBusyChange?.(true);
            try {
              await upsertMutation.mutateAsync(server);
              toast.success(
                t("connectors.connectedToast", {
                  name: getConnectorName(editing, i18n.language),
                }),
              );
              setEditing(null);
            } catch (error) {
              toast.error(
                t("connectors.connectFailed", {
                  error: extractErrorMessage(error),
                }),
              );
            } finally {
              onBusyChange?.(false);
            }
          }}
        />
      )}

      <Dialog
        open={Boolean(toolsPreview)}
        onOpenChange={(open) => {
          if (!open) setToolsPreview(null);
        }}
      >
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {toolsPreview
                ? `${getConnectorName(toolsPreview.connector, i18n.language)} · ${zh ? "已暴露工具" : "Available Tools"}`
                : ""}
            </DialogTitle>
            <DialogDescription>
              {toolsPreview?.loading
                ? zh
                  ? "正在从远端网关拉取工具列表…"
                  : "Fetching tools from remote gateway…"
                : toolsPreview?.result?.detail ?? ""}
            </DialogDescription>
          </DialogHeader>
          {toolsPreview && !toolsPreview.loading && (
            <div className="max-h-80 space-y-1.5 overflow-y-auto">
              {toolsPreview.result?.tools.length ? (
                toolsPreview.result.tools.map((tool) => (
                  <div
                    key={tool.name}
                    className="rounded-lg border border-border bg-subtle px-3 py-2"
                  >
                    <div className="font-mono text-[12px] font-medium text-fg-1">
                      {tool.name}
                    </div>
                    {tool.description && (
                      <p className="mt-0.5 line-clamp-2 text-[11.5px] text-fg-3">
                        {tool.description}
                      </p>
                    )}
                  </div>
                ))
              ) : (
                <p className="rounded-lg border border-dashed border-border py-6 text-center text-[12px] text-fg-3">
                  {zh
                    ? "暂无可展示的工具。请先在 OpenConnector 控制台授权应用，再回来点击「探测 / 浏览工具」。"
                    : "No tools returned yet. Authorize apps in the OpenConnector console first."}
                </p>
              )}
            </div>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setToolsPreview(null)}
            >
              {t("common.close")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(disconnecting)}
        onOpenChange={(open) => {
          if (!open) setDisconnecting(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {t("connectors.disconnectTitle", {
                name: disconnecting
                  ? getConnectorName(disconnecting, i18n.language)
                  : "",
              })}
            </DialogTitle>
            <DialogDescription>
              {t("connectors.disconnectDesc")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setDisconnecting(null)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={deleteMutation.isPending}
              onClick={() => void handleConfirmDisconnect()}
            >
              {t("connectors.disconnect")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ConnectorConfigDialog({
  connector,
  existingServer,
  saving,
  onClose,
  onSave,
}: {
  connector: ConnectorDefinition;
  existingServer: McpServer | null;
  saving: boolean;
  onClose: () => void;
  onSave: (server: McpServer) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const zh = isZhLocale(i18n.language);

  const [values, setValues] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    const existingValues = existingServer
      ? connector.readValues(existingServer)
      : {};
    for (const field of connector.fields) {
      initial[field.key] =
        existingValues[field.key] ?? field.defaultValue ?? "";
    }
    return initial;
  });

  const [apps, setApps] = useState<McpApps>(() =>
    existingServer?.apps
      ? { ...buildDefaultConnectorApps(), ...existingServer.apps }
      : buildDefaultConnectorApps(),
  );

  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const toggleApp = (appId: McpAppId) => {
    setApps((prev) => ({
      ...prev,
      [appId]: !prev[appId],
    }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    for (const field of connector.fields) {
      if (field.required && !(values[field.key] ?? "").trim()) {
        setErrorMsg(
          t("connectors.fieldRequired", {
            field: zh ? field.labelZh : field.labelEn,
          }),
        );
        return;
      }
    }
    setErrorMsg(null);
    const spec = connector.buildSpec(values);
    const payload: McpServer = {
      id: connector.id,
      name: getConnectorName(connector, i18n.language),
      description: getConnectorSummary(connector, i18n.language),
      tags: [...connector.tags],
      homepage: connector.docsUrl,
      docs: connector.docsUrl,
      source: "connector",
      server: spec,
      apps,
    };
    await onSave(payload);
  };

  const visibleAppIds = QUICK_ENABLE_APPS.filter((id) =>
    (MCP_APP_IDS as readonly string[]).includes(id),
  );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <DialogHeader>
            <div className="flex items-center gap-3">
              <ConnectorLogo
                id={connector.id}
                name={getConnectorName(connector, i18n.language)}
                homepageUrl={connector.docsUrl}
                monogram={connector.monogram}
                accentHex={connector.accentHex}
                className="h-9 w-9"
              />
              <div className="min-w-0">
                <DialogTitle>
                  {existingServer
                    ? t("connectors.configureTitle", {
                        name: getConnectorName(connector, i18n.language),
                      })
                    : t("connectors.connectTitle", {
                        name: getConnectorName(connector, i18n.language),
                      })}
                </DialogTitle>
                <DialogDescription className="mt-0.5">
                  {getConnectorSummary(connector, i18n.language)}
                </DialogDescription>
              </div>
            </div>
          </DialogHeader>

          <div className="space-y-3">
            {connector.fields.map((field) => {
              const label = zh ? field.labelZh : field.labelEn;
              const placeholder = zh
                ? field.placeholderZh
                : field.placeholderEn;
              const isSecret = Boolean(field.secret);
              const isShown = Boolean(revealed[field.key]);
              const inputId = `connector-field-${connector.id}-${field.key}`;
              return (
                <div key={field.key} className="space-y-1.5">
                  <label
                    htmlFor={inputId}
                    className="block text-[12px] font-medium text-fg-2"
                  >
                    {label}
                    {field.required && (
                      <span className="ms-0.5 text-danger-text">*</span>
                    )}
                  </label>
                  <div className="relative">
                    <Input
                      id={inputId}
                      type={isSecret && !isShown ? "password" : "text"}
                      value={values[field.key] ?? ""}
                      placeholder={placeholder}
                      onChange={(e) =>
                        setValues((prev) => ({
                          ...prev,
                          [field.key]: e.target.value,
                        }))
                      }
                      className={cn(
                        "h-9 bg-surface text-[12.5px]",
                        isSecret && "pe-9",
                      )}
                    />
                    {isSecret && (
                      <button
                        type="button"
                        aria-label={
                          isShown
                            ? t("connectors.hideSecret")
                            : t("connectors.showSecret")
                        }
                        onClick={() =>
                          setRevealed((prev) => ({
                            ...prev,
                            [field.key]: !prev[field.key],
                          }))
                        }
                        className="absolute end-2.5 top-1/2 -translate-y-1/2 text-fg-3 hover:text-fg-1"
                      >
                        {isShown ? (
                          <EyeOff className="h-3.5 w-3.5" />
                        ) : (
                          <Eye className="h-3.5 w-3.5" />
                        )}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}

            <div className="space-y-1.5 pt-1">
              <span className="block text-[12px] font-medium text-fg-2">
                {t("connectors.enableForApps")}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {visibleAppIds.map((appId) => {
                  const active = Boolean(apps[appId]);
                  return (
                    <button
                      key={appId}
                      type="button"
                      aria-pressed={active}
                      onClick={() => toggleApp(appId)}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition-colors",
                        active
                          ? "border-action bg-action-soft text-action"
                          : "border-border bg-subtle text-fg-2 hover:text-fg-1",
                      )}
                    >
                      {active && <Check className="h-3 w-3" />}
                      <span>{APP_DISPLAY_NAME[appId] ?? appId}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {errorMsg && (
              <p role="alert" className="text-[12px] text-danger-text">
                {errorMsg}
              </p>
            )}
          </div>

          <DialogFooter className="flex-wrap items-center justify-between gap-2 sm:justify-between">
            <a
              href={connector.docsUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-[12px] text-fg-3 transition-colors hover:text-fg-1"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              <span>{t("connectors.openDocs")}</span>
            </a>
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" onClick={onClose}>
                {t("common.cancel")}
              </Button>
              <Button type="submit" disabled={saving}>
                {saving ? t("common.saving") : t("connectors.saveAndEnable")}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const INBOUND_CHANNELS: readonly { id: InboundChannel; label: string }[] = [
  { id: "telegram", label: "Telegram" },
  { id: "feishu", label: "飞书 / Lark" },
  { id: "github", label: "GitHub" },
] as const;

function randomSecretToken(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function InboundRoutingSection({
  open,
  onToggle,
}: {
  open: boolean;
  onToggle: () => void;
}) {
  const { i18n } = useTranslation();
  const zh = isZhLocale(i18n.language);
  const [status, setStatus] = useState<InboundRouterStatus | null>(null);
  const [draft, setDraft] = useState<InboundRouteConfig>({
    enabled: false,
    port: 18765,
    secretToken: "",
    routes: [],
  });
  const [bots, setBots] = useState<RouterAgent[]>([]);
  const [groups, setGroups] = useState<BotGroup[]>([]);
  const [saving, setSaving] = useState(false);
  const [showSecret, setShowSecret] = useState(false);

  const loadAll = async () => {
    try {
      const [st, bList, gList] = await Promise.all([
        connectorsApi.inboundStatus(),
        botsApi.listBots().catch(() => []),
        botsApi.listGroups().catch(() => []),
      ]);
      setStatus(st);
      setDraft(st.config);
      setBots(bList);
      setGroups(gList);
    } catch {
      // 忽略单测/无后端环境
    }
  };

  useEffect(() => {
    if (open) {
      void loadAll();
    }
  }, [open]);

  const handleSave = async (nextConfig: InboundRouteConfig) => {
    setSaving(true);
    try {
      const next = await connectorsApi.inboundSave(nextConfig);
      setStatus(next);
      setDraft(next.config);
      toast.success(
        next.running
          ? zh
            ? `入站路由已启动（${next.listenAddr}）`
            : `Inbound router running (${next.listenAddr})`
          : zh
            ? "入站路由配置已保存"
            : "Inbound routing saved",
      );
    } catch (error) {
      toast.error(extractErrorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const addRule = () => {
    const defaultBotId = bots[0]?.id ?? "lead";
    const rule: InboundRouteRule = {
      id: `rule-${Date.now()}`,
      channel: "telegram",
      targetKind: "bot",
      targetId: defaultBotId,
      workspaceRoot: null,
      enabled: true,
    };
    setDraft((prev) => ({ ...prev, routes: [...prev.routes, rule] }));
  };

  const updateRule = (id: string, patch: Partial<InboundRouteRule>) => {
    setDraft((prev) => ({
      ...prev,
      routes: prev.routes.map((r) => (r.id === id ? { ...r, ...patch } : r)),
    }));
  };

  const removeRule = (id: string) => {
    setDraft((prev) => ({
      ...prev,
      routes: prev.routes.filter((r) => r.id !== id),
    }));
  };

  return (
    <section className="rounded-panel border border-border bg-surface">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-start transition-colors hover:bg-subtle"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <Webhook className="h-4 w-4 shrink-0 text-action" />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-semibold text-fg-1">
                {zh ? "双向入站消息路由" : "Inbound Webhook Router"}
              </span>
              <span
                className={cn(
                  "rounded-full px-2 py-0.5 text-[10.5px] font-medium",
                  status?.running
                    ? "bg-success-soft text-success-text"
                    : "bg-subtle text-fg-3",
                )}
              >
                {status?.running
                  ? zh
                    ? "监听中"
                    : "Listening"
                  : zh
                    ? "默认关闭"
                    : "Disabled"}
              </span>
            </div>
            <p className="mt-0.5 text-[11.5px] text-fg-3">
              {zh
                ? "把 Telegram / 飞书 / GitHub 的外部消息安全转发给指定 Bot 或群组（仅绑定 127.0.0.1，需密钥验签）"
                : "Route Telegram / Feishu / GitHub webhooks to a Bot or Group (127.0.0.1 only, signed)"}
            </p>
          </div>
        </div>
        <ChevronDown
          className={cn(
            "h-4 w-4 shrink-0 text-fg-3 transition-transform",
            open && "rotate-180",
          )}
        />
      </button>

      {open && (
        <div className="space-y-4 border-t border-border px-4 py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <button
              type="button"
              aria-pressed={draft.enabled}
              onClick={() =>
                setDraft((prev) => ({
                  ...prev,
                  enabled: !prev.enabled,
                  secretToken:
                    !prev.enabled && !prev.secretToken.trim()
                      ? randomSecretToken()
                      : prev.secretToken,
                }))
              }
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[12px] font-medium transition-colors",
                draft.enabled
                  ? "border-action bg-action-soft text-action"
                  : "border-border bg-subtle text-fg-2",
              )}
            >
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  draft.enabled ? "bg-action" : "bg-fg-3",
                )}
              />
              {draft.enabled
                ? zh
                  ? "已开启入站监听"
                  : "Inbound listener enabled"
                : zh
                  ? "点击开启入站监听"
                  : "Enable inbound listener"}
            </button>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-[11.5px]"
                onClick={() => void loadAll()}
              >
                <RefreshCw className="me-1 h-3 w-3" />
                {zh ? "刷新" : "Refresh"}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={saving}
                className="h-7 px-3 text-[11.5px]"
                onClick={() => void handleSave(draft)}
              >
                {saving
                  ? zh
                    ? "保存中…"
                    : "Saving…"
                  : zh
                    ? "保存并应用"
                    : "Save & Apply"}
              </Button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <label className="text-[11.5px] font-medium text-fg-2">
                {zh ? "本地端口（127.0.0.1）" : "Local Port (127.0.0.1)"}
              </label>
              <Input
                type="number"
                min={1024}
                max={65535}
                value={String(draft.port)}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    port: Number(e.target.value) || 18765,
                  }))
                }
                className="h-8 text-[12px]"
              />
            </div>
            <div className="space-y-1 sm:col-span-2">
              <div className="flex items-center justify-between">
                <label className="text-[11.5px] font-medium text-fg-2">
                  {zh ? "Webhook 验签密钥（≥ 8 位）" : "Webhook Secret (≥ 8 chars)"}
                </label>
                <button
                  type="button"
                  onClick={() =>
                    setDraft((prev) => ({
                      ...prev,
                      secretToken: randomSecretToken(),
                    }))
                  }
                  className="text-[11px] text-action hover:underline"
                >
                  {zh ? "生成随机密钥" : "Generate"}
                </button>
              </div>
              <div className="relative">
                <Input
                  type={showSecret ? "text" : "password"}
                  value={draft.secretToken}
                  placeholder={zh ? "用于校验 Telegram / 飞书 / GitHub 请求签名" : "Verify incoming signatures"}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      secretToken: e.target.value,
                    }))
                  }
                  className="h-8 pe-16 font-mono text-[12px]"
                />
                <span className="absolute end-1.5 top-1/2 flex -translate-y-1/2 items-center gap-1">
                  <button
                    type="button"
                    aria-label={zh ? "显隐密钥" : "Toggle secret"}
                    onClick={() => setShowSecret((v) => !v)}
                    className="p-1 text-fg-3 hover:text-fg-1"
                  >
                    {showSecret ? (
                      <EyeOff className="h-3.5 w-3.5" />
                    ) : (
                      <Eye className="h-3.5 w-3.5" />
                    )}
                  </button>
                  <button
                    type="button"
                    aria-label={zh ? "复制密钥" : "Copy secret"}
                    onClick={() => {
                      if (!draft.secretToken) return;
                      void copyText(draft.secretToken);
                      toast.success(zh ? "密钥已复制" : "Secret copied");
                    }}
                    className="p-1 text-fg-3 hover:text-fg-1"
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </button>
                </span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {INBOUND_CHANNELS.map((ch) => {
              const endpoint = `http://127.0.0.1:${draft.port}/webhooks/${ch.id}`;
              return (
                <button
                  key={ch.id}
                  type="button"
                  onClick={() => {
                    void copyText(endpoint);
                    toast.success(zh ? `已复制 ${ch.label} 地址` : `Copied ${ch.label} URL`);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-subtle px-2 py-1 text-[11px] text-fg-2 hover:text-fg-1"
                >
                  <Copy className="h-3 w-3 text-fg-3" />
                  <span className="font-medium text-fg-1">{ch.label}</span>
                  <span className="font-mono text-fg-3">{endpoint}</span>
                </button>
              );
            })}
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[12px] font-medium text-fg-2">
                {zh ? `路由规则 (${draft.routes.length})` : `Routing Rules (${draft.routes.length})`}
              </span>
              <button
                type="button"
                onClick={addRule}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-subtle px-2 py-0.5 text-[11px] text-fg-1 hover:border-action"
              >
                <Plus className="h-3 w-3" />
                {zh ? "添加规则" : "Add Rule"}
              </button>
            </div>
            {draft.routes.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border px-3 py-3 text-center text-[11.5px] text-fg-3">
                {zh
                  ? "暂未配置路由规则。添加后，外部消息将自动创建线程并派发给指定 Bot 或群组。"
                  : "No routing rules yet."}
              </p>
            ) : (
              <div className="space-y-1.5">
                {draft.routes.map((rule) => (
                  <div
                    key={rule.id}
                    className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-subtle px-2.5 py-2"
                  >
                    <div className="flex items-center gap-1">
                      {INBOUND_CHANNELS.map((ch) => (
                        <button
                          key={ch.id}
                          type="button"
                          onClick={() => updateRule(rule.id, { channel: ch.id })}
                          className={cn(
                            "rounded-full px-2 py-0.5 text-[11px] font-medium",
                            rule.channel === ch.id
                              ? "bg-action text-action-fg"
                              : "bg-surface text-fg-2",
                          )}
                        >
                          {ch.label}
                        </button>
                      ))}
                    </div>
                    <span className="text-[11px] text-fg-3">→</span>
                    <div className="flex flex-wrap items-center gap-1">
                      {bots.map((b) => (
                        <button
                          key={`b:${b.id}`}
                          type="button"
                          onClick={() =>
                            updateRule(rule.id, {
                              targetKind: "bot",
                              targetId: b.id,
                            })
                          }
                          className={cn(
                            "rounded-full border px-2 py-0.5 text-[11px]",
                            rule.targetKind === "bot" && rule.targetId === b.id
                              ? "border-action bg-action-soft font-medium text-action"
                              : "border-border bg-surface text-fg-2",
                          )}
                        >
                          {b.name}
                        </button>
                      ))}
                      {groups.map((g) => (
                        <button
                          key={`g:${g.id}`}
                          type="button"
                          onClick={() =>
                            updateRule(rule.id, {
                              targetKind: "group",
                              targetId: g.id,
                            })
                          }
                          className={cn(
                            "rounded-full border px-2 py-0.5 text-[11px]",
                            rule.targetKind === "group" && rule.targetId === g.id
                              ? "border-action bg-action-soft font-medium text-action"
                              : "border-border bg-surface text-fg-2",
                          )}
                        >
                          #{g.name}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      aria-label={zh ? "删除规则" : "Remove rule"}
                      onClick={() => removeRule(rule.id)}
                      className="ms-auto rounded p-1 text-fg-3 hover:text-danger-text"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {status && status.recentEvents.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-fg-2">
                <Activity className="h-3.5 w-3.5 text-fg-3" />
                {zh ? "最近入站事件" : "Recent Inbound Events"}
              </div>
              <div className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-border bg-subtle p-2">
                {status.recentEvents.map((ev) => (
                  <div
                    key={ev.id}
                    className="flex items-center justify-between gap-2 text-[11px]"
                  >
                    <span className="min-w-0 flex-1 truncate text-fg-2">
                      <span className="me-1.5 font-medium text-fg-1">
                        [{ev.channel}]
                      </span>
                      {ev.summary}
                    </span>
                    <span
                      className={cn(
                        "shrink-0 rounded-full px-1.5 py-px text-[10px]",
                        ev.status === "dispatched"
                          ? "bg-success-soft text-success-text"
                          : "bg-surface text-fg-3",
                      )}
                    >
                      {ev.status}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
