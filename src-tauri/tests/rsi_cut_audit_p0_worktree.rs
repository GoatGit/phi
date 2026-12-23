//! Super RSI Cut — 全项目审查 P0 安全回归：
//! 锁定 `worktree::remove()` 绝不允许删除 `.worktrees` 目录本身或 `.worktrees/.`、
//! 绝不允许删除软链接目录，防止误删全部活跃工作树。

use std::fs;
use std::path::Path;
use std::process::Command;

use phi_lib::super_agent::worktree::remove;

fn git(dir: &Path, args: &[&str]) {
    let status = Command::new("git")
        .current_dir(dir)
        .args(args)
        .status()
        .expect("run git");
    assert!(status.success(), "git {:?} failed", args);
}

#[test]
fn remove_refuses_worktrees_root_and_symlink_dir() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).expect("mkdir repo");
    git(&repo, &["init", "-b", "main"]);
    git(&repo, &["config", "user.email", "test@example.com"]);
    git(&repo, &["config", "user.name", "Test"]);
    fs::write(repo.join("README.md"), "ok\n").expect("write");
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-m", "init"]);

    let wt_base = repo.join(".worktrees");
    fs::create_dir_all(&wt_base).expect("mkdir .worktrees");
    fs::write(wt_base.join("sentinel.txt"), "keep").expect("write sentinel");

    // 不允许删 `.worktrees` 本身或 `.worktrees/.`
    assert_eq!(
        remove(&repo.to_string_lossy(), &wt_base.to_string_lossy(), None).unwrap_err(),
        "worktree-foreign-path"
    );
    assert_eq!(
        remove(
            &repo.to_string_lossy(),
            &wt_base.join(".").to_string_lossy(),
            None
        )
        .unwrap_err(),
        "worktree-foreign-path"
    );
    assert!(wt_base.join("sentinel.txt").is_file());

    // 不允许删指向外部的软链接目录
    #[cfg(unix)]
    {
        let outside = tmp.path().join("outside");
        fs::create_dir_all(&outside).expect("mkdir outside");
        let link = wt_base.join("evil-link");
        std::os::unix::fs::symlink(&outside, &link).expect("symlink");
        assert_eq!(
            remove(&repo.to_string_lossy(), &link.to_string_lossy(), None).unwrap_err(),
            "worktree-foreign-path"
        );
        assert!(outside.is_dir());
    }
}
