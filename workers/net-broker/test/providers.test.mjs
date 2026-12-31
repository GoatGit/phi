import { test } from "node:test";
import assert from "node:assert/strict";
import { exportPKCS8, generateKeyPair } from "jose";
import { deliverNative } from "../src/push.ts";
import { PairingHub } from "../src/index.ts";

test("pair scope blocks unsolicited wakes and applies revocation before inbox write", async () => {
  const values = new Map();
  const hub = new PairingHub({
    storage: {
      put: (k, v) => values.set(k, v),
      get: (k) => values.get(k),
      delete: (k) => values.delete(k),
    },
  });
  const phone = "a".repeat(64),
    peer = "b".repeat(64);
  const post = (path, node, body) =>
    hub.fetch(
      new Request("https://example.invalid/push/" + path, {
        method: "POST",
        headers: { "X-PHI-Verified-Node-Id": node },
        body: JSON.stringify(body),
      }),
    );
  const registration = {
    nodeId: phone,
    platform: "ios",
    token: "f".repeat(64),
    allowedSenders: [{ nodeId: peer, chat: true, tasks: false }],
  };
  const wake = { targetNodeId: phone, fromNodeId: peer, kind: "group_reply" };
  assert.equal((await post("register", phone, registration)).status, 200);
  assert.equal((await post("wake", "", wake)).status, 403);
  assert.equal(
    (await post("wake", peer, { ...wake, kind: "task_done" })).status,
    403,
  );
  assert.equal((await post("wake", peer, wake)).status, 200);
  assert.equal(values.get("push:inbox:" + phone).length, 1);
  assert.equal(
    (await post("register", phone, { ...registration, allowedSenders: [] }))
      .status,
    200,
  );
  assert.equal((await post("wake", peer, wake)).status, 403);
  assert.equal(
    (await post("register", "", { ...registration, allowedSenders: undefined }))
      .status,
    401,
  );
  assert.equal(values.get("push:inbox:" + phone).length, 0);
});

test("APNs and FCM receive generic alerts without task or peer data", async (t) => {
  const apple = await generateKeyPair("ES256", { extractable: true });
  const android = await generateKeyPair("RS256", { extractable: true });
  const env = {
    APNS_TEAM_ID: "example",
    APNS_KEY_ID: "example",
    APNS_SANDBOX: "true",
    APNS_PRIVATE_KEY: await exportPKCS8(apple.privateKey),
    FCM_PROJECT_ID: "project",
    FCM_CLIENT_EMAIL: "service@example.invalid",
    FCM_PRIVATE_KEY: await exportPKCS8(android.privateKey),
  };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, options });
    if (url.includes("oauth2."))
      return Response.json({ access_token: "test-only", expires_in: 3600 });
    return new Response(null, { status: 200 });
  });
  const wakeId = crypto.randomUUID();
  assert.equal(await deliverNative(env, "ios", "0".repeat(64), wakeId), null);
  assert.equal(await deliverNative(env, "android", "fake-fcm", wakeId), null);
  assert.equal(JSON.parse(calls[0].options.body).wakeId, wakeId);
  assert.deepEqual(JSON.parse(calls[2].options.body).message.data, { wakeId });
  assert.equal(calls.length, 3);
  assert.match(calls[0].url, /^https:\/\/api\.sandbox\.push\.apple\.com\//);
  assert.equal(calls[0].options.headers["apns-topic"], "dev.usephi.mobile");
  assert.match(calls[2].url, /fcm\.googleapis\.com/);
  assert.equal(calls[2].options.headers.authorization, "Bearer test-only");
  for (const i of [0, 2]) {
    assert.equal(calls[i].options.redirect, "error");
    assert.doesNotMatch(
      calls[i].options.body,
      /nodeId|taskId|peerId|workspace|private_key|group_reply/i,
    );
  }
  assert.equal(
    await deliverNative({}, "android", "fake-fcm"),
    "push_provider_not_configured",
  );
  assert.equal(
    await deliverNative(env, "ios", "invalid"),
    "invalid_apns_token",
  );
  assert.equal(calls.length, 3);
});
