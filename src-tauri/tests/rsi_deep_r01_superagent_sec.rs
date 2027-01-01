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
fn r01_superagent_worktree_ownership_and_base_ref_guards() {
    let cmds = read("src-tauri/src/super_agent/commands.rs");
    for name in [
        "pub fn router_run_diff",
        "pub fn router_review_file",
        "pub(crate) fn review_queue",
        "pub(crate) fn deliver_review",
    ] {
        let body = cmds
            .split(name)
            .nth(1)
            .and_then(|s| s.split("\n#[tauri::command]").next())
            .unwrap_or_else(|| panic!("missing {name}"));
        assert!(
            body.contains("owns_path("),
            "{name} must validate card.worktree via worktree::owns_path"
        );
    }

    let wt = read("src-tauri/src/super_agent/worktree.rs");
    let sync_fn = wt
        .split("pub(crate) fn sync_back")
        .nth(1)
        .and_then(|s| s.split("pub(crate) fn owns_path").next())
        .expect("sync_back");
    assert!(
        sync_fn.contains("owns_path("),
        "sync_back must validate worktree ownership via owns_path"
    );

    let copy_fn = wt
        .split("fn copy_dir_recursive")
        .nth(1)
        .and_then(|s| s.split("fn create_dir_symlink").next())
        .expect("copy_dir_recursive");
    assert!(
        copy_fn.contains("symlink_metadata") && copy_fn.contains("is_symlink"),
        "copy_dir_recursive must skip/reject symlinks to prevent stack overflow loops"
    );

    let git_fn = wt
        .split(
            "let deadline = std::time::Instant::now() + std::time::Duration::from_secs(seconds);",
        )
        .nth(1)
        .and_then(|s| s.split("fn stderr(").next())
        .expect("git wait loop");
    assert!(
        git_fn.contains("Err(error) =>"),
        "git() must kill child process if try_wait returns Err"
    );
}

#[test]
fn r01_review_blocks_base_option_injection_and_pr_refspec_injection() {
    let review = read("src-tauri/src/super_agent/review.rs");
    assert!(
        review.contains("fn validate_base_ref("),
        "review.rs must define validate_base_ref"
    );

    let deliver_fn = review
        .split("pub fn deliver_worktree")
        .nth(1)
        .and_then(|s| s.split("fn commit_worktree_changes").next())
        .expect("deliver_worktree");
    assert!(
        deliver_fn.contains("validate_safe_branch_name(branch)"),
        "deliver_worktree must validate branch name before DeliverMode::Pr push"
    );
    assert!(
        deliver_fn.contains("\"push\", \"origin\", \"--\", &refspec"),
        "DeliverMode::Pr git push must pin commit SHA and include '--' separator"
    );

    let branch_fn = review
        .split("fn validate_safe_branch_name")
        .nth(1)
        .and_then(|s| s.split("fn merge_into_main").next())
        .expect("validate_safe_branch_name");
    assert!(
        branch_fn.contains("':'"),
        "validate_safe_branch_name must reject ':' refspec injection"
    );

    let commit_fn = review
        .split("fn commit_worktree_changes")
        .nth(1)
        .and_then(|s| s.split("fn ").next())
        .expect("commit_worktree_changes");
    assert!(
        commit_fn.contains("validate_base_ref"),
        "commit_worktree_changes must validate base ref"
    );
}

#[test]
fn r01_stall_watchdog_does_not_drop_worktree_or_lease_on_cancel_failure() {
    let tick = read("src-tauri/src/super_agent/tick.rs");
    let stall_block = tick
        .split("workers.cancel(session)")
        .nth(1)
        .and_then(|s| s.split("let attempts = run.attempts.max(1);").next())
        .expect("stall cancel block");
    assert!(
        stall_block.contains("continue;"),
        "stall watchdog must retain session_id and lease when workers.cancel fails"
    );
}
