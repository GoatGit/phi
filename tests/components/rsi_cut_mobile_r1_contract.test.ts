import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("RSI Cut R1: mobile <-> desktop RPC contract & origin security", () => {
  it("defines shared ops constants in phi-mesh-core and uses them on mobile", () => {
    const proto = read("crates/phi-mesh-core/src/protocol.rs");
    const mobile = read("mobile/src-tauri/src/lib.rs");
    const transport = read("src-tauri/src/net/transport.rs");

    expect(proto).toContain("pub mod ops");
    expect(mobile).toContain("use phi_mesh_core::protocol::ops;");
    expect(transport).toContain("use phi_mesh_core::protocol::ops;");

    // Extract every op literal or ops::CONST in mobile call_pc(...)
    const callMatches = [...mobile.matchAll(/\.call_pc\s*\([\s\S]*?,\s*([a-zA-Z0-9_:"\.]+)\s*,/g)];
    expect(callMatches.length).toBeGreaterThanOrEqual(16);

    const definedOps = new Map<string, string>();
    for (const m of proto.matchAll(/pub const ([A-Z0-9_]+):\s*&str\s*=\s*"([^"]+)";/g)) {
      definedOps.set(`ops::${m[1]}`, m[2]);
    }
    const handledOps = new Set<string>();
    for (const m of transport.matchAll(/ops::([A-Z0-9_]+)/g)) {
      const val = definedOps.get(`ops::${m[1]}`);
      if (val) handledOps.add(val);
    }
    for (const m of transport.matchAll(/"([a-z]+\.[a-z_]+)"\s*=>/g)) {
      handledOps.add(m[1]);
    }

    for (const m of callMatches) {
      const ref = m[1].trim();
      const resolved = ref.startsWith("ops::") ? definedOps.get(ref) : ref.replaceAll('"', "");
      expect(resolved, `mobile op ${ref} must resolve to a dot-notation op`).toBeTruthy();
      expect(handledOps.has(resolved!), `desktop transport must handle ${resolved}`).toBe(true);
    }
  });

  it("matches desktop RPC payload field names and accepts caller request_id for cancel", () => {
    const mobile = read("mobile/src-tauri/src/lib.rs");

    const fnBody = (name: string) => {
      const idx = mobile.indexOf(`async fn ${name}(`);
      expect(idx).toBeGreaterThan(-1);
      const next = mobile.indexOf("#[tauri::command]", idx + 1);
      return mobile.slice(idx, next === -1 ? mobile.length : next);
    };

    expect(fnBody("mobile_remote_task_create")).toContain('"description":');
    expect(fnBody("mobile_remote_task_create")).not.toContain('"body":');

    expect(fnBody("mobile_remote_task_spec_toggle")).toContain('"id":');
    expect(fnBody("mobile_remote_task_spec_toggle")).not.toContain('"specId":');

    expect(fnBody("mobile_remote_task_spec_run")).toContain('"id":');
    expect(fnBody("mobile_remote_task_spec_run")).not.toContain('"specId":');

    expect(fnBody("mobile_remote_fs_list")).toContain('"path":');
    expect(fnBody("mobile_remote_fs_list")).not.toContain('"relPath":');

    expect(fnBody("mobile_remote_fs_read")).toContain('"path":');
    expect(fnBody("mobile_remote_fs_read")).not.toContain('"relPath":');

    expect(fnBody("mobile_remote_bot_send")).toContain("request_id: Option<String>");
    expect(fnBody("mobile_remote_group_send")).toContain("request_id: Option<String>");
  });

  it("restricts plain http:// broker origins to loopback on core and mobile", () => {
    const proto = read("crates/phi-mesh-core/src/protocol.rs");
    const broker = read("crates/phi-mesh-core/src/broker.rs");
    const mobile = read("mobile/src-tauri/src/lib.rs");

    expect(proto).toContain("pub fn is_allowed_broker_origin(");
    expect(broker).toContain("is_allowed_broker_origin");
    expect(mobile).toContain("is_allowed_broker_origin");
  });

  it("unregisters push token on broker when disabled", () => {
    const broker = read("crates/phi-mesh-core/src/broker.rs");
    const mobile = read("mobile/src-tauri/src/lib.rs");
    expect(broker).toContain("pub async fn unregister_push_token(");
    expect(mobile).toContain("broker::unregister_push_token");
  });
});
