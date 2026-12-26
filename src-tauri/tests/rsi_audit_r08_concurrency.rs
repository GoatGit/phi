#[test]
fn update_download_enables_cancel_notify_before_clearing_flag() {
    let src = include_str!("../src/commands/settings.rs");
    let fn_body = src
        .split("async fn download_update_bytes(")
        .nth(1)
        .and_then(|s| s.split("const DEFAULT_UPDATE_CHECK_TIMEOUT_MS").next())
        .expect("download_update_bytes must exist");
    let enable_pos = fn_body
        .find("cancel_notified.as_mut().enable()")
        .expect("must enable notified future before resetting cancel flag");
    let reset_pos = fn_body
        .find("update_cancel_flag().store(false")
        .expect("must reset cancel flag");
    assert!(
        enable_pos < reset_pos,
        "cancel_notified must be enabled before clearing update_cancel_flag to avoid lost wakeups"
    );
}

#[test]
fn workspace_daily_memory_snippet_slices_lowercase_matching_buffer() {
    let src = include_str!("../src/commands/workspace.rs");
    let fn_body = src
        .split("let content_matches: Vec<usize> = content_lower")
        .nth(1)
        .and_then(|s| s.split("Date-only match").next())
        .expect("search snippet block must exist");
    assert!(
        fn_body.contains("&content_lower[start..end]"),
        "snippet indices from content_lower must slice content_lower (not original content) to avoid Unicode case-length drift"
    );
}

#[test]
fn proxy_listener_limits_concurrent_connections() {
    let src = include_str!("../src/proxy/server.rs");
    let fn_body = src
        .split("async fn run_listener(")
        .nth(1)
        .and_then(|s| s.split("pub(crate) fn in_process_state").next())
        .expect("run_listener must exist");
    assert!(
        fn_body.contains("Semaphore") && fn_body.contains("acquire_owned"),
        "proxy run_listener must cap concurrent connections with a Semaphore"
    );
}

#[test]
fn super_agent_sidecar_bounds_line_read_before_allocating() {
    let src = include_str!("../src/super_agent/sidecar.rs");
    let fn_body = src
        .split("impl Channel for StdioChannel")
        .nth(1)
        .and_then(|s| s.split("fn kill(&mut self)").next())
        .expect("sidecar recv must exist");
    assert!(
        fn_body.contains("MAX_LINE + 1") && fn_body.contains("read_until"),
        "sidecar recv must use bounded read_until instead of unbounded next_line()"
    );
}
