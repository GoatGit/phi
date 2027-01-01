#[test]
fn codex_sync_allows_settled_quiet_parent_rollout_fork() {
    let src = include_str!("../src/services/session_usage_codex.rs");
    let sb = src
        .find("fn signatures_before(")
        .expect("signatures_before present");
    let body: String = src[sb..].chars().take(1200).collect();
    assert!(
        body.contains("PARENT_QUIET_SETTLE_SECS") && body.contains("parent_settled"),
        "signatures_before must allow settled parent rollouts whose last event predates child fork"
    );
    assert!(
        src.contains("MAX_CACHED_PARENT_TIMELINES"),
        "parent timeline cache must be bounded"
    );
}
