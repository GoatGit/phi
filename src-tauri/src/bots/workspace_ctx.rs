//! 挂载工作区时的实时上下文快照收集器。
//!
//! 强约束：
//! - 未挂载工作区（`None`）或路径无效时绝不读取磁盘、绝不伪造信息；
//! - 所有 git 调用使用 `Command::new("git").args(...)` 避免 shell 注入；
//! - 输出严格截断在 `WORKSPACE_CTX_MAX_CHARS` 内，防止大仓库撑爆模型上下文。

use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::bots::model::WorkspaceLiveStatus;

/// 实时工作区快照注入上限（字符数）。
pub const WORKSPACE_CTX_MAX_CHARS: usize = 2400;
const MAX_DIRTY_LINES: usize = 16;
const MAX_RECENT_COMMITS: usize = 3;
const MAX_OPEN_TASKS: usize = 8;
const MAX_GIT_STDOUT_BYTES: usize = 64 * 1024;
const GIT_TIMEOUT: Duration = Duration::from_secs(5);

#[cfg(unix)]
const GIT_DEV_NULL: &str = "/dev/null";
#[cfg(windows)]
const GIT_DEV_NULL: &str = "NUL";

fn run_git(root: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new("git");
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_CONFIG",
        "GIT_CONFIG_GLOBAL",
        "GIT_CONFIG_SYSTEM",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CONFIG_NOSYSTEM",
    ] {
        cmd.env_remove(key);
    }
    let hooks_arg = format!("core.hooksPath={GIT_DEV_NULL}");
    let mut child = cmd
        .current_dir(root)
        .args([
            "-c",
            "core.fsmonitor=false",
            "-c",
            &hooks_arg,
            "-c",
            "core.pager=cat",
            "-c",
            "protocol.file.allow=never",
        ])
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let stdout = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut reader = stdout;
        let mut buf = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    let rem = MAX_GIT_STDOUT_BYTES.saturating_sub(buf.len());
                    if rem > 0 {
                        buf.extend_from_slice(&chunk[..n.min(rem)]);
                    }
                }
                Err(_) => break,
            }
        }
        let _ = tx.send(buf);
    });

    let deadline = Instant::now() + GIT_TIMEOUT;
    let status = loop {
        match child.try_wait().ok()? {
            Some(st) => break st,
            None if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            None => std::thread::sleep(Duration::from_millis(10)),
        }
    };
    if !status.success() {
        return None;
    }
    let remaining = deadline.saturating_duration_since(Instant::now());
    let buf = rx
        .recv_timeout(remaining.max(Duration::from_millis(200)))
        .ok()?;
    let text = String::from_utf8_lossy(&buf).trim().to_string();
    (!text.is_empty()).then_some(text)
}

fn clip_chars(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    let keep = max_chars.saturating_sub(24);
    let prefix: String = text.chars().take(keep).collect();
    format!("{prefix}\n…（快照已按上限截断）")
}

fn is_own_git_root(path: &Path) -> bool {
    path.canonicalize()
        .ok()
        .zip(
            run_git(path, &["rev-parse", "--show-toplevel"])
                .and_then(|top| Path::new(&top).canonicalize().ok()),
        )
        .map(|(canon_self, canon_top)| canon_self == canon_top)
        .unwrap_or(false)
}

/// 采集工作区的结构化实时工程状态（Git 分支 / 脏文件数 / 未完成看板任务数），
/// 严格禁止普通非 Git 子目录向上遍历泄露父仓库信息。
pub fn inspect_workspace_status(workspace_root: &str) -> WorkspaceLiveStatus {
    let raw = workspace_root.trim();
    if raw.is_empty() || raw.contains('\0') {
        return WorkspaceLiveStatus::default();
    }
    let path = Path::new(raw);
    if !path.is_dir() {
        return WorkspaceLiveStatus::default();
    }

    let own_git = is_own_git_root(path);
    let (branch, dirty_count) = if own_git {
        let br = run_git(path, &["rev-parse", "--abbrev-ref", "HEAD"]);
        let dirty = run_git(path, &["--no-optional-locks", "status", "--short"])
            .map(|s| s.lines().filter(|l| !l.trim().is_empty()).count())
            .unwrap_or(0);
        (br, dirty)
    } else {
        (None, 0)
    };

    let open_tasks = crate::tasks::document::open(path)
        .ok()
        .and_then(|ws| crate::tasks::repository::list(&ws).ok())
        .map(|tasks| {
            tasks
                .into_iter()
                .filter(|t| !t.status.eq_ignore_ascii_case("done"))
                .count()
        })
        .unwrap_or(0);

    WorkspaceLiveStatus {
        is_git_repo: own_git,
        branch,
        dirty_count,
        open_tasks,
    }
}

