import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { ExternalLink, RefreshCw, Search, ShieldCheck, Sparkles } from "lucide-react";
import { toast } from "@/lib/toast";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  connectorsApi,
  type EmbeddedCatalogAction,
  type EmbeddedCatalogItem,
  type EmbeddedCatalogPage,
  type GhAuthStatus,
} from "@/lib/api/connectors";
import { cn } from "@/lib/utils";
import { ConnectorLogo } from "./ConnectorLogo";

const FILTERS = [
  { id: "all", labelZh: "全部", labelEn: "All" },
  { id: "featured", labelZh: "精选", labelEn: "Featured" },
  { id: "connected", labelZh: "已激活", labelEn: "Active" },
  { id: "no_auth", labelZh: "免授权", labelEn: "No Auth" },
  { id: "api_key", labelZh: "API Key", labelEn: "API Key" },
  { id: "oauth", labelZh: "OAuth", labelEn: "OAuth" },
] as const;

const PAGE_SIZE = 30;

export function EmbeddedConnectorCatalog() {
  const { i18n } = useTranslation();
  const zh = (i18n.language ?? "zh").toLowerCase().startsWith("zh");

  const [page, setPage] = useState<EmbeddedCatalogPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<string>("all");
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<EmbeddedCatalogItem | null>(null);
  const [authorizing, setAuthorizing] = useState(false);
  const [ghAuth, setGhAuth] = useState<GhAuthStatus | null>(null);
  const [actions, setActions] = useState<EmbeddedCatalogAction[]>([]);
  const [actionsLoading, setActionsLoading] = useState(false);
  const [actionQuery, setActionQuery] = useState("");

  useEffect(() => {
    if (!selected) {
      setActions([]);
      setActionQuery("");
      return;
    }
    let active = true;
    setActionsLoading(true);
    setActionQuery("");
    void connectorsApi
      .openConnectorProviderActions(selected.service)
      .then((list) => {
        if (active) setActions(list);
      })
      .catch(() => {
        if (active) setActions([]);
      })
      .finally(() => {
        if (active) setActionsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selected]);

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
    setAuthorizing(true);
    try {
      const account = await connectorsApi.connectGithubViaGh();
      toast.success(
        zh
          ? `已复用本机 gh 登录态（${account}）连接 GitHub`
          : `Connected GitHub via local gh auth (${account})`,
      );
      void loadCatalog({ q: query, f: filter, off: offset });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setAuthorizing(false);
    }
  };

  const handleAuthorizeViaBroker = async (service: string) => {
    setAuthorizing(true);
    try {
      const res = await connectorsApi.startBrokerOAuth(service);
      if (res.started) {
        toast.success(res.message);
      } else {
        toast.info(res.message);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setAuthorizing(false);
    }
  };

  const loadCatalog = async (opts: {
    q: string;
    f: string;
    off: number;
  }) => {
    setLoading(true);
    setError(null);
    try {
      const res = await connectorsApi.openConnectorCatalog({
        query: opts.q,
        filter: opts.f,
        offset: opts.off,
        limit: PAGE_SIZE,
      });
      setPage(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadCatalog({ q: query, f: filter, off: offset });
    }, 180);
    return () => clearTimeout(timer);
  }, [query, filter, offset]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void listen<{ service?: string }>("connector-oauth-completed", (event) => {
      const svc = event.payload?.service;
      toast.success(
        zh
          ? `${svc ? svc.toUpperCase() : "连接器"} 授权已完成，正在更新列表`
          : `${svc ? svc.toUpperCase() : "Connector"} authorized, refreshing…`,
      );
      void loadCatalog({ q: query, f: filter, off: offset });
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {
        // 忽略非 Tauri 单测环境
      });
    return () => {
      unlisten?.();
    };
  }, [query, filter, offset, zh]);

  const totalPages = page
    ? Math.max(1, Math.ceil(page.filteredTotal / PAGE_SIZE))
    : 1;
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;

  return (
    <section className="space-y-3 rounded-panel border border-border bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Sparkles className="h-4 w-4 text-action" />
          <h2 className="text-[13.5px] font-semibold text-fg-1">
            {zh ? "内嵌全量连接器（免 Docker）" : "Built-in Connector Catalog"}
          </h2>
          {page?.ready ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-success-soft px-2 py-0.5 text-[10.5px] font-medium text-success-text">
              <span className="h-1.5 w-1.5 rounded-full bg-success" />
              {zh
                ? `已自动启动 · ${page.totalProviders} 个可用 / ${page.connectedCount} 个已激活`
                : `Running · ${page.totalProviders} available / ${page.connectedCount} active`}
            </span>
          ) : loading ? (
            <span className="rounded-full bg-subtle px-2 py-0.5 text-[10.5px] text-fg-3">
              {zh ? "正在自动拉起内嵌运行时…" : "Starting built-in runtime…"}
            </span>
          ) : null}
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={loading}
          className="h-7 px-2.5 text-[11.5px]"
          onClick={() => void loadCatalog({ q: query, f: filter, off: offset })}
        >
          <RefreshCw className={cn("me-1 h-3 w-3", loading && "animate-spin")} />
          {zh ? "刷新目录" : "Refresh"}
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute start-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3" />
          <Input
            value={query}
            onChange={(e) => {
              setOffset(0);
              setQuery(e.target.value);
            }}
            placeholder={
              zh
                ? "搜索 1,500+ 应用，如 github、gmail、notion、slack…"
                : "Search 1,500+ apps (github, gmail, notion…)"
            }
            className="h-8 bg-subtle ps-8 text-[12px]"
          />
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => {
                setOffset(0);
                setFilter(f.id);
              }}
              className={cn(
                "rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors",
                filter === f.id
                  ? "bg-action text-action-fg"
                  : "bg-subtle text-fg-2 hover:text-fg-1",
              )}
            >
              {zh ? f.labelZh : f.labelEn}
            </button>
          ))}
        </div>
      </div>

      {error ? (
        <div className="rounded-lg border border-warning bg-warning-soft px-3 py-2.5 text-[12px] text-warning-text">
          {error}
        </div>
      ) : loading && !page ? (
        <div className="py-10 text-center text-[12px] text-fg-3">
          {zh
            ? "正在通过内置 phi-node 启动 OpenConnector 并加载连接器目录…"
            : "Starting embedded OpenConnector via phi-node…"}
        </div>
      ) : page && page.items.length > 0 ? (
        <>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {page.items.map((item) => (
              <button
                key={item.service}
                type="button"
                onClick={() => setSelected(item)}
                className={cn(
                  "flex items-center gap-2.5 rounded-lg border bg-subtle p-2.5 text-start transition-colors hover:border-action",
                  item.connected ? "border-success" : "border-border",
                )}
              >
                <ConnectorLogo
                  id={item.service}
                  name={item.displayName}
                  homepageUrl={item.homepageUrl}
                  size="sm"
                />
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[12.5px] font-semibold text-fg-1">
                      {item.displayName}
                    </span>
                    {item.connected ? (
                      <span className="shrink-0 rounded-full bg-success-soft px-1.5 py-px text-[10px] font-medium text-success-text">
                        {zh ? "已激活" : "Active"}
                      </span>
                    ) : item.featured ? (
                      <span className="shrink-0 rounded-full bg-action-soft px-1.5 py-px text-[10px] font-medium text-action">
                        {zh ? "精选" : "Top"}
                      </span>
                    ) : (
                      <span className="shrink-0 rounded-full bg-surface px-1.5 py-px text-[10px] text-fg-3">
                        {item.authTypes[0] || "custom"}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[11px] text-fg-3">
                    <span className="truncate">
                      {item.categories.slice(0, 2).join(" · ") || item.service}
                    </span>
                    <span className="shrink-0 tabular-nums">
                      {item.actionCount} {zh ? "动作" : "actions"}
                    </span>
                  </div>
                </div>
              </button>
            ))}
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-between pt-1 text-[11.5px] text-fg-3">
              <span>
                {zh
                  ? `共 ${page.filteredTotal} 项 · 第 ${currentPage} / ${totalPages} 页`
                  : `${page.filteredTotal} items · Page ${currentPage} / ${totalPages}`}
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={offset === 0 || loading}
                  className="h-6 px-2 text-[11px]"
                  onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
                >
                  {zh ? "上一页" : "Prev"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={offset + PAGE_SIZE >= page.filteredTotal || loading}
                  className="h-6 px-2 text-[11px]"
                  onClick={() => setOffset(offset + PAGE_SIZE)}
                >
                  {zh ? "下一页" : "Next"}
                </Button>
              </div>
            </div>
          )}
        </>
      ) : (
        <p className="py-6 text-center text-[12px] text-fg-3">
          {zh ? "没有匹配的连接器" : "No matching connectors"}
        </p>
      )}

      {selected && (
        <div className="rounded-lg border border-action bg-subtle p-3 text-[12px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <ConnectorLogo
                id={selected.service}
                name={selected.displayName}
                homepageUrl={selected.homepageUrl}
                size="sm"
              />
              <div>
                <span className="font-semibold text-fg-1">
                  {selected.displayName}
                </span>
                <span className="ms-2 font-mono text-[11px] text-fg-3">
                  {selected.service}
                </span>
              </div>
            </div>
            <div className="flex items-center gap-2">
              {selected.service.toLowerCase() === "github" &&
                ghAuth?.loggedIn && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={authorizing}
                    className="h-6 border-action px-2.5 text-[11px] text-action"
                    onClick={() => void handleConnectGithubViaGh()}
                  >
                    {zh
                      ? `复用 gh (${ghAuth.account ?? "已登录"})`
                      : `Use gh (${ghAuth.account ?? "auth"})`}
                  </Button>
                )}
              {selected.authTypes.some((t) => t.includes("oauth")) && (
                <Button
                  type="button"
                  size="sm"
                  variant={selected.connected ? "outline" : "default"}
                  disabled={authorizing}
                  className="h-6 px-2.5 text-[11px]"
                  onClick={() => void handleAuthorizeViaBroker(selected.service)}
                >
                  <ShieldCheck className="me-1 h-3 w-3" />
                  {selected.connected
                    ? zh
                      ? "重新授权"
                      : "Re-authorize"
                    : zh
                      ? "一键浏览器授权"
                      : "Connect via OAuth"}
                </Button>
              )}
              {selected.homepageUrl && (
                <a
                  href={selected.homepageUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] text-action hover:underline"
                >
                  <ExternalLink className="h-3 w-3" />
                  {zh ? "官网" : "Homepage"}
                </a>
              )}
              <button
                type="button"
                onClick={() => setSelected(null)}
                className="text-[11px] text-fg-3 hover:text-fg-1"
              >
                {zh ? "收起" : "Close"}
              </button>
            </div>
          </div>
          <p className="mt-1 text-[11.5px] text-fg-2">
            {zh
              ? `支持认证方式：${selected.authTypes.join(" / ") || "无"} · 内置 ${selected.actionCount} 个动作`
              : `Auth: ${selected.authTypes.join(" / ") || "none"} · ${selected.actionCount} actions`}
          </p>
          {selected.auth.length > 0 && (
            <div className="mt-2 space-y-1">
              {selected.auth.map((a, idx) => (
                <div
                  key={`${a.type}-${idx}`}
                  className="rounded border border-border bg-surface px-2.5 py-1.5 text-[11px]"
                >
                  <span className="font-medium text-fg-1">
                    {a.label || a.type}
                  </span>
                  {a.description && (
                    <p className="mt-0.5 text-fg-3">{a.description}</p>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* 内置动作清单（按需从 Rust 缓存秒级拉取，支持关键词过滤） */}
          <div className="mt-3 space-y-2 border-t border-border pt-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11.5px] font-semibold text-fg-1">
                {zh
                  ? `内置动作 (${actions.length || selected.actionCount})`
                  : `Built-in Actions (${actions.length || selected.actionCount})`}
              </span>
              {actions.length > 6 && (
                <div className="relative w-48">
                  <Search className="pointer-events-none absolute start-2 top-1/2 h-3 w-3 -translate-y-1/2 text-fg-3" />
                  <Input
                    value={actionQuery}
                    onChange={(e) => setActionQuery(e.target.value)}
                    placeholder={zh ? "筛选动作…" : "Filter actions…"}
                    className="h-6 bg-surface ps-6 text-[11px]"
                  />
                </div>
              )}
            </div>
            {actionsLoading ? (
              <p className="py-2 text-[11px] text-fg-3">
                {zh ? "正在加载动作列表…" : "Loading actions…"}
              </p>
            ) : actions.length === 0 ? (
              <p className="py-2 text-[11px] text-fg-3">
                {zh ? "暂无可展示的动作定义" : "No actions listed."}
              </p>
            ) : (
              <div className="grid max-h-60 grid-cols-1 gap-1.5 overflow-y-auto pe-1 sm:grid-cols-2">
                {actions
                  .filter((act) => {
                    const q = actionQuery.trim().toLowerCase();
                    if (!q) return true;
                    return (
                      act.name.toLowerCase().includes(q) ||
                      act.id.toLowerCase().includes(q) ||
                      act.description.toLowerCase().includes(q)
                    );
                  })
                  .map((act) => (
                    <div
                      key={act.id}
                      className="rounded-md border border-border bg-surface px-2.5 py-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-mono text-[11px] font-medium text-fg-1">
                          {act.name}
                        </span>
                        {act.operationType && (
                          <span
                            className={cn(
                              "shrink-0 rounded-full px-1.5 py-px text-[9.5px] font-medium",
                              act.operationType === "read"
                                ? "bg-success-soft text-success-text"
                                : "bg-subtle text-fg-3",
                            )}
                          >
                            {act.operationType}
                          </span>
                        )}
                      </div>
                      {act.description && (
                        <p className="mt-0.5 line-clamp-2 text-[10.5px] leading-snug text-fg-3">
                          {act.description}
                        </p>
                      )}
                    </div>
                  ))}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
