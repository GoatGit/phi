import { deliverNative, configured, type ProviderEnv } from "./push.ts";
/**
 * PHI Net Control Plane (Cloudflare Worker + SQLite Durable Object)
 *
 * Strictly control-plane only:
 * 1. Atomic 6-digit one-time pairing codes (60s TTL).
 * 2. Node public key (iroh EndpointId) + display name exchange.
 * 3. Zero user code, chat messages, terminal streams, or API keys ever touch this Worker.
 */

export interface Env extends ProviderEnv {
  BROKER_ORIGIN: string;
  PAIRING_HUB: DurableObjectNamespace;
  /** Optional zero-body APNs/FCM wake webhook (receives only { id, kind, fromNodeId, targetNodeId, platform, token }). */
  PUSH_WEBHOOK_URL?: string;
  PUSH_WEBHOOK_SECRET?: string;
  /** Optional bearer secret required for /push/* endpoints when configured. */
  PUSH_AUTH_SECRET?: string;
  /** Set to "true" or "1" after clients upgrade to require per-device Ed25519 signatures on /push/*. */
  PUSH_REQUIRE_SIGNATURE?: string;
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

interface SenderGrant { nodeId: string; chat: boolean; tasks: boolean; }
interface PushTokenRecord {
  allowedSenders?: SenderGrant[];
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

function permits(grants: SenderGrant[], event: WakeEventRecord) {
  const channel = event.kind === "group_reply" || event.kind === "await_user" ? "chat" : "tasks";
  const from = event.fromNodeId.trim().toLowerCase();
  return grants.some((grant) => grant.nodeId.trim().toLowerCase() === from && grant[channel]);
}

const PAIR_TTL_MS = 60_000;
const ACCEPTED_RETENTION_MS = 30_000;
const WAKE_INBOX_TTL_MS = 24 * 3600_000;
const WAKE_INBOX_MAX = 50;
const PUSH_WEBHOOK_TIMEOUT_MS = 5_000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 60;
const SIGNATURE_MAX_SKEW_MS = 5 * 60_000;
const MAX_NONCES_PER_NODE = 256;
const MAX_DO_DELETE_BATCH = 128;
const MAX_PUSH_BODY_BYTES = 64 * 1024;

async function deleteChunked(
  storage: DurableObjectStorage,
  keys: string[],
): Promise<void> {
  for (let i = 0; i < keys.length; i += MAX_DO_DELETE_BATCH) {
    await storage.delete(keys.slice(i, i + MAX_DO_DELETE_BATCH));
  }
}
const HEADER_NODE_ID = "X-PHI-Node-Id";
const HEADER_TIMESTAMP = "X-PHI-Timestamp";
const HEADER_NONCE = "X-PHI-Nonce";
const HEADER_SIGNATURE = "X-PHI-Signature";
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
    return configured.includes(origin) ? origin : "";
  }
  return DEFAULT_ALLOWED_ORIGINS.has(origin) ? origin : "";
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

function isSignatureRequired(env: Env): boolean {
  const raw = env.PUSH_REQUIRE_SIGNATURE?.trim().toLowerCase();
  return !(raw === "false" || raw === "0");
}

function normalizePushNodeId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(clean) ? clean : null;
}

