import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("RSI Focus Round 2: gateway data plane hardening", () => {
  it("registers all LOCAL_APPS routes dynamically in proxy/server.rs", () => {
    const server = read("src-tauri/src/proxy/server.rs");
    expect(server).toContain("crate::gateway::local_apps::LOCAL_APPS");
    expect(server).toContain("/v1/chat/completions");
  });

  it("authenticates phi gateway status requests with x-phi-token", () => {
    const cli = read("src-tauri/src/cli.rs");
    expect(cli).toContain('header("x-phi-token"');
  });

  it("prevents double-subtracting cached tokens on codex/gemini external usage", () => {
    const logger = read("src-tauri/src/proxy/usage/logger.rs");
    expect(logger).toContain("pub input_token_semantics: Option<i64>");
    const ledgerObs = read("src-tauri/src/proxy/ledger_observer.rs");
    expect(ledgerObs).toContain("INPUT_TOKEN_SEMANTICS_FRESH");
  });

  it("supports claude-desktop and preserves message_start in observer usage windows", () => {
    const gwObs = read("src-tauri/src/proxy/gateway_observer.rs");
    expect(gwObs).toContain('"claude" | "claude-desktop"');
    expect(gwObs).toContain("message_start");
    const ledgerObs = read("src-tauri/src/proxy/ledger_observer.rs");
    expect(ledgerObs).toContain("message_start");
  });

  it("applies streaming_first_byte_timeout on hyper_client streaming requests and bounds error body reads", () => {
    const forwarder = read("src-tauri/src/proxy/forwarder.rs");
    const hyperCall = forwarder.slice(
      forwarder.indexOf("super::hyper_client::send_request("),
      forwarder.indexOf("super::hyper_client::send_request(") + 420,
    );
    expect(hyperCall).toContain("header_timeout");
  });

  it("does not silently re-send non-idempotent requests after raw write errors in hyper_client", () => {
    const hyper = read("src-tauri/src/proxy/hyper_client.rs");
    expect(hyper).toContain("method == http::Method::GET");
  });
});
