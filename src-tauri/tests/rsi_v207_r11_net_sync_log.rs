#[test]
fn transport_respects_user_paused_bounds_inbound_and_blocks_rce_writes() {
    let src = include_str!("../src/net/transport.rs");

    let gp = src
        .find("async fn get_or_connect_peer(")
        .expect("get_or_connect_peer");
    let gp_body: String = src[gp..].chars().take(800).collect();
    assert!(
        gp_body.contains("is_user_paused()") && gp_body.contains("p2p-paused"),
        "get_or_connect_peer must reject dialing while user_paused"
    );

    let sr = src
        .find("pub async fn stop_runtime(")
        .expect("stop_runtime");
    let sr_body: String = src[sr..].chars().take(500).collect();
    assert!(
        sr_body.contains("startup_lock().lock().await"),
        "stop_runtime must hold startup_lock to avoid racing ensure_started"
    );

    let hc = src
        .find("async fn handle_connection(")
        .expect("handle_connection");
    let hc_body: String = src[hc..].chars().take(700).collect();
    assert!(
        hc_body.contains("Semaphore::new("),
        "handle_connection must cap concurrent inbound streams"
    );

    let sw = src
        .find("fn is_sensitive_write_target(")
        .expect("is_sensitive_write_target");
    let sw_body = src[sw..].split("\n}\n").next().unwrap_or(&src[sw..]);
    for bad in [
        "\"build.rs\"",
        "\"package.json\"",
        "\"cargo.toml\"",
        "\".github\"",
    ] {
        assert!(
            sw_body.contains(bad),
            "is_sensitive_write_target must block {bad} against default-permission RCE"
        );
    }

    let ev = src
        .find("pub async fn evict_peer_connection(")
        .expect("evict_peer_connection");
    let ev_body = src[ev..].split("\n}\n").next().unwrap_or(&src[ev..]);
    assert!(
        ev_body.contains("dial_backoffs()"),
        "evict_peer_connection must remove backoff entry for revoked peer"
    );
}

#[test]
fn runtime_log_allows_suppresses_span_subtargets_and_extra_noisy_prefixes() {
    let src = include_str!("../src/lib.rs");
    let rl = src
        .find("fn runtime_log_allows(")
        .expect("runtime_log_allows");
    let body: String = src[rl..].chars().take(900).collect();
    assert!(
        body.contains("starts_with(\"tracing::span\")"),
        "must filter tracing::span::active as well as tracing::span"
    );
    assert!(
        body.contains("\"iroh_net\"") && body.contains("\"hyper_util\""),
        "must suppress noisy iroh_net/hyper_util INFO logs"
    );
}

#[test]
fn task_specs_skips_missed_ticks_and_usage_readers_avoid_overflow_and_busy_errors() {
    let ts = include_str!("../src/bots/task_specs.rs");
    assert!(
        ts.contains("MissedTickBehavior::Skip"),
        "task_specs timer must skip missed ticks after sleep"
    );
    let zc = include_str!("../src/services/session_usage_zcode.rs");
    assert!(
        zc.contains("msg.output_tokens.saturating_add(msg.reasoning_tokens)"),
        "zcode output_with_reasoning must use saturating_add"
    );
    assert!(
        zc.contains("busy_timeout("),
        "zcode sqlite reader must set busy_timeout"
    );
    let oc = include_str!("../src/services/session_usage_opencode.rs");
    assert!(
        oc.contains("busy_timeout("),
        "opencode sqlite reader must set busy_timeout"
    );
}

#[test]
fn mesh_client_runtime_snapshot_checks_is_closed() {
    let src = include_str!("../../crates/phi-mesh-core/src/client.rs");
    let rs = src
        .find("pub async fn runtime_snapshot(")
        .expect("runtime_snapshot");
    let body: String = src[rs..].chars().take(400).collect();
    assert!(
        body.contains("is_closed()"),
        "MeshClient::runtime_snapshot must check !ep.is_closed()"
    );
}
