/**
 * PHI Net Control Plane (Cloudflare Worker + SQLite Durable Object)
 *
 * Strictly control-plane only:
 * 1. Atomic 6-digit one-time pairing codes (60s TTL).
 * 2. Node public key (iroh EndpointId) + display name exchange.
 * 3. Zero user code, chat messages, terminal streams, or API keys ever touch this Worker.
 */

export interface Env {
  BROKER_ORIGIN: string;
  PAIRING_HUB: DurableObjectNamespace;
  /** Optional zero-body APNs/FCM wake webhook (receives only { id, kind, fromNodeId, targetNodeId, platform, token }). */
  PUSH_WEBHOOK_URL?: string;
  PUSH_WEBHOOK_SECRET?: string;
  /** Optional bearer secret required for /push/* endpoints when configured. */
  PUSH_AUTH_SECRET?: string;
  /** Optional comma-separated allowed browser origins (defaults to local/tauri origins). */
  ALLOWED_ORIGINS?: string;
}

interface NodeSummary {
  nodeId: string;
  displayName: string;
  platform: string;
}

interface PairingRecord {
  code: string;
  creator: NodeSummary;
  accepter: NodeSummary | null;
  createdAt: number;
  expiresAt: number;
}

type WakeEventKind = "await_user" | "task_done" | "task_failed" | "group_reply";

interface PushTokenRecord {
  nodeId: string;
  platform: "ios" | "android";
  token: string;
  updatedAt: number;
}

interface WakeEventRecord {
  id: string;
  fromNodeId: string;
  targetNodeId: string;
  kind: WakeEventKind;
  createdAt: number;
}

const PAIR_TTL_MS = 60_000;
const ACCEPTED_RETENTION_MS = 30_000;
const WAKE_INBOX_TTL_MS = 24 * 3600_000;
const WAKE_INBOX_MAX = 50;
const PUSH_WEBHOOK_TIMEOUT_MS = 5_000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 60;
const ALLOWED_WAKE_KINDS = new Set<WakeEventKind>([
  "await_user",
  "task_done",
  "task_failed",
  "group_reply",
]);
const ALLOWED_WAKE_KEYS = new Set(["fromNodeId", "targetNodeId", "kind"]);
const DEFAULT_ALLOWED_ORIGINS = new Set([
  "tauri://localhost",
  "http://tauri.localhost",
  "https://tauri.localhost",
  "http://localhost:3080",
  "http://127.0.0.1:3080",
]);

function resolveCorsOrigin(request: Request | undefined, env?: Env): string {
  const origin = request?.headers.get("Origin")?.trim();
  if (!origin) return "tauri://localhost";
  const configured = env?.ALLOWED_ORIGINS?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (configured && configured.length > 0) {
    return configured.includes(origin) ? origin : "null";
  }
  return DEFAULT_ALLOWED_ORIGINS.has(origin) ? origin : "null";
}

function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function checkPushAuth(request: Request, env: Env): boolean {
  const secret = env.PUSH_AUTH_SECRET?.trim();
  if (!secret) return true;
  const auth = request.headers.get("Authorization")?.trim() ?? "";
  if (!auth.startsWith("Bearer ")) return false;
  return constantTimeEquals(auth.slice(7).trim(), secret);
}

function isValidNodeId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length >= 8 &&
    value.trim().length <= 128
  );
}

function corsHeaders(origin = "tauri://localhost"): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    Vary: "Origin",
  };
}

function json(body: unknown, status = 200, origin = "tauri://localhost"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(origin),
    },
  });
}

function isValidNodeSummary(value: unknown): value is NodeSummary {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.nodeId === "string" &&
    v.nodeId.trim().length >= 8 &&
    v.nodeId.trim().length <= 128 &&
    typeof v.displayName === "string" &&
    v.displayName.trim().length >= 1 &&
    v.displayName.trim().length <= 64 &&
    typeof v.platform === "string" &&
    v.platform.trim().length >= 1 &&
    v.platform.trim().length <= 32
  );
}

function normalizeNode(v: NodeSummary): NodeSummary {
  return {
    nodeId: v.nodeId.trim(),
    displayName: v.displayName.trim(),
    platform: v.platform.trim(),
  };
}

function generateSixDigitCode(): string {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(arr[0] % 1_000_000).padStart(6, "0");
}

