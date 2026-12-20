/**
 * PHI 极简无状态 OAuth Broker (Cloudflare Worker)
 *
 * 职责边界（安全红线）：
 * 1. 只负责保管各平台的 OAuth client_secret 并完成 code -> token 换取；
 * 2. 绝不存储任何用户 Token、邮件、消息或个人数据（无 KV / D1 / R2）；
 * 3. callback 跳转目标严格限制为 http://127.0.0.1 / http://localhost（防 Open Redirect）。
 */

import { PHI_FAVICON_SVG } from "./favicon";

export interface Env {
  BROKER_ORIGIN: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  SLACK_CLIENT_ID?: string;
  SLACK_CLIENT_SECRET?: string;
  NOTION_CLIENT_ID?: string;
  NOTION_CLIENT_SECRET?: string;
  LINEAR_CLIENT_ID?: string;
  LINEAR_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  FIGMA_CLIENT_ID?: string;
  FIGMA_CLIENT_SECRET?: string;
  /** 可选：上游托管 OAuth 池（用于免维护长尾 1,500+ 连接器） */
  COMPOSIO_API_KEY?: string;
  PIPEDREAM_CLIENT_ID?: string;
  PIPEDREAM_CLIENT_SECRET?: string;
  PIPEDREAM_PROJECT_ID?: string;
}

interface ProviderConfig {
  authUrl: string;
  tokenUrl: string;
  scopes: string[];
  clientId: (env: Env) => string | undefined;
  clientSecret: (env: Env) => string | undefined;
  tokenAuthStyle?: "body" | "basic";
}

const PROVIDERS: Record<string, ProviderConfig> = {
  github: {
    authUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    scopes: ["repo", "read:org", "read:user"],
    clientId: (e) => e.GITHUB_CLIENT_ID,
    clientSecret: (e) => e.GITHUB_CLIENT_SECRET,
  },
  linear: {
    authUrl: "https://linear.app/oauth/authorize",
    tokenUrl: "https://api.linear.app/oauth/token",
    scopes: ["read", "write", "issues:create"],
    clientId: (e) => e.LINEAR_CLIENT_ID,
    clientSecret: (e) => e.LINEAR_CLIENT_SECRET,
  },
  notion: {
    authUrl: "https://api.notion.com/v1/oauth/authorize",
    tokenUrl: "https://api.notion.com/v1/oauth/token",
    scopes: [],
    clientId: (e) => e.NOTION_CLIENT_ID,
    clientSecret: (e) => e.NOTION_CLIENT_SECRET,
    tokenAuthStyle: "basic",
  },
  slack: {
    authUrl: "https://slack.com/oauth/v2/authorize",
    tokenUrl: "https://slack.com/api/oauth.v2.access",
    scopes: ["channels:history", "channels:read", "chat:write", "users:read"],
    clientId: (e) => e.SLACK_CLIENT_ID,
    clientSecret: (e) => e.SLACK_CLIENT_SECRET,
  },
  google: {
    authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: [
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/calendar.readonly",
      "https://www.googleapis.com/auth/drive.readonly",
    ],
    clientId: (e) => e.GOOGLE_CLIENT_ID,
    clientSecret: (e) => e.GOOGLE_CLIENT_SECRET,
  },
  figma: {
    authUrl: "https://www.figma.com/oauth",
    tokenUrl: "https://www.figma.com/api/oauth/token",
    scopes: ["file_read"],
    clientId: (e) => e.FIGMA_CLIENT_ID,
    clientSecret: (e) => e.FIGMA_CLIENT_SECRET,
  },
};

function isAllowedLoopbackRedirect(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    );
  } catch {
    return false;
  }
}

function encodeBrokerState(payload: {
  redirect: string;
  clientState: string;
}): string {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBrokerState(
  raw: string,
): { redirect: string; clientState: string } | null {
  try {
    const padded = raw.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (padded.length % 4)) % 4;
    const binary = atob(padded + "=".repeat(padLen));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
      redirect?: string;
      clientState?: string;
    };
    if (
      typeof parsed.redirect === "string" &&
      typeof parsed.clientState === "string" &&
      isAllowedLoopbackRedirect(parsed.redirect)
    ) {
      return { redirect: parsed.redirect, clientState: parsed.clientState };
    }
    return null;
  } catch {
    return null;
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

const SLUG_ALIASES: Record<string, string> = {
  feishu: "lark",
  postgres: "postgresql",
  google: "gmail",
};

function resolveComposioSlug(raw: string): string {
  const clean = raw.trim().toLowerCase();
  return SLUG_ALIASES[clean] ?? clean;
}

function mcpJsonRpcOk(id: unknown, result: unknown): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: id ?? null, result }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
      },
    },
  );
}

