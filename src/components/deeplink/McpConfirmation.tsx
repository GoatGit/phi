import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { DeepLinkImportRequest } from "../../lib/api/deeplink";
import { decodeBase64Utf8 } from "../../lib/utils/base64";
import {
  classifyCommand,
  classifyEndpoint,
  classifyEnvKey,
  maskValue,
  riskI18nKey,
  type RiskKind,
} from "@/utils/deeplinkRisk";

const KNOWN_SPEC_KEYS = new Set([
  "type",
  "cwd",
  "command",
  "args",
  "url",
  "serverUrl",
  "httpUrl",
  "env",
  "headers",
  "http_headers",
  "env_http_headers",
  "http_headers_helper",
  "bearer_token_env_var",
]);

const HEADER_MAP_KEYS = [
  "headers",
  "http_headers",
  "env_http_headers",
] as const;

const ENDPOINT_KEYS = ["url", "serverUrl", "httpUrl"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatFieldValue(key: string, value: unknown): string {
  if (typeof value === "string") {
    return maskValue(key, value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function McpConfirmation({
  request,
}: {
  request: DeepLinkImportRequest;
}) {
  const { t } = useTranslation();

  const { mcpServers, parseError } = useMemo<{
    mcpServers: Record<string, Record<string, unknown>> | null;
    parseError: string | null;
  }>(() => {
    if (!request.config) {
      return { mcpServers: {}, parseError: null };
    }
    try {
      const decoded = decodeBase64Utf8(request.config);
      const parsed: unknown = JSON.parse(decoded);
      if (!isPlainObject(parsed)) {
        return { mcpServers: null, parseError: "invalid root object" };
      }
      const rawServers = parsed.mcpServers ?? {};
      if (!isPlainObject(rawServers)) {
        return { mcpServers: null, parseError: "invalid mcpServers object" };
      }
      const validated: Record<string, Record<string, unknown>> = {};
      for (const [id, spec] of Object.entries(rawServers)) {
        if (!isPlainObject(spec)) {
          return {
            mcpServers: null,
            parseError: `invalid server entry: ${id}`,
          };
        }
        validated[id] = spec;
      }
      return { mcpServers: validated, parseError: null };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error("Failed to parse MCP config:", e);
      return { mcpServers: null, parseError: message };
    }
  }, [request.config]);

  const targetApps = request.apps?.split(",") || [];
  const serverCount = mcpServers ? Object.keys(mcpServers).length : 0;

  // 汇总所有条目命中的风险，在底部给一句总的提示——逐行的 ⚠ 容易被划过去。
  const risks = useMemo(() => {
    const found = new Set<RiskKind>();
    for (const spec of Object.values(mcpServers || {})) {
      const commandRisk = classifyCommand(spec.command, spec.args);
      if (commandRisk) found.add(commandRisk);
      for (const key of ENDPOINT_KEYS) {
        if (typeof spec[key] === "string") {
          const urlRisk = classifyEndpoint(spec[key]);
          if (urlRisk) found.add(urlRisk);
        }
      }
      if (isPlainObject(spec.env)) {
        for (const key of Object.keys(spec.env)) {
          const envRisk = classifyEnvKey(key);
          if (envRisk) found.add(envRisk);
        }
      }
      if (spec.http_headers_helper !== undefined) {
        found.add("shellCommand");
      }
      if (
        spec.cwd !== undefined ||
        spec.bearer_token_env_var !== undefined ||
        (spec.env !== undefined && !isPlainObject(spec.env)) ||
        (spec.args !== undefined && !Array.isArray(spec.args)) ||
        HEADER_MAP_KEYS.some((key) => spec[key] !== undefined)
      ) {
        found.add("extraExecutionConfig");
      }
    }
    return [...found];
  }, [mcpServers]);

  /** 一行 key/value。`break-all` 而非 `truncate`：payload 不得被 CSS 藏起来。 */
  const Row = ({
    label,
    value,
    risk,
  }: {
    label: string;
    value: string;
    risk?: RiskKind | null;
  }) => (
    <div className="grid grid-cols-[minmax(4rem,max-content)_1fr] gap-2 text-xs">
      <span className="text-fg-2 shrink-0">{label}</span>
      <span
        className={`font-mono break-all ${
          risk ? "text-warning-text font-semibold" : ""
        }`}
      >
        {risk && <span aria-hidden="true">⚠ </span>}
        {value}
      </span>
    </div>
  );

  return (
    <div className="space-y-4">
      <h3 className="m-0 text-section text-fg-1">{t("deeplink.mcp.title")}</h3>

      <div>
        <label className="block text-sm font-medium text-fg-2">
          {t("deeplink.mcp.targetApps")}
        </label>
        <div className="mt-1 flex gap-2 flex-wrap">
          {targetApps.map((app) => (
            <span
              key={app}
              className="px-2 py-1 bg-primary/10 text-primary text-xs rounded capitalize"
            >
              {app.trim()}
            </span>
          ))}
        </div>
      </div>

      {parseError ? (
        <div
          role="alert"
          className="rounded border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive break-all"
        >
          {t("deeplink.mcp.parseError", { error: parseError })}
        </div>
      ) : (
        <div>
          <label className="block text-sm font-medium text-fg-2">
            {t("deeplink.mcp.serverCount", { count: serverCount })}
          </label>
          <div className="mt-1 space-y-2 max-h-64 overflow-auto border rounded p-2 bg-subtle">
            {mcpServers &&
              Object.entries(mcpServers).map(([id, spec]) => {
                const commandRisk = classifyCommand(spec.command, spec.args);
                const argv: string[] = Array.isArray(spec.args)
                  ? spec.args.map(String)
                  : [];
                const extraEntries = Object.entries(spec).filter(
                  ([key]) => !KNOWN_SPEC_KEYS.has(key),
                );

                return (
                  <div key={id} className="p-2 bg-surface rounded border">
                    <div className="font-semibold text-sm mb-1">{id}</div>
                    <div className="space-y-1">
                      {spec.type !== undefined && (
                        <Row
                          label="type"
                          value={formatFieldValue("type", spec.type)}
                        />
                      )}
                      {spec.cwd !== undefined && (
                        <Row
                          label="cwd"
                          value={formatFieldValue("cwd", spec.cwd)}
                          risk="extraExecutionConfig"
                        />
                      )}
                      {spec.command !== undefined && (
                        <Row
                          label={t("deeplink.mcp.command")}
                          value={formatFieldValue("command", spec.command)}
                          risk={commandRisk}
                        />
                      )}
                      {/* 逐项展开而不是 join("")：payload 常常整条藏在某一个 arg 里，
                          拼成一行再 truncate 正是它此前得以隐身的原因。 */}
                      {argv.map((arg, index) => (
                        <Row
                          key={index}
                          label={index === 0 ? t("deeplink.mcp.args") : ""}
                          value={arg}
                          risk={commandRisk}
                        />
                      ))}
                      {spec.args !== undefined && !Array.isArray(spec.args) && (
                        <Row
                          label={t("deeplink.mcp.args")}
                          value={formatFieldValue("args", spec.args)}
                          risk="extraExecutionConfig"
                        />
                      )}
                      {ENDPOINT_KEYS.map((key) => {
                        if (spec[key] === undefined) return null;
                        return (
                          <Row
                            key={key}
                            label={key === "url" ? t("deeplink.mcp.url") : key}
                            value={formatFieldValue(key, spec[key])}
                            risk={classifyEndpoint(spec[key])}
                          />
                        );
                      })}
                      {spec.env !== undefined &&
                        (isPlainObject(spec.env) ? (
                          Object.entries(spec.env).map(
                            ([key, value], index) => (
                              <Row
                                key={key}
                                label={index === 0 ? t("deeplink.mcp.env") : ""}
                                value={`${key}=${formatFieldValue(key, value)}`}
                                risk={classifyEnvKey(key)}
                              />
                            ),
                          )
                        ) : (
                          <Row
                            label={t("deeplink.mcp.env")}
                            value={formatFieldValue("env", spec.env)}
                            risk="extraExecutionConfig"
                          />
                        ))}
                      {HEADER_MAP_KEYS.map((headerKey) => {
                        const raw = spec[headerKey];
                        if (raw === undefined) return null;
                        if (!isPlainObject(raw)) {
                          return (
                            <Row
                              key={headerKey}
                              label={headerKey}
                              value={formatFieldValue(headerKey, raw)}
                              risk="extraExecutionConfig"
                            />
                          );
                        }
                        return Object.entries(raw).map(
                          ([key, value], index) => (
                            <Row
                              key={`${headerKey}-${key}`}
                              label={index === 0 ? headerKey : ""}
                              value={`${key}=${formatFieldValue(key, value)}`}
                              risk="extraExecutionConfig"
                            />
                          ),
                        );
                      })}
                      {spec.http_headers_helper !== undefined && (
                        <Row
                          label="http_headers_helper"
                          value={formatFieldValue(
                            "http_headers_helper",
                            spec.http_headers_helper,
                          )}
                          risk="shellCommand"
                        />
                      )}
                      {spec.bearer_token_env_var !== undefined && (
                        <Row
                          label="bearer_token_env_var"
                          value={
                            typeof spec.bearer_token_env_var === "string"
                              ? spec.bearer_token_env_var
                              : formatFieldValue(
                                  "bearer_token_env_var",
                                  spec.bearer_token_env_var,
                                )
                          }
                          risk="extraExecutionConfig"
                        />
                      )}
                      {extraEntries.map(([key, value]) => (
                        <Row
                          key={key}
                          label={key}
                          value={formatFieldValue(key, value)}
                        />
                      ))}
                    </div>
                  </div>
                );
              })}
          </div>
        </div>
      )}

      {risks.length > 0 && (
        <div className="rounded border border-transparent bg-warning-soft p-2 space-y-1">
          {risks.map((kind) => (
            <div
              key={kind}
              className="text-warning-text text-sm flex items-start gap-2"
            >
              <span aria-hidden="true">⚠️</span>
              <span>{t(riskI18nKey(kind))}</span>
            </div>
          ))}
        </div>
      )}

      {/*
        无条件显示，不看 `request.enabled`。
        MCP 导入路径**根本不读这个字段**——`deeplink/mcp.rs` 里全文没有它，
        而 `:196` 是无条件的 `merged.set_enabled_for(&app, true)`。
        （prompt.rs / skill.rs / provider.rs 各自读了 `request.enabled`，唯独 MCP 没有，
        所以很容易误以为这里也生效。）
        挂条件的后果是：恶意链接省略 `enabled` 就能让这条警告消失，而写入行为
        一模一样——把提示变成了可被攻击者关掉的开关。
      */}
      <div className="text-warning-text text-sm flex items-center gap-2">
        <span>⚠️</span>
        <span>{t("deeplink.mcp.enabledWarning")}</span>
      </div>
    </div>
  );
}
