import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GoldenFinger,
  Loader2,
  RefreshCw,
  Search,
  Settings,
  X,
} from "@/components/icons/phiIconSet";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  issueConnectorsApi,
  type ExternalIssueItem,
  type IssueProviderKind,
  type IssueProviderStatus,
} from "@/lib/api/issueConnectors";
import { dispatchGoldenFinger } from "@/lib/goldenFinger";
import { dispatchSendToBot } from "@/lib/sendToBot";
import { reportFrontendError } from "@/lib/frontendLogger";
import { cn } from "@/lib/utils";

const PROVIDERS: ReadonlyArray<{
  id: IssueProviderKind;
  label: string;
  envHint: string;
  endpointLabel: string;
  endpointPlaceholder: string;
  orgLabel?: string;
  orgPlaceholder?: string;
  tokenLabel: string;
  tokenPlaceholder: string;
  queryLabel?: string;
  queryPlaceholder?: string;
}> = [
  {
    id: "linear",
    label: "Linear",
    envHint: "LINEAR_API_KEY",
    endpointLabel: "GraphQL 端点（可选）",
    endpointPlaceholder: "https://api.linear.app/graphql",
    tokenLabel: "Personal API Key",
    tokenPlaceholder: "lin_api_...",
  },
  {
    id: "jira",
    label: "Jira",
    envHint: "JIRA_URL / JIRA_EMAIL / JIRA_API_TOKEN",
    endpointLabel: "站点地址",
    endpointPlaceholder: "https://your-team.atlassian.net",
    orgLabel: "账号邮箱",
    orgPlaceholder: "dev@company.com",
    tokenLabel: "API Token",
    tokenPlaceholder: "Atlassian API Token",
    queryLabel: "JQL 筛选（可选）",
    queryPlaceholder: "statusCategory != Done ORDER BY updated DESC",
  },
  {
    id: "sentry",
    label: "Sentry",
    envHint: "SENTRY_AUTH_TOKEN / SENTRY_ORG",
    endpointLabel: "Host（可选，支持自托管）",
    endpointPlaceholder: "https://sentry.io",
    orgLabel: "组织 Slug",
    orgPlaceholder: "your-org",
    tokenLabel: "Auth Token",
    tokenPlaceholder: "sntrys_...",
  },
];