export class PairingHub {
  private state: DurableObjectState;
  private rateBuckets = new Map<string, { count: number; resetAt: number }>();

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  private isRateLimited(key: string, now: number): boolean {
    const existing = this.rateBuckets.get(key);
    if (!existing || now >= existing.resetAt) {
      if (this.rateBuckets.size > 1024) {
        for (const [k, v] of this.rateBuckets) {
          if (now >= v.resetAt) this.rateBuckets.delete(k);
        }
      }
      this.rateBuckets.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
      return false;
    }
    if (existing.count >= RATE_LIMIT_MAX_REQUESTS) {
      return true;
    }
    existing.count += 1;
    return false;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const now = Date.now();
    const clientIp = request.headers.get("CF-Connecting-IP") ?? "unknown";
    if (url.pathname.startsWith("/push/") && this.isRateLimited(`push:${clientIp}`, now)) {
      return json({ ok: false, error: "rate_limited" }, 429);
    }
    if (url.pathname.startsWith("/pair/") && this.isRateLimited(`pair:${clientIp}`, now)) {
      return json({ ok: false, error: "rate_limited" }, 429);
    }

    if (request.method === "POST" && url.pathname === "/pair/create") {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || !isValidNodeSummary(body)) {
        return json({ ok: false, error: "invalid_node_payload" }, 400);
      }
      const creator = normalizeNode(body);

      // Generate a unique 6-digit code
      let code = generateSixDigitCode();
      for (let i = 0; i < 5; i += 1) {
        const existing = await this.state.storage.get<PairingRecord>(`pair:${code}`);
        if (!existing || existing.expiresAt < now) break;
        code = generateSixDigitCode();
      }
      const record: PairingRecord = {
        code,
        creator,
        accepter: null,
        createdAt: now,
        expiresAt: now + PAIR_TTL_MS,
      };
      await this.state.storage.put(`pair:${code}`, record);
      return json({
        ok: true,
        code,
        expiresAt: record.expiresAt,
        expiresIn: Math.floor(PAIR_TTL_MS / 1000),
      });
    }

    if (request.method === "POST" && url.pathname === "/pair/accept") {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      const rawCode = typeof body?.code === "string" ? body.code.trim() : "";
      if (!/^\d{6}$/.test(rawCode) || !isValidNodeSummary(body)) {
        return json({ ok: false, error: "invalid_code_or_node" }, 400);
      }
      const accepter = normalizeNode(body);
      const record = await this.state.storage.get<PairingRecord>(`pair:${rawCode}`);
      if (!record || record.expiresAt < now) {
        if (record) await this.state.storage.delete(`pair:${rawCode}`);
        return json({ ok: false, error: "code_expired_or_not_found" }, 404);
      }
      if (record.accepter) {
        return json({ ok: false, error: "code_already_used" }, 409);
      }
      if (record.creator.nodeId === accepter.nodeId) {
        return json({ ok: false, error: "cannot_pair_with_self" }, 400);
      }

      record.accepter = accepter;
      record.expiresAt = now + ACCEPTED_RETENTION_MS;
      await this.state.storage.put(`pair:${rawCode}`, record);
      return json({ ok: true, peer: record.creator });
    }

    if (request.method === "GET" && url.pathname === "/pair/poll") {
      const code = (url.searchParams.get("code") ?? "").trim();
      const nodeId = (url.searchParams.get("nodeId") ?? "").trim();
      if (!/^\d{6}$/.test(code) || !nodeId) {
        return json({ ok: false, error: "invalid_poll_params" }, 400);
      }
      const record = await this.state.storage.get<PairingRecord>(`pair:${code}`);
      if (!record || record.expiresAt < now) {
        if (record) await this.state.storage.delete(`pair:${code}`);
        return json({ ok: true, status: "expired" });
      }
      if (record.creator.nodeId !== nodeId) {
        return json({ ok: false, error: "forbidden" }, 403);
      }
      if (!record.accepter) {
        return json({ ok: true, status: "pending", expiresAt: record.expiresAt });
      }
      const peer = record.accepter;
      await this.state.storage.delete(`pair:${code}`);
      return json({ ok: true, status: "paired", peer });
    }

    if (request.method === "POST" && url.pathname === "/push/register") {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (
        !body ||
        !isValidNodeId(body.nodeId) ||
        (body.platform !== "ios" && body.platform !== "android") ||
        typeof body.token !== "string" ||
        body.token.trim().length < 8 ||
        body.token.trim().length > 512
      ) {
        return json({ ok: false, error: "invalid_push_registration" }, 400);
      }
      const record: PushTokenRecord = {
        nodeId: body.nodeId.trim(),
        platform: body.platform,
        token: body.token.trim(),
        updatedAt: now,
      };
      await this.state.storage.put(`push:token:${record.nodeId}`, record);
      return json({ ok: true, nodeId: record.nodeId, platform: record.platform });
    }

    if (request.method === "DELETE" && url.pathname === "/push/register") {
      const nodeId = (url.searchParams.get("nodeId") ?? "").trim();
      if (!isValidNodeId(nodeId)) {
        return json({ ok: false, error: "invalid_node_id" }, 400);
      }
      await this.state.storage.delete(`push:token:${nodeId}`);
      return json({ ok: true });
    }