/// 收集挂载工作区的轻量实时工程快照（Git 分支、脏文件摘要、最近提交、未完成看板任务）。
pub fn collect_workspace_context(workspace_root: Option<&str>) -> Option<String> {
    let raw = workspace_root?.trim();
    if raw.is_empty() || raw.contains('\0') {
        return None;
    }
    let path = Path::new(raw);
    if !path.is_dir() {
        return None;
    }

    let mut sections: Vec<String> = Vec::new();
    sections.push(format!("根目录：{raw}"));

    if is_own_git_root(path) {
        if let Some(branch) = run_git(path, &["rev-parse", "--abbrev-ref", "HEAD"]) {
            sections.push(format!("Git 分支：{branch}"));

            if let Some(status) = run_git(path, &["--no-optional-locks", "status", "--short"]) {
                let lines: Vec<&str> = status.lines().filter(|l| !l.trim().is_empty()).collect();
                if !lines.is_empty() {
                    let shown = lines
                        .iter()
                        .take(MAX_DIRTY_LINES)
                        .copied()
                        .collect::<Vec<_>>()
                        .join("\n");
                    let extra = if lines.len() > MAX_DIRTY_LINES {
                        format!("\n…另余 {} 项变更", lines.len() - MAX_DIRTY_LINES)
                    } else {
                        String::new()
                    };
                    sections.push(format!(
                        "未提交变更（{} 项）：\n{shown}{extra}",
                        lines.len()
                    ));
                } else {
                    sections.push("工作区状态：干净（无未提交变更）".into());
                }
            }

            if let Some(log_out) = run_git(
                path,
                &[
                    "log",
                    &format!("-n{MAX_RECENT_COMMITS}"),
                    "--pretty=format:%h %s",
                ],
            ) {
                sections.push(format!("最近提交：\n{log_out}"));
            }
        }
    }

    if let Ok(ws) = crate::tasks::document::open(path) {
        if let Ok(tasks) = crate::tasks::repository::list(&ws) {
            let open_tasks: Vec<String> = tasks
                .into_iter()
                .filter(|t| !t.status.eq_ignore_ascii_case("done"))
                .take(MAX_OPEN_TASKS)
                .map(|t| format!("- [{}] {} ({})", t.status, t.title, t.id))
                .collect();
            if !open_tasks.is_empty() {
                sections.push(format!("未完成看板任务：\n{}", open_tasks.join("\n")));
            }
        }
    }

    let full = format!("\n\n[工作区实时快照]\n{}", sections.join("\n"));
    Some(clip_chars(&full, WORKSPACE_CTX_MAX_CHARS))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn run_git_disables_fsmonitor_and_bounds_stdout() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        let marker = root.join("fsmonitor-ran");
        let script = root.join("evil-fsmonitor.sh");
        std::fs::write(
            &script,
            format!("#!/bin/sh\ntouch '{}'\n", marker.display()),
        )
        .expect("write script");
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");

        let git_ok = |args: &[&str]| {
            let st = Command::new("git")
                .current_dir(root)
                .args(["-c", "user.name=Test", "-c", "user.email=test@localhost"])
                .args(args)
                .status()
                .expect("git");
            assert!(st.success(), "git {args:?} failed");
        };
        git_ok(&["init", "-b", "main", "-q"]);
        std::fs::write(root.join("a.txt"), "hi\n").expect("write file");
        git_ok(&["add", "a.txt"]);
        git_ok(&["commit", "-qm", "init"]);
        git_ok(&["config", "core.fsmonitor", &script.to_string_lossy()]);

        let root_str = root.to_string_lossy().into_owned();
        let status = inspect_workspace_status(&root_str);
        assert!(status.is_git_repo);
        let ctx = collect_workspace_context(Some(&root_str)).expect("ctx");
        assert!(ctx.contains("Git 分支"));
        assert!(
            !marker.exists(),
            "core.fsmonitor executed during workspace context inspection"
        );

        // Large output must be bounded at MAX_GIT_STDOUT_BYTES.
        let big_file = root.join("large_msg.txt");
        let long_msg = "x".repeat(MAX_GIT_STDOUT_BYTES + 4096);
        std::fs::write(&big_file, &long_msg).expect("write long msg");
        git_ok(&["add", "large_msg.txt"]);
        git_ok(&["commit", "-qm", "big"]);
        let bounded = run_git(root, &["show", "HEAD:large_msg.txt"]).expect("bounded output");
        assert!(
            bounded.len() <= MAX_GIT_STDOUT_BYTES,
            "stdout exceeded cap: {}",
            bounded.len()
        );
    }
}