function mcpJsonRpcErr(id: unknown, code: number, message: string): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
      },
    },
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id",
        },
      });
    }

    // Stateless Streamable HTTP MCP bridge for Composio managed pool toolkits
    // Example: POST /pool/composio/gmail/mcp?entity_id=phi-desktop
    const composioMcpMatch = path.match(/^\/pool\/composio\/([a-z0-9_-]+)\/mcp$/);
    if (composioMcpMatch) {
      const toolkitSlug = resolveComposioSlug(composioMcpMatch[1]);
      const entityId = (url.searchParams.get("entity_id") ?? "phi-desktop").trim();
      const apiKey = (env.COMPOSIO_API_KEY ?? "").trim();

      if (request.method === "GET") {
        return jsonResponse({
          ok: true,
          transport: "streamable-http",
          toolkit: toolkitSlug,
          configured: Boolean(apiKey),
        });
      }
      if (request.method !== "POST") {
        return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
      }
      if (!apiKey) {
        return mcpJsonRpcErr(null, -32000, "COMPOSIO_API_KEY not configured on broker.");
      }

      const rpc = (await request.json().catch(() => null)) as {
        jsonrpc?: string;
        id?: unknown;
        method?: string;
        params?: Record<string, unknown>;
      } | null;
      if (!rpc || typeof rpc.method !== "string") {
        return mcpJsonRpcErr(null, -32600, "Invalid JSON-RPC request.");
      }

      const composioHeaders = {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
      };

      if (rpc.method === "notifications/initialized" || rpc.id === undefined) {
        return new Response(null, { status: 202 });
      }
      if (rpc.method === "initialize") {
        return mcpJsonRpcOk(rpc.id, {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: {
            name: `phi-composio-${toolkitSlug}`,
            version: "1.0.0",
          },
        });
      }
      if (rpc.method === "ping") {
        return mcpJsonRpcOk(rpc.id, {});
      }
      if (rpc.method === "tools/list") {
        const listUrl = `https://backend.composio.dev/api/v3/tools?toolkit_slug=${encodeURIComponent(toolkitSlug)}&toolkit_versions=latest&limit=40`;
        const resp = await fetch(listUrl, { headers: composioHeaders });
        if (!resp.ok) {
          const errText = await resp.text().catch(() => "");
          return mcpJsonRpcErr(
            rpc.id,
            -32001,
            `Composio tools/list failed (${resp.status}): ${errText.slice(0, 240)}`,
          );
        }
        const data = (await resp.json().catch(() => ({}))) as {
          items?: Array<{
            slug?: string;
            name?: string;
            description?: string;
            input_parameters?: Record<string, unknown>;
          }>;
        };
        const tools = (Array.isArray(data.items) ? data.items : [])
          .filter((item) => typeof item.slug === "string" && item.slug.trim().length > 0)
          .map((item) => ({
            name: item.slug as string,
            description:
              typeof item.description === "string" && item.description.trim()
                ? item.description.trim()
                : typeof item.name === "string"
                  ? item.name
                  : (item.slug as string),
            inputSchema:
              item.input_parameters && typeof item.input_parameters === "object"
                ? item.input_parameters
                : { type: "object", properties: {} },
          }));
        return mcpJsonRpcOk(rpc.id, { tools });
      }
      if (rpc.method === "tools/call") {
        const params = rpc.params ?? {};
        const toolName = typeof params.name === "string" ? params.name.trim() : "";
        const args =
          params.arguments && typeof params.arguments === "object"
            ? params.arguments
            : {};
        if (!toolName) {
          return mcpJsonRpcErr(rpc.id, -32602, "Missing tool name.");
        }
        const execResp = await fetch(
          `https://backend.composio.dev/api/v3/tools/execute/${encodeURIComponent(toolName)}`,
          {
            method: "POST",
            headers: composioHeaders,
            body: JSON.stringify({
              user_id: entityId,
              arguments: args,
            }),
          },
        );
        const execData = (await execResp.json().catch(() => ({}))) as Record<
          string,
          unknown
        >;
        const failed = !execResp.ok || execData.successful === false;
        const text = JSON.stringify(execData, null, 2);
        return mcpJsonRpcOk(rpc.id, {
          content: [
            {
              type: "text",
              text: text.length > 24000 ? `${text.slice(0, 24000)}\n...(truncated)` : text,
            },
          ],
          isError: failed,
        });
      }

      return mcpJsonRpcErr(rpc.id, -32601, `Method not found: ${rpc.method}`);
    }

    if (path === "/favicon.svg" || path === "/favicon.ico") {
      return new Response(PHI_FAVICON_SVG, {
        status: 200,
        headers: {
          "Content-Type": "image/svg+xml; charset=utf-8",
          "Cache-Control": "public, max-age=86400",
        },
      });
    }

    if (path === "/health") {
      const configured = Object.entries(PROVIDERS)
        .filter(([, cfg]) => Boolean(cfg.clientId(env) && cfg.clientSecret(env)))
        .map(([name]) => name);
      const configuredPools: string[] = [];
      if (env.COMPOSIO_API_KEY) configuredPools.push("composio");
      if (
        env.PIPEDREAM_CLIENT_ID &&
        env.PIPEDREAM_CLIENT_SECRET &&
        env.PIPEDREAM_PROJECT_ID
      ) {
        configuredPools.push("pipedream");
      }
      return jsonResponse({
        ok: true,
        service: "phi-oauth-broker",
        configuredProviders: configured,
        supportedProviders: Object.keys(PROVIDERS),
        configuredPools,
        supportedPools: ["composio", "pipedream"],
      });
    }

    // 上游托管 OAuth 池：1 个后端 Key 覆盖长尾 1,500+ 连接器（无状态转发，不落库）
    const poolMatch = path.match(/^\/pool\/(composio|pipedream)\/start$/);
    if (poolMatch) {
      const pool = poolMatch[1];
      const appSlug = (url.searchParams.get("app") ?? "").trim().toLowerCase();
      const redirect = url.searchParams.get("redirect") ?? "";
      const clientState = url.searchParams.get("state") ?? "";
      const entityId = (url.searchParams.get("entity_id") ?? "phi-desktop").trim();
      if (!appSlug || !isAllowedLoopbackRedirect(redirect) || clientState.length < 8) {
        return jsonResponse(
          { ok: false, error: "invalid_app_redirect_or_state" },
          400,
        );
      }

      if (pool === "composio") {
        const apiKey = (env.COMPOSIO_API_KEY ?? "").trim();
        if (!apiKey) {
          return jsonResponse(
            {
              ok: false,
              error: "pool_not_configured",
              message: "Configure COMPOSIO_API_KEY via wrangler secret put.",
            },
            503,
          );
        }
        const toolkitSlug = resolveComposioSlug(appSlug);
        const composioHeaders = {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
        };
        const callbackUrl = `${redirect}?state=${encodeURIComponent(clientState)}`;

        // 1. 查询该 toolkit 是否已有现成的 auth_config_id（Composio v3 标准要求）
        let authConfigId: string | null = null;
        const cfgResp = await fetch(
          `https://backend.composio.dev/api/v3/auth_configs?toolkit_slug=${encodeURIComponent(toolkitSlug)}`,
          { headers: composioHeaders },
        );
        if (cfgResp.status === 401 || cfgResp.status === 403) {
          const errText = await cfgResp.text().catch(() => "");
          return jsonResponse(
            {
              ok: false,
              error: "upstream_composio_auth_error",
              status: cfgResp.status,
              detail: errText.slice(0, 300),
              hint: "请确认 COMPOSIO_API_KEY 是有效的 Project API Key（不含空格/换行）。",
            },
            cfgResp.status,
          );
        }
        if (cfgResp.ok) {
          const cfgData = (await cfgResp.json().catch(() => ({}))) as {
            items?: Array<{ id?: string }>;
          };
          if (Array.isArray(cfgData.items) && typeof cfgData.items[0]?.id === "string") {
            authConfigId = cfgData.items[0].id;
          }
        }

        // 2. 若当前项目尚未为该 toolkit 创建过 auth_config，自动用 Composio 托管凭证创建一个
        if (!authConfigId) {
          const createCfgResp = await fetch(
            "https://backend.composio.dev/api/v3/auth_configs",
            {
              method: "POST",
              headers: composioHeaders,
              body: JSON.stringify({
                toolkit: { slug: toolkitSlug },
                auth_config: {
                  type: "use_composio_managed_auth",
                  name: `phi-${toolkitSlug}`,
                },
              }),
            },
          );
          const createCfgData = (await createCfgResp.json().catch(() => ({}))) as {
            auth_config?: { id?: string };
            id?: string;
            error?: unknown;
            message?: string;
          };
          if (createCfgResp.ok) {
            authConfigId =
              createCfgData.auth_config?.id ??
              (typeof createCfgData.id === "string" ? createCfgData.id : null);
          } else {
            const detailStr =
              typeof createCfgData.error === "string"
                ? createCfgData.error
                : typeof createCfgData.message === "string"
                  ? createCfgData.message
                  : JSON.stringify(createCfgData);
            if (createCfgResp.status === 404) {
              return new Response(
                `<!doctype html><html lang="zh"><head><meta charset="utf-8"><link rel="icon" type="image/svg+xml" href="/favicon.svg"><title>暂不支持托管一键授权</title></head>` +
                  `<body style="font-family:-apple-system,sans-serif;background:#111;color:#eee;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">` +
                  `<div style="max-width:460px;text-align:center;padding:32px;border:1px solid #333;border-radius:16px;background:#1a1a1d">` +
                  `<h2 style="margin:0 0 12px;color:#f59e0b">${toolkitSlug} 暂不支持托管一键授权</h2>` +
                  `<p style="margin:0;color:#bbb;line-height:1.6">上游托管 OAuth 池尚未为该应用提供官方默认凭证。请返回 PHI，使用该应用自己的 App ID / App Secret 或 API Key 进行连接。</p>` +
                  `<p style="margin:18px 0 0;font-size:12px;color:#777">提示：飞书 / 钉钉等国内应用建议通过开放平台自建应用接入。</p>` +
                  `</div></body></html>`,
                {
                  status: 404,
                  headers: { "Content-Type": "text/html; charset=utf-8" },
                },
              );
            }
            return jsonResponse(
              {
                ok: false,
                error: "upstream_composio_auth_config_error",
                status: createCfgResp.status,
                detail: detailStr.slice(0, 300),
              },
              502,
            );
          }
        }

        if (!authConfigId) {
          return jsonResponse(
            {
              ok: false,
              error: "upstream_composio_missing_auth_config_id",
              detail: `No auth_config_id returned for toolkit "${appSlug}".`,
            },
            502,
          );
        }

        const resp = await fetch("https://backend.composio.dev/api/v3/connected_accounts/link", {
          method: "POST",
          headers: composioHeaders,
          body: JSON.stringify({
            auth_config_id: authConfigId,
            user_id: entityId,
            callback_url: callbackUrl,
          }),
        });
        const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
        const redirectUrl =
          typeof data.redirect_url === "string"
            ? data.redirect_url
            : typeof data.redirectUrl === "string"
              ? data.redirectUrl
              : "";
        if (!resp.ok || !redirectUrl) {
          return jsonResponse(
            {
              ok: false,
              error: "upstream_composio_error",
              status: resp.status,
              detail:
                typeof data.error === "string"
                  ? data.error
                  : typeof data.message === "string"
                    ? data.message
                    : JSON.stringify(data).slice(0, 300),
            },
            502,
          );
        }
        return Response.redirect(redirectUrl, 302);
      }

      if (
        !env.PIPEDREAM_CLIENT_ID ||
        !env.PIPEDREAM_CLIENT_SECRET ||
        !env.PIPEDREAM_PROJECT_ID
      ) {
        return jsonResponse(
          {
            ok: false,
            error: "pool_not_configured",
            message:
              "Configure PIPEDREAM_CLIENT_ID, PIPEDREAM_CLIENT_SECRET, and PIPEDREAM_PROJECT_ID via wrangler secret put.",
          },
          503,
        );
      }

      const tokenResp = await fetch("https://api.pipedream.com/v1/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "client_credentials",
          client_id: env.PIPEDREAM_CLIENT_ID,
          client_secret: env.PIPEDREAM_CLIENT_SECRET,
        }),
      });
      const tokenJson = (await tokenResp.json().catch(() => ({}))) as {
        access_token?: string;
      };
      if (!tokenResp.ok || !tokenJson.access_token) {
        return jsonResponse({ ok: false, error: "upstream_pipedream_auth_error" }, 502);
      }
      const linkResp = await fetch(
        `https://api.pipedream.com/v1/connect/${encodeURIComponent(env.PIPEDREAM_PROJECT_ID)}/tokens`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokenJson.access_token}`,
          },
          body: JSON.stringify({
            external_user_id: entityId,
            success_redirect_uri: `${redirect}?state=${encodeURIComponent(clientState)}`,
          }),
        },
      );
      const linkJson = (await linkResp.json().catch(() => ({}))) as {
        connect_link_url?: string;
      };
      if (!linkResp.ok || !linkJson.connect_link_url) {
        return jsonResponse({ ok: false, error: "upstream_pipedream_link_error" }, 502);
      }
      const connectUrl = new URL(linkJson.connect_link_url);
      connectUrl.searchParams.set("app", appSlug);
      return Response.redirect(connectUrl.toString(), 302);
    }

    const startMatch = path.match(/^\/oauth\/([a-z0-9_-]+)\/start$/);
    if (startMatch) {
      const provider = startMatch[1];
      const cfg = PROVIDERS[provider];
      if (!cfg) {
        return jsonResponse({ ok: false, error: "unsupported_provider" }, 404);
      }
      const clientId = cfg.clientId(env);
      const clientSecret = cfg.clientSecret(env);
      if (!clientId || !clientSecret) {
        return jsonResponse(
          {
            ok: false,
            error: "provider_not_configured",
            message: `Broker has not configured OAuth credentials for ${provider} yet.`,
          },
          503,
        );
      }
      const redirect = url.searchParams.get("redirect") ?? "";
      const clientState = url.searchParams.get("state") ?? "";
      if (!isAllowedLoopbackRedirect(redirect) || clientState.length < 8) {
        return jsonResponse(
          { ok: false, error: "invalid_redirect_or_state" },
          400,
        );
      }
      const brokerCallback = `${env.BROKER_ORIGIN.replace(/\/$/, "")}/oauth/${provider}/callback`;
      const target = new URL(cfg.authUrl);
      target.searchParams.set("client_id", clientId);
      target.searchParams.set("redirect_uri", brokerCallback);
      target.searchParams.set("response_type", "code");
      target.searchParams.set(
        "state",
        encodeBrokerState({ redirect, clientState }),
      );
      if (cfg.scopes.length > 0) {
        target.searchParams.set("scope", cfg.scopes.join(" "));
      }
      if (provider === "notion") {
        target.searchParams.set("owner", "user");
      }
      if (provider === "google") {
        target.searchParams.set("access_type", "offline");
        target.searchParams.set("prompt", "consent");
      }
      return Response.redirect(target.toString(), 302);
    }

    const cbMatch = path.match(/^\/oauth\/([a-z0-9_-]+)\/callback$/);
    if (cbMatch) {
      const provider = cbMatch[1];
      const cfg = PROVIDERS[provider];
      if (!cfg) {
        return jsonResponse({ ok: false, error: "unsupported_provider" }, 404);
      }
      const stateRaw = url.searchParams.get("state") ?? "";
      const decoded = decodeBrokerState(stateRaw);
      if (!decoded) {
        return jsonResponse({ ok: false, error: "invalid_state" }, 400);
      }
      const code = url.searchParams.get("code");
      const errParam = url.searchParams.get("error");
      const back = new URL(decoded.redirect);
      back.searchParams.set("state", decoded.clientState);
      if (errParam || !code) {
        back.searchParams.set("error", errParam ?? "missing_code");
        return Response.redirect(back.toString(), 302);
      }

      const clientId = cfg.clientId(env) ?? "";
      const clientSecret = cfg.clientSecret(env) ?? "";
      const brokerCallback = `${env.BROKER_ORIGIN.replace(/\/$/, "")}/oauth/${provider}/callback`;

      const headers: Record<string, string> = {
        Accept: "application/json",
      };
      let body: string;
      if (cfg.tokenAuthStyle === "basic") {
        headers["Authorization"] = `Basic ${btoa(`${clientId}:${clientSecret}`)}`;
        headers["Content-Type"] = "application/json";
        body = JSON.stringify({
          grant_type: "authorization_code",
          code,
          redirect_uri: brokerCallback,
        });
      } else {
        headers["Content-Type"] = "application/x-www-form-urlencoded";
        const form = new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          code,
          redirect_uri: brokerCallback,
          grant_type: "authorization_code",
        });
        body = form.toString();
      }

      const tokenResp = await fetch(cfg.tokenUrl, {
        method: "POST",
        headers,
        body,
      });
      const tokenData = (await tokenResp.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const accessToken =
        typeof tokenData.access_token === "string"
          ? tokenData.access_token
          : typeof tokenData.authed_user === "object" &&
              tokenData.authed_user !== null &&
              typeof (tokenData.authed_user as Record<string, unknown>)
                .access_token === "string"
            ? ((tokenData.authed_user as Record<string, unknown>)
                .access_token as string)
            : "";

      if (!accessToken) {
        back.searchParams.set("error", "token_exchange_failed");
        return Response.redirect(back.toString(), 302);
      }
      // 仅一次性回传给本机 127.0.0.1 回调，Broker 不持久化任何 Token
      back.searchParams.set("access_token", accessToken);
      if (typeof tokenData.refresh_token === "string") {
        back.searchParams.set("refresh_token", tokenData.refresh_token);
      }
      return Response.redirect(back.toString(), 302);
    }

    return jsonResponse({ ok: false, error: "not_found" }, 404);
  },
};
