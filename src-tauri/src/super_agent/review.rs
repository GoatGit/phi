//! 一次运行改了什么（R-RV）。
//!
//! 这一层只回答一件事：相对**基线提交**，这棵工作树里有哪些文件、各增减多少行、
//! 具体改了什么。判断好坏、收集批注、把话发回给智能体，都不在这里。
//!
//! 为什么以基线提交为参照而不是工作区当前状态（R-RV-6）：工作区一直在被别的卡
//! 与人的手同时改，拿它当参照，同一次运行的 diff 每次刷新都不一样，没法审。
//!
//! 三条如实：
//!
//! 1. 没有工作树（非 git 仓库、或设置里关掉了）就没有归属得清的改动，明确说没有。
//! 2. 新增但还没 `git add` 的文件 `git diff` 看不见，单独补进来。
//! 3. 卡片目录本身（`backlog/`）的改动不算这次的产出，永远排除在 diff 之外。

use std::io::Read;
use std::path::{Component, Path};
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::super_agent::worktree::git;

/// 关掉 git 对路径的转义（`core.quotePath`）。
///
/// 默认开着时，`git status --porcelain` 与 `git diff --numstat` 会把中文文件名
/// 写成 `"\344\270\255.md"`：这一串既不是磁盘上的路径（读不到行数、补不进补丁、
/// 也打不开文件），也不是人想看到的文件名。审阅面板就是按路径列文件的，所以
/// 这几条命令一律关掉它。
fn git_paths(dir: &Path, args: &[&str]) -> Result<std::process::Output, String> {
    let mut unquoted: Vec<&str> = vec!["-c", "core.quotePath=false"];
    unquoted.extend_from_slice(args);
    git(dir, &unquoted)
}

/// 一次运行的改动面。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunDiff {
    /// 基线提交。算不出来时为空——界面照实说「没有基线」，不假装是空的 diff。
    pub base: Option<String>,
    pub files: Vec<DiffFile>,
    /// 多文件拼接的 unified diff，前端直接交给 `SessionDiff` 渲染。
    pub patch: String,
    pub added: i64,
    pub deleted: i64,
    /// 补丁超长被截断：审阅是给人看的，不是导出补丁。
    pub truncated: bool,
    /// 没东西可看时的原因码（`no-worktree` / `no-base` / `empty` / `git-unavailable`）。
    pub note: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffFile {
    pub path: String,
    pub added: i64,
    pub deleted: i64,
    /// 新增但还没被 git 跟踪：`git diff` 看不到，得单独列出来。
    pub untracked: bool,
}

/// 补丁字符上限。超过就截断并置 `truncated`：一屏看不下几万行的补丁，
/// 真要看全文件的人会去编辑器里看。
const PATCH_LIMIT: usize = 200_000;
/// 审阅文件上下文查看：单次最多返回的行数。
const MAX_FILE_VIEW_LINES: usize = 400;
/// 审阅文件上下文查看：默认单次返回行数。
const DEFAULT_FILE_VIEW_LINES: usize = 200;
/// 审阅文件上下文查看：最大扫描文件字节（1 MiB）。
const MAX_FILE_VIEW_BYTES: usize = 1024 * 1024;
/// 二进制文件探测窗口（字节）。
const BINARY_PROBE_BYTES: usize = 8 * 1024;
/// 自动起草提交主题最大字符数（Conventional Commits 推荐上限）。
const MAX_COMMIT_SUBJECT_CHARS: usize = 72;
/// 自动起草 PR 标题最大字符数。
const MAX_PR_TITLE_CHARS: usize = 100;
/// 自动起草中最多列出的改动文件路径数。
const MAX_DRAFT_FILES: usize = 15;
/// 自动起草 PR 正文里摘取的任务目标最大字符数。
const MAX_GOAL_EXCERPT_CHARS: usize = 600;

/// 工作树内单个文件的只读上下文视图（G4）。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeFileView {
    pub path: String,
    /// 1-based 起始行号。
    pub start_line: usize,
    pub total_lines: usize,
    pub lines: Vec<String>,
    pub truncated: bool,
    pub binary: bool,
}

/// 审阅交付模式（G3）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DeliverMode {
    /// 将任务分支合入主仓库当前分支（--no-ff）。
    Merge,
    /// 将任务分支压缩合入主仓库当前分支并生成单条提交。
    Squash,
    /// 推送任务分支并创建 GitHub PR（依赖 `gh`）。
    Pr,
}

impl DeliverMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Merge => "merge",
            Self::Squash => "squash",
            Self::Pr => "pr",
        }
    }
}

/// 一次交付的结果（G3）。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliverResult {
    pub mode: String,
    pub branch: String,
    pub target_branch: Option<String>,
    pub commit: Option<String>,
    pub source_commit: String,
    pub pr_url: Option<String>,
    pub worktree_cleaned: bool,
}

/// 交付调用入参（纯数据，无 tauri 依赖，便于直接集成测试）。
pub struct DeliverInput<'a> {
    pub repo_root: &'a str,
    pub worktree: &'a str,
    pub branch: &'a str,
    pub base: Option<&'a str>,
    pub card_file: &'a str,
    pub task_id: &'a str,
    pub title: &'a str,
    pub pr_body: &'a str,
    pub mode: DeliverMode,
    pub commit_message: Option<&'a str>,
}

/// 自动起草交付文案的入参：纯数据，由 `RunDiff`、卡片正文、验收项与验证记录组成。
pub struct DeliveryDraftInput<'a> {
    pub task_id: &'a str,
    pub title: &'a str,
    pub body: &'a str,
    pub branch: Option<&'a str>,
    pub acceptance: &'a [(String, bool)],
    pub evidence: Option<&'a crate::super_agent::model::RunEvidence>,
    pub diff: &'a RunDiff,
}

/// 审阅交付前自动生成的提交说明与 PR 描述草稿。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryDraft {
    pub commit_message: String,
    pub pr_title: String,
    pub pr_body: String,
    pub inferred_type: String,
    pub files_changed: usize,
    pub added: i64,
    pub deleted: i64,
}

/// 基于 `RunDiff`、卡片目标、验收标准与验证证据确定性生成提交说明与 PR 描述。
pub fn draft_delivery(input: &DeliveryDraftInput<'_>) -> DeliveryDraft {
    let clean_title = strip_conventional_prefix(&sanitize_single_line(input.title));
    let display_title = if clean_title.is_empty() {
        "update changes".to_string()
    } else {
        clean_title
    };
    let inferred_type = infer_commit_type(input.title, &input.diff.files);
    let scope = sanitize_scope(input.task_id);
    let prefix = if scope.is_empty() {
        format!("{inferred_type}: ")
    } else {
        format!("{inferred_type}({scope}): ")
    };

    let commit_subject = cap_chars_with_ellipsis(
        &format!("{prefix}{display_title}"),
        MAX_COMMIT_SUBJECT_CHARS,
        "commit_subject",
    );
    let pr_title = cap_chars_with_ellipsis(
        &format!("{prefix}{display_title}"),
        MAX_PR_TITLE_CHARS,
        "pr_title",
    );

    let files_changed = input.diff.files.len();
    let mut commit_lines = vec![commit_subject];
    if files_changed > 0 {
        commit_lines.push(String::new());
        commit_lines.push(format!(
            "Files: {files_changed} (+{} / -{})",
            input.diff.added, input.diff.deleted
        ));
        for file in input.diff.files.iter().take(MAX_DRAFT_FILES) {
            let tag = if file.untracked { " (new)" } else { "" };
            commit_lines.push(format!(
                "- {} (+{} / -{}){tag}",
                file.path, file.added, file.deleted
            ));
        }
        if files_changed > MAX_DRAFT_FILES {
            let omitted = files_changed - MAX_DRAFT_FILES;
            log::info!(
                "delivery draft truncated file list total={} limit={} omitted={}",
                files_changed,
                MAX_DRAFT_FILES,
                omitted
            );
            commit_lines.push(format!("- ... and {omitted} more files"));
        }
    }
    if let Some(evidence) = input
        .evidence
        .filter(|ev| ev.reported && !ev.commands.is_empty())
    {
        commit_lines.push(String::new());
        commit_lines.push("Verification:".into());
        for command in &evidence.commands {
            let note = command.note.trim();
            if note.is_empty() {
                commit_lines.push(format!("- [{}] {}", command.status, command.command));
            } else {
                commit_lines.push(format!(
                    "- [{}] {} ({note})",
                    command.status, command.command
                ));
            }
        }
    }
    let commit_message = commit_lines.join("\n");

    let mut pr_sections = Vec::new();
    let mut summary = String::from("## Summary\n");
    summary.push_str(&format!(
        "- Task: `{}` — {}\n",
        input.task_id.trim(),
        display_title
    ));
    if let Some(branch) = input.branch.map(str::trim).filter(|v| !v.is_empty()) {
        summary.push_str(&format!("- Branch: `{branch}`\n"));
    }
    let goal_excerpt = extract_goal_excerpt(input.body);
    if !goal_excerpt.is_empty() {
        summary.push('\n');
        summary.push_str(&goal_excerpt);
        summary.push('\n');
    }
    pr_sections.push(summary.trim_end().to_string());

    let mut changes = String::from("## Changes\n");
    if files_changed > 0 {
        changes.push_str(&format!(
            "- {files_changed} files changed (+{} / -{})\n",
            input.diff.added, input.diff.deleted
        ));
        for file in input.diff.files.iter().take(MAX_DRAFT_FILES) {
            let tag = if file.untracked { " (new)" } else { "" };
            changes.push_str(&format!(
                "- `{}` (+{} / -{}){tag}\n",
                file.path, file.added, file.deleted
            ));
        }
        if files_changed > MAX_DRAFT_FILES {
            let omitted = files_changed - MAX_DRAFT_FILES;
            changes.push_str(&format!("- ... and {omitted} more files\n"));
        }
        if input.diff.truncated {
            changes.push_str("\n> Note: diff patch was truncated due to size limit.\n");
        }
    } else if let Some(note) = input.diff.note.as_deref() {
        changes.push_str(&format!("- No diff files available (`{note}`)\n"));
    } else {
        changes.push_str("- No file changes detected.\n");
    }
    pr_sections.push(changes.trim_end().to_string());

    if !input.acceptance.is_empty() {
        let mut acc = String::from("## Acceptance Criteria\n");
        for (text, done) in input.acceptance {
            let mark = if *done { "x" } else { " " };
            acc.push_str(&format!("- [{mark}] {}\n", sanitize_single_line(text)));
        }
        pr_sections.push(acc.trim_end().to_string());
    }

    let mut verification = String::from("## Verification\n");
    match input.evidence {
        Some(ev) if ev.reported && !ev.commands.is_empty() => {
            for cmd in &ev.commands {
                let mark = match cmd.status.as_str() {
                    "pass" => "✓",
                    "fail" => "✗",
                    _ => "?",
                };
                let note = cmd.note.trim();
                if note.is_empty() {
                    verification.push_str(&format!("- {mark} `{}`\n", cmd.command));
                } else {
                    verification.push_str(&format!("- {mark} `{}` — {note}\n", cmd.command));
                }
            }
        }
        _ => {
            verification.push_str("- Not reported by worker.\n");
        }
    }
    pr_sections.push(verification.trim_end().to_string());

    DeliveryDraft {
        commit_message,
        pr_title,
        pr_body: pr_sections.join("\n\n"),
        inferred_type: inferred_type.to_string(),
        files_changed,
        added: input.diff.added,
        deleted: input.diff.deleted,
    }
}

