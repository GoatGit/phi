//! Super RSI Cut — IDEAS.md I-005 (Batch 2, Round 1)
//! 锁定 Worktree 磁盘统计与安全清理核心不变量：
//! 1. `dir_size_bytes()` 跳过符号链接（防止共享 `node_modules`/`.venv` 被重复统计或软链环死循环）；
//! 2. `scan_usage()` 准确列出 `.worktrees/` 下的工作树、占用字节数与 dirty 状态（普通非 git 目录返回空列表）；
//! 3. `cleanup_stale()` 绝不删除 `keep_names` 中的活跃工作树，默认绝不删除有未提交改动的脏树，
//!    仅清理过期且干净的工作树并返回准确回收字节数。

use std::fs;
use std::path::Path;
use std::process::Command;

use phi_lib::super_agent::worktree::{cleanup_stale, dir_size_bytes, scan_usage};

fn git(dir: &Path, args: &[&str]) {
    let status = Command::new("git")
        .current_dir(dir)
        .args(args)
        .status()
        .expect("run git");
    assert!(status.success(), "git {:?} failed", args);
}

#[test]
fn dir_size_bytes_skips_symlinks_to_avoid_double_counting() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let shared = tmp.path().join("shared");
    fs::create_dir_all(&shared).expect("mkdir shared");
    fs::write(shared.join("big.bin"), vec![1u8; 4096]).expect("write big.bin");

    let tree = tmp.path().join("tree");
    fs::create_dir_all(&tree).expect("mkdir tree");
    fs::write(tree.join("local.txt"), vec![2u8; 100]).expect("write local.txt");

    #[cfg(unix)]
    std::os::unix::fs::symlink(&shared, tree.join("node_modules")).expect("symlink");

    assert_eq!(dir_size_bytes(&tree), 100);
}

#[test]
fn scan_and_cleanup_protect_active_and_dirty_worktrees() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).expect("mkdir repo");

    // 非 git 目录返回空列表且不报错
    assert!(scan_usage(&repo.to_string_lossy()).expect("plain dir").is_empty());

    git(&repo, &["init", "-b", "main"]);
    git(&repo, &["config", "user.email", "test@example.com"]);
    git(&repo, &["config", "user.name", "Test"]);
    fs::write(repo.join("README.md"), "hello\n").expect("write readme");
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-m", "init"]);

    let wt_base = repo.join(".worktrees");
    fs::create_dir_all(&wt_base).expect("mkdir .worktrees");

    // 1. active 干净树（在 keep_names 中，不能删）
    let active_dir = wt_base.join("active-task");
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "phi/active-task",
            active_dir.to_str().unwrap(),
            "HEAD",
        ],
    );

    // 2. dirty 未提交树（delete_dirty=false 时不能删）
    let dirty_dir = wt_base.join("dirty-task");
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "phi/dirty-task",
            dirty_dir.to_str().unwrap(),
            "HEAD",
        ],
    );
    fs::write(dirty_dir.join("uncommitted.txt"), "wip").expect("write dirty file");

    // 3. stale 干净树（应该被清理）
    let stale_dir = wt_base.join("stale-task");
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "phi/stale-task",
            stale_dir.to_str().unwrap(),
            "HEAD",
        ],
    );

    // 4. 非 phi/ 分支的手动工作树（应该跳过，放进 skipped_foreign）
    let manual_dir = wt_base.join("manual-task");
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "feat/manual",
            manual_dir.to_str().unwrap(),
            "HEAD",
        ],
    );

    // 5. .worktrees/ 下的普通非 worktree 子目录（绝不能被扫描或删除）
    let plain_dir = wt_base.join("plain-folder");
    fs::create_dir_all(&plain_dir).expect("mkdir plain-folder");
    fs::write(plain_dir.join("keep.txt"), "important").expect("write keep.txt");

    let usages = scan_usage(&repo.to_string_lossy()).expect("scan_usage");
    assert_eq!(usages.len(), 4);
    assert!(usages.iter().any(|u| u.name == "dirty-task" && u.dirty));
    assert!(usages.iter().any(|u| u.name == "stale-task" && !u.dirty));
    assert!(!usages.iter().any(|u| u.name == "plain-folder"));
    assert!(usages.iter().all(|u| u.size_bytes > 0));

    let report = cleanup_stale(
        &repo.to_string_lossy(),
        &["active-task".to_string()],
        false,
    )
    .expect("cleanup_stale");

    assert_eq!(report.removed, vec!["stale-task".to_string()]);
    assert_eq!(report.skipped_active, vec!["active-task".to_string()]);
    assert_eq!(report.skipped_dirty, vec!["dirty-task".to_string()]);
    assert_eq!(report.skipped_foreign, vec!["manual-task".to_string()]);
    assert!(report.errors.is_empty());
    assert!(report.reclaimed_bytes > 0);
    assert!(active_dir.is_dir());
    assert!(dirty_dir.is_dir());
    assert!(manual_dir.is_dir());
    assert!(plain_dir.is_dir());
    assert!(!stale_dir.exists());
}
