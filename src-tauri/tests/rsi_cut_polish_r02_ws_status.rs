//! Super RSI Polish Cut R02a: 验证工作区实时结构化状态检测（分支 / 脏文件数 / 待办任务数）
//! 且严防普通非 Git 子目录越界泄露父仓库分支与变更。

use std::process::Command;

use phi_lib::bots::workspace_ctx::inspect_workspace_status;

fn git(dir: &std::path::Path, args: &[&str]) {
    let status = Command::new("git")
        .current_dir(dir)
        .args(args)
        .status()
        .expect("git");
    assert!(status.success(), "git {args:?} failed");
}

#[test]
fn inspect_workspace_status_reports_branch_dirty_and_open_tasks_without_parent_leak() {
    let repo = tempfile::tempdir().expect("repo");
    git(repo.path(), &["init", "-b", "feat/ui-polish"]);
    git(repo.path(), &["config", "user.name", "PHI"]);
    git(repo.path(), &["config", "user.email", "phi@test.local"]);
    std::fs::write(repo.path().join("README.md"), "# demo\n").expect("readme");
    git(repo.path(), &["add", "README.md"]);
    git(repo.path(), &["commit", "-m", "init"]);

    // 2 个未提交脏文件
    std::fs::write(repo.path().join("a.ts"), "export const a = 1;\n").expect("a");
    std::fs::write(repo.path().join("b.ts"), "export const b = 2;\n").expect("b");

    // 1 条未完成任务 + 1 条 Done 任务
    let backlog = repo.path().join("backlog");
    std::fs::create_dir_all(backlog.join("tasks")).expect("tasks");
    std::fs::write(
        backlog.join("config.yml"),
        "project_name: \"PHI\"\ndefault_status: \"To Do\"\ntask_prefix: \"TASK\"\nstatuses:\n  - \"To Do\"\n  - \"Done\"\n",
    )
    .expect("config");
    std::fs::write(
        backlog.join("tasks").join("task-1 - open.md"),
        "---\nid: TASK-1\ntitle: Open Task\nstatus: To Do\n---\nbody\n",
    )
    .expect("t1");
    std::fs::write(
        backlog.join("tasks").join("task-2 - done.md"),
        "---\nid: TASK-2\ntitle: Done Task\nstatus: Done\n---\nbody\n",
    )
    .expect("t2");

    let status = inspect_workspace_status(repo.path().to_str().unwrap());
    assert!(status.is_git_repo);
    assert_eq!(status.branch.as_deref(), Some("feat/ui-polish"));
    assert!(
        status.dirty_count >= 2,
        "expected >=2 dirty files, got {}",
        status.dirty_count
    );
    assert_eq!(status.open_tasks, 1);

    // 父 Git 仓库内的普通非 Git 子目录不得泄露父分支或脏文件
    let plain_child = repo.path().join("plain-sub");
    std::fs::create_dir_all(&plain_child).expect("child");
    let child_status = inspect_workspace_status(plain_child.to_str().unwrap());
    assert!(!child_status.is_git_repo);
    assert_eq!(child_status.branch, None);
    assert_eq!(child_status.dirty_count, 0);
}