    if (request.method === "POST" && url.pathname === "/push/wake") {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) {
        return json({ ok: false, error: "invalid_wake_payload" }, 400);
      }
      // 严守零正文控制面原则：拒绝任何多余字段（防止误传聊天正文、代码或密钥）
      for (const key of Object.keys(body)) {
        if (!ALLOWED_WAKE_KEYS.has(key)) {
          return json({ ok: false, error: "body_forbidden_on_control_plane" }, 400);
        }
      }
      if (
        !isValidNodeId(body.fromNodeId) ||
        !isValidNodeId(body.targetNodeId) ||
        typeof body.kind !== "string" ||
        !ALLOWED_WAKE_KINDS.has(body.kind as WakeEventKind)
      ) {
        return json({ ok: false, error: "invalid_wake_payload" }, 400);
      }
      const event: WakeEventRecord = {
        id: crypto.randomUUID(),
        fromNodeId: body.fromNodeId.trim(),
        targetNodeId: body.targetNodeId.trim(),
        kind: body.kind as WakeEventKind,
        createdAt: now,
      };
      const inboxKey = `push:inbox:${event.targetNodeId}`;
      const existing =
        (await this.state.storage.get<WakeEventRecord[]>(inboxKey)) ?? [];
      const fresh = existing
        .filter((item) => now - item.createdAt < WAKE_INBOX_TTL_MS)
        .slice(-(WAKE_INBOX_MAX - 1));
      fresh.push(event);
      await this.state.storage.put(inboxKey, fresh);

      const tokenRecord = await this.state.storage.get<PushTokenRecord>(
        `push:token:${event.targetNodeId}`,
      );
      return json({
        ok: true,
        event,
        hasToken: Boolean(tokenRecord),
        tokenPlatform: tokenRecord?.platform ?? null,
        token: tokenRecord?.token ?? null,
      });
    }

    if (request.method === "GET" && url.pathname === "/push/inbox") {
      const nodeId = (url.searchParams.get("nodeId") ?? "").trim();
      if (!isValidNodeId(nodeId)) {
        return json({ ok: false, error: "invalid_node_id" }, 400);
      }
      const inboxKey = `push:inbox:${nodeId}`;
      const existing =
        (await this.state.storage.get<WakeEventRecord[]>(inboxKey)) ?? [];
      const events = existing.filter(
        (item) => now - item.createdAt < WAKE_INBOX_TTL_MS,
      );
      await this.state.storage.delete(inboxKey);
      return json({ ok: true, events });
    }

    return json({ ok: false, error: "not_found" }, 404);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = resolveCorsOrigin(request, env);
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(origin),
      });
    }
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return json(
        {
          ok: true,
          service: "phi-net-broker",
          mode: "control-plane-only",
        },
        200,
        origin,
      );
    }
    if (url.pathname.startsWith("/push/") && !checkPushAuth(request, env)) {
      return json({ ok: false, error: "unauthorized" }, 401, origin);
    }
    if (url.pathname === "/push/wake" && request.method === "POST") {
      const id = env.PAIRING_HUB.idFromName("global-pairing-v1");
      const stub = env.PAIRING_HUB.get(id);
      const hubResp = await stub.fetch(request);
      if (!hubResp.ok) {
        const headers = new Headers(hubResp.headers);
        headers.set("Access-Control-Allow-Origin", origin);
        return new Response(hubResp.body, { status: hubResp.status, headers });
      }
      const data = (await hubResp.json()) as {
        ok: boolean;
        event: WakeEventRecord;
        hasToken: boolean;
        tokenPlatform: "ios" | "android" | null;
        token: string | null;
      };
      let delivered = false;
      let reason: string | null = null;
      if (!data.hasToken || !data.token || !data.tokenPlatform) {
        reason = "no_registered_push_token";
      } else if (!env.PUSH_WEBHOOK_URL) {
        reason = "push_provider_not_configured";
      } else {
        try {
          const webhookHeaders: Record<string, string> = {
            "Content-Type": "application/json",
          };
          if (env.PUSH_WEBHOOK_SECRET) {
            webhookHeaders["X-PHI-Webhook-Secret"] = env.PUSH_WEBHOOK_SECRET;
          }
          const relay = await fetch(env.PUSH_WEBHOOK_URL, {
            method: "POST",
            headers: webhookHeaders,
            signal: AbortSignal.timeout(PUSH_WEBHOOK_TIMEOUT_MS),
            body: JSON.stringify({
              id: data.event.id,
              kind: data.event.kind,
              fromNodeId: data.event.fromNodeId,
              targetNodeId: data.event.targetNodeId,
              platform: data.tokenPlatform,
              token: data.token,
            }),
          });
          delivered = relay.ok;
          if (!relay.ok) reason = `push_webhook_${relay.status}`;
        } catch {
          reason = "push_webhook_error";
        }
      }
      // 绝不在响应中回显 device token
      return json({ ok: true, eventId: data.event.id, delivered, reason }, 200, origin);
    }
    if (
      url.pathname === "/pair/create" ||
      url.pathname === "/pair/accept" ||
      url.pathname === "/pair/poll" ||
      url.pathname === "/push/register" ||
      url.pathname === "/push/inbox"
    ) {
      const id = env.PAIRING_HUB.idFromName("global-pairing-v1");
      const stub = env.PAIRING_HUB.get(id);
      const hubResp = await stub.fetch(request);
      const headers = new Headers(hubResp.headers);
      headers.set("Access-Control-Allow-Origin", origin);
      return new Response(hubResp.body, { status: hubResp.status, headers });
    }
    return json({ ok: false, error: "not_found" }, 404, origin);
  },
};