function formatTime(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function IssueTrackerImportPanel() {
  const [open, setOpen] = useState(true);
  const [provider, setProvider] = useState<IssueProviderKind>("linear");
  const [statusMap, setStatusMap] = useState<
    Partial<Record<IssueProviderKind, IssueProviderStatus>>
  >({});
  const [configPath, setConfigPath] = useState("");
  const [showConfig, setShowConfig] = useState(false);

  const [endpointDraft, setEndpointDraft] = useState("");
  const [orgDraft, setOrgDraft] = useState("");
  const [tokenDraft, setTokenDraft] = useState("");
  const [queryDraft, setQueryDraft] = useState("");
  const [savingConfig, setSavingConfig] = useState(false);

  const [searchInput, setSearchInput] = useState("");
  const [items, setItems] = useState<ExternalIssueItem[]>([]);
  const [configured, setConfigured] = useState(false);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listSeqRef = useRef(0);

  const activeMeta = PROVIDERS.find((p) => p.id === provider) ?? PROVIDERS[0];
  const activeStatus = statusMap[provider];

  const loadStatus = useCallback(async () => {
    try {
      const res = await issueConnectorsApi.status();
      setConfigPath(res.configPath);
      const next: Partial<Record<IssueProviderKind, IssueProviderStatus>> = {};
      for (const st of res.providers) {
        next[st.provider] = st;
      }
      setStatusMap(next);
    } catch (err) {
      reportFrontendError("IssueTrackerImportPanel.loadStatus", err);
    }
  }, []);

  const loadItems = useCallback(
    async (target: IssueProviderKind, q: string) => {
      const seq = ++listSeqRef.current;
      setLoading(true);
      setError(null);
      setNoticeMsg(null);
      setItems([]);
      try {
        const res = await issueConnectorsApi.listItems({
          provider: target,
          query: q,
          limit: 20,
        });
        if (seq !== listSeqRef.current) return;
        setConfigured(res.configured);
        setItems(res.items ?? []);
        setNoticeMsg(res.message ?? null);
        if (!res.configured) {
          setShowConfig(true);
        }
      } catch (err) {
        if (seq !== listSeqRef.current) return;
        reportFrontendError("IssueTrackerImportPanel.loadItems", err);
        setError(err instanceof Error ? err.message : String(err));
        setItems([]);
      } finally {
        if (seq === listSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (!open) return;
    void loadStatus();
  }, [open, loadStatus]);

  useEffect(() => {
    if (!open) return;
    const st = statusMap[provider];
    setEndpointDraft(st?.endpointHint ?? "");
    setOrgDraft(st?.orgOrUserHint ?? "");
    setTokenDraft("");
    setQueryDraft("");
    setSearchInput("");
    setError(null);
    void loadItems(provider, "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, provider]);

  const hydratedProvidersRef = useRef<Set<IssueProviderKind>>(new Set());
  const activeProviderRef = useRef<IssueProviderKind>(provider);
  activeProviderRef.current = provider;

  // 首次挂载 loadStatus() 异步返回后，仅回填一次服务端 hints，避免用户手动清空后被覆写
  useEffect(() => {
    if (!open) {
      hydratedProvidersRef.current.clear();
      return;
    }
    const st = statusMap[provider];
    if (!st || hydratedProvidersRef.current.has(provider)) return;
    hydratedProvidersRef.current.add(provider);
    setEndpointDraft((prev) => prev || st.endpointHint || "");
    setOrgDraft((prev) => prev || st.orgOrUserHint || "");
  }, [open, provider, statusMap]);

  const handleSaveConfig = async () => {
    const targetProvider = provider;
    const targetMeta =
      PROVIDERS.find((p) => p.id === targetProvider) ?? PROVIDERS[0];
    setSavingConfig(true);
    setError(null);
    try {
      const res = await issueConnectorsApi.saveConfig({
        provider: targetProvider,
        endpointOrUrl: endpointDraft.trim() || null,
        emailOrOrg: orgDraft.trim() || null,
        token: tokenDraft.trim() || null,
        query: queryDraft.trim() || null,
      });
      const next: Partial<Record<IssueProviderKind, IssueProviderStatus>> = {};
      for (const st of res.providers) {
        next[st.provider] = st;
      }
      setStatusMap(next);
      toast.success(`已将 ${targetMeta.label} 连接凭证保存至本机`);
      if (activeProviderRef.current === targetProvider) {
        setTokenDraft("");
        setShowConfig(false);
        await loadItems(targetProvider, searchInput.trim());
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleOpenGoldenFinger = (item: ExternalIssueItem) => {
    dispatchGoldenFinger({
      sourceKind: item.provider,
      sourceLabel: `${item.key} · ${item.title}`,
      rawContent: item.distillSource,
      trusted: false,
      sourceUrl: item.url || null,
      originTag: item.originTag,
    });
  };

  return (
    <section
      aria-label="本地工单与线上异常直连"
      className="overflow-hidden rounded-panel border border-border bg-surface"
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-3 bg-subtle px-4 py-3 text-left transition-colors hover:bg-selected"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-control border border-action bg-action-soft text-action">
            <GoldenFinger className="h-3.5 w-3.5" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13.5px] font-semibold text-fg-1">
                本地工单 / 报错直连 · 金手指转任务
              </span>
              <span className="rounded border border-border bg-surface px-1.5 py-0 text-[10.5px] text-fg-2">
                Linear / Jira / Sentry
              </span>
              <span className="rounded border border-action bg-action-soft px-1.5 py-0 text-[10.5px] text-action">
                零云端中转
              </span>
            </div>
            <p className="m-0 mt-0.5 truncate text-[11.5px] text-fg-3">
              凭证仅存本机或读取环境变量，直接拉取官方 API 一键转隔离工作树任务
            </p>
          </div>
        </div>
        {open ? (
          <ChevronDown className="h-4 w-4 shrink-0 text-fg-3" />
        ) : (
          <ChevronRight className="h-4 w-4 shrink-0 text-fg-3" />
        )}
      </button>

      {open && (
        <div className="space-y-3 border-t border-border p-4">
          {/* 顶栏：渠道切换 + 搜索 + 配置 + 刷新 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="tablist"
              aria-label="工单平台"
              className="inline-flex rounded-control border border-border bg-subtle p-0.5"
            >
              {PROVIDERS.map((p) => {
                const st = statusMap[p.id];
                const active = provider === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setProvider(p.id)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-[12px] transition-colors",
                      active
                        ? "bg-surface font-medium text-fg-1"
                        : "text-fg-3 hover:text-fg-1",
                    )}
                  >
                    <span
                      className={cn(
                        "h-1.5 w-1.5 rounded-full",
                        st?.configured ? "bg-success-text" : "bg-border-strong",
                      )}
                      aria-label={st?.configured ? "已配置" : "未配置"}
                    />
                    <span>{p.label}</span>
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-1.5">
              <div className="relative">
                <Search className="pointer-events-none absolute start-2 top-1/2 h-3 w-3 -translate-y-1/2 text-fg-3" />
                <input
                  type="search"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter") {
                      void loadItems(provider, searchInput.trim());
                    }
                  }}
                  placeholder={`筛选 ${activeMeta.label} 编号或标题…`}
                  aria-label="筛选工单或报错"
                  className="h-7 w-48 rounded-control border border-border bg-subtle ps-6 pe-6 text-[11.5px] text-fg-1 placeholder:text-fg-3 focus:border-border-strong focus:outline-none"
                />
                {searchInput && (
                  <button
                    type="button"
                    aria-label="清空筛选"
                    onClick={() => {
                      setSearchInput("");
                      void loadItems(provider, "");
                    }}
                    className="absolute end-1.5 top-1/2 -translate-y-1/2 text-fg-3 hover:text-fg-1"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>

              <Button
                type="button"
                size="sm"
                variant={showConfig ? "secondary" : "outline"}
                onClick={() => setShowConfig((v) => !v)}
                className="h-7 px-2.5 text-[11.5px]"
              >
                <Settings className="me-1 h-3 w-3" />
                凭证
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={loading}
                onClick={() => void loadItems(provider, searchInput.trim())}
                className="h-7 px-2.5 text-[11.5px]"
              >
                <RefreshCw
                  className={cn("me-1 h-3 w-3", loading && "animate-spin")}
                />
                拉取
              </Button>
            </div>
          </div>

          {/* 本机凭证折叠配置区 */}
          {showConfig && (
            <div className="space-y-2.5 rounded-control border border-border bg-subtle p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-fg-3">
                <span>
                  直连官方 API · 仅保存至本机{" "}
                  <code className="rounded bg-surface px-1 font-mono text-fg-2">
                    {configPath || "~/.phi/issue_connectors.json"}
                  </code>
                  （0600 权限），或读取环境变量{" "}
                  <code className="font-mono text-fg-2">
                    {activeMeta.envHint}
                  </code>
                </span>
                {activeStatus?.hasToken && (
                  <span className="text-success-text">
                    当前已检测到密钥（
                    {activeStatus.source === "env" ? "环境变量" : "本机文件"}）
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label className="space-y-1 text-[11px] text-fg-3">
                  <span>{activeMeta.endpointLabel}</span>
                  <Input
                    value={endpointDraft}
                    onChange={(e) => setEndpointDraft(e.target.value)}
                    placeholder={activeMeta.endpointPlaceholder}
                    className="h-7 bg-surface text-[12px]"
                  />
                </label>

                {activeMeta.orgLabel && (
                  <label className="space-y-1 text-[11px] text-fg-3">
                    <span>{activeMeta.orgLabel}</span>
                    <Input
                      value={orgDraft}
                      onChange={(e) => setOrgDraft(e.target.value)}
                      placeholder={activeMeta.orgPlaceholder}
                      className="h-7 bg-surface text-[12px]"
                    />
                  </label>
                )}

                <label className="space-y-1 text-[11px] text-fg-3">
                  <span>
                    {activeMeta.tokenLabel}
                    {activeStatus?.hasToken ? "（留空保留现有密钥）" : ""}
                  </span>
                  <Input
                    type="password"
                    value={tokenDraft}
                    onChange={(e) => setTokenDraft(e.target.value)}
                    placeholder={activeMeta.tokenPlaceholder}
                    className="h-7 bg-surface text-[12px]"
                  />
                </label>

                {activeMeta.queryLabel && (
                  <label className="space-y-1 text-[11px] text-fg-3">
                    <span>{activeMeta.queryLabel}</span>
                    <Input
                      value={queryDraft}
                      onChange={(e) => setQueryDraft(e.target.value)}
                      placeholder={activeMeta.queryPlaceholder}
                      className="h-7 bg-surface text-[12px]"
                    />
                  </label>
                )}
              </div>

              <div className="flex items-center justify-end gap-2">
                {activeStatus?.source === "local" && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={savingConfig}
                    onClick={() => {
                      const targetProvider = provider;
                      const targetMeta = activeMeta;
                      setSavingConfig(true);
                      void issueConnectorsApi
                        .saveConfig({ provider: targetProvider, clear: true })
                        .then(() => {
                          toast.success(`已清除本机 ${targetMeta.label} 凭证`);
                          if (activeProviderRef.current === targetProvider) {
                            setEndpointDraft("");
                            setOrgDraft("");
                            setTokenDraft("");
                            void loadItems(targetProvider, "");
                          }
                          void loadStatus();
                        })
                        .catch((err) => {
                          reportFrontendError(
                            "IssueTrackerImportPanel.clearConfig",
                            err,
                          );
                          toast.error(
                            err instanceof Error ? err.message : String(err),
                          );
                        })
                        .finally(() => {
                          setSavingConfig(false);
                        });
                    }}
                    className="h-7 px-2.5 text-[11.5px] text-danger-text hover:text-danger-text"
                  >
                    清除本机凭证
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  disabled={savingConfig}
                  onClick={() => void handleSaveConfig()}
                  className="h-7 px-3 text-[11.5px]"
                >
                  {savingConfig && (
                    <Loader2 className="me-1 h-3 w-3 animate-spin" />
                  )}
                  保存并拉取
                </Button>
              </div>
            </div>
          )}

          {/* 列表区 */}
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-[12px] text-fg-3">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>正在本机直连 {activeMeta.label} API…</span>
            </div>
          ) : error ? (
            <div className="rounded-control border border-danger-text bg-danger-soft px-3 py-2.5 text-[12px] text-danger-text">
              拉取失败：{error}
            </div>
          ) : !configured ? (
            <div className="rounded-control border border-dashed border-border py-6 text-center text-[12px] text-fg-3">
              {noticeMsg ||
                `请先在上方填写本机 ${activeMeta.label} 凭证后点击「保存并拉取」。`}
            </div>
          ) : items.length === 0 ? (
            <div className="rounded-control border border-dashed border-border py-6 text-center text-[12px] text-fg-3">
              当前没有待处理的 {activeMeta.label} 条目
            </div>
          ) : (
            <div className="space-y-1.5">
              {items.map((item) => (
                <div
                  key={`${item.provider}-${item.id}`}
                  className="flex flex-wrap items-start justify-between gap-3 rounded-control border border-border bg-subtle px-3 py-2.5"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded border border-border bg-surface px-1.5 py-0 font-mono text-[10.5px] font-medium text-fg-2">
                        {item.key}
                      </span>
                      <span className="truncate text-[12.5px] font-medium text-fg-1">
                        {item.title}
                      </span>
                      {item.status && (
                        <span className="rounded border border-border bg-surface px-1.5 py-0 text-[10px] text-fg-3">
                          {item.status}
                        </span>
                      )}
                      {item.priority && (
                        <span className="text-[10.5px] text-fg-3">
                          {item.priority}
                        </span>
                      )}
                    </div>
                    {item.summary && (
                      <p className="m-0 line-clamp-2 text-[11.5px] leading-snug text-fg-3">
                        {item.summary}
                      </p>
                    )}
                    <div className="flex flex-wrap items-center gap-2 text-[10.5px] text-fg-3">
                      {item.author && <span>{item.author}</span>}
                      {item.updatedAt && (
                        <span>· {formatTime(item.updatedAt)}</span>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {item.url && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          void invoke("open_external", { url: item.url }).catch(
                            () => toast.error("无法打开浏览器链接"),
                          );
                        }}
                        className="h-7 px-2 text-[11.5px]"
                        title="在浏览器中打开"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        dispatchSendToBot({
                          title: `${item.key} · ${item.title}`,
                          context: item.distillSource,
                          sourceUrl: item.url || null,
                        })
                      }
                      className="h-7 px-2.5 text-[11.5px]"
                    >
                      派给 Bot
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => handleOpenGoldenFinger(item)}
                      className="h-7 px-2.5 text-[11.5px]"
                    >
                      <GoldenFinger className="me-1 h-3.5 w-3.5" />
                      金手指 · 转任务
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
