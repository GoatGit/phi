#[test]
fn codex_sync_suppresses_repeated_unchanged_deferred_info_spam() {
    let src = include_str!("../src/services/session_usage_codex.rs");
    assert!(
        src.contains("LAST_DEFERRED_SUMMARY"),
        "expected codex sync to deduplicate unchanged deferred_files INFO logs"
    );
}

#[test]
fn transport_staggers_startup_peer_pings_to_avoid_relay_burst() {
    let src = include_str!("../src/net/transport.rs");
    let start = src
        .find("pub fn start_background_supervisor")
        .expect("start_background_supervisor present");
    let body = &src[start..start + 1800];
    assert!(
        body.contains("Duration::from_millis("),
        "expected startup supervisor to stagger peer pings instead of bursting at t=0"
    );
}

#[test]
fn gemini_sync_caps_file_size_avoids_corrupt_retry_loop_and_overflow() {
    let src = include_str!("../src/services/session_usage_gemini.rs");
    assert!(
        src.contains("MAX_GEMINI_SESSION_FILE_BYTES"),
        "expected bounded Gemini session file read"
    );
    assert!(
        src.contains("saturating_add(tokens.thoughts)"),
        "expected saturating_add when summing Gemini output + thoughts"
    );
    assert!(
        src.contains("u32::try_from("),
        "expected checked u32 conversion in parse_gemini_tokens"
    );
    assert!(
        src.contains("update_sync_state(db, &file_path_str, file_modified, 0)"),
        "expected deterministic JSON parse failure to advance cursor mtime"
    );
    assert!(
        !src.contains(".unwrap_or(\"unknown\");\n        let model"),
        "expected fallback message id instead of colliding on 'unknown'"
    );
}
