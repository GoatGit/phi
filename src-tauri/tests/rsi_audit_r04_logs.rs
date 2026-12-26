#[test]
fn tauri_plugin_log_filters_noisy_external_targets() {
    let lib_src = include_str!("../src/lib.rs");
    assert!(
        lib_src.contains("runtime_log_allows(metadata.target()"),
        "tauri_plugin_log filter must inspect metadata.target() to block iroh/tracing::span floods"
    );
    assert!(
        lib_src.contains("\"iroh\"") && lib_src.contains("\"tracing::span\""),
        "log target filter must suppress iroh INFO floods and tracing::span noise"
    );
}

#[test]
fn codex_sync_does_not_remove_retryable_pending_before_checking_parent_stamp() {
    let src = include_str!("../src/services/session_usage_codex.rs");
    let block = src
        .split("match &pending.reason {")
        .nth(1)
        .and_then(|s| s.split("let parsed = parse_codex_file").next())
        .expect("pending.reason match block must exist");
    assert!(
        block.contains("parent_stamps")
            && !block.contains("PendingReason::Retryable(_) => {\n                        caches.pending.remove(file_path);"),
        "PendingReason::Retryable must track parent_stamps and stay cached while parent is unchanged"
    );
}