async function readBodyLimited(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const lenHeader = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
    return null;
  }
  const reader = request.body?.getReader();
  if (!reader) {
    return new Uint8Array(0);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function decodeHexBytes(hex: string, expectedBytes: number): Uint8Array | null {
  if (hex.length !== expectedBytes * 2 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const out = new Uint8Array(expectedBytes);
  for (let i = 0; i < expectedBytes; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function toHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

interface VerifiedPushIdentity {
  nodeId: string;
  nonce: string;
  timestampMs: number;
}

/**
 * Verify per-device Ed25519 request signature over:
 *   `<METHOD>\n<PATH_AND_QUERY>\n<TIMESTAMP_MS>\n<NONCE>\n<SHA256_HEX_BODY>`
 */
async function verifyPushSignature(
  request: Request,
  rawBody: Uint8Array,
  env: Env,
): Promise<
  | { ok: true; identity: VerifiedPushIdentity | null }
  | { ok: false; status: number; error: string }
> {
  const nodeId = request.headers.get(HEADER_NODE_ID)?.trim() ?? "";
  const tsRaw = request.headers.get(HEADER_TIMESTAMP)?.trim() ?? "";
  const nonce = request.headers.get(HEADER_NONCE)?.trim() ?? "";
  const sigHex = request.headers.get(HEADER_SIGNATURE)?.trim() ?? "";
  const hasAny = Boolean(nodeId || tsRaw || nonce || sigHex);
  if (!hasAny) {
    if (isSignatureRequired(env)) {
      return { ok: false, status: 401, error: "signature_required" };
    }
    return { ok: true, identity: null };
  }
  if (!nodeId || !tsRaw || !nonce || !sigHex) {
    return { ok: false, status: 401, error: "invalid_signature" };
  }
  if (!/^\d{10,16}$/.test(tsRaw) || nonce.length < 16 || nonce.length > 64) {
    return { ok: false, status: 401, error: "invalid_signature" };
  }
  const timestampMs = Number(tsRaw);
  const now = Date.now();
  if (!Number.isFinite(timestampMs) || Math.abs(now - timestampMs) > SIGNATURE_MAX_SKEW_MS) {
    return { ok: false, status: 401, error: "timestamp_out_of_range" };
  }
  const pubBytes = decodeHexBytes(nodeId, 32);
  const sigBytes = decodeHexBytes(sigHex, 64);
  if (!pubBytes || !sigBytes) {
    return { ok: false, status: 401, error: "invalid_node_key" };
  }
  const url = new URL(request.url);
  const pathAndQuery = `${url.pathname}${url.search}`;
  const bodyHash = toHex(await crypto.subtle.digest("SHA-256", rawBody));
  const canonical = `${request.method.toUpperCase()}\n${pathAndQuery}\n${tsRaw}\n${nonce}\n${bodyHash}`;
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      pubBytes,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const valid = await crypto.subtle.verify(
      "Ed25519",
      key,
      sigBytes,
      new TextEncoder().encode(canonical),
    );
    if (!valid) {
      return { ok: false, status: 401, error: "invalid_signature" };
    }
  } catch {
    return { ok: false, status: 401, error: "invalid_signature" };
  }
  return { ok: true, identity: { nodeId: nodeId.toLowerCase(), nonce, timestampMs } };
}

function isValidNodeId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length >= 8 &&
    value.trim().length <= 128
  );
}

function corsHeaders(origin = "tauri://localhost"): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, X-PHI-Node-Id, X-PHI-Timestamp, X-PHI-Nonce, X-PHI-Signature",
    Vary: "Origin",
  };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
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

  private async consumeNonce(
    nodeId: string,
    nonce: string,
    now: number,
  ): Promise<boolean> {
    if (!nodeId || !nonce) return true;
    const normalizedNode = nodeId.trim().toLowerCase();
    const key = `nonce:${normalizedNode}:${nonce}`;
    const existing = await this.state.storage.get<number>(key);
    if (typeof existing === "number" && existing > now) {
      return false;
    }
    if (typeof this.state.storage.list === "function") {
      const prefix = `nonce:${normalizedNode}:`;
      const entries = await this.state.storage.list<number>({ prefix });
      const live: Array<[string, number]> = [];
      const expired: string[] = [];
      for (const [k, exp] of entries) {
        if (typeof exp !== "number" || exp <= now) expired.push(k);
        else live.push([k, exp]);
      }
      if (expired.length > 0) await deleteChunked(this.state.storage, expired);
      if (live.length >= MAX_NONCES_PER_NODE) {
        live.sort((a, b) => a[1] - b[1]);
        const dropCount = live.length - MAX_NONCES_PER_NODE + 1;
        await deleteChunked(
          this.state.storage,
          live.slice(0, dropCount).map(([k]) => k),
        );
      }
    }
    const targetAlarm = now + SIGNATURE_MAX_SKEW_MS + 1_000;
    await this.state.storage.put(key, now + SIGNATURE_MAX_SKEW_MS);
    if (typeof this.state.storage.setAlarm === "function") {
      const existingAlarm =
        typeof this.state.storage.getAlarm === "function"
          ? await this.state.storage.getAlarm().catch(() => null)
          : null;
      if (existingAlarm === null || existingAlarm === undefined || existingAlarm > targetAlarm) {
        await this.state.storage.setAlarm(targetAlarm).catch(() => {});
      }
    }
    return true;
  }

  async alarm(): Promise<void> {
    if (typeof this.state.storage.list !== "function") return;
    const now = Date.now();
    const expired: string[] = [];
    let nextExpiry = Number.POSITIVE_INFINITY;
    let startAfter: string | undefined;
    let truncated = false;
    for (let page = 0; page < 16; page += 1) {
      const opts: DurableObjectListOptions = { prefix: "nonce:", limit: 512 };
      if (startAfter) opts.startAfter = startAfter;
      const entries = await this.state.storage.list<number>(opts);
      if (entries.size === 0) break;
      let lastKey: string | undefined;
      for (const [k, exp] of entries) {
        lastKey = k;
        if (typeof exp !== "number" || exp <= now) expired.push(k);
        else if (exp < nextExpiry) nextExpiry = exp;
      }
      if (entries.size < 512 || !lastKey) break;
      startAfter = lastKey;
      if (page === 15) truncated = true;
    }
    if (expired.length > 0) await deleteChunked(this.state.storage, expired);
    if (typeof this.state.storage.setAlarm === "function") {
      if (truncated && expired.length > 0) {
        await this.state.storage.setAlarm(now + 1_000).catch(() => {});
      } else if (Number.isFinite(nextExpiry)) {
        await this.state.storage.setAlarm(nextExpiry + 1_000).catch(() => {});
      }
    }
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
    const verifiedNodeId = (request.headers.get("X-PHI-Verified-Node-Id") ?? "").trim().toLowerCase();
    const verifiedNonce = request.headers.get("X-PHI-Verified-Nonce")?.trim() ?? "";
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
      const nodeId = normalizePushNodeId(body?.nodeId);
      if (
        !body ||
        !nodeId ||
        (body.platform !== "ios" && body.platform !== "android") ||
        typeof body.token !== "string" ||
        body.token.trim().length < 8 ||
        body.token.trim().length > 512
      ) {
        return json({ ok: false, error: "invalid_push_registration" }, 400);
      }
      if (verifiedNodeId && nodeId !== verifiedNodeId) {
        return json({ ok: false, error: "node_id_mismatch" }, 403);
      }
      const grants = body.allowedSenders;
      if (grants !== undefined && (!verifiedNodeId || !Array.isArray(grants) || grants.length > 256 ||
          !grants.every(g => g && normalizePushNodeId(g.nodeId) !== null &&
            typeof g.chat === "boolean" && typeof g.tasks === "boolean"))) {
        return json({ok:false,error:"invalid_sender_grants"},400);
      }
      if (verifiedNodeId && verifiedNonce && !(await this.consumeNonce(verifiedNodeId, verifiedNonce, now))) {
        return json({ ok: false, error: "replayed_nonce" }, 409);
      }
      const previous = await this.state.storage.get<PushTokenRecord>(`push:token:${nodeId}`);
      if (previous?.allowedSenders && !verifiedNodeId) return json({ok:false,error:"signature_required"},401);
      const record: PushTokenRecord = {
        allowedSenders: grants?.map(({nodeId: gId, chat, tasks}: SenderGrant) => ({
          nodeId: gId.trim().toLowerCase(),
          chat,
          tasks,
        })) ?? previous?.allowedSenders,
        nodeId,
        platform: body.platform,
        token: body.token.trim(),
        updatedAt: now,
      };
      if (record.allowedSenders) {
        const inboxKey = `push:inbox:${record.nodeId}`;
        // 旧版未校验签名的历史事件不可迁移成已授权消息。
        const inbox = previous?.allowedSenders
          ? (await this.state.storage.get<WakeEventRecord[]>(inboxKey)) ?? []
          : [];
        const grants = record.allowedSenders;
        await this.state.storage.put(inboxKey, inbox.filter((item) => permits(grants, item)));
      }
      await this.state.storage.put(`push:token:${record.nodeId}`, record);
      return json({ ok: true, nodeId: record.nodeId, platform: record.platform });
    }

    if (request.method === "DELETE" && url.pathname === "/push/register") {
      const nodeId = normalizePushNodeId(url.searchParams.get("nodeId"));
      if (!nodeId) {
        return json({ ok: false, error: "invalid_node_id" }, 400);
      }
      if (verifiedNodeId && nodeId !== verifiedNodeId) {
        return json({ ok: false, error: "node_id_mismatch" }, 403);
      }
      if (verifiedNodeId && verifiedNonce && !(await this.consumeNonce(verifiedNodeId, verifiedNonce, now))) {
        return json({ ok: false, error: "replayed_nonce" }, 409);
      }
      if (!verifiedNodeId && (await this.state.storage.get<PushTokenRecord>(`push:token:${nodeId}`))?.allowedSenders)
        return json({ok:false,error:"signature_required"},401);
      await this.state.storage.delete(`push:inbox:${nodeId}`);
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
      const fromNodeId = normalizePushNodeId(body.fromNodeId);
      const targetNodeId = normalizePushNodeId(body.targetNodeId);
      if (
        !fromNodeId ||
        !targetNodeId ||
        typeof body.kind !== "string" ||
        !ALLOWED_WAKE_KINDS.has(body.kind as WakeEventKind)
      ) {
        return json({ ok: false, error: "invalid_wake_payload" }, 400);
      }
      if (verifiedNodeId && fromNodeId !== verifiedNodeId) {
        return json({ ok: false, error: "node_id_mismatch" }, 403);
      }
      if (verifiedNodeId && verifiedNonce && !(await this.consumeNonce(verifiedNodeId, verifiedNonce, now))) {
        return json({ ok: false, error: "replayed_nonce" }, 409);
      }
      const event: WakeEventRecord = {
        id: crypto.randomUUID(),
        fromNodeId,
        targetNodeId,
        kind: body.kind as WakeEventKind,
        createdAt: now,
      };
      const tokenRecord = await this.state.storage.get<PushTokenRecord>(
        `push:token:${event.targetNodeId}`,
      );
      if (tokenRecord?.allowedSenders) {
        if (!verifiedNodeId || !permits(tokenRecord.allowedSenders, event)) {
          return json({ok:false,error:"sender_not_paired"},403);
        }
      }
      const inboxKey = `push:inbox:${event.targetNodeId}`;
      const existing =
        (await this.state.storage.get<WakeEventRecord[]>(inboxKey)) ?? [];
      const fresh = existing
        .filter((item) => now - item.createdAt < WAKE_INBOX_TTL_MS)
        .slice(-(WAKE_INBOX_MAX - 1));
      fresh.push(event);
      await this.state.storage.put(inboxKey, fresh);


      return json({
        ok: true,
        event,
        hasToken: Boolean(tokenRecord),
        scoped: Boolean(tokenRecord?.allowedSenders),
        tokenPlatform: tokenRecord?.platform ?? null,
        token: tokenRecord?.token ?? null,
      });
    }

    if (request.method === "GET" && url.pathname === "/push/inbox") {
      const nodeId = normalizePushNodeId(url.searchParams.get("nodeId"));
      if (!nodeId) {
        return json({ ok: false, error: "invalid_node_id" }, 400);
      }
      if (verifiedNodeId && nodeId !== verifiedNodeId) {
        return json({ ok: false, error: "node_id_mismatch" }, 403);
      }
      if (verifiedNodeId && verifiedNonce && !(await this.consumeNonce(verifiedNodeId, verifiedNonce, now))) {
        return json({ ok: false, error: "replayed_nonce" }, 409);
      }
      if (!verifiedNodeId && (await this.state.storage.get<PushTokenRecord>(`push:token:${nodeId}`))?.allowedSenders)
        return json({ok:false,error:"signature_required"},401);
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
    let hubRequest = request;
    if (url.pathname.startsWith("/push/")) {
      if (!checkPushAuth(request, env)) {
        return json({ ok: false, error: "unauthorized" }, 401, origin);
      }
      let rawBody = new Uint8Array(0);
      if (request.method !== "GET" && request.method !== "DELETE") {
        const limited = await readBodyLimited(request, MAX_PUSH_BODY_BYTES);
        if (!limited) {
          return json({ ok: false, error: "payload_too_large" }, 413, origin);
        }
        rawBody = limited;
      }
      const sigResult = await verifyPushSignature(request, rawBody, env);
      if (!sigResult.ok) {
        return json({ ok: false, error: sigResult.error }, sigResult.status, origin);
      }
      const forwardHeaders = new Headers(request.headers);
      forwardHeaders.delete("X-PHI-Verified-Node-Id");
      forwardHeaders.delete("X-PHI-Verified-Nonce");
      if (sigResult.identity) {
        forwardHeaders.set("X-PHI-Verified-Node-Id", sigResult.identity.nodeId);
        forwardHeaders.set("X-PHI-Verified-Nonce", sigResult.identity.nonce);
      }
      hubRequest = new Request(request.url, {
        method: request.method,
        headers: forwardHeaders,
        body:
          request.method === "GET" || request.method === "DELETE"
            ? undefined
            : rawBody,
      });
    }
    if (url.pathname === "/push/wake" && request.method === "POST") {
      const id = env.PAIRING_HUB.idFromName("global-pairing-v1");
      const stub = env.PAIRING_HUB.get(id);
      const hubResp = await stub.fetch(hubRequest);
      if (!hubResp.ok) {
        const headers = new Headers(hubResp.headers);
        if (origin) {
          headers.set("Access-Control-Allow-Origin", origin);
          headers.set("Vary", "Origin");
        } else {
          headers.delete("Access-Control-Allow-Origin");
        }
        return new Response(hubResp.body, { status: hubResp.status, headers });
      }
      const data = (await hubResp.json()) as {
        ok: boolean;
        event: WakeEventRecord;
        hasToken: boolean;
        scoped: boolean;
        tokenPlatform: "ios" | "android" | null;
        token: string | null;
      };
      let delivered = false;
      let reason: string | null = null;
      if (!data.hasToken || !data.token || !data.tokenPlatform) {
        reason = "no_registered_push_token";
      } else if (data.scoped && configured(env, data.tokenPlatform === "ios")) {
        reason = await deliverNative(env, data.tokenPlatform, data.token, data.event.id);
        delivered = reason === null;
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
            redirect: "error",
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
      const hubResp = await stub.fetch(hubRequest);
      const headers = new Headers(hubResp.headers);
      if (origin) {
        headers.set("Access-Control-Allow-Origin", origin);
        headers.set("Vary", "Origin");
      } else {
        headers.delete("Access-Control-Allow-Origin");
      }
      return new Response(hubResp.body, { status: hubResp.status, headers });
    }
    return json({ ok: false, error: "not_found" }, 404, origin);
  },
};
