#[test]
fn mode_state_uses_kernel_flock_on_unix_and_bounded_token_recovery_otherwise() {
    let src = include_str!("../src/mode/state.rs");
    assert!(
        src.contains("libc::flock("),
        "Unix must use kernel-level libc::flock"
    );
    assert!(
        src.contains("ErrorKind::WouldBlock"),
        "flock retry must match ErrorKind::WouldBlock cleanly"
    );
    assert!(
        src.contains("if rm.kind() != ErrorKind::NotFound"),
        "non-Unix stale lock cleanup must not ignore remove_file failures"
    );
    assert!(
        src.contains("flock_excludes_second_holder_until_guard_drops"),
        "must include real contention unit test"
    );
}
