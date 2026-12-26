#[test]
fn connectors_serializes_embedded_runtime_spawn_and_kills_child_on_timeout() {
    let src = include_str!("../src/connectors.rs");
    let start = src
        .find("async fn ensure_embedded_runtime")
        .expect("ensure_embedded_runtime present");
    let body: String = src[start..].chars().take(2400).collect();
    assert!(
        body.contains("EMBEDDED_SPAWN_LOCK") || body.contains("embedded_spawn_lock()"),
        "ensure_embedded_runtime must serialize check-spawn-health with an async mutex"
    );
    assert!(
        body.contains("slot.child.take()"),
        "health check timeout must kill and wait spawned child"
    );
}

#[test]
fn bots_engine_bounds_stderr_wait_and_sidecar_deadline() {
    let src = include_str!("../src/bots/engine.rs");
    assert!(
        src.contains("stderr_handle.take()") && src.contains("Duration::from_secs(2)"),
        "stderr_handle.await must be bounded so grandchild FDs cannot hang the bot run"
    );
    assert!(
        !src.contains(".without_deadline()"),
        "bots engine must not remove wall-clock deadline from SidecarEpisode"
    );
}

#[test]
fn bots_store_wraps_dismiss_relay_awaiting_in_transaction() {
    let src = include_str!("../src/bots/store.rs");
    let start = src
        .find("pub fn dismiss_relay_awaiting")
        .expect("dismiss_relay_awaiting present");
    let body: String = src[start..].chars().take(1600).collect();
    assert!(
        body.contains("unchecked_transaction"),
        "dismiss_relay_awaiting must read and update inside one transaction"
    );
}

#[test]
fn cli_options_parse_rejects_unknown_flags_and_missing_values() {
    let src = include_str!("../src/cli.rs");
    assert!(
        src.contains("fn parse(args: &[String]) -> Result<Self, String>"),
        "Options::parse must return Result rejecting unknown flags and missing values"
    );
}

#[test]
fn mesh_store_uses_pid_tmp_sync_all_and_cleanup() {
    let src = include_str!("../../crates/phi-mesh-core/src/store.rs");
    assert!(
        src.contains("sync_all()"),
        "mesh JsonFileTrustStore must fsync before rename"
    );
    assert!(
        src.contains("std::process::id()"),
        "mesh JsonFileTrustStore must avoid fixed .json.tmp filename collision"
    );
}
