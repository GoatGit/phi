import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  isAllowedBrokerOrigin,
  parsePairingInput,
} from "../../mobile/src/lib/pairing";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("RSI Cut R8: Tier 4 review fixes (paste, security parity, async race guards)", () => {
  it("aligns TS isAllowedBrokerOrigin with Rust and rejects downgrade/injection origins", () => {
    expect(isAllowedBrokerOrigin("https://phi-net.semibot.ai")).toBe(true);
    expect(isAllowedBrokerOrigin("http://localhost:8787")).toBe(true);
    expect(isAllowedBrokerOrigin("http://127.0.0.1:8787/")).toBe(true);
    expect(isAllowedBrokerOrigin("http://[::1]:8787")).toBe(true);
    expect(isAllowedBrokerOrigin("http://[::1]garbage")).toBe(false);
    expect(isAllowedBrokerOrigin("http://127.0.0.1\\@evil.example")).toBe(false);
    expect(isAllowedBrokerOrigin("http://evil.example")).toBe(false);
    expect(
      parsePairingInput("phi://pair?code=123456&origin=http%3A%2F%2Fevil.example"),
    ).toEqual({
      code: "123456",
      origin: undefined,
      name: undefined,
      nodeId: undefined,
    });
  });

  it("removes maxLength=6 truncation on OTP input and handles full URI paste", () => {
    const devices = read("mobile/src/components/DevicesTab.tsx");
    expect(devices).not.toContain("maxLength={6}");
    expect(devices).toContain("onPaste={");
    expect(devices).toContain("disabled={pairing}");
    expect(devices).toContain("await onRefresh();");
    expect(devices).toContain("setPushEnabled(prev);");
    expect(devices).toContain("var(--success-text)");
    expect(devices).toContain("var(--danger-text)");
  });

  it("guards ChatTab/TasksTab/ReviewTab against async stale-response races", () => {
    const chat = read("mobile/src/components/ChatTab.tsx");
    const tasks = read("mobile/src/components/TasksTab.tsx");
    const review = read("mobile/src/components/ReviewTab.tsx");
    expect(chat).toContain("threadSeqRef");
    expect(chat).toContain("targetKeyRef");
    expect(chat).toContain("if (activeRequestIdRef.current !== requestId) return;");
    expect(tasks).toContain("boardSeqRef");
    expect(review).toContain("diffSeqRef");
  });

  it("persists push prefs only after remote broker call succeeds and checks HTTP status", () => {
    const broker = read("crates/phi-mesh-core/src/broker.rs");
    const mobile = read("mobile/src-tauri/src/lib.rs");
    expect(broker).toContain("if !status.is_success()");
    const fnStart = mobile.indexOf("async fn mobile_register_push_token");
    const fnEnd = mobile.indexOf("#[tauri::command]", fnStart + 1);
    const body = mobile.slice(fnStart, fnEnd);
    expect(body.indexOf("broker::register_push_token")).toBeLessThan(
      body.indexOf("state.save_prefs"),
    );
    expect(body).toContain("had_token");
  });
});
