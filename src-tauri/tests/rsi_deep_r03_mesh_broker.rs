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
fn r03_transport_taskspec_auth_timeouts_and_cancel_cap() {
    let transport = read("src-tauri/src/net/transport.rs");

    for op in [
        "ops::TASKSPEC_LIST =>",
        "ops::TASKSPEC_CREATE =>",
        "ops::TASKSPEC_TOGGLE =>",
        "ops::TASKSPEC_DELETE =>",
        "ops::TASKSPEC_RUNS =>",
        "ops::TASKSPEC_RESUME =>",
        "ops::TASKSPEC_RUN =>",
    ] {
        let arm = transport
            .split(op)
            .nth(1)
            .and_then(|s| s.split("ops::").next())
            .unwrap_or_else(|| panic!("missing {op}"));
        assert!(
            arm.contains("peer_can_tasks(db, remote_id)")
                || arm.contains("check_remote_taskspec_write_perms(db, remote_id)"),
            "{op} must enforce peer_can_tasks(db, remote_id) or check_remote_taskspec_write_perms"
        );
    }

    let create_arm = transport
        .split("ops::TASKSPEC_CREATE =>")
        .nth(1)
        .and_then(|s| s.split("ops::TASKSPEC_TOGGLE").next())
        .expect("TASKSPEC_CREATE");
    assert!(
        create_arm.contains("validate_registered_workspace"),
        "TASKSPEC_CREATE must validate workspaceRoot against registered workspaces"
    );

    let trigger_fn = transport
        .split("async fn trigger_run_cancel")
        .nth(1)
        .and_then(|s| s.split("async fn kill_child_group").next())
        .expect("trigger_run_cancel");
    assert!(
        trigger_fn.contains("MAX_PENDING_CANCELS"),
        "trigger_run_cancel must cap pending_cancels size"
    );

    let handle_conn = transport
        .split("async fn handle_connection")
        .nth(1)
        .and_then(|s| s.split("ops::TERMINAL_STREAM").next())
        .expect("handle_connection");
    assert!(
        handle_conn.contains("tokio::time::timeout("),
        "handle_connection must time out first inbound read_frame"
    );

    let stream_fn = transport
        .split("pub async fn call_peer_stream")
        .nth(1)
        .and_then(|s| s.split("pub async fn open_remote_pty").next())
        .expect("call_peer_stream");
    assert!(
        stream_fn.contains("tokio::time::timeout(connect_budget, conn.open_bi())"),
        "call_peer_stream must time out open_bi"
    );
    assert!(
        stream_fn.contains("conn = retry_conn;"),
        "call_peer_stream must update conn to retry_conn after retry"
    );
    assert!(
        stream_fn.contains("if conn.close_reason().is_some() {\n                evict_peer_if_same(target_clean, &conn).await;\n            }\n            Err(\"远端流响应超时\""),
        "call_peer_stream must only evict peer on read timeout if connection is closed"
    );
}

#[test]
fn r03_mesh_client_and_net_broker_security_invariants() {
    let client = read("crates/phi-mesh-core/src/client.rs");
    let get_conn = client
        .split("async fn get_connection")
        .nth(1)
        .and_then(|s| s.split("async fn send_rpc_on_conn").next())
        .expect("get_connection");
    assert!(
        get_conn.contains("existing.close_reason().is_none()"),
        "MeshClient::get_connection must check if existing conn is still active before replacing"
    );
    assert!(
        !get_conn.contains("old.close(0u32.into(), b\"replaced\")"),
        "MeshClient::get_connection must not forcibly close an active in-use connection"
    );

    let broker = read("workers/net-broker/src/index.ts");
    let cors_fn = broker
        .split("function resolveCorsOrigin")
        .nth(1)
        .and_then(|s| s.split("function constantTimeEquals").next())
        .expect("resolveCorsOrigin");
    assert!(
        !cors_fn.contains("\"null\""),
        "net-broker resolveCorsOrigin must not return literal 'null' origin"
    );
    assert!(
        broker.contains("headers.delete(\"Access-Control-Allow-Origin\")"),
        "net-broker must delete Access-Control-Allow-Origin when Origin is not allowlisted"
    );
}
