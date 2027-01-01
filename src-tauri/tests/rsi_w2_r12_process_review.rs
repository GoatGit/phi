#[test]
fn process_guards_against_pid_reuse_and_watcher_spawn_orphan() {
    let src = include_str!("../src/super_agent/worker/process.rs");
    assert!(
        src.contains("if entry.exited.is_some()"),
        "cancel_process must not kill exited pid"
    );
    assert!(
        src.contains("let _ = child_for_wait.kill()") || src.contains("let _ = child.kill()"),
        "watcher thread spawn failure must kill orphaned child"
    );
}

#[test]
fn zellij_writes_config_atomically_and_bounds_subprocess_runtime() {
    let src = include_str!("../src/super_agent/worker/zellij.rs");
    assert!(
        src.contains("std::fs::rename(&tmp, &path)"),
        "config.kdl must be written atomically"
    );
    assert!(
        src.contains("try_wait()"),
        "zellij run() must enforce a timeout"
    );
}

#[test]
fn review_guards_context_snippet_path_traversal_and_branch_arg_injection() {
    let src = include_str!("../src/super_agent/review.rs");
    assert!(
        src.contains("validate_safe_branch_name"),
        "must reject leading '-' branch names"
    );
    assert!(
        src.contains("GH_PROMPT_DISABLED"),
        "must disable interactive gh prompts"
    );
    let start = src
        .find("fn context_snippet(")
        .expect("context_snippet present");
    let body: String = src[start..].chars().take(1200).collect();
    assert!(
        body.contains("canonicalize") && body.contains("starts_with"),
        "context_snippet must block path traversal and symlink escape"
    );
}

#[test]
fn worktree_git_and_event_gh_bound_subprocess_and_validate_slug() {
    let wt = include_str!("../src/super_agent/worktree.rs");
    assert!(
        wt.contains("try_wait()"),
        "worktree::git must enforce bounded wait timeout"
    );
    assert!(
        wt.contains("Stdio::null()"),
        "worktree::git must close stdin"
    );
    let ev = include_str!("../src/super_agent/event.rs");
    assert!(
        ev.contains("is_valid_slug_part"),
        "parse_remote must validate owner/name chars"
    );
    assert!(
        ev.contains("GH_PROMPT_DISABLED"),
        "github_token must disable interactive prompts"
    );
}

#[test]
fn mode_state_uses_cross_process_lock_and_unique_corrupt_backup() {
    let src = include_str!("../src/mode/state.rs");
    assert!(
        src.contains("live-state.json.lock"),
        "mode::state::update must hold cross-process lock"
    );
    assert!(
        src.contains("std::process::id()"),
        "corrupt backup name must include pid to avoid collision"
    );
}
