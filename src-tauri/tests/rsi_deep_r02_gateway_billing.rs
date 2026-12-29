use std::path::PathBuf;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("repo root")
        .to_path_buf()
}

fn read(rel: &str) -> String {
    std::fs::read_to_string(repo_root().join(rel)).expect(rel)
}

#[test]
fn r02_ingress_blocks_lowercase_bearer_local_credential_passthrough() {
    let ingress = read("src-tauri/src/proxy/ingress.rs");
    assert!(
        !ingress.contains(".strip_prefix(\"Bearer \")"),
        "ingress.rs must use case-insensitive bearer check instead of strip_prefix(\"Bearer \")"
    );
}

#[test]
fn r02_usage_parser_saturates_u32_instead_of_wrapping_to_zero() {
    let parser = read("src-tauri/src/proxy/usage/parser.rs");
    assert!(
        !parser.contains(" as u32"),
        "usage/parser.rs must use clamp_u32/u32::try_from instead of truncating 'as u32'"
    );
}

#[test]
fn r02_circuit_breaker_and_sse_buffers_and_daemon_safety() {
    let cb = read("src-tauri/src/proxy/circuit_breaker.rs");
    let open_fn = cb
        .split("async fn transition_to_open")
        .nth(1)
        .and_then(|s| s.split("async fn transition_to_half_open").next())
        .expect("transition_to_open");
    assert!(
        !open_fn.contains("drop(state);"),
        "transition_to_open must hold state write lock while updating last_opened_at"
    );

    let rp = read("src-tauri/src/proxy/response_processor.rs");
    let push_fn = rp
        .split("pub async fn push(")
        .nth(1)
        .and_then(|s| s.split("pub async fn finish(").next())
        .expect("SseUsageCollector::push");
    assert!(
        push_fn.contains("128") || push_fn.contains("MAX_COLLECTED_EVENTS"),
        "SseUsageCollector::push must bound event count"
    );

    let satc = read("src-tauri/src/proxy/providers/streaming_anthropic_to_chat.rs");
    assert!(
        satc.contains("MAX_SSE_BUFFER_BYTES"),
        "streaming_anthropic_to_chat must bound SSE buffer size"
    );

    let daemon = read("src-tauri/src/daemon.rs");
    let stop_fn = daemon
        .split("pub fn stop_daemon(")
        .nth(1)
        .and_then(|s| s.split("\npub fn ").next())
        .expect("stop_daemon");
    assert!(
        !stop_fn.contains("expected_start.is_none_or(")
            && stop_fn.contains("expected_start.is_some_and("),
        "stop_daemon must refuse killing a PID when expected_start is missing"
    );
    assert!(
        !daemon.contains("const GRACEFUL_STOP_TIMEOUT_MS: u64 = 1_500;"),
        "GRACEFUL_STOP_TIMEOUT_MS must exceed HEALTH_SHUTDOWN_TIMEOUT_MS + lock poll latency"
    );
}
