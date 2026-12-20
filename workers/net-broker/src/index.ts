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

const PAIR_TTL_MS = 60_000;
const ACCEPTED_RETENTION_MS = 30_000;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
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

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const now = Date.now();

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

    return json({ ok: false, error: "not_found" }, 404);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        },
      });
    }
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return json({
        ok: true,
        service: "phi-net-broker",
        mode: "control-plane-only",
      });
    }
    if (
      url.pathname === "/pair/create" ||
      url.pathname === "/pair/accept" ||
      url.pathname === "/pair/poll"
    ) {
      const id = env.PAIRING_HUB.idFromName("global-pairing-v1");
      const stub = env.PAIRING_HUB.get(id);
      return stub.fetch(request);
    }
    return json({ ok: false, error: "not_found" }, 404);
  },
};
