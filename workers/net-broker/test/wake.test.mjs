import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// 静态校验 zero-body 控制面不变量（无需 wrangler minifiare 依赖即可在 CI 运行）。
const source = readFileSync(
  new URL("../src/index.ts", import.meta.url),
  "utf8",
);

test("net-broker preserves pairing routes and adds zero-body wake routes", () => {
  for (const route of [
    "/pair/create",
    "/pair/accept",
    "/pair/poll",
    "/push/register",
    "/push/wake",
    "/push/inbox",
  ]) {
    assert.ok(source.includes(route), `missing route: ${route}`);
  }
});

test("net-broker rejects extra body fields on /push/wake and never echoes device token", () => {
  assert.ok(
    source.includes('new Set(["fromNodeId", "targetNodeId", "kind"])'),
    "ALLOWED_WAKE_KEYS whitelist missing",
  );
  assert.ok(
    source.includes("body_forbidden_on_control_plane"),
    "must reject message bodies on control plane",
  );
  assert.ok(
    source.includes("json({ ok: true, eventId: data.event.id, delivered, reason }, 200, origin)"),
    "outer /push/wake response must not echo push token",
  );
});

test("net-broker CORS allows DELETE and restricts origins", () => {
  assert.ok(
    source.includes('"Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS"'),
    "DELETE must be allowed in CORS",
  );
  assert.ok(
    !source.includes('"Access-Control-Allow-Origin": "*"'),
    "CORS origin must not be wildcard *",
  );
  assert.ok(
    source.includes("AbortSignal.timeout(PUSH_WEBHOOK_TIMEOUT_MS)"),
    "webhook fetch must enforce timeout",
  );
  assert.ok(
    source.includes("isRateLimited"),
    "push routes must enforce rate limiting",
  );
  assert.ok(
    source.includes("checkPushAuth"),
    "push routes must support PUSH_AUTH_SECRET bearer auth",
  );
  assert.ok(
    source.includes("verifyPushSignature") &&
      source.includes("PUSH_REQUIRE_SIGNATURE") &&
      source.includes("replayed_nonce") &&
      source.includes("node_id_mismatch"),
    "push routes must verify Ed25519 signatures, reject replays, and bind nodeId ownership",
  );
});
