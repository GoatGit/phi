//! 挂载工作区时的实时上下文快照收集器。
//!
//! 强约束：
//! - 未挂载工作区（`None`）或路径无效时绝不读取磁盘、绝不伪造信息；
//! - 所有 git 调用使用 `Command::new("git").args(...)` 避免 shell 注入；
//! - 输出严格截断在 `WORKSPACE_CTX_MAX_CHARS` 内，防止大仓库撑爆模型上下文。

use std::path::Path;
use std::process::Command;

use crate::bots::model::WorkspaceLiveStatus;

/// 实时工作区快照注入上限（字符数）。
pub const WORKSPACE_CTX_MAX_CHARS: usize = 2400;
const MAX_DIRTY_LINES: usize = 16;
const MAX_RECENT_COMMITS: usize = 3;
const MAX_OPEN_TASKS: usize = 8;

fn run_git(root: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .current_dir(root)
        .args(args)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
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
        let dirty = run_git(path, &["status", "--short"])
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

            if let Some(status) = run_git(path, &["status", "--short"]) {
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
