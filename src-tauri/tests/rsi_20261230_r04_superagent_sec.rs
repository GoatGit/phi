//! Super RSI Cut — Round 4 (`super_agent` worktree archive/branch safety):
//! 1. `worktree::remove()` MUST check `archive::pinned()` BEFORE running `beforeRemove` hook.
//! 2. `worktree::remove()` MUST reject invalid `phi/` branch refs (`phi/bad..ref`).

use std::fs;
use std::path::Path;
use std::process::Command;

use phi_lib::super_agent::worktree::remove;

fn git_ok(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .expect("run git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

#[test]
fn remove_skips_before_remove_hook_when_archived_and_rejects_bad_branch() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let repo = tmp.path().canonicalize().expect("canon");
    git_ok(&repo, &["init", "-b", "main"]);
    git_ok(&repo, &["config", "user.email", "test@example.com"]);
    git_ok(&repo, &["config", "user.name", "Test"]);
    fs::write(repo.join("README.md"), "ok\n").expect("write");
    git_ok(&repo, &["add", "."]);
    git_ok(&repo, &["commit", "-m", "init"]);
    let head = git_ok(&repo, &["rev-parse", "HEAD"]);

    let marker = repo.join("hook-ran.marker");
    fs::create_dir_all(repo.join(".phi")).expect("mkdir .phi");
    fs::write(
        repo.join(".phi/worktree.yml"),
        format!("beforeRemove:\n  - touch \"{}\"\n", marker.display()),
    )
    .expect("write config");

    let wt = repo.join(".worktrees/task-99");
    git_ok(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "phi/task-99",
            wt.to_str().unwrap(),
            "HEAD",
        ],
    );
    // Pin as archived.
    git_ok(&repo, &["update-ref", "refs/phi-archives/task-99", &head]);

    let res = remove(
        repo.to_str().unwrap(),
        wt.to_str().unwrap(),
        Some("phi/task-99"),
    );
    assert_eq!(res.unwrap_err(), "worktree-archived");
    assert!(
        !marker.exists(),
        "beforeRemove hook must NOT execute for an archived/pinned worktree"
    );

    // Invalid phi/ branch ref must be rejected without deleting the directory.
    let wt2 = repo.join(".worktrees/task-bad");
    fs::create_dir_all(&wt2).expect("mkdir wt2");
    let bad_res = remove(
        repo.to_str().unwrap(),
        wt2.to_str().unwrap(),
        Some("phi/bad..ref"),
    );
    assert_eq!(bad_res.unwrap_err(), "invalid-branch-name");
    assert!(
        wt2.is_dir(),
        "worktree dir must stay intact on invalid branch ref"
    );
}
