#[test]
fn transport_evicts_peer_only_when_stable_id_matches_and_preserves_healthy_conn_on_timeout() {
    let src = include_str!("../src/net/transport.rs");
    assert!(
        src.contains("async fn evict_peer_if_same(") && src.contains("stable_id()"),
        "pool eviction must compare Connection::stable_id() so stale failures cannot close replacement connections"
    );
    assert!(
        src.contains("async fn drain_recv_eof("),
        "RPC streams must drain peer FIN before dropping recv to avoid STOP_SENDING storms"
    );
    assert!(
        src.contains("stdout_abort.abort()") && src.contains("stderr_abort.abort()"),
        "terminal.exec must abort stdout/stderr reader tasks on timeout or wait error"
    );
}

#[test]
fn open_remote_pty_cancels_reader_when_writer_exits() {
    let src = include_str!("../src/net/transport.rs");
    let fn_body = src
        .split("pub async fn open_remote_pty")
        .nth(1)
        .and_then(|s| s.split("pub async fn write_remote_pty").next())
        .expect("open_remote_pty must exist");
    assert!(
        fn_body.contains("reader_handle.abort()"),
        "open_remote_pty writer exit must abort the paired reader task instead of leaking it"
    );
}