fn sanitize_single_line(raw: &str) -> String {
    raw.chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn strip_conventional_prefix(title: &str) -> String {
    let lower = title.to_ascii_lowercase();
    const PREFIXES: &[&str] = &[
        "feat", "fix", "docs", "refactor", "test", "chore", "perf", "style", "build", "ci",
    ];
    for prefix in PREFIXES {
        if let Some(rest_lower) = lower.strip_prefix(prefix) {
            let after_prefix = &title[prefix.len()..];
            if rest_lower.starts_with(':') {
                return after_prefix.trim_start_matches(':').trim().to_string();
            }
            if rest_lower.starts_with('(') {
                if let Some(close) = after_prefix.find("):") {
                    return after_prefix[close + 2..].trim().to_string();
                }
            }
        }
    }
    title.to_string()
}

fn sanitize_scope(task_id: &str) -> String {
    task_id
        .trim()
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
        .map(|ch| ch.to_ascii_lowercase())
        .collect()
}

fn infer_commit_type(title: &str, files: &[DiffFile]) -> &'static str {
    let lower = title.to_ascii_lowercase();
    if lower.starts_with("fix")
        || lower.contains("bug")
        || lower.contains("crash")
        || lower.contains("hotfix")
        || lower.contains("regression")
        || title.contains("修复")
        || title.contains("崩溃")
        || title.contains("缺陷")
    {
        return "fix";
    }
    if lower.starts_with("refactor")
        || lower.contains("cleanup")
        || title.contains("重构")
        || title.contains("整理")
    {
        return "refactor";
    }
    let all_docs = !files.is_empty()
        && files.iter().all(|f| {
            let p = f.path.to_ascii_lowercase();
            p.ends_with(".md") || p.starts_with("docs/")
        });
    if all_docs || lower.starts_with("docs") || title.contains("文档") {
        return "docs";
    }
    let all_tests = !files.is_empty()
        && files.iter().all(|f| {
            let p = f.path.to_ascii_lowercase();
            p.starts_with("tests/")
                || p.contains(".test.")
                || p.contains(".spec.")
                || p.contains("_test.")
        });
    if all_tests || lower.starts_with("test") {
        return "test";
    }
    "feat"
}

fn cap_chars_with_ellipsis(text: &str, max_chars: usize, field: &str) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    log::warn!(
        "delivery draft field={} truncated chars={} limit={}",
        field,
        count,
        max_chars
    );
    let keep = max_chars.saturating_sub(3);
    let mut out: String = text.chars().take(keep).collect();
    out.push_str("...");
    out
}

fn extract_goal_excerpt(body: &str) -> String {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    for line in trimmed.lines() {
        let l = line.trim();
        if l.is_empty() {
            if !out.is_empty() {
                break;
            }
            continue;
        }
        if l.starts_with("## ") && !out.is_empty() {
            break;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(l);
        if out.chars().count() >= MAX_GOAL_EXCERPT_CHARS {
            break;
        }
    }
    cap_chars_with_ellipsis(&out, MAX_GOAL_EXCERPT_CHARS, "goal_excerpt")
}

/// 读取工作树内单个文件的只读文本上下文（G4）。
///
/// 与 `tasks/result.rs` 同等安全防线：拒绝绝对路径与 `..`，`canonicalize` 确认真实路径
/// 严格落在工作树内，并屏蔽 `.git` 与看板目录。
pub fn read_worktree_file(
    worktree: Option<&str>,
    card_file: &str,
    relative_path: &str,
    start_line: Option<usize>,
    line_count: Option<usize>,
) -> Result<WorktreeFileView, String> {
    let tree = worktree
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| "no-worktree".to_string())?;
    let tree_dir = Path::new(tree);
    if !tree_dir.is_dir() {
        return Err("no-worktree".into());
    }

    let rel_str = relative_path.trim().replace('\\', "/");
    if rel_str.is_empty() {
        return Err("invalid-path".into());
    }
    let rel_path = Path::new(&rel_str);
    if rel_path.is_absolute() {
        return Err("path-outside-worktree".into());
    }
    for component in rel_path.components() {
        match component {
            Component::Normal(part) => {
                if part == ".git" {
                    return Err("path-forbidden".into());
                }
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("path-outside-worktree".into());
            }
        }
    }
    let excludes = exclude_pathspecs(card_file);
    if excluded(&rel_str, &excludes) {
        return Err("path-forbidden".into());
    }

    let target = tree_dir.join(rel_path);
    if !target.is_file() {
        return Err("file-not-found".into());
    }
    let real_tree = tree_dir
        .canonicalize()
        .map_err(|error| format!("worktree-canonicalize:{error}"))?;
    let real_target = target
        .canonicalize()
        .map_err(|error| format!("file-canonicalize:{error}"))?;
    if !real_target.starts_with(&real_tree) {
        log::warn!(
            "review file view blocked symlink escape path={} target={}",
            rel_str,
            real_target.display()
        );
        return Err("path-outside-worktree".into());
    }

    let mut file =
        std::fs::File::open(&real_target).map_err(|error| format!("file-read-failed:{error}"))?;
    let mut raw = Vec::new();
    let mut limited = file.by_ref().take((MAX_FILE_VIEW_BYTES + 1) as u64);
    limited
        .read_to_end(&mut raw)
        .map_err(|error| format!("file-read-failed:{error}"))?;

    let mut truncated = false;
    if raw.len() > MAX_FILE_VIEW_BYTES {
        log::warn!(
            "review file view truncated by byte limit path={} limit={}",
            rel_str,
            MAX_FILE_VIEW_BYTES
        );
        raw.truncate(MAX_FILE_VIEW_BYTES);
        truncated = true;
    }

    let probe_len = raw.len().min(BINARY_PROBE_BYTES);
    if raw[..probe_len].contains(&0) {
        return Ok(WorktreeFileView {
            path: rel_str,
            start_line: 1,
            total_lines: 0,
            lines: Vec::new(),
            truncated: false,
            binary: true,
        });
    }

    let content = String::from_utf8_lossy(&raw);
    let all_lines: Vec<String> = content.lines().map(str::to_string).collect();
    let total_lines = all_lines.len();
    let start = start_line.unwrap_or(1).max(1);
    let requested = line_count.unwrap_or(DEFAULT_FILE_VIEW_LINES).max(1);
    let count = if requested > MAX_FILE_VIEW_LINES {
        log::warn!(
            "review file view line_count={} exceeds max {}, clamped",
            requested,
            MAX_FILE_VIEW_LINES
        );
        MAX_FILE_VIEW_LINES
    } else {
        requested
    };
    let start_idx = start.saturating_sub(1).min(total_lines);
    let end_idx = start_idx.saturating_add(count).min(total_lines);
    if end_idx < total_lines {
        truncated = true;
    }

    Ok(WorktreeFileView {
        path: rel_str,
        start_line: start,
        total_lines,
        lines: all_lines[start_idx..end_idx].to_vec(),
        truncated,
        binary: false,
    })
}

