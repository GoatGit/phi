import { useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  Check,
  ExternalLink,
  Eye,
  EyeOff,
  Plug,
  Search,
  Sparkles,
  Unplug,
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
import type { McpApps, McpServer } from "@/types";
import { cn } from "@/lib/utils";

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
  const { data: servers = {}, isLoading } = useAllMcpServers();
  const upsertMutation = useUpsertMcpServer();
  const deleteMutation = useDeleteMcpServer();

  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<ConnectorCategoryId>("all");
  const [editing, setEditing] = useState<ConnectorDefinition | null>(null);
  const [disconnecting, setDisconnecting] =
    useState<ConnectorDefinition | null>(null);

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

  const hubConnectors = useMemo(
    () => filteredConnectors.filter((c) => c.kind === "hub"),
    [filteredConnectors],
  );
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

    return (
      <div
        key={connector.id}
        className={cn(
          "flex flex-col gap-3 rounded-panel border bg-surface p-3.5 transition-colors",
          connected ? "border-action" : "border-border hover:border-fg-3",
        )}
      >
        <div className="flex items-start gap-3">
          <span
            aria-hidden="true"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[24%] text-[13px] font-bold tracking-tight text-white"
            style={{ backgroundColor: connector.accentHex }}
          >
            {connector.monogram}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-[13.5px] font-semibold text-fg-1">
                {getConnectorName(connector, i18n.language)}
              </span>
              {connected ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-success-soft px-2 py-0.5 text-[10.5px] font-medium text-success-text">
                  <span className="h-1.5 w-1.5 rounded-full bg-success" />
                  {t("connectors.statusConnected")}
                </span>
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
              <Button
                type="button"
                size="sm"
                className="h-7 px-3 text-[12px]"
                onClick={() => setEditing(connector)}
              >
                <Plug className="me-1 h-3.5 w-3.5" />
                {t("connectors.connect")}
              </Button>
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
          ) : filteredConnectors.length === 0 ? (
            <div className="rounded-panel border border-dashed border-border bg-subtle px-4 py-12 text-center">
              <p className="text-[13px] font-medium text-fg-1">
                {t("connectors.emptyTitle")}
              </p>
              <p className="mt-1 text-[12px] text-fg-3">
                {t("connectors.emptyHint")}
              </p>
            </div>
          ) : (
            <>
              {hubConnectors.length > 0 && (
                <section className="space-y-2.5">
                  <div className="flex items-center gap-1.5">
                    <Sparkles className="h-3.5 w-3.5 text-action" />
                    <h2 className="text-[12.5px] font-semibold text-fg-1">
                      {t("connectors.hubSectionTitle")}
                    </h2>
                    <span className="text-[11.5px] text-fg-3">
                      {t("connectors.hubSectionDesc")}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    {hubConnectors.map(renderCard)}
                  </div>
                </section>
              )}

              {directConnectors.length > 0 && (
                <section className="space-y-2.5">
                  <h2 className="text-[12.5px] font-semibold text-fg-1">
                    {t("connectors.directSectionTitle")}
                  </h2>
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
                    {directConnectors.map(renderCard)}
                  </div>
                </section>
              )}
            </>
          )}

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
              <span
                aria-hidden="true"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[24%] text-[12.5px] font-bold text-white"
                style={{ backgroundColor: connector.accentHex }}
              >
                {connector.monogram}
              </span>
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
