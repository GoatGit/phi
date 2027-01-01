import assert from "node:assert/strict";
import test from "node:test";
import worker, { PairingHub } from "../src/index.ts";

function createMemoryStorage() {
  const map = new Map();
  return {
    map,
    storage: {
      async get(key) {
        return map.get(key);
      },
      async put(key, value) {
        map.set(key, value);
      },
      async delete(keyOrKeys) {
        if (Array.isArray(keyOrKeys)) {
          let count = 0;
          for (const k of keyOrKeys) {
            if (map.delete(k)) count += 1;
          }
          return count;
        }
        return map.delete(keyOrKeys);
      },
      async list(opts = {}) {
        const prefix = opts.prefix ?? "";
        const out = new Map();
        for (const [k, v] of map.entries()) {
          if (k.startsWith(prefix)) out.set(k, v);
        }
        return out;
      },
      async setAlarm() {},
    },
  };
}

function makeEnv(mem, extra = {}) {
  const hub = new PairingHub({ storage: mem.storage });
  return {
    BROKER_ORIGIN: "https://broker.example.invalid",
    PAIRING_HUB: {
      idFromName: () => "global-pairing-v1",
      get: () => hub,
    },
    ...extra,
  };
}

const phone = "a".repeat(64);
const peer = "b".repeat(64);

test("normalizes uppercase hex nodeId so paired scope and signature_required cannot be bypassed", async () => {
  const mem = createMemoryStorage();
  const hub = new PairingHub({ storage: mem.storage });

  const reg = await hub.fetch(
    new Request("https://broker.example.invalid/push/register", {
      method: "POST",
      headers: { "X-PHI-Verified-Node-Id": phone },
      body: JSON.stringify({
        nodeId: phone.toUpperCase(),
        platform: "ios",
        token: "f".repeat(64),
        allowedSenders: [{ nodeId: peer, chat: true, tasks: false }],
      }),
    }),
  );
  assert.equal(reg.status, 200);

  const overwrite = await hub.fetch(
    new Request("https://broker.example.invalid/push/register", {
      method: "POST",
      body: JSON.stringify({
        nodeId: phone.toUpperCase(),
        platform: "ios",
        token: "e".repeat(64),
      }),
    }),
  );
  assert.equal(overwrite.status, 401);

  const wakeUpper = await hub.fetch(
    new Request("https://broker.example.invalid/push/wake", {
      method: "POST",
      body: JSON.stringify({
        fromNodeId: peer.toUpperCase(),
        targetNodeId: phone.toUpperCase(),
        kind: "group_reply",
      }),
    }),
  );
  assert.equal(wakeUpper.status, 403);

  const inboxUpper = await hub.fetch(
    new Request(
      `https://broker.example.invalid/push/inbox?nodeId=${phone.toUpperCase()}`,
      { method: "GET" },
    ),
  );
  assert.equal(inboxUpper.status, 401);

  const delUpper = await hub.fetch(
    new Request(
      `https://broker.example.invalid/push/register?nodeId=${phone.toUpperCase()}`,
      { method: "DELETE" },
    ),
  );
  assert.equal(delUpper.status, 401);

  const signedOk = await hub.fetch(
    new Request("https://broker.example.invalid/push/wake", {
      method: "POST",
      headers: { "X-PHI-Verified-Node-Id": peer },
      body: JSON.stringify({
        fromNodeId: peer.toUpperCase(),
        targetNodeId: phone.toUpperCase(),
        kind: "group_reply",
      }),
    }),
  );
  assert.equal(signedOk.status, 200);
});

test("rejects chunked /push bodies exceeding 64 KiB without trusting Content-Length", async () => {
  const mem = createMemoryStorage();
  const env = makeEnv(mem, { PUSH_REQUIRE_SIGNATURE: "false" });
  let chunksPulled = 0;
  const stream = new ReadableStream({
    pull(controller) {
      chunksPulled += 1;
      controller.enqueue(new Uint8Array(32 * 1024).fill(0x41));
      if (chunksPulled >= 10) controller.close();
    },
  });
  const req = new Request("https://broker.example.invalid/push/wake", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: stream,
    duplex: "half",
  });
  const resp = await worker.fetch(req, env);
  assert.equal(resp.status, 413);
  const payload = await resp.json();
  assert.equal(payload.error, "payload_too_large");
  assert.ok(chunksPulled < 6, `expected early abort, pulled ${chunksPulled}`);
});

test("persists seen nonces across DO restarts and isolates per nodeId", async () => {
  const mem = createMemoryStorage();
  const hub1 = new PairingHub({ storage: mem.storage });
  const victimNonce = "victim-nonce-1234567890";

  const first = await hub1.fetch(
    new Request(`https://broker.example.invalid/push/inbox?nodeId=${phone}`, {
      method: "GET",
      headers: {
        "X-PHI-Verified-Node-Id": phone,
        "X-PHI-Verified-Nonce": victimNonce,
      },
    }),
  );
  assert.equal(first.status, 200);

  const hub2 = new PairingHub({ storage: mem.storage });
  const replayAfterRestart = await hub2.fetch(
    new Request(`https://broker.example.invalid/push/inbox?nodeId=${phone}`, {
      method: "GET",
      headers: {
        "X-PHI-Verified-Node-Id": phone,
        "X-PHI-Verified-Nonce": victimNonce,
      },
    }),
  );
  assert.equal(replayAfterRestart.status, 409);

  const attacker = "c".repeat(64);
  for (let i = 0; i < 60; i += 1) {
    await hub2.fetch(
      new Request(
        `https://broker.example.invalid/push/inbox?nodeId=${attacker}`,
        {
          method: "GET",
          headers: {
            "CF-Connecting-IP": `198.51.100.${i}`,
            "X-PHI-Verified-Node-Id": attacker,
            "X-PHI-Verified-Nonce": `attacker-nonce-${String(i).padStart(10, "0")}`,
          },
        },
      ),
    );
  }
  const replayAfterFlood = await hub2.fetch(
    new Request(`https://broker.example.invalid/push/inbox?nodeId=${phone}`, {
      method: "GET",
      headers: {
        "X-PHI-Verified-Node-Id": phone,
        "X-PHI-Verified-Nonce": victimNonce,
      },
    }),
  );
  assert.equal(replayAfterFlood.status, 409);
});

test("defaults /push/* to fail-closed signature_required when env flag is unset", async () => {
  const mem = createMemoryStorage();
  const env = makeEnv(mem);
  const resp = await worker.fetch(
    new Request(`https://broker.example.invalid/push/inbox?nodeId=${phone}`, {
      method: "GET",
    }),
    env,
  );
  assert.equal(resp.status, 401);
  const payload = await resp.json();
  assert.equal(payload.error, "signature_required");
});
