//! Super RSI Cut — IDEAS.md I-024 (Batch 6)
//! 锁定并行 Worktree 同文件碰撞预警：
//! - 仅在两棵及以上工作树改动/新增同一文件时报告碰撞；
//! - 单棵树独占修改的文件不得误报。

use std::fs;
use std::path::Path;
use std::process::Command;

use phi_lib::super_agent::worktree::detect_overlaps;

fn git(dir: &Path, args: &[&str]) {
    let status = Command::new("git")
        .current_dir(dir)
        .args(args)
        .status()
        .expect("run git");
    assert!(status.success(), "git {:?} failed", args);
}

#[test]
fn detect_overlaps_reports_only_shared_modified_or_untracked_files() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).expect("mkdir repo");
    git(&repo, &["init", "-b", "main"]);
    git(&repo, &["config", "user.email", "test@example.com"]);
    git(&repo, &["config", "user.name", "Test"]);
    fs::write(repo.join("shared.rs"), "v0\n").expect("write shared");
    fs::write(repo.join("a.rs"), "a0\n").expect("write a");
    fs::write(repo.join("b.rs"), "b0\n").expect("write b");
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-m", "init"]);

    let wt_base = repo.join(".worktrees");
    fs::create_dir_all(&wt_base).expect("mkdir .worktrees");
    let wt1 = wt_base.join("task-1");
    let wt2 = wt_base.join("task-2");
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "phi/task-1",
            wt1.to_str().unwrap(),
            "HEAD",
        ],
    );
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "phi/task-2",
            wt2.to_str().unwrap(),
            "HEAD",
        ],
    );

    // 共同修改 shared.rs，各自独占 a.rs / b.rs
    fs::write(wt1.join("shared.rs"), "v1\n").expect("wt1 shared");
    fs::write(wt1.join("a.rs"), "a1\n").expect("wt1 a");
    fs::write(wt2.join("shared.rs"), "v2\n").expect("wt2 shared");
    fs::write(wt2.join("b.rs"), "b2\n").expect("wt2 b");

    // 共同新建未跟踪文件 new_file.txt
    fs::write(wt1.join("new_file.txt"), "1").expect("wt1 new");
    fs::write(wt2.join("new_file.txt"), "2").expect("wt2 new");

    let overlaps = detect_overlaps(&repo.to_string_lossy()).expect("detect_overlaps");
    assert_eq!(overlaps.len(), 2);
    assert_eq!(overlaps[0].file, "new_file.txt");
    assert_eq!(overlaps[0].worktrees, vec!["task-1", "task-2"]);
    assert_eq!(overlaps[1].file, "shared.rs");
    assert_eq!(overlaps[1].worktrees, vec!["task-1", "task-2"]);
}