/// 交付一棵工作树的成果（G3）：本地 Merge / Squash 或 Push + 创建 GitHub PR。
pub fn deliver_worktree(input: &DeliverInput<'_>) -> Result<DeliverResult, String> {
    let tree_dir = Path::new(input.worktree);
    if !tree_dir.is_dir() {
        return Err("no-worktree".into());
    }
    let repo_dir = Path::new(input.repo_root);
    if !repo_dir.is_dir() {
        return Err("invalid-repo".into());
    }
    let branch = input.branch.trim();
    if branch.is_empty() {
        return Err("no-branch".into());
    }
    validate_safe_branch_name(branch)?;
    if current_branch(tree_dir)? != branch {
        return Err("worktree-branch-changed".into());
    }
    let message = input
        .commit_message
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("feat({}): {}", input.task_id, input.title.trim()));

    // 1. 确保工作树里除 `backlog/` 之外的改动都已提交到任务分支。
    let strict = input.mode != DeliverMode::Pr && super::delivery_gate::required(repo_dir)?;
    let branch_commit = if strict {
        // 审阅后不再自动暂存或提交，避免审核通过的内容与本地交付不一致。
        ensure_main_clean(tree_dir, input.card_file).map_err(|_| "review-source-dirty")?;
        head_sha(tree_dir)?
    } else {
        commit_worktree_changes(tree_dir, input.base, input.card_file, &message)?
    };

    if !source_unchanged(tree_dir, branch, &branch_commit) {
        return Err("worktree-branch-changed".into());
    }

    match input.mode {
        DeliverMode::Merge | DeliverMode::Squash => {
            let target_branch = current_branch(repo_dir)?;
            if target_branch == branch {
                return Err("same-branch".into());
            }
            ensure_main_clean(repo_dir, input.card_file)?;
            if strict {
                let base = head_sha(repo_dir)?;
                super::delivery_gate::verify(
                    repo_dir,
                    branch,
                    &branch_commit,
                    &target_branch,
                    &base,
                )?;
                if !source_unchanged(repo_dir, &target_branch, &base)
                    || !source_unchanged(tree_dir, branch, &branch_commit)
                {
                    return Err("review-commit-mismatch".into());
                }
                ensure_main_clean(repo_dir, input.card_file)?;
                ensure_main_clean(tree_dir, input.card_file).map_err(|_| "review-source-dirty")?;
            }
            let commit = match input.mode {
                DeliverMode::Merge => merge_into_main(repo_dir, &branch_commit, &message)?,
                DeliverMode::Squash => squash_into_main(repo_dir, &branch_commit, &message)?,
                DeliverMode::Pr => unreachable!(),
            };
            Ok(DeliverResult {
                mode: input.mode.as_str().into(),
                branch: branch.into(),
                target_branch: Some(target_branch),
                commit: Some(commit),
                source_commit: branch_commit,
                pr_url: None,
                worktree_cleaned: false,
            })
        }
        DeliverMode::Pr => {
            // 固定本次交付的源提交，避免分支移动后推送未经确认的新内容。
            let refspec = format!("{branch_commit}:refs/heads/{branch}");
            let push = git(tree_dir, &["push", "origin", "--", &refspec])?;
            if !push.status.success() {
                return Err(format!("push-failed:{}", first_line(&push.stderr)));
            }
            if !source_unchanged(tree_dir, branch, &branch_commit) {
                return Err("worktree-branch-changed".into());
            }
            let upstream = format!("--set-upstream-to=origin/{branch}");
            if !git(tree_dir, &["branch", &upstream, "--", branch])
                .is_ok_and(|o| o.status.success())
            {
                log::warn!("delivery pushed but upstream tracking was not set");
            }
            let pr_url = create_or_find_pr(tree_dir, branch, input.title, input.pr_body)?;
            Ok(DeliverResult {
                mode: input.mode.as_str().into(),
                branch: branch.into(),
                target_branch: None,
                commit: Some(branch_commit.clone()),
                source_commit: branch_commit,
                pr_url: Some(pr_url),
                worktree_cleaned: false,
            })
        }
    }
}

/// 将工作树里未提交的业务改动提交到任务分支，严格排除 `backlog/` 与 `.worktrees/`。
fn commit_worktree_changes(
    tree_dir: &Path,
    base: Option<&str>,
    card_file: &str,
    message: &str,
) -> Result<String, String> {
    let excludes = exclude_pathspecs(card_file);
    let mut add_args = vec!["add", "-A", "--", "."];
    add_args.extend(excludes.iter().map(String::as_str));
    let add = git(tree_dir, &add_args)?;
    if !add.status.success() {
        return Err(format!("git-add-failed:{}", first_line(&add.stderr)));
    }
    // 防止之前已有看板文件进入暂存区，显式取消暂存。
    if let Some(board) = board_dir(card_file) {
        let _ = git(tree_dir, &["reset", "-q", "HEAD", "--", board]);
    }

    let staged = git(tree_dir, &["diff", "--cached", "--quiet"])?;
    let has_staged = !staged.status.success();
    if has_staged {
        let commit = git(tree_dir, &["commit", "-m", message])?;
        if !commit.status.success() {
            return Err(format!("git-commit-failed:{}", first_line(&commit.stderr)));
        }
    } else if let Some(base_sha) = base.map(str::trim).filter(|v| !v.is_empty()) {
        validate_base_ref(base_sha)?;
        // 没有新暂存改动时，确认相对基线至少有一个提交可交付。
        let range = format!("{base_sha}..HEAD");
        let count = git(tree_dir, &["rev-list", "--count", &range, "--"])?;
        let commits: usize = String::from_utf8_lossy(&count.stdout)
            .trim()
            .parse()
            .unwrap_or(0);
        if commits == 0 {
            return Err("nothing-to-deliver".into());
        }
    }

    head_sha(tree_dir)
}

fn current_branch(repo_dir: &Path) -> Result<String, String> {
    let output = git(repo_dir, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    if !output.status.success() {
        return Err(format!("git-head-failed:{}", first_line(&output.stderr)));
    }
    let name = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if name.is_empty() || name == "HEAD" {
        return Err("main-detached-head".into());
    }
    Ok(name)
}

pub(crate) fn source_unchanged(dir: &Path, branch: &str, expected: &str) -> bool {
    current_branch(dir).is_ok_and(|name| name == branch)
        && head_sha(dir).is_ok_and(|sha| sha == expected)
}

fn head_sha(dir: &Path) -> Result<String, String> {
    let output = git(dir, &["rev-parse", "--verify", "HEAD^{commit}"])?;
    if !output.status.success() {
        return Err(format!("git-head-failed:{}", first_line(&output.stderr)));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// 保护主仓库：有未提交业务改动时拒绝自动合入，避免把用户正在改的代码与合并混在一起。
fn ensure_main_clean(repo_dir: &Path, card_file: &str) -> Result<(), String> {
    let excludes = exclude_pathspecs(card_file);
    let mut args = vec![
        "status",
        "--porcelain",
        "--untracked-files=normal",
        "--",
        ".",
    ];
    args.extend(excludes.iter().map(String::as_str));
    let output = git_paths(repo_dir, &args)?;
    if !output.status.success() {
        return Err(format!("git-status-failed:{}", first_line(&output.stderr)));
    }
    if !String::from_utf8_lossy(&output.stdout).trim().is_empty() {
        return Err("main-worktree-dirty".into());
    }
    Ok(())
}

fn conflicted_files(repo_dir: &Path) -> String {
    let Ok(output) = git_paths(repo_dir, &["diff", "--name-only", "--diff-filter=U"]) else {
        return String::new();
    };
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(", ")
}

fn validate_base_ref(base: &str) -> Result<(), String> {
    let b = base.trim();
    if b.is_empty()
        || b.starts_with('-')
        || b.contains("..")
        || b.contains(':')
        || b.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(format!("invalid-base-ref:{base}"));
    }
    Ok(())
}

fn validate_safe_branch_name(branch: &str) -> Result<(), String> {
    if branch.is_empty()
        || branch == "@"
        || branch.starts_with('-')
        || branch.starts_with('+')
        || branch.starts_with('/')
        || branch.ends_with('/')
        || branch.ends_with('.')
        || branch.ends_with(".lock")
        || branch.contains("//")
        || branch.contains("/.")
        || branch.contains(".lock/")
        || branch.contains("..")
        || branch.contains("@{")
        || branch.contains(':')
        || branch.chars().any(|c| {
            c.is_whitespace() || c.is_control() || matches!(c, '\\' | '~' | '^' | '?' | '*' | '[')
        })
    {
        return Err(format!("invalid-branch-name:{branch}"));
    }
    Ok(())
}

fn merge_into_main(repo_dir: &Path, branch: &str, message: &str) -> Result<String, String> {
    validate_safe_branch_name(branch)?;
    let output = git(repo_dir, &["merge", "--no-ff", "-m", message, "--", branch])?;
    if !output.status.success() {
        let conflicts = conflicted_files(repo_dir);
        let _ = git(repo_dir, &["merge", "--abort"]);
        if !conflicts.is_empty() {
            return Err(format!("merge-conflict:{conflicts}"));
        }
        return Err(format!("merge-failed:{}", first_line(&output.stderr)));
    }
    head_sha(repo_dir)
}

fn squash_into_main(repo_dir: &Path, branch: &str, message: &str) -> Result<String, String> {
    validate_safe_branch_name(branch)?;
    let output = git(repo_dir, &["merge", "--squash", "--", branch])?;
    if !output.status.success() {
        let conflicts = conflicted_files(repo_dir);
        // squash 失败不产生 MERGE_HEAD，用 `reset --merge` 安全还原工作区和暂存区。
        let _ = git(repo_dir, &["reset", "--merge"]);
        if !conflicts.is_empty() {
            return Err(format!("merge-conflict:{conflicts}"));
        }
        return Err(format!("merge-failed:{}", first_line(&output.stderr)));
    }
    let staged = git(repo_dir, &["diff", "--cached", "--quiet"])?;
    if staged.status.success() {
        return Err("nothing-to-deliver".into());
    }
    let commit = git(repo_dir, &["commit", "-m", message])?;
    if !commit.status.success() {
        let _ = git(repo_dir, &["reset", "--merge"]);
        return Err(format!("git-commit-failed:{}", first_line(&commit.stderr)));
    }
    head_sha(repo_dir)
}

fn create_or_find_pr(
    tree_dir: &Path,
    branch: &str,
    title: &str,
    body: &str,
) -> Result<String, String> {
    validate_safe_branch_name(branch)?;
    let mut create_cmd = Command::new("gh");
    create_cmd
        .current_dir(tree_dir)
        .env("GH_PROMPT_DISABLED", "1")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .args([
            "pr", "create", "--head", branch, "--title", title, "--body", body,
        ]);
    let create = crate::super_agent::worktree::run_bounded(create_cmd, "gh", 30)
        .map_err(|error| format!("gh-unavailable:{error}"))?;
    if create.status.success() {
        let url = String::from_utf8_lossy(&create.stdout)
            .lines()
            .rev()
            .find(|line| line.trim().starts_with("http"))
            .map(|line| line.trim().to_string())
            .unwrap_or_else(|| String::from_utf8_lossy(&create.stdout).trim().to_string());
        return Ok(url);
    }
    // 幂等兜底：同分支已存在 PR 时查回已有链接。
    let mut view_cmd = Command::new("gh");
    view_cmd
        .current_dir(tree_dir)
        .env("GH_PROMPT_DISABLED", "1")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .args(["pr", "view", branch, "--json", "url"]);
    if let Ok(view) = crate::super_agent::worktree::run_bounded(view_cmd, "gh", 20) {
        if view.status.success() {
            if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&view.stdout) {
                if let Some(url) = value.get("url").and_then(serde_json::Value::as_str) {
                    if !url.trim().is_empty() {
                        return Ok(url.trim().to_string());
                    }
                }
            }
        }
    }
    Err(format!("pr-create-failed:{}", first_line(&create.stderr)))
}

/// 算一次运行的改动。
///
/// `card_file` 是卡片相对仓库根的路径，用来排除卡片目录：它的改动是机器写的，
/// 混在 diff 里只会让人以为智能体动了不该动的东西。
pub fn run_diff(worktree: Option<&str>, base: Option<&str>, card_file: &str) -> RunDiff {
    let empty = |note: &str| RunDiff {
        base: None,
        files: Vec::new(),
        patch: String::new(),
        added: 0,
        deleted: 0,
        truncated: false,
        note: Some(note.into()),
    };
    let Some(tree) = worktree.filter(|value| !value.is_empty()) else {
        return empty("no-worktree");
    };
    let dir = Path::new(tree);
    if !dir.is_dir() {
        // 树已经被清掉（到期的、失败的）：卡片上的记录还没清理干净时走到这里。
        return empty("no-worktree");
    }
    let base = base.unwrap_or_default().trim();
    if base.is_empty() {
        return empty("no-base");
    }
    if let Err(err) = validate_base_ref(base) {
        return empty(&err);
    }
    let excludes = exclude_pathspecs(card_file);

    let numstat = match git_paths(dir, &numstat_args(base, &excludes)) {
        Ok(output) if output.status.success() => {
            String::from_utf8_lossy(&output.stdout).into_owned()
        }
        Ok(output) => return empty(&format!("git-failed:{}", first_line(&output.stderr))),
        Err(error) => return empty(&error),
    };
    let mut files = parse_numstat(&numstat);
    files.extend(untracked_files(dir, &excludes));
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files.dedup_by(|a, b| a.path == b.path);

    if files.is_empty() {
        return RunDiff {
            base: Some(base.to_string()),
            ..empty("empty")
        };
    }
    let added = files.iter().map(|file| file.added).sum();
    let deleted = files.iter().map(|file| file.deleted).sum();
    let (patch, truncated) = build_patch(dir, base, &excludes, &files);
    RunDiff {
        base: Some(base.to_string()),
        files,
        patch,
        added,
        deleted,
        truncated,
        note: None,
    }
}

/// 排除卡片目录、工作树目录与竞技场本地清单目录，避免工具元数据污染审阅 diff 或阻断交付。
fn exclude_pathspecs(card_file: &str) -> Vec<String> {
    let mut excludes = vec![
        ":(exclude).worktrees".to_string(),
        ":(exclude).phi/arenas".to_string(),
    ];
    if let Some(board) = board_dir(card_file) {
        excludes.push(format!(":(exclude){board}"));
    }
    excludes
}

/// 卡片目录本身（R-RV）。Backlog.md 的布局是 `<看板>/tasks/<卡片>.md`，
/// 所以看板目录是 `tasks/` 上面那一层，而不是路径的第一段。
///
/// 只看第一段会把「看板嵌在别处」的情况放大：看板在 `docs/board` 时，
/// 排除 `docs` 会连 worker 真正改过的文档一起藏起来，审阅面板里就「什么都没改」。
fn board_dir(card_file: &str) -> Option<&str> {
    let trimmed = card_file.trim().trim_end_matches('/');
    if let Some((board, _)) = trimmed.rsplit_once("/tasks/") {
        return (!board.is_empty()).then_some(board);
    }
    // 不是标准布局：至少把卡片所在目录排掉，而不是它的第一段。
    match trimmed.rsplit_once('/') {
        Some((parent, _)) if !parent.is_empty() => Some(parent),
        Some(_) => None,
        None if !trimmed.is_empty() => Some(trimmed),
        None => None,
    }
}

fn numstat_args<'a>(base: &'a str, excludes: &'a [String]) -> Vec<&'a str> {
    let mut args = vec!["diff", "--numstat", "--no-color", base, "--"];
    args.push(".");
    args.extend(excludes.iter().map(String::as_str));
    args
}

fn parse_numstat(raw: &str) -> Vec<DiffFile> {
    raw.lines()
        .filter_map(|line| {
            let mut parts = line.split('\t');
            let added = parts.next()?;
            let deleted = parts.next()?;
            let path = parts.next()?.trim();
            if path.is_empty() {
                return None;
            }
            Some(DiffFile {
                path: path.to_string(),
                // 二进制文件显示 `-`：行数没有意义，记 0 而不是编一个数。
                added: added.parse().unwrap_or(0),
                deleted: deleted.parse().unwrap_or(0),
                untracked: false,
            })
        })
        .collect()
}

/// 还没 `git add` 的新文件。它们不在 `git diff` 里，但确实是这次运行的产出。
fn untracked_files(dir: &Path, excludes: &[String]) -> Vec<DiffFile> {
    let Ok(output) = git_paths(dir, &["status", "--porcelain", "--untracked-files=all"]) else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut files = Vec::new();
    for line in text.lines() {
        let Some(path) = line.strip_prefix("?? ") else {
            continue;
        };
        let path = path.trim().trim_matches('"');
        if path.ends_with('/') || excluded(path, excludes) {
            continue;
        }
        let added = count_untracked_lines(dir, path);
        files.push(DiffFile {
            path: path.to_string(),
            added,
            deleted: 0,
            untracked: true,
        });
    }
    files
}

fn count_untracked_lines(dir: &Path, rel_str: &str) -> i64 {
    let rel = Path::new(rel_str);
    if rel_str.is_empty()
        || rel.is_absolute()
        || rel.components().any(|c| {
            matches!(
                c,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return 0;
    }
    let joined = dir.join(rel);
    let Ok(meta) = std::fs::symlink_metadata(&joined) else {
        return 0;
    };
    if !meta.file_type().is_file() || meta.len() > MAX_FILE_VIEW_BYTES as u64 {
        return 0;
    }
    let (Ok(real_dir), Ok(real_path)) =
        (std::fs::canonicalize(dir), std::fs::canonicalize(&joined))
    else {
        return 0;
    };
    if !real_path.starts_with(&real_dir) {
        return 0;
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let Ok(file) = opts.open(&real_path) else {
        return 0;
    };
    let Ok(open_meta) = file.metadata() else {
        return 0;
    };
    if !open_meta.is_file() || open_meta.len() > MAX_FILE_VIEW_BYTES as u64 {
        return 0;
    }
    let mut raw = Vec::new();
    if file
        .take((MAX_FILE_VIEW_BYTES + 1) as u64)
        .read_to_end(&mut raw)
        .is_err()
        || raw.len() > MAX_FILE_VIEW_BYTES
    {
        return 0;
    }
    // 二进制 / 非 UTF-8：行数记 0，文件本身仍然列出来。
    std::str::from_utf8(&raw)
        .map(|content| content.lines().count() as i64)
        .unwrap_or(0)
}

fn excluded(path: &str, excludes: &[String]) -> bool {
    excludes.iter().any(|spec| {
        let prefix = spec.trim_start_matches(":(exclude)").trim_end_matches('/');
        !prefix.is_empty() && (path == prefix || path.starts_with(&format!("{prefix}/")))
    })
}

/// 补丁缓冲：超过上限就停下并记一笔，别让一次审阅生成一封几十兆的「信」。
struct Patch {
    text: String,
    truncated: bool,
}

impl Patch {
    fn push(&mut self, text: &str) -> bool {
        if self.text.chars().count() + text.chars().count() > PATCH_LIMIT {
            self.truncated = true;
            return false;
        }
        self.text.push_str(text);
        true
    }
}

/// 拼补丁：已跟踪的改动一次取全，未跟踪的新文件各自补一段。
fn build_patch(dir: &Path, base: &str, excludes: &[String], files: &[DiffFile]) -> (String, bool) {
    let mut patch = Patch {
        text: String::new(),
        truncated: false,
    };

    if validate_base_ref(base).is_err() {
        return (String::new(), false);
    }
    let mut args = vec!["diff", "--no-color", base, "--", "."];
    args.extend(excludes.iter().map(String::as_str));
    if let Ok(output) = git_paths(dir, &args) {
        if output.status.success() {
            patch.push(&String::from_utf8_lossy(&output.stdout));
        }
    }
    if patch.truncated {
        return (patch.text, true);
    }

    for file in files.iter().filter(|file| file.untracked) {
        // `--no-index` 对不存在的 /dev/null 比较，正是「整个文件都是新增」。
        let Ok(output) = git_paths(
            dir,
            &[
                "diff",
                "--no-color",
                "--no-index",
                "--",
                "/dev/null",
                &file.path,
            ],
        ) else {
            continue;
        };
        let body = String::from_utf8_lossy(&output.stdout);
        let header = format!("diff --git a/{0} b/{0}\nnew file mode 100644\n", file.path);
        if !patch.push(&header) || !patch.push(&body) {
            break;
        }
    }
    (patch.text, patch.truncated)
}

fn first_line(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes)
        .lines()
        .next()
        .unwrap_or_default()
        .trim()
        .to_string()
}

// ------------------------------------------------------- 验证记录（R-RV-2）

/// 卡片里「验证了什么」那一段的标题。中英文都认：worker 写哪一种都行。
const EVIDENCE_TITLES: &[&str] = &[
    "验证",
    "验证与自测",
    "验证记录",
    "测试",
    "verification",
    "tests",
    "test",
];

/// 从卡片正文里读出 worker 报告的验证命令与结果。
///
/// 只读不改：这是智能体自己写的账，phi 不能替它填一行「通过」。
/// 读不到就是 `reported = false`，界面据此写「未运行」——空白表格会让人以为
/// 「跑了但没结果」。
///
/// 认两种写法：
/// - `## 验证` 段下的列表行：`` - `cargo test` — 通过 ``；
/// - 任意位置的 ``` ```phi-verify ``` 块，每行 `命令 :: 状态 :: 说明`。
pub fn evidence_from_body(body: &str) -> crate::super_agent::model::RunEvidence {
    let mut commands = parse_verify_block(body);
    if commands.is_empty() {
        commands = parse_evidence_section(body);
    }
    crate::super_agent::model::RunEvidence {
        reported: !commands.is_empty(),
        commands,
    }
}

fn parse_verify_block(body: &str) -> Vec<crate::super_agent::model::VerifyCommand> {
    let mut out = Vec::new();
    let mut outer_fence: Option<(char, usize)> = None;
    let mut verify_open_len: Option<usize> = None;
    for line in body.lines() {
        let trimmed = line.trim();
        if let Some(open_len) = verify_open_len {
            let run = trimmed.chars().take_while(|&c| c == '`').count();
            if run >= open_len && trimmed[run..].trim().is_empty() {
                verify_open_len = None;
                continue;
            }
            if trimmed.is_empty() {
                continue;
            }
            let mut parts = trimmed.split("::").map(str::trim);
            let command = parts.next().unwrap_or_default();
            if command.is_empty() {
                continue;
            }
            out.push(crate::super_agent::model::VerifyCommand {
                command: clean_command(command),
                status: normalize_status(parts.next().unwrap_or_default()),
                note: parts.next().unwrap_or_default().to_string(),
            });
            continue;
        }
        if outer_fence.is_none() && trimmed.to_ascii_lowercase().ends_with("```phi-verify") {
            let run = trimmed.chars().take_while(|&c| c == '`').count();
            if run >= 3 && trimmed[run..].trim().eq_ignore_ascii_case("phi-verify") {
                verify_open_len = Some(run);
                continue;
            }
        }
        let _ = crate::super_agent::model::fence_step(line, &mut outer_fence);
    }
    out
}

fn parse_evidence_section(body: &str) -> Vec<crate::super_agent::model::VerifyCommand> {
    let mut out = Vec::new();
    let mut inside = false;
    let mut fence = None;
    for line in body.lines() {
        if crate::super_agent::model::fence_step(line, &mut fence) {
            continue;
        }
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("##") {
            let title = rest.trim().trim_end_matches('#').trim().to_lowercase();
            inside = EVIDENCE_TITLES.iter().any(|known| *known == title);
            continue;
        }
        if !inside || trimmed.is_empty() {
            continue;
        }
        // 列表项才当一条记录：段落里的叙述句不该被硬拆成「命令」。
        let item = trimmed
            .trim_start_matches(['-', '*', '+'])
            .trim_start_matches(|ch: char| ch.is_ascii_digit())
            .trim_start_matches('.')
            .trim();
        if item.is_empty() || item == trimmed {
            continue;
        }
        let (command, result) = split_evidence_item(item);
        let command = clean_command(&command);
        if command.is_empty() {
            continue;
        }
        out.push(crate::super_agent::model::VerifyCommand {
            command: command.clone(),
            status: normalize_status(&result),
            note: result,
        });
    }
    out
}

/// 一条验证记录里「命令」与「结果」的分隔符。按长度从长到短试，避免先被
/// 短分隔符切开。
fn split_evidence_item(item: &str) -> (String, String) {
    for separator in [" — ", " -- ", " :: ", "——", "｜", " | ", "\t", "：", ": "] {
        if let Some((left, right)) = item.split_once(separator) {
            return (left.trim().into(), right.trim().into());
        }
    }
    (item.trim().into(), String::new())
}

/// 去掉命令两侧的反引号与多余的 `$ `，保留命令本体。
fn clean_command(command: &str) -> String {
    command
        .trim()
        .trim_matches('`')
        .trim_start_matches('$')
        .trim()
        .to_string()
}

/// 把各种写法归一到 `pass` / `fail` / `unknown`。
///
/// 默认是 `unknown` 而不是 `pass`：认不出来时给人看的是「不确定」，
/// 把它当成通过就等于替 worker 签了字。
///
/// 所以两种写法都不能用子串了事：
/// - 中文里「不通过」「没通过」都含「通过」，先看失败一侧才不会反着读；
/// - 英文里 `broken`、`token` 都含 `ok`，按词比才不会把坏消息读成绿勾。
fn normalize_status(result: &str) -> String {
    let text = result.to_lowercase();
    let words: Vec<&str> = text
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect();
    // 词序会把结论读反：`not passed` 里有 `passed`，`0 failed` 里有 `failed`。
    // 先把这几类折成标志位并从词表里拿掉，再交给逐词判定。
    let mut negated_pass = false;
    let mut zero_failure = false;
    let mut kept: Vec<&str> = Vec::with_capacity(words.len());
    let mut cursor = 0;
    while cursor < words.len() {
        let word = words[cursor];
        let next = words.get(cursor + 1).copied();
        let negated = matches!(word, "not" | "no" | "never" | "none" | "without");
        if negated {
            if let Some(next) = next {
                if is_pass_word(next) {
                    negated_pass = true;
                    cursor += 2;
                    continue;
                }
                if is_fail_word(next) {
                    zero_failure = true;
                    cursor += 2;
                    continue;
                }
            }
        }
        if matches!(word, "0" | "zero") {
            if let Some(next) = next {
                if is_fail_word(next) {
                    zero_failure = true;
                    cursor += 2;
                    continue;
                }
            }
        }
        kept.push(word);
        cursor += 1;
    }
    let failed = [
        "失败",
        "不通过",
        "没通过",
        "未通过",
        "未成功",
        "报错",
        "✗",
        "❌",
        "✘",
    ];
    if failed.iter().any(|mark| text.contains(mark))
        || kept.iter().any(|word| is_fail_word(word))
        || negated_pass
    {
        return "fail".into();
    }
    let passed = ["通过", "成功", "全部绿", "✓", "✅"];
    if passed.iter().any(|mark| text.contains(mark))
        || kept.iter().any(|word| is_pass_word(word))
        || zero_failure
    {
        return "pass".into();
    }
    "unknown".into()
}

/// 英文里表示通过的词。`passed` / `passing` / `pass` 都算，后缀不同。
fn is_pass_word(word: &str) -> bool {
    word == "ok"
        || word.starts_with("pass")
        || word.starts_with("success")
        || word.starts_with("green")
}

/// 英文里表示失败的词。`broken` 是为了兼容人写习惯，`error` 含 `errors`。
fn is_fail_word(word: &str) -> bool {
    word.starts_with("fail") || word.starts_with("error") || word.starts_with("broken")
}

// ------------------------------------------------------- 批注回写（R-RV-4）

/// 一批批注变成给智能体看的几行。
///
/// 位置必须写清楚（文件 + 行号）：只写「第 3 条意见」的反馈，worker 得自己猜
/// 指的是哪一处，猜错一次就白跑一轮。
pub fn feedback_lines(notes: &[crate::super_agent::model::ReviewNote]) -> Vec<String> {
    feedback_lines_with_context(None, notes, 0)
}

/// 批注发回时的反馈行，可带上「该行附近几行」。
///
/// 只写文件和行号，智能体还得自己去数第 12 行在哪、改的时候很容易改错位置；
/// 把附近几行贴出来，它看见的是自己刚才写的那段代码（R-RV-4 的验收要求）。
pub fn feedback_lines_with_context(
    tree: Option<&Path>,
    notes: &[crate::super_agent::model::ReviewNote],
    around: usize,
) -> Vec<String> {
    notes
        .iter()
        .map(|note| {
            let location = if note.line > 0 {
                format!(
                    "`{}` 第 {} 行{}",
                    note.file,
                    note.line,
                    if note.side == "old" {
                        "（被删掉的那一行）"
                    } else {
                        ""
                    }
                )
            } else {
                format!("`{}`（整文件）", note.file)
            };
            let mut text = format!("{location}：{}", note.text.trim());
            if let Some(snippet) = context_snippet(tree, note, around) {
                text.push('\n');
                text.push_str(&snippet);
            }
            text
        })
        .collect()
}

/// 取 `note.file` 第 `note.line` 前后 `around` 行，带行号；目标行前面加 `>`。
///
/// 树里的文件可能早就被下一次运行改过、也可能整个被删掉：读不到就返回 `None`，
/// 反馈里只剩文件与行号，绝不让一次发回因为「读不到文件」而失败。
fn context_snippet(
    tree: Option<&Path>,
    note: &crate::super_agent::model::ReviewNote,
    around: usize,
) -> Option<String> {
    let tree = tree?;
    if around == 0 || note.line <= 0 {
        return None;
    }
    let rel_str = note.file.trim().replace('\\', "/");
    if rel_str.is_empty() {
        return None;
    }
    let rel = Path::new(&rel_str);
    if rel.is_absolute()
        || rel.components().any(|c| match c {
            Component::Normal(part) => part.to_string_lossy().eq_ignore_ascii_case(".git"),
            Component::CurDir => false,
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => true,
        })
    {
        return None;
    }
    let joined = tree.join(rel);
    if !std::fs::symlink_metadata(&joined)
        .ok()?
        .file_type()
        .is_file()
    {
        return None;
    }
    let real_tree = std::fs::canonicalize(tree).ok()?;
    let real_path = std::fs::canonicalize(&joined).ok()?;
    if !real_path.starts_with(&real_tree) {
        return None;
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let file = opts.open(&real_path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_FILE_VIEW_BYTES as u64 {
        return None;
    }
    let mut raw = Vec::new();
    file.take((MAX_FILE_VIEW_BYTES + 1) as u64)
        .read_to_end(&mut raw)
        .ok()?;
    if raw.len() > MAX_FILE_VIEW_BYTES {
        return None;
    }
    let content = String::from_utf8(raw).ok()?;
    let lines: Vec<&str> = content.lines().collect();
    let target = usize::try_from(note.line).ok()?;
    if target == 0 || target > lines.len() {
        return None;
    }
    let start = target.saturating_sub(around).max(1);
    let end = (target + around).min(lines.len());
    let mut out = String::new();
    for number in start..=end {
        let marker = if number == target { ">" } else { " " };
        out.push_str(&format!(
            "    {marker} {number:>4} | {}\n",
            lines[number - 1]
        ));
    }
    Some(out.trim_end().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn git_ok(dir: &Path, args: &[&str]) {
        let output = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .expect("git");
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn repo() -> tempfile::TempDir {
        let temp = tempfile::tempdir().expect("tempdir");
        git_ok(temp.path(), &["init", "-q"]);
        git_ok(temp.path(), &["config", "user.email", "phi@example.com"]);
        git_ok(temp.path(), &["config", "user.name", "phi"]);
        std::fs::write(temp.path().join("main.rs"), "fn main() {}\n").expect("write");
        std::fs::write(temp.path().join("backlog-tasks-placeholder.md"), "card\n").expect("write");
        git_ok(temp.path(), &["add", "."]);
        git_ok(temp.path(), &["commit", "-q", "-m", "init"]);
        temp
    }

    fn head(dir: &Path) -> String {
        let output = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["rev-parse", "HEAD"])
            .output()
            .expect("git");
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    /// 发回的反馈要带「该行附近几行」：只给行号，智能体还得自己数（R-RV-4）。
    #[test]
    fn feedback_lines_carry_the_lines_around_the_note() {
        let temp = tempfile::tempdir().expect("tempdir");
        std::fs::write(
            temp.path().join("lib.rs"),
            "fn a() {}\nfn b() {}\nfn broken() { todo!() }\nfn d() {}\n",
        )
        .expect("write");
        let note = crate::super_agent::model::ReviewNote {
            id: "n1".into(),
            root: "/repo".into(),
            task_id: "TASK-1".into(),
            file: "lib.rs".into(),
            line: 3,
            side: "new".into(),
            text: "这里别 panic".into(),
            created_at: 1,
            updated_at: 1,
            sent: false,
        };

        let lines = feedback_lines_with_context(Some(temp.path()), std::slice::from_ref(&note), 1);
        let text = lines.join("\n");
        assert!(text.contains("`lib.rs` 第 3 行"), "{text}");
        assert!(text.contains(">    3 | fn broken() { todo!() }"), "{text}");
        assert!(text.contains("     2 | fn b() {}"), "上文要带出来：{text}");
        assert!(text.contains("     4 | fn d() {}"), "下文要带出来：{text}");
        assert!(!text.contains("     1 |"), "只要相邻一行：{text}");

        // 树里读不到这个文件（树被清掉、文件被改名）时退化成只有位置，不报错。
        let missing = feedback_lines_with_context(
            Some(temp.path()),
            &[crate::super_agent::model::ReviewNote {
                file: "gone.rs".into(),
                ..note.clone()
            }],
            1,
        );
        assert_eq!(missing, vec!["`gone.rs` 第 3 行：这里别 panic".to_string()]);
        // 没有工作树时不贴代码。
        assert_eq!(
            feedback_lines(&[note]),
            vec!["`lib.rs` 第 3 行：这里别 panic".to_string()]
        );
    }

    #[test]
    fn a_run_without_a_worktree_says_so() {
        let diff = run_diff(None, Some("abc1234"), "backlog/tasks/task-1.md");
        assert_eq!(diff.note.as_deref(), Some("no-worktree"));
        assert!(diff.files.is_empty());
        assert!(diff.base.is_none());
    }

    #[test]
    fn a_run_without_a_base_says_so() {
        let temp = repo();
        let diff = run_diff(
            Some(&temp.path().to_string_lossy()),
            None,
            "backlog/tasks/task-1.md",
        );
        assert_eq!(diff.note.as_deref(), Some("no-base"));
    }

    #[test]
    fn modified_and_new_files_both_show_up() {
        let temp = repo();
        let root = temp.path();
        let base = head(root);
        std::fs::write(root.join("main.rs"), "fn main() {}\nfn added() {}\n").expect("write");
        std::fs::write(root.join("new.rs"), "one\ntwo\n").expect("write");
        // 卡片目录里的改动是机器写的，不该混进产出。
        std::fs::create_dir_all(root.join("backlog/tasks")).expect("mkdir");
        std::fs::write(root.join("backlog/tasks/task-1.md"), "---\nid: X\n---\n").expect("write");

        let diff = run_diff(
            Some(&root.to_string_lossy()),
            Some(&base),
            "backlog/tasks/task-1.md",
        );
        assert_eq!(diff.note, None);
        let paths: Vec<&str> = diff.files.iter().map(|file| file.path.as_str()).collect();
        assert_eq!(paths, vec!["main.rs", "new.rs"]);
        assert_eq!(diff.files[0].added, 1);
        assert_eq!(diff.files[0].deleted, 0);
        assert!(diff.files[1].untracked);
        assert_eq!(diff.files[1].added, 2);
        assert_eq!(diff.added, 3);
        assert!(diff.patch.contains("+fn added() {}"));
        assert!(
            !diff.patch.contains("backlog/"),
            "卡片目录的改动不该进 diff：\n{}",
            diff.patch
        );
    }

    /// 文件名里有中文时，列出来的必须是磁盘上那个名字。
    ///
    /// git 默认会把非 ASCII 路径转成 `"\344\270\255.md"`：拿这串去读文件是读不到的，
    /// 结果是「新增的中文文件显示 0 行、补丁里没有内容」，列表里也只是一串码点。
    #[test]
    fn cjk_paths_are_listed_as_they_are_on_disk() {
        let temp = repo();
        let root = temp.path();
        std::fs::write(root.join("中文.md"), "第一行\n").expect("write");
        git_ok(root, &["add", "中文.md"]);
        git_ok(root, &["commit", "-q", "-m", "cjk"]);
        let base = head(root);

        std::fs::write(root.join("中文.md"), "第一行\n第二行\n").expect("write");
        std::fs::write(root.join("新增文件.md"), "甲\n乙\n丙\n").expect("write");

        let diff = run_diff(
            Some(&root.to_string_lossy()),
            Some(&base),
            "backlog/tasks/task-1.md",
        );
        assert_eq!(diff.note, None);
        let paths: Vec<&str> = diff.files.iter().map(|file| file.path.as_str()).collect();
        assert_eq!(paths, vec!["中文.md", "新增文件.md"]);
        let fresh = diff
            .files
            .iter()
            .find(|file| file.path == "新增文件.md")
            .expect("untracked cjk file");
        assert!(fresh.untracked);
        assert_eq!(fresh.added, 3, "读得到文件才数得出行数");
        assert!(
            diff.patch.contains("+丙"),
            "新增的中文文件要进补丁：\n{}",
            diff.patch
        );
        assert!(diff.patch.contains("中文.md"), "{} ", diff.patch);
    }

    #[test]
    fn the_board_directory_is_the_one_above_tasks() {
        // 默认布局：看板就是仓库根下的 backlog。
        assert_eq!(board_dir("backlog/tasks/task-1.md"), Some("backlog"));
        // 看板嵌在别处：只能排 docs/board，不能把整个 docs 都排掉。
        assert_eq!(board_dir("docs/board/tasks/task-1.md"), Some("docs/board"));
        // 不是标准布局：至少排掉卡片所在目录。
        assert_eq!(board_dir("notes/task-1.md"), Some("notes"));
        assert_eq!(board_dir("task-1.md"), Some("task-1.md"));
        assert_eq!(board_dir(""), None);
    }

    /// 看板嵌在 `docs/board` 时，worker 改的 `docs/` 下其余文件不能被一起藏起来。
    ///
    /// 排卡片目录排过头，审阅面板会「什么都没改」——这比多出几条噪音更坏。
    #[test]
    fn a_nested_board_does_not_hide_the_rest_of_that_tree() {
        let temp = repo();
        let root = temp.path();
        std::fs::create_dir_all(root.join("docs/board/tasks")).expect("mkdir");
        std::fs::write(root.join("docs/board/config.yml"), "project_name: demo\n").expect("write");
        std::fs::write(
            root.join("docs/board/tasks/task-1.md"),
            "---\nid: TASK-1\n---\n\n旧的\n",
        )
        .expect("write");
        std::fs::write(root.join("docs/guide.md"), "旧的说明\n").expect("write");
        git_ok(root, &["add", "."]);
        git_ok(root, &["commit", "-q", "-m", "board"]);
        let base = head(root);

        // 机器写的：卡片被改了。
        std::fs::write(
            root.join("docs/board/tasks/task-1.md"),
            "---\nid: TASK-1\n---\n\n新的\n",
        )
        .expect("write");
        // 人要看的：worker 顺手改了文档，还新增了一篇。
        std::fs::write(root.join("docs/guide.md"), "旧的说明\n新增一行\n").expect("write");
        std::fs::write(root.join("docs/新增说明.md"), "甲\n").expect("write");

        let diff = run_diff(
            Some(&root.to_string_lossy()),
            Some(&base),
            "docs/board/tasks/task-1.md",
        );
        let paths: Vec<&str> = diff.files.iter().map(|file| file.path.as_str()).collect();
        assert_eq!(paths, vec!["docs/guide.md", "docs/新增说明.md"]);
        assert!(
            !diff.patch.contains("docs/board/"),
            "看板自身不该进 diff：\n{}",
            diff.patch
        );
    }

    #[test]
    fn an_untouched_tree_is_an_honest_empty() {
        let temp = repo();
        let base = head(temp.path());
        let diff = run_diff(
            Some(&temp.path().to_string_lossy()),
            Some(&base),
            "backlog/tasks/task-1.md",
        );
        assert_eq!(diff.note.as_deref(), Some("empty"));
        assert_eq!(diff.base.as_deref(), Some(base.as_str()));
        assert!(diff.patch.is_empty());
    }

    #[test]
    fn a_deleted_worktree_is_reported_not_invented() {
        let temp = repo();
        let missing = temp.path().join(".worktrees/task-1");
        let diff = run_diff(
            Some(&missing.to_string_lossy()),
            Some("abc1234"),
            "backlog/tasks/task-1.md",
        );
        assert_eq!(diff.note.as_deref(), Some("no-worktree"));
    }

    /// 验证结果的归一是给人看的绿勾/红叉，读反了就等于替 worker 签了字（R-RV-2）。
    #[test]
    fn a_negated_passing_word_is_not_a_pass() {
        assert_eq!(normalize_status("不通过"), "fail");
        assert_eq!(normalize_status("没通过"), "fail");
        assert_eq!(normalize_status("未成功"), "fail");
        assert_eq!(normalize_status("全部通过"), "pass");
        assert_eq!(normalize_status("通过"), "pass");
    }

    /// `broken` / `token` 里都有 `ok`：英文标记按词比才不会把坏消息读成绿勾。
    #[test]
    fn an_english_word_that_merely_contains_ok_is_not_a_pass() {
        assert_eq!(normalize_status("token refreshed"), "unknown");
        assert_eq!(normalize_status("broken pipe"), "fail");
        assert_eq!(normalize_status("all passed"), "pass");
        assert_eq!(normalize_status("ok"), "pass");
        assert_eq!(normalize_status("5 errors"), "fail");
    }

    /// 英文否定与「零个失败」也是结论，不能被子串读反。
    #[test]
    fn english_negation_and_zero_counts_are_read_as_written() {
        assert_eq!(normalize_status("not passed"), "fail");
        assert_eq!(normalize_status("tests not ok"), "fail");
        assert_eq!(normalize_status("no passing tests"), "fail");
        assert_eq!(normalize_status("0 failed"), "pass");
        assert_eq!(normalize_status("zero errors"), "pass");
        assert_eq!(normalize_status("no errors"), "pass");
        // 两类词同时出现时，失败一侧优先
        assert_eq!(normalize_status("no errors, but 2 failed"), "fail");
        assert_eq!(normalize_status("not passed, 0 errors"), "fail");
        // 「还没跑」不是结论
        assert_eq!(normalize_status("not yet run"), "unknown");
    }

    /// `## 验证` 段里的列表项能读出命令与结果，段落叙述句不当命令。
    #[test]
    fn the_verify_section_turns_into_commands_and_results() {
        let body = "## 结果\n改完了。\n\n## 验证\n都跑了一遍，下面是对应结果：\n- `cargo test` — 不通过\n- `pnpm typecheck` — 通过\n";
        let evidence = evidence_from_body(body);
        assert!(evidence.reported);
        assert_eq!(evidence.commands.len(), 2, "段落叙述句不该被当成命令");
        assert_eq!(evidence.commands[0].command, "cargo test");
        assert_eq!(evidence.commands[0].status, "fail");
        assert_eq!(evidence.commands[1].status, "pass");
    }

    /// 正文里没有验证段就是「未运行」，不能凭空穿一件绿衣服（R-RV-2）。
    #[test]
    fn a_body_without_verification_reports_nothing() {
        let evidence = evidence_from_body("## 结果\n只改了文案。\n");
        assert!(!evidence.reported);
        assert!(evidence.commands.is_empty());
    }

    #[test]
    fn read_worktree_file_supports_pagination_and_blocks_escapes_and_binary() {
        let temp = repo();
        let root = temp.path();
        std::fs::write(root.join("src.rs"), "line1\nline2\nline3\nline4\n").expect("write");
        std::fs::write(root.join("bin.dat"), b"abc\0def").expect("bin");
        std::fs::create_dir_all(root.join("backlog/tasks")).expect("backlog");
        std::fs::write(root.join("backlog/tasks/task-1.md"), "card").expect("card");

        let outside = tempfile::tempdir().expect("outside");
        let secret = outside.path().join("secret.txt");
        std::fs::write(&secret, "nope").expect("secret");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&secret, root.join("link.txt")).expect("symlink");

        let tree = root.to_string_lossy().into_owned();
        let view = read_worktree_file(
            Some(&tree),
            "backlog/tasks/task-1.md",
            "src.rs",
            Some(2),
            Some(2),
        )
        .expect("read");
        assert_eq!(view.start_line, 2);
        assert_eq!(view.total_lines, 4);
        assert_eq!(view.lines, vec!["line2", "line3"]);
        assert!(view.truncated);
        assert!(!view.binary);

        let bin = read_worktree_file(
            Some(&tree),
            "backlog/tasks/task-1.md",
            "bin.dat",
            None,
            None,
        )
        .expect("binary");
        assert!(bin.binary);
        assert!(bin.lines.is_empty());

        // 路径穿越、看板目录、.git、仓外软链都必须被拒。
        assert_eq!(
            read_worktree_file(
                Some(&tree),
                "backlog/tasks/task-1.md",
                "../secret.txt",
                None,
                None
            )
            .unwrap_err(),
            "path-outside-worktree"
        );
        assert_eq!(
            read_worktree_file(
                Some(&tree),
                "backlog/tasks/task-1.md",
                "backlog/tasks/task-1.md",
                None,
                None
            )
            .unwrap_err(),
            "path-forbidden"
        );
        assert_eq!(
            read_worktree_file(
                Some(&tree),
                "backlog/tasks/task-1.md",
                ".git/HEAD",
                None,
                None
            )
            .unwrap_err(),
            "path-forbidden"
        );
        #[cfg(unix)]
        assert_eq!(
            read_worktree_file(
                Some(&tree),
                "backlog/tasks/task-1.md",
                "link.txt",
                None,
                None
            )
            .unwrap_err(),
            "path-outside-worktree"
        );
    }

    #[test]
    fn delivery_merges_only_the_captured_commit_after_branch_advances() {
        let temp = repo();
        let root = temp.path().to_string_lossy().into_owned();
        let tree = crate::super_agent::worktree::ensure(&root, "TASK-pin")
            .unwrap()
            .unwrap();
        let path = Path::new(&tree.path);
        std::fs::write(path.join("first.txt"), "accepted").unwrap();
        let pinned =
            commit_worktree_changes(path, Some(&tree.base), "backlog/tasks/task.md", "first")
                .unwrap();
        assert_eq!(pinned, head(path));
        assert!(source_unchanged(path, &tree.branch, &pinned));
        std::fs::write(path.join("later.txt"), "pending").unwrap();
        git_ok(path, &["add", "later.txt"]);
        git_ok(path, &["commit", "-qm", "later"]);
        assert!(!source_unchanged(path, &tree.branch, &pinned));
        merge_into_main(temp.path(), &pinned, "deliver").unwrap();
        assert!(temp.path().join("first.txt").is_file());
        assert!(!temp.path().join("later.txt").exists());
    }

    #[test]
    fn delivery_strict_policy_leaves_unreviewed_work_unstaged() {
        let temp = repo();
        let root = temp.path().to_str().unwrap();
        let tree = crate::super_agent::worktree::ensure(root, "TASK-gate")
            .unwrap()
            .unwrap();
        let path = Path::new(&tree.path);
        git_ok(temp.path(), &["config", "phi.requireReviewedPr", "true"]);
        std::fs::write(path.join("new.txt"), "unreviewed").unwrap();
        let error = deliver_worktree(&DeliverInput {
            repo_root: root,
            worktree: &tree.path,
            branch: &tree.branch,
            base: Some(&tree.base),
            card_file: "backlog/tasks/gate.md",
            task_id: "TASK-gate",
            title: "gate",
            pr_body: "",
            mode: DeliverMode::Merge,
            commit_message: None,
        })
        .unwrap_err();
        assert_eq!(error, "review-source-dirty");
        assert_eq!(head(path), tree.base);
        assert!(git(path, &["diff", "--cached", "--quiet"])
            .unwrap()
            .status
            .success());
    }

    #[test]
    fn delivery_concurrent_replays_merge_once() {
        use crate::super_agent::delivery_gate::DeliveryGuard;
        let temp = repo();
        let root = temp.path().to_str().unwrap();
        let tree = crate::super_agent::worktree::ensure(root, "TASK-once")
            .unwrap()
            .unwrap();
        std::fs::write(Path::new(&tree.path).join("feature.txt"), "delivered").unwrap();
        let start = std::sync::Barrier::new(100);
        let acquired = std::sync::Barrier::new(100);
        let successes = std::thread::scope(|scope| {
            let threads: Vec<_> = (0..100)
                .map(|_| {
                    scope.spawn(|| {
                        start.wait();
                        let guard = DeliveryGuard::acquire(Path::new(root));
                        acquired.wait();
                        let Ok(_guard) = guard else { return false };
                        deliver_worktree(&DeliverInput {
                            repo_root: root,
                            worktree: &tree.path,
                            branch: &tree.branch,
                            base: Some(&tree.base),
                            card_file: "backlog/tasks/once.md",
                            task_id: "TASK-once",
                            title: "deliver once",
                            pr_body: "",
                            mode: DeliverMode::Merge,
                            commit_message: None,
                        })
                        .unwrap();
                        true
                    })
                })
                .collect();
            threads
                .into_iter()
                .map(|t| t.join().unwrap())
                .filter(|v| *v)
                .count()
        });
        assert_eq!(successes, 1);
        assert_eq!(
            git(temp.path(), &["rev-list", "--count", "--merges", "HEAD"])
                .unwrap()
                .stdout
                .trim_ascii(),
            b"1"
        );
        assert!(DeliveryGuard::acquire(temp.path()).is_ok());
    }

    #[test]
    fn delivery_rejects_a_mismatched_branch_before_staging() {
        let temp = repo();
        let root = temp.path().to_string_lossy().into_owned();
        let tree = crate::super_agent::worktree::ensure(&root, "TASK-branch")
            .unwrap()
            .unwrap();
        let path = Path::new(&tree.path);
        let before = head_sha(path).unwrap();
        std::fs::write(path.join("new.txt"), "pending").unwrap();
        let error = deliver_worktree(&DeliverInput {
            repo_root: &root,
            worktree: &tree.path,
            branch: "wrong-branch",
            base: Some(&tree.base),
            card_file: "backlog/tasks/branch.md",
            task_id: "TASK-branch",
            title: "branch test",
            pr_body: "",
            mode: DeliverMode::Merge,
            commit_message: None,
        })
        .unwrap_err();
        assert_eq!(error, "worktree-branch-changed");
        assert_eq!(head_sha(path).unwrap(), before);
        assert!(git(path, &["diff", "--cached", "--quiet"])
            .unwrap()
            .status
            .success());
    }

    #[test]
    fn deliver_worktree_merges_and_squashes_while_excluding_backlog() {
        let temp = repo();
        let root = temp.path().to_string_lossy().into_owned();
        let tree = crate::super_agent::worktree::ensure(&root, "TASK-30")
            .expect("ensure")
            .expect("tree");
        let tree_path = Path::new(&tree.path);
        std::fs::write(tree_path.join("feature.txt"), "hello feature\n").expect("write");
        // 模拟机器拷入的 backlog 文件：绝对不该进入业务提交。
        std::fs::create_dir_all(tree_path.join("backlog/tasks")).expect("backlog");
        std::fs::write(tree_path.join("backlog/tasks/task-30.md"), "machine copy").expect("card");

        let result = deliver_worktree(&DeliverInput {
            repo_root: &root,
            worktree: &tree.path,
            branch: &tree.branch,
            base: Some(&tree.base),
            card_file: "backlog/tasks/task-30.md",
            task_id: "TASK-30",
            title: "新增特性",
            pr_body: "",
            mode: DeliverMode::Squash,
            commit_message: Some("feat(TASK-30): squash deliver"),
        })
        .expect("deliver squash");
        assert_eq!(result.mode, "squash");
        assert!(result.commit.is_some());
        assert_eq!(
            std::fs::read_to_string(temp.path().join("feature.txt")).expect("merged"),
            "hello feature\n"
        );
        assert!(
            !temp.path().join("backlog/tasks/task-30.md").exists(),
            "backlog 机器副本绝不能混入主仓库合入提交"
        );

        // Merge 模式再跑一轮：验证 `--no-ff` 与主仓干净校验。
        let tree2 = crate::super_agent::worktree::ensure(&root, "TASK-31")
            .expect("ensure2")
            .expect("tree2");
        std::fs::write(Path::new(&tree2.path).join("second.txt"), "two\n").expect("write2");
        // 主仓库有未提交业务改动时必须拒绝合入。
        std::fs::write(temp.path().join("a.txt"), "dirty local edit\n").expect("dirty");
        let dirty_err = deliver_worktree(&DeliverInput {
            repo_root: &root,
            worktree: &tree2.path,
            branch: &tree2.branch,
            base: Some(&tree2.base),
            card_file: "backlog/tasks/task-31.md",
            task_id: "TASK-31",
            title: "第二项",
            pr_body: "",
            mode: DeliverMode::Merge,
            commit_message: None,
        })
        .unwrap_err();
        assert_eq!(dirty_err, "main-worktree-dirty");

        // 清理主仓后正常 merge 成功。
        std::fs::remove_file(temp.path().join("a.txt")).expect("clean dirty file");
        let merged = deliver_worktree(&DeliverInput {
            repo_root: &root,
            worktree: &tree2.path,
            branch: &tree2.branch,
            base: Some(&tree2.base),
            card_file: "backlog/tasks/task-31.md",
            task_id: "TASK-31",
            title: "第二项",
            pr_body: "",
            mode: DeliverMode::Merge,
            commit_message: None,
        })
        .expect("merge ok");
        assert_eq!(merged.mode, "merge");
        assert_eq!(
            std::fs::read_to_string(temp.path().join("second.txt")).expect("second"),
            "two\n"
        );
    }

    #[test]
    fn deliver_worktree_aborts_cleanly_on_merge_conflict() {
        let temp = repo();
        let root = temp.path().to_string_lossy().into_owned();
        let tree = crate::super_agent::worktree::ensure(&root, "TASK-32")
            .expect("ensure")
            .expect("tree");

        // 两边同时改同一行制造冲突。
        std::fs::write(Path::new(&tree.path).join("a.txt"), "worker side\n").expect("worker");
        std::fs::write(temp.path().join("a.txt"), "main side\n").expect("main");
        git_ok(temp.path(), &["add", "a.txt"]);
        git_ok(temp.path(), &["commit", "-q", "-m", "main edit"]);

        let err = deliver_worktree(&DeliverInput {
            repo_root: &root,
            worktree: &tree.path,
            branch: &tree.branch,
            base: Some(&tree.base),
            card_file: "backlog/tasks/task-32.md",
            task_id: "TASK-32",
            title: "冲突任务",
            pr_body: "",
            mode: DeliverMode::Merge,
            commit_message: None,
        })
        .unwrap_err();
        assert!(err.starts_with("merge-conflict:"), "{err}");
        assert!(err.contains("a.txt"), "{err}");
        // 主仓库必须完整回滚，不能留在半合并脏态。
        assert_eq!(
            std::fs::read_to_string(temp.path().join("a.txt")).expect("reverted"),
            "main side\n"
        );
        let status = git(temp.path(), &["status", "--porcelain"]).expect("status");
        assert!(
            String::from_utf8_lossy(&status.stdout).trim().is_empty(),
            "冲突后主仓库不能残留脏状态"
        );
    }

    #[test]
    fn validate_safe_branch_name_blocks_refspec_and_git_specials() {
        assert!(validate_safe_branch_name("phi/task-6").is_ok());
        assert!(validate_safe_branch_name("feat/foo_bar-1").is_ok());
        for bad in [
            "",
            "   ",
            "+main",
            "-main",
            " main",
            "main ",
            "@",
            "/main",
            "a//b",
            "a/.hidden",
            "a.lock/b",
            "a..b",
            "a:b",
            "a@{0}",
            "a.lock",
            "a/",
            "a.",
            "a~1",
            "a^2",
            "a?b",
            "a*b",
            "a[0]",
            "a\\b",
            "a b",
            "a\nb",
        ] {
            assert!(
                validate_safe_branch_name(bad).is_err(),
                "expected branch name {bad:?} to be rejected"
            );
        }
    }

    #[test]
    fn context_snippet_blocks_git_symlink_and_oversized_file() {
        let temp = tempfile::tempdir().expect("tempdir");
        std::fs::create_dir_all(temp.path().join(".git")).expect("mkdir .git");
        std::fs::write(temp.path().join(".git/config"), "[core]\n\tbare = false\n")
            .expect("write .git/config");
        std::fs::write(
            temp.path().join("huge.rs"),
            "fn line() {}\n".repeat((MAX_FILE_VIEW_BYTES / 10) + 100),
        )
        .expect("write huge");

        let make_note = |file: &str| crate::super_agent::model::ReviewNote {
            id: "n1".into(),
            root: "/repo".into(),
            task_id: "TASK-1".into(),
            file: file.into(),
            line: 1,
            side: "new".into(),
            text: "check".into(),
            created_at: 1,
            updated_at: 1,
            sent: false,
        };

        assert_eq!(
            context_snippet(Some(temp.path()), &make_note(".git/config"), 1),
            None
        );
        assert_eq!(
            context_snippet(Some(temp.path()), &make_note(".GIT/config"), 1),
            None
        );
        assert_eq!(
            context_snippet(Some(temp.path()), &make_note("huge.rs"), 1),
            None
        );
        #[cfg(unix)]
        {
            std::fs::write(temp.path().join("real.rs"), "pub fn secret() {}\n").expect("real");
            std::os::unix::fs::symlink(temp.path().join("real.rs"), temp.path().join("link.rs"))
                .expect("symlink");
            assert_eq!(
                context_snippet(Some(temp.path()), &make_note("link.rs"), 1),
                None
            );
        }
    }

    #[test]
    fn untracked_files_skips_symlink_and_bounds_oversized_file() {
        let temp = repo();
        let huge_lines = (MAX_FILE_VIEW_BYTES / 10) + 100;
        std::fs::write(
            temp.path().join("huge.log"),
            "012345678\n".repeat(huge_lines),
        )
        .expect("write huge");
        let base = head(temp.path());
        #[cfg(unix)]
        {
            let target = tempfile::NamedTempFile::new().expect("target");
            std::fs::write(target.path(), "a\nb\nc\n").expect("write target");
            std::os::unix::fs::symlink(target.path(), temp.path().join("link.txt"))
                .expect("symlink");
            std::os::unix::fs::symlink("/dev/zero", temp.path().join("zero_link"))
                .expect("zero symlink");
            let diff = run_diff(
                Some(&temp.path().to_string_lossy()),
                Some(&base),
                "backlog/tasks/task-1.md",
            );
            let link_entry = diff
                .files
                .iter()
                .find(|f| f.path == "link.txt")
                .expect("symlink still listed");
            assert_eq!(link_entry.added, 0, "symlink must not be read");
            let zero_entry = diff
                .files
                .iter()
                .find(|f| f.path == "zero_link")
                .expect("zero symlink still listed");
            assert_eq!(zero_entry.added, 0, "device symlink must not be read");
            let huge_entry = diff
                .files
                .iter()
                .find(|f| f.path == "huge.log")
                .expect("huge file still listed");
            assert_eq!(huge_entry.added, 0, "oversized file must not be read");
            let _ = target;
        }
        #[cfg(not(unix))]
        {
            let diff = run_diff(
                Some(&temp.path().to_string_lossy()),
                Some(&base),
                "backlog/tasks/task-1.md",
            );
            let huge_entry = diff
                .files
                .iter()
                .find(|f| f.path == "huge.log")
                .expect("huge file still listed");
            assert_eq!(huge_entry.added, 0, "oversized file must not be read");
        }
    }
}
