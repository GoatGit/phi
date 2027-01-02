//! 每个运行一份 git 工作树（R-WT）。
//!
//! 这一层只做四件事：开树、把卡片带进去、把卡片带回来、按结果清掉。
//! 判断谁该跑、跑完算不算完成，都不在这里。
//!
//! 两条硬约定：
//!
//! 1. **树落在 `<仓库>/.worktrees/<任务 id>`，分支叫 `phi/<任务 id>`**。名字可预期，
//!    返工（R-WT-5）不需要人记路径，也不需要再存一份映射。`.worktrees/` 没被忽略时
//!    只往 `.git/info/exclude` 里补一行——不碰用户被跟踪的 `.gitignore`。
//! 2. **卡片只写主工作区**（R-WT-7）。树里那份卡片是派发时拷进去的快照，worker 在
//!    里面写结论；运行结束时由 phi 把正文与状态并回主工作区，frontmatter 的其它字段
//!    仍以主工作区为准。
//!
//! 不是 git 仓库的工作区没有工作树可言：`ensure` 返回 `None`，调用方按原地执行处理，
//! 并把这件事写进运行详情——既不假装隔离成功，也不把原来的用法挡死。

pub(crate) mod archive;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::tasks::document::Workspace;

/// 分支名前缀。清理时只删这个前缀的分支，别人的一律不碰。
const BRANCH_PREFIX: &str = "phi/";
/// 工作树目录，放在仓库内但被忽略，方便「在文件管理器中打开」。
const WORKTREES_DIR: &str = ".worktrees";
/// 项目级工作树环境配置文件路径（优先 `.yml`，次选 `.yaml`）。
const WORKTREE_CONFIG_CANDIDATES: &[&str] = &[".phi/worktree.yml", ".phi/worktree.yaml"];
/// 单条生命周期钩子的默认超时（秒）。
const DEFAULT_HOOK_TIMEOUT_SECONDS: u64 = 180;
/// 单条生命周期钩子的上限超时（秒）：防止配置误填无限卡死调度循环。
const MAX_HOOK_TIMEOUT_SECONDS: u64 = 900;
/// 钩子进程轮询间隔（毫秒）。
const HOOK_POLL_INTERVAL_MS: u64 = 25;
/// 钩子错误输出截断上限（字节）。
const HOOK_OUTPUT_LIMIT_BYTES: usize = 16 * 1024;

fn default_hook_timeout_seconds() -> u64 {
    DEFAULT_HOOK_TIMEOUT_SECONDS
}

/// 仓库级工作树环境配置（`.phi/worktree.yml`）。
///
/// 解决「新检出的工作树缺少 `.env`、共享缓存或未跑初始化脚本」导致的验证失败。
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct WorktreeConfig {
    /// 从主仓库复制到工作树的相对路径（文件或目录）。
    #[serde(alias = "copyFiles")]
    pub copy_files: Vec<String>,
    /// 从主仓库软链进工作树的相对目录路径。
    #[serde(alias = "symlinkDirs")]
    pub symlink_dirs: Vec<String>,
    /// 首次创建工作树后执行的初始化命令（返工复用树时不重复执行）。
    #[serde(alias = "afterCreate")]
    pub after_create: Vec<String>,
    /// 拆除工作树前执行的清理命令（失败仅记日志，不阻断拆树）。
    #[serde(alias = "beforeRemove")]
    pub before_remove: Vec<String>,
    /// 单条钩子命令超时时间（秒）。
    #[serde(default = "default_hook_timeout_seconds", alias = "hookTimeoutSeconds")]
    pub hook_timeout_seconds: u64,
}

/// 一棵已经就绪的工作树。
#[derive(Clone, Debug, PartialEq)]
pub struct Worktree {
    /// 绝对路径。
    pub path: String,
    pub branch: String,
    /// 开树那一刻仓库 HEAD。审阅 diff 以它为基线（R-RV-6）：
    /// 拿工作区当前状态当基线，人一边看一边就会被别的改动污染。
    pub base: String,
}

/// 竞技场候选标识最大长度。
const MAX_CANDIDATE_ID_LEN: usize = 40;
/// 外部基准分支引用名最大长度。
const MAX_BRANCH_REF_LEN: usize = 200;
/// Git remote 名称最大长度。
const MAX_REMOTE_NAME_LEN: usize = 64;
/// 非交互 `git fetch` 超时时间（秒），防止网络黑洞或 SSH 挂起阻塞全局 `TICK_LOCK`。
const GIT_FETCH_TIMEOUT_SECS: u64 = 20;

/// 严格校验 Git remote 名称（如 `origin` / `upstream`），拒绝选项注入与路径越界。
pub fn validate_remote_name(raw: &str) -> Result<String, String> {
    let clean = raw.trim();
    if clean.is_empty()
        || clean.len() > MAX_REMOTE_NAME_LEN
        || clean.starts_with('-')
        || clean.starts_with('.')
        || clean.ends_with('.')
        || clean.contains("..")
        || !clean
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
    {
        log::warn!(
            "rejected invalid git remote name (len={})",
            clean.chars().count()
        );
        return Err("invalid-remote-name".into());
    }
    Ok(clean.to_string())
}

/// 严格校验 Git 分支名引用（遵循 `git-check-ref-format` + YAML flow 安全子集），防止参数注入与路径逃逸。
pub fn validate_branch_ref(raw: &str) -> Result<String, String> {
    let clean = raw.trim();
    let bad_char = clean.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(
                c,
                '\\' | '~' | '^' | ':' | '?' | '*' | '[' | ']' | '{' | '}' | ',' | '"' | '\'' | '#'
            )
    });
    if clean.is_empty()
        || clean == "@"
        || clean.len() > MAX_BRANCH_REF_LEN
        || clean.starts_with('-')
        || clean.starts_with('+')
        || clean.starts_with('/')
        || clean.starts_with('.')
        || clean.ends_with('/')
        || clean.ends_with('.')
        || clean.ends_with(".lock")
        || clean.contains("..")
        || clean.contains("/.")
        || clean.contains(".lock/")
        || clean.contains("@{")
        || clean.contains("//")
        || bad_char
    {
        log::warn!(
            "rejected invalid git branch ref (len={})",
            clean.chars().count()
        );
        return Err("invalid-branch-name".into());
    }
    Ok(clean.to_string())
}

/// 从任务标签中提取可选的外部 Git 基准分支（`base-branch:<ref>`）、远端名（`base-remote:<name>`）与 PR 编号（`github:pr#<n>`）。
pub(crate) fn parse_task_git_origin(
    labels: &[String],
) -> (Option<String>, Option<String>, Option<u64>) {
    let mut base_branch = None;
    let mut base_remote = None;
    let mut pr_number = None;
    for raw in labels {
        let item = raw.trim();
        if base_branch.is_none() {
            if let Some(rest) = item.strip_prefix("base-branch:") {
                let b = rest.trim();
                if !b.is_empty() {
                    base_branch = Some(b.to_string());
                }
            }
        }
        if base_remote.is_none() {
            if let Some(rest) = item.strip_prefix("base-remote:") {
                let r = rest.trim();
                if !r.is_empty() {
                    base_remote = Some(r.to_string());
                }
            }
        }
        if pr_number.is_none() {
            if let Some(rest) = item.strip_prefix("github:pr#") {
                if let Ok(num) = rest.trim().parse::<u64>() {
                    if num > 0 {
                        pr_number = Some(num);
                    }
                }
            }
        }
    }
    (base_branch, base_remote, pr_number)
}

fn rev_parse_commit(repo: &Path, spec: &str) -> Option<String> {
    let target = format!("{spec}^{{commit}}");
    let out = git(repo, &["rev-parse", "--verify", "--quiet", &target]).ok()?;
    if !out.status.success() {
        return None;
    }
    let oid = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!oid.is_empty()).then_some(oid)
}

/// 带硬超时与全非交互环境变量（含 SSH BatchMode）的 `git fetch`，绝不挂死调度器锁。
fn git_fetch_non_interactive(repo: &Path, remote: &str, refspec: &str) -> bool {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(repo)
        .args(["fetch", "--quiet", "--no-tags", "--", remote, refspec])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("SSH_ASKPASS_REQUIRE", "never")
        .env(
            "GIT_SSH_COMMAND",
            "ssh -o BatchMode=yes -o ConnectTimeout=10",
        )
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let Ok(mut child) = cmd.spawn() else {
        return false;
    };
    let deadline = Instant::now() + Duration::from_secs(GIT_FETCH_TIMEOUT_SECS);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => {
                if Instant::now() >= deadline {
                    log::warn!(
                        "router worktree git fetch timed out after {GIT_FETCH_TIMEOUT_SECS}s remote={remote}"
                    );
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
                std::thread::sleep(Duration::from_millis(HOOK_POLL_INTERVAL_MS));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

fn candidate_remotes(repo: &Path, preferred: Option<&str>) -> Vec<String> {
    let mut list = Vec::new();
    if let Some(p) = preferred {
        list.push(p.to_string());
    }
    if !list.iter().any(|r| r == "origin") {
        list.push("origin".to_string());
    }
    if let Ok(out) = git(repo, &["remote"]) {
        if out.status.success() {
            for line in String::from_utf8_lossy(&out.stdout).lines() {
                if let Ok(clean) = validate_remote_name(line) {
                    if !list.contains(&clean) {
                        list.push(clean);
                    }
                }
            }
        }
    }
    list
}

fn resolve_source_commit(
    repo: &Path,
    source_branch: Option<&str>,
    source_remote: Option<&str>,
    pr_number: Option<u64>,
) -> Result<Option<String>, String> {
    let clean_branch = match source_branch.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(validate_branch_ref(raw)?),
        None => None,
    };
    let clean_remote = match source_remote.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(validate_remote_name(raw)?),
        None => None,
    };
    let clean_pr = pr_number.filter(|&n| n > 0);
    if clean_branch.is_none() && clean_pr.is_none() {
        return Ok(None);
    }

    let remotes = candidate_remotes(repo, clean_remote.as_deref());

    if let Some(pr_num) = clean_pr {
        let pull_ref = format!("refs/pull/{pr_num}/head");
        for remote in &remotes {
            if git_fetch_non_interactive(repo, remote, &pull_ref) {
                if let Some(oid) = rev_parse_commit(repo, "FETCH_HEAD") {
                    return Ok(Some(oid));
                }
            }
        }
    }

    if let Some(ref branch) = clean_branch {
        let head_ref = format!("refs/heads/{branch}");
        for remote in &remotes {
            if git_fetch_non_interactive(repo, remote, &head_ref) {
                if let Some(oid) = rev_parse_commit(repo, "FETCH_HEAD") {
                    return Ok(Some(oid));
                }
            }
            if let Some(oid) = rev_parse_commit(repo, &format!("refs/remotes/{remote}/{branch}")) {
                return Ok(Some(oid));
            }
        }
        if let Some(oid) = rev_parse_commit(repo, &format!("refs/heads/{branch}")) {
            return Ok(Some(oid));
        }
        log::warn!("router worktree source branch not found: {branch}");
        return Err(format!("pr-branch-not-found:{branch}"));
    }

    let pr_num = clean_pr.unwrap_or(0);
    log::warn!("router worktree PR head not found: pr#{pr_num}");
    Err(format!("pr-head-not-found:{pr_num}"))
}

/// 校验并归一化竞技场候选标识：仅允许 `[a-zA-Z0-9_-]`，杜绝路径穿越与非法分支名。
pub fn normalize_candidate_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_CANDIDATE_ID_LEN
        || !trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Err(format!("invalid-candidate-id:{raw}"));
    }
    Ok(trimmed.to_ascii_lowercase())
}

/// 任务 id → 目录名/分支后缀。只保留 `[a-z0-9]`，其余折成单个 `-`：
/// 任务 id 来自文件名，可能带空格与中文，直接当分支名会被 git 拒绝。
pub(crate) fn slug(task_id: &str) -> String {
    let mut out = String::new();
    for ch in task_id.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "task".to_string()
    } else {
        trimmed.to_string()
    }
}

pub(crate) fn branch_for(task_id: &str) -> String {
    format!("{BRANCH_PREFIX}{}", slug(task_id))
}

/// 仓库根（`git rev-parse --show-toplevel`）。
///
/// `Ok(None)` ＝ 这里根本不是 git 仓库；`Err` ＝ 连 git 都没法调用（没装）。
fn repository_root(root: &str) -> Result<Option<PathBuf>, String> {
    let dir = Path::new(root);
    if !dir.is_dir() {
        return Err("invalid-directory".into());
    }
    let output = git(dir, &["rev-parse", "--show-toplevel"])?;
    if !output.status.success() {
        return Ok(None);
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if text.is_empty() {
        return Ok(None);
    }
    Ok(Some(PathBuf::from(text)))
}

/// 仓库当前 HEAD 的提交号。取不到时返回空串：基线缺失不该让派发失败。
pub(super) fn head_commit(repo: &Path) -> String {
    let Ok(output) = git(repo, &["rev-parse", "HEAD"]) else {
        return String::new();
    };
    if !output.status.success() {
        return String::new();
    }
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

pub(crate) fn git(dir: &Path, args: &[&str]) -> Result<std::process::Output, String> {
    // 无人值守：git 一旦弹认证提示就会卡住整轮派发；Windows 下抑制 console 闪烁（I-047）。
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    run_bounded(cmd, "git", 120)
}

pub(super) fn run_bounded(
    mut cmd: Command,
    name: &str,
    seconds: u64,
) -> Result<std::process::Output, String> {
    let mut child = cmd
        .spawn()
        .map_err(|error| format!("{name}-unavailable:{error}"))?;
    let out_pipe = child.stdout.take();
    let err_pipe = child.stderr.take();
    const MAX_OUTPUT_BYTES: u64 = 8 * 1024 * 1024;
    let out_t = std::thread::spawn(move || {
        let mut v = Vec::new();
        if let Some(p) = out_pipe {
            let _ =
                std::io::Read::read_to_end(&mut std::io::Read::take(p, MAX_OUTPUT_BYTES), &mut v);
        }
        v
    });
    let err_t = std::thread::spawn(move || {
        let mut v = Vec::new();
        if let Some(p) = err_pipe {
            let _ =
                std::io::Read::read_to_end(&mut std::io::Read::take(p, MAX_OUTPUT_BYTES), &mut v);
        }
        v
    });
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(seconds);
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{name}-wait:{error}"));
            }
            Ok(None) if std::time::Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{name}-timeout"));
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(25)),
        }
    };
    Ok(std::process::Output {
        status,
        stdout: out_t.join().unwrap_or_default(),
        stderr: err_t.join().unwrap_or_default(),
    })
}

fn stderr(output: &std::process::Output) -> String {
    let text = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if text.is_empty() {
        format!("exit-{}", output.status.code().unwrap_or(-1))
    } else {
        text
    }
}

/// 工作树目录是否已经被忽略。没有的话只往 `.git/info/exclude` 补一行：
/// 那是本地忽略，不会让用户仓库里多出一处被跟踪的改动。
fn ignore_worktrees_dir(repo: &Path) {
    let probe = format!("{WORKTREES_DIR}/.keep");
    if let Ok(output) = git(repo, &["check-ignore", "-q", &probe]) {
        if output.status.success() {
            return;
        }
    }
    let Ok(output) = git(repo, &["rev-parse", "--git-common-dir"]) else {
        return;
    };
    if !output.status.success() {
        return;
    }
    let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let common = if Path::new(&raw).is_absolute() {
        PathBuf::from(&raw)
    } else {
        repo.join(&raw)
    };
    let file = common.join("info").join("exclude");
    let line = format!("{WORKTREES_DIR}/");
    let current = std::fs::read_to_string(&file).unwrap_or_default();
    if current.lines().any(|item| item.trim() == line) {
        return;
    }
    let mut next = current;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    next.push_str(&line);
    next.push('\n');
    if let Some(parent) = file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Err(error) = std::fs::write(&file, next) {
        log::warn!("router worktree exclude write failed: {error}");
    }
}

/// 这个目录是不是已经挂成一棵工作树。
fn registered(repo: &Path, dir: &Path) -> bool {
    let Ok(output) = git(repo, &["worktree", "list", "--porcelain"]) else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    text.lines()
        .filter_map(|line| line.strip_prefix("worktree "))
        .any(|line| Path::new(line.trim()) == dir)
}

/// 为这次运行准备一棵工作树。已经有一棵就用它（返工不重开一棵）。
///
/// * `Ok(None)`：不是 git 仓库，调用方按原地执行处理；
/// * `Ok(Some(..))`：树已就绪；
/// * `Err(..)`：开不出来（分支被别的树占着、磁盘满、目录残留……）。调用方必须
///   把这张卡停住并写明原因，不允许退回用户工作区裸跑（R-WT-6）。
///
/// 目录名是 `slug(task_id)`，不是一一对应：`TASK-1` 与 `TASK-1 看板` 都会折成
/// `task-1`。所以复用前要比对记下的主人是谁，不能只看目录在不在——否则第二张
/// 卡会直接在别人的树、别人的分支上开工，一张卡收尾删树时又把另一张的活干掉。
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn ensure(root: &str, task_id: &str) -> Result<Option<Worktree>, String> {
    ensure_from_source(root, task_id, None, None, None)
}

/// 按指定的基准分支、远端名称或 PR 编号准备任务工作树（用于 PR Review 转任务，确保从 PR 分支检出而非主干 `HEAD`）。
pub(crate) fn ensure_from_source(
    root: &str,
    task_id: &str,
    source_branch: Option<&str>,
    source_remote: Option<&str>,
    pr_number: Option<u64>,
) -> Result<Option<Worktree>, String> {
    let tree_name = slug(task_id);
    let branch = branch_for(task_id);
    ensure_named(
        root,
        &tree_name,
        &branch,
        task_id.trim(),
        source_branch,
        source_remote,
        pr_number,
    )
}

/// 为同卡多模型竞技场创建/复用候选工作树：路径 `.worktrees/<slug>--<cand>`，分支 `phi/<slug>--<cand>`。
pub fn ensure_candidate(
    root: &str,
    task_id: &str,
    candidate_id: &str,
) -> Result<Option<Worktree>, String> {
    let cand = normalize_candidate_id(candidate_id)?;
    let tree_name = format!("{}--{cand}", slug(task_id));
    let branch = format!("{BRANCH_PREFIX}{tree_name}");
    let owner_label = format!("{}::{cand}", task_id.trim());
    ensure_named(root, &tree_name, &branch, &owner_label, None, None, None)
}

/// 清理一棵候选工作树及对应 `phi/*` 分支（沿用全部路径越界防线）。
pub fn remove_candidate(root: &str, path: &str, branch: Option<&str>) -> Result<(), String> {
    remove(root, path, branch)
}

fn ensure_not_symlink(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => Err("worktree-foreign-path".into()),
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("worktree-metadata-failed:{err}")),
    }
}

fn worktrees_base_checked(repo: &Path) -> Result<PathBuf, String> {
    let base = repo.join(WORKTREES_DIR);
    match std::fs::symlink_metadata(&base) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err("worktree-foreign-path".into());
            }
            let real_repo = repo
                .canonicalize()
                .map_err(|_| "worktree-foreign-path".to_string())?;
            let real_base = base
                .canonicalize()
                .map_err(|_| "worktree-foreign-path".to_string())?;
            if !real_base.starts_with(&real_repo) || real_base.parent() != Some(real_repo.as_path())
            {
                return Err("worktree-foreign-path".into());
            }
            Ok(base)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(base),
        Err(_) => Err("worktree-foreign-path".into()),
    }
}

fn read_owner_no_follow(owner: &Path) -> Result<Option<String>, String> {
    use std::io::Read;
    ensure_not_symlink(owner)?;
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    match opts.open(owner) {
        Ok(mut file) => {
            let meta = file
                .metadata()
                .map_err(|_| "worktree-foreign-path".to_string())?;
            if !meta.is_file() {
                return Err("worktree-foreign-path".into());
            }
            let mut content = String::new();
            file.read_to_string(&mut content)
                .map_err(|error| format!("worktree-owner-read-failed:{error}"))?;
            Ok(Some(content))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        #[cfg(unix)]
        Err(err) if err.raw_os_error() == Some(libc::ELOOP) => Err("worktree-foreign-path".into()),
        Err(err) => Err(format!("worktree-owner-read-failed:{err}")),
    }
}

fn write_owner_no_follow(owner: &Path, owner_label: &str) -> Result<(), String> {
    use std::io::Write;
    ensure_not_symlink(owner)?;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = opts.open(owner).map_err(|error| {
        #[cfg(unix)]
        if error.raw_os_error() == Some(libc::ELOOP) {
            return "worktree-foreign-path".to_string();
        }
        format!("worktree-owner-write-failed:{error}")
    })?;
    file.write_all(owner_label.as_bytes())
        .map_err(|error| format!("worktree-owner-write-failed:{error}"))
}

fn ensure_named(
    root: &str,
    tree_name: &str,
    branch: &str,
    owner_label: &str,
    source_branch: Option<&str>,
    source_remote: Option<&str>,
    pr_number: Option<u64>,
) -> Result<Option<Worktree>, String> {
    let Some(repo) = repository_root(root)? else {
        return Ok(None);
    };
    if archive::pinned(&repo, tree_name)?.is_some() {
        return Err("worktree-archived".into());
    }
    let base_dir = worktrees_base_checked(&repo)?;
    let default_base = head_commit(&repo);
    let dir = base_dir.join(tree_name);
    let path = dir.to_string_lossy().into_owned();
    let owner = base_dir.join(format!("{tree_name}.owner"));
    ensure_not_symlink(&dir)?;
    ensure_not_symlink(&owner)?;
    ignore_worktrees_dir(&repo);

    if dir.is_dir() {
        if !registered(&repo, &dir) {
            let _ = git(&repo, &["worktree", "prune"]);
        }
        if registered(&repo, &dir) {
            if let Some(previous) = read_owner_no_follow(&owner)? {
                let previous = previous.trim();
                if !previous.is_empty() && previous != owner_label {
                    return Err(format!("worktree-owned-by-other-task:{previous}"));
                }
            }
            write_owner_no_follow(&owner, owner_label)?;
            let tree_head = head_commit(&dir);
            let reused_base = if tree_head.is_empty() {
                default_base
            } else {
                tree_head
            };
            return Ok(Some(Worktree {
                path,
                branch: branch.to_string(),
                base: reused_base,
            }));
        }
        return Err(format!("worktree-path-occupied:{path}"));
    }
    if dir.exists() {
        return Err(format!("worktree-path-occupied:{path}"));
    }

    let resolved_source_oid =
        resolve_source_commit(&repo, source_branch, source_remote, pr_number)?;
    let base = resolved_source_oid
        .clone()
        .unwrap_or_else(|| default_base.clone());

    let branch_exists = git(
        &repo,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ],
    )?
    .status
    .success();
    let mut args: Vec<String> = vec!["worktree".into(), "add".into()];
    if !branch_exists {
        args.push("-b".into());
        args.push(branch.to_string());
    }
    args.push(path.clone());
    if branch_exists {
        args.push(branch.to_string());
    } else if let Some(ref oid) = resolved_source_oid {
        args.push(oid.clone());
    } else {
        args.push("HEAD".into());
    }
    let borrowed: Vec<&str> = args.iter().map(String::as_str).collect();
    let output = git(&repo, &borrowed)?;
    if !output.status.success() {
        return Err(format!("worktree-create-failed:{}", stderr(&output)));
    }
    if let Err(error) = write_owner_no_follow(&owner, owner_label) {
        rollback_created_worktree(&repo, &dir, branch, !branch_exists);
        return Err(error);
    }
    if let Err(error) = setup_env(&repo, &dir, branch, owner_label) {
        log::warn!(
            "router worktree setup_env failed owner={} path={}: {error}",
            owner_label,
            dir.display()
        );
        rollback_created_worktree(&repo, &dir, branch, !branch_exists);
        return Err(format!("worktree-hook-failed:{error}"));
    }
    Ok(Some(Worktree {
        path,
        branch: branch.to_string(),
        base,
    }))
}

/// 把主工作区的卡片与 backlog 配置带进工作树。
///
/// `backlog/` 通常不在版本里（Backlog.md 的布局本就是这样），所以新检出的一棵树
/// 里没有这张卡。不带进去，worker 会读不到卡、也写不出结论。
pub(crate) fn materialize(workspace: &Workspace, worktree: &str, file: &str) -> Result<(), String> {
    let rel_file = Path::new(file);
    validate_rel_worktree_path(rel_file)?;
    let source = workspace.root.join(rel_file);
    if !source.is_file() {
        return Err("card-missing".into());
    }
    let tree = Path::new(worktree);
    copy_file_in_worktree(&source, tree, rel_file)?;

    let relative = workspace
        .dir
        .strip_prefix(&workspace.root)
        .map_err(|_| "no-backlog".to_string())?;
    let config = workspace.dir.join("config.yml");
    if config.is_file() {
        copy_file_in_worktree(&config, tree, &relative.join("config.yml"))?;
    }
    // 自定义目录时仓库根还有一份 `backlog.config.yml` 指向真实目录。
    for name in ["backlog.config.yml", "backlog.config.yaml"] {
        let src = workspace.root.join(name);
        if src.is_file() {
            copy_file_in_worktree(&src, tree, Path::new(name))?;
        }
    }
    Ok(())
}

/// 把 worker 在树里写下的卡片并回主工作区。
///
/// 树里没有这张卡（worker 删了、树已经清掉）就什么都不做。返回合并后的新指纹。
pub(crate) fn sync_back(
    workspace: &Workspace,
    task_id: &str,
    file: &str,
    worktree: &str,
) -> Result<Option<String>, String> {
    let root_str = workspace.root.to_string_lossy();
    if !owns_path(&root_str, worktree) {
        return Err("worktree-foreign-path".into());
    }
    let rel = Path::new(file);
    if rel.is_absolute()
        || rel
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return Err("invalid-card-path".into());
    }
    let target = Path::new(worktree).join(rel);
    match std::fs::symlink_metadata(&target) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err("worktree-symlink-escape".into());
        }
        Ok(_) => {
            let wt_canon = std::fs::canonicalize(worktree).map_err(|e| e.to_string())?;
            let target_canon = std::fs::canonicalize(&target).map_err(|e| e.to_string())?;
            if !target_canon.starts_with(&wt_canon) {
                return Err("worktree-symlink-escape".into());
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    }
    let raw = match std::fs::read_to_string(&target) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    crate::tasks::repository::merge_card(workspace, task_id, &raw).map(Some)
}

/// 这条路径是不是我们自己开的树（`<仓库>/.worktrees/` 下面）。
///
/// 只看路径形状、不碰磁盘：拆树之后目录已经不在了的场合，正是靠它判断
/// 「没拆掉」还是「拆掉了但卡片上的记录没写回去」。与 [`remove`] 同一套
/// 防线（挡 `..`、只认仓库下的那层目录），免得把仓外路径当自己的。
pub(crate) fn owns_path(root: &str, path: &str) -> bool {
    let Ok(Some(repo)) = repository_root(root) else {
        return false;
    };
    let dir = PathBuf::from(path);
    if dir
        .components()
        .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return false;
    }
    let base = repo.join(WORKTREES_DIR);
    if let Ok(meta) = std::fs::symlink_metadata(&base) {
        if meta.file_type().is_symlink() {
            return false;
        }
    }
    // `git rev-parse --show-toplevel` 给的是真实路径（macOS 上 `/var` 会变成
    // `/private/var`），而卡片里存的是当时写进去的那个前缀。两边都按「最近一个
    // 存在的祖先」归一一次再比，且只接受 `.worktrees/` 的直接子路径。
    let resolved_base = resolve_nearest(&base);
    let resolved_dir = resolve_nearest(&dir);
    resolved_dir != resolved_base && resolved_dir.parent() == Some(resolved_base.as_path())
}

/// 把路径归一到真实路径；路径本身不存在时，顺着父目录往上找到第一个存在的
/// 祖先做归一，再把剩下的尾巴拼回去。
fn resolve_nearest(path: &Path) -> PathBuf {
    let mut probe = path.to_path_buf();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    loop {
        if let Ok(real) = probe.canonicalize() {
            let mut resolved = real;
            for part in tail.iter().rev() {
                resolved.push(part);
            }
            return resolved;
        }
        let Some(name) = probe.file_name().map(|name| name.to_os_string()) else {
            return path.to_path_buf();
        };
        let Some(parent) = probe.parent().map(Path::to_path_buf) else {
            return path.to_path_buf();
        };
        tail.push(name);
        probe = parent;
    }
}

/// 清掉一棵工作树，可选连分支一起删。
///
/// 只删 `<仓库>/.worktrees/` 下面的目录、只删 `phi/` 前缀的分支：传入的路径与分支
/// 来自卡片记录，但它们毕竟是文件内容，不能当成「可以删任何地方」的凭据。
pub fn remove(root: &str, path: &str, branch: Option<&str>) -> Result<(), String> {
    let Some(repo) = repository_root(root)? else {
        return Ok(());
    };
    let dir = PathBuf::from(path);
    // `starts_with` 是按组件比对的，`..` 也算一个普通组件：`<仓库>/.worktrees/../../../x`
    // 字面上以 `<仓库>/.worktrees` 开头，展开后却在仓库外面。这里的值来自卡片
    // frontmatter，可能是手改的或被克隆进来的，所以先把带 `..` 的一律挡掉，再比对
    // 规范化之后的真实路径——下面那次递归删除不留试错余地。
    if dir
        .components()
        .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return Err("worktree-foreign-path".into());
    }
    let base = repo.join(WORKTREES_DIR);
    // 防止 `.worktrees` 目录本身被替换成指向仓外的软链接
    if let Ok(base_meta) = std::fs::symlink_metadata(&base) {
        if base_meta.file_type().is_symlink() {
            return Err("worktree-foreign-path".into());
        }
    }
    // 禁止传入 `.worktrees` 目录本身或 `.worktrees/.`：必须是 `.worktrees/<name>` 直接子目录，
    // 否则 `git worktree remove` 失败后的 `remove_dir_all` 会把整个 `.worktrees/` 连活跃树一并删光。
    if !dir.starts_with(&base) || dir == base || dir.parent() != Some(base.as_path()) {
        return Err("worktree-foreign-path".into());
    }
    // 明确拒绝软链接目录本身，且若目标存在但 `canonicalize()` 失败则保守拒绝删除。
    if let Ok(meta) = std::fs::symlink_metadata(&dir) {
        if meta.file_type().is_symlink() {
            return Err("worktree-foreign-path".into());
        }
        let real_base = base
            .canonicalize()
            .map_err(|_| "worktree-foreign-path".to_string())?;
        let real_dir = dir
            .canonicalize()
            .map_err(|_| "worktree-foreign-path".to_string())?;
        if real_dir == real_base
            || !real_dir.starts_with(&real_base)
            || real_dir.parent() != Some(real_base.as_path())
        {
            return Err("worktree-foreign-path".into());
        }
    }
    if let Some(branch) = branch {
        if branch.starts_with(BRANCH_PREFIX) {
            validate_branch_ref(branch)?;
        }
    }
    if let Some(name) = dir.file_name().and_then(|v| v.to_str()) {
        if archive::pinned(&repo, name)?.is_some() {
            return Err("worktree-archived".into());
        }
    }
    if let Some(name) = branch.and_then(|b| b.strip_prefix(BRANCH_PREFIX)) {
        if archive::pinned(&repo, name)?.is_some() {
            return Err("worktree-archived".into());
        }
    }
    // 拆树前触发 beforeRemove 钩子（失败仅记日志，不阻断清理收敛）。
    if dir.is_dir() {
        run_before_remove(&repo, &dir, branch);
    }
    let target = dir.to_string_lossy().into_owned();
    match git(&repo, &["worktree", "remove", "--force", &target]) {
        Ok(output) if output.status.success() => {}
        // 登记坏了（目录被手删、仓库被移动过）：退回直接删目录，再剪掉失效登记。
        _ => {
            if dir.is_dir() {
                std::fs::remove_dir_all(&dir)
                    .map_err(|error| format!("worktree-remove-failed:{error}"))?;
            }
        }
    }
    let _ = git(&repo, &["worktree", "prune"]);
    // 树没了，主人标记也一并清掉：留着它就是一条指向不存在目录的死账。
    if let Some(name) = dir.file_name().and_then(|value| value.to_str()) {
        let _ = std::fs::remove_file(base.join(format!("{name}.owner")));
    }
    if let Some(branch) = branch {
        if branch.starts_with(BRANCH_PREFIX) {
            // 分支没提交过也不用特意留：它是这次运行的产物，删树就是要把它丢掉。
            let _ = git(&repo, &["branch", "-D", branch]);
        }
    }
    Ok(())
}

/// 单棵工作树的磁盘占用与状态快照（`I-005`）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeUsage {
    pub name: String,
    pub path: String,
    pub branch: Option<String>,
    /// 不跟随符号链接计算的本地占用字节数（避免重复统计共享 `node_modules`/`.venv`）。
    pub size_bytes: u64,
    pub dirty: bool,
}

/// 清理过期工作树后的汇总报告（`I-005`）。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCleanupReport {
    pub removed: Vec<String>,
    pub skipped_active: Vec<String>,
    pub skipped_dirty: Vec<String>,
    pub skipped_foreign: Vec<String>,
    pub reclaimed_bytes: u64,
    pub errors: Vec<String>,
}

/// 递归统计目录自身占用的字节数（严格跳过符号链接，防重复计算与软链环）。
pub fn dir_size_bytes(path: &Path) -> u64 {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return 0;
    };
    if meta.file_type().is_symlink() {
        return 0;
    }
    if meta.is_file() {
        return meta.len();
    }
    if !meta.is_dir() {
        return 0;
    }
    let mut total = 0u64;
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    for entry in entries.flatten() {
        total = total.saturating_add(dir_size_bytes(&entry.path()));
    }
    total
}

fn worktree_is_dirty(dir: &Path) -> bool {
    match git(dir, &["status", "--porcelain"]) {
        Ok(output) if output.status.success() => !output.stdout.is_empty(),
        // 读取状态失败时按脏树处理，宁可保守跳过也不误删未确认改动。
        _ => true,
    }
}

pub(super) fn worktree_current_branch(dir: &Path) -> Option<String> {
    let output = git(dir, &["rev-parse", "--abbrev-ref", "HEAD"]).ok()?;
    if !output.status.success() {
        return None;
    }
    let branch = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if branch.is_empty() || branch == "HEAD" {
        None
    } else {
        Some(branch)
    }
}

/// 扫描 `<仓库>/.worktrees/` 下的全部工作树及磁盘占用（非 git 目录返回空列表）。
pub fn scan_usage(root: &str) -> Result<Vec<WorktreeUsage>, String> {
    let Some(repo) = repository_root(root)? else {
        return Ok(Vec::new());
    };
    let base = repo.join(WORKTREES_DIR);
    // 防止 `.worktrees` 目录本身被替换成指向仓外的软链接
    if let Ok(base_meta) = std::fs::symlink_metadata(&base) {
        if base_meta.file_type().is_symlink() {
            return Err("worktree-foreign-path".into());
        }
    }
    if !base.is_dir() {
        return Ok(Vec::new());
    }
    let entries = std::fs::read_dir(&base).map_err(|error| error.to_string())?;
    let mut usages = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_dir() || meta.file_type().is_symlink() {
            continue;
        }
        // 只扫描真正的 linked git worktree（其 `.git` 是指向主仓库 gitdir 的文件），
        // 绝不把 `.worktrees/` 下的普通目录误判为工作树并回溯到主仓库状态。
        if !path.join(".git").is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|v| v.to_str()) else {
            continue;
        };
        usages.push(WorktreeUsage {
            name: name.to_string(),
            path: path.to_string_lossy().into_owned(),
            branch: worktree_current_branch(&path),
            size_bytes: dir_size_bytes(&path),
            dirty: worktree_is_dirty(&path),
        });
    }
    usages.sort_by(|a, b| {
        b.size_bytes
            .cmp(&a.size_bytes)
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(usages)
}

/// 安全清理过期工作树：始终跳过 `keep_names` 活跃树；默认跳过脏树，仅清理干净的过期工作树。
pub fn cleanup_stale(
    root: &str,
    keep_names: &[String],
    delete_dirty: bool,
) -> Result<WorktreeCleanupReport, String> {
    let usages = scan_usage(root)?;
    let mut report = WorktreeCleanupReport::default();
    let keep: std::collections::HashSet<&str> = keep_names.iter().map(String::as_str).collect();
    for usage in usages {
        if keep.contains(usage.name.as_str()) {
            report.skipped_active.push(usage.name);
            continue;
        }
        if usage.dirty && !delete_dirty {
            report.skipped_dirty.push(usage.name);
            continue;
        }
        // 仅自动清理 `phi/` 前缀分支的工作树，避免误拆用户手动挂载的工作树。
        if !usage
            .branch
            .as_deref()
            .is_some_and(|b| b.starts_with(BRANCH_PREFIX))
        {
            report.skipped_foreign.push(usage.name);
            continue;
        }
        // 删除前再复检一次 dirty 状态，收窄扫描到删除间的 TOCTOU 窗口。
        if !delete_dirty && worktree_is_dirty(Path::new(&usage.path)) {
            report.skipped_dirty.push(usage.name);
            continue;
        }
        match remove(root, &usage.path, usage.branch.as_deref()) {
            Ok(()) => {
                report.reclaimed_bytes = report.reclaimed_bytes.saturating_add(usage.size_bytes);
                report.removed.push(usage.name);
            }
            Err(error) => {
                report.errors.push(format!("{}:{error}", usage.name));
            }
        }
    }
    Ok(report)
}

/// 并行工作树同文件碰撞条目（`I-024`）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeOverlap {
    pub file: String,
    pub worktrees: Vec<String>,
}

fn changed_files_in_worktree(dir: &Path) -> Vec<String> {
    let mut files = std::collections::BTreeSet::new();
    // 1. 工作区已修改/暂存文件（相对当前 HEAD）
    if let Ok(output) = git(dir, &["diff", "--name-only", "HEAD"]) {
        if output.status.success() {
            for line in String::from_utf8_lossy(&output.stdout).lines() {
                let f = line.trim();
                if !f.is_empty() {
                    files.insert(f.replace('\\', "/"));
                }
            }
        }
    }
    // 2. 未跟踪的新建文件
    if let Ok(output) = git(dir, &["ls-files", "--others", "--exclude-standard"]) {
        if output.status.success() {
            for line in String::from_utf8_lossy(&output.stdout).lines() {
                let f = line.trim();
                if !f.is_empty() {
                    files.insert(f.replace('\\', "/"));
                }
            }
        }
    }
    files.into_iter().collect()
}

/// 检测 `<仓库>/.worktrees/` 下是否存在 2 棵及以上并行工作树同时改动同一文件（`I-024`）。
pub fn detect_overlaps(root: &str) -> Result<Vec<WorktreeOverlap>, String> {
    let usages = scan_usage(root)?;
    let mut by_file: std::collections::BTreeMap<String, Vec<String>> =
        std::collections::BTreeMap::new();
    for usage in usages {
        for file in changed_files_in_worktree(Path::new(&usage.path)) {
            by_file.entry(file).or_default().push(usage.name.clone());
        }
    }
    let mut overlaps = Vec::new();
    for (file, mut worktrees) in by_file {
        worktrees.sort();
        worktrees.dedup();
        if worktrees.len() >= 2 {
            overlaps.push(WorktreeOverlap { file, worktrees });
        }
    }
    Ok(overlaps)
}

/// 检查当前分支相对其 upstream（如 `origin/main`）落后的提交数（`I-025`）。
/// 无 upstream 或非 git 仓库时返回 `Ok(None)`，避免阻塞本地无网工作流。
pub fn base_behind_remote(root: &str) -> Result<Option<usize>, String> {
    let repo = Path::new(root);
    if !repo.is_dir() {
        return Err("workspace-not-dir".into());
    }
    let output = match git(repo, &["rev-list", "--count", "HEAD..@{upstream}"]) {
        Ok(out) if out.status.success() => out,
        _ => return Ok(None),
    };
    let stdout = String::from_utf8_lossy(&output.stdout);
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    match trimmed.parse::<usize>() {
        Ok(n) => Ok(Some(n)),
        Err(_) => Ok(None),
    }
}

/// 列出已登记仓库的全部本地分支名（供「从已有分支新建工作树」使用，`I-031`）。
pub fn list_local_branches(root: &str) -> Result<Vec<String>, String> {
    let repo = Path::new(root);
    if !repo.is_dir() {
        return Err("workspace-not-dir".into());
    }
    let output = git(repo, &["branch", "--format=%(refname:short)"])?;
    if !output.status.success() {
        return Err("git-branch-list-failed".into());
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut branches: Vec<String> = stdout
        .lines()
        .map(str::trim)
        .filter(|b| !b.is_empty())
        .map(ToOwned::to_owned)
        .collect();
    branches.sort();
    branches.dedup();
    Ok(branches)
}

/// 从已有本地分支在 `<仓库>/.worktrees/<slug>` 下新建工作树（`I-031`）。
/// 严格拦截 `--` 开头参数注入、空名与路径穿越。
pub fn create_from_branch(root: &str, branch: &str, name: &str) -> Result<String, String> {
    if !Path::new(root).is_dir() {
        return Err("workspace-not-dir".into());
    }
    let clean_branch =
        validate_branch_ref(branch).map_err(|_| "invalid-branch-name".to_string())?;
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() {
        return Err("invalid-worktree-name".into());
    }
    let folder = slug(trimmed_name);
    if folder.is_empty() {
        return Err("invalid-worktree-name".into());
    }
    let Some(repo) = repository_root(root)? else {
        return Err("worktree-not-git-repo".into());
    };
    if archive::pinned(&repo, &folder)?.is_some() {
        return Err("worktree-archived".into());
    }
    if let Some(name) = clean_branch.strip_prefix(BRANCH_PREFIX) {
        if archive::pinned(&repo, name)?.is_some() {
            return Err("worktree-archived".into());
        }
    }
    let base = worktrees_base_checked(&repo)?;
    let target_dir = base.join(&folder);
    ensure_not_symlink(&target_dir)?;
    if std::fs::symlink_metadata(&target_dir).is_ok() {
        return Err(format!("worktree-already-exists:{folder}"));
    }
    std::fs::create_dir_all(&base).map_err(|e| format!("worktree-parent-failed:{e}"))?;
    let target_str = target_dir.to_string_lossy().into_owned();
    let output = git(
        &repo,
        &["worktree", "add", "--", &target_str, &clean_branch],
    )?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("worktree-add-failed:{}", stderr.trim()));
    }
    Ok(target_str)
}

const CHECKPOINT_REF_PREFIX: &str = "refs/phi-checkpoints/";

/// 创建非破坏性 Git 检查点引用（不修改工作区与暂存区，`I-017`）。
/// 有未提交改动时通过 `git stash create` 记录快照对象；干净时记录 `HEAD`。
pub fn create_checkpoint(root: &str, label: &str) -> Result<String, String> {
    let repo = Path::new(root);
    if !repo.is_dir() {
        return Err("workspace-not-dir".into());
    }
    let clean_label = slug(label.trim());
    if clean_label.is_empty() {
        return Err("invalid-checkpoint-label".into());
    }
    let oid = match git(
        repo,
        &["stash", "create", &format!("phi-checkpoint:{clean_label}")],
    ) {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if text.is_empty() {
                let head = git(repo, &["rev-parse", "HEAD"])?;
                if !head.status.success() {
                    return Err("checkpoint-head-failed".into());
                }
                String::from_utf8_lossy(&head.stdout).trim().to_string()
            } else {
                text
            }
        }
        _ => {
            let head = git(repo, &["rev-parse", "HEAD"])?;
            if !head.status.success() {
                return Err("checkpoint-head-failed".into());
            }
            String::from_utf8_lossy(&head.stdout).trim().to_string()
        }
    };
    let ref_name = format!("{CHECKPOINT_REF_PREFIX}{clean_label}");
    let updated = git(repo, &["update-ref", &ref_name, &oid])?;
    if !updated.status.success() {
        return Err("checkpoint-ref-failed".into());
    }
    Ok(oid)
}

/// 列出仓库下的 `refs/phi-checkpoints/*` 检查点名与对应 OID（`I-017`）。
pub fn list_checkpoints(root: &str) -> Result<Vec<(String, String)>, String> {
    let repo = Path::new(root);
    if !repo.is_dir() {
        return Err("workspace-not-dir".into());
    }
    let output = git(
        repo,
        &[
            "for-each-ref",
            "--format=%(refname:short) %(objectname)",
            CHECKPOINT_REF_PREFIX,
        ],
    )?;
    if !output.status.success() {
        return Ok(Vec::new());
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut items = Vec::new();
    for line in stdout.lines() {
        let mut parts = line.split_whitespace();
        if let (Some(name), Some(oid)) = (parts.next(), parts.next()) {
            items.push((name.to_string(), oid.to_string()));
        }
    }
    Ok(items)
}

/// 将非破坏性检查点（OID）应用回当前工作区（`I-017`）。
/// 严格校验 OID 为 7..=40 位十六进制字符串，严防参数注入。
pub fn restore_checkpoint(root: &str, oid: &str) -> Result<(), String> {
    let repo = Path::new(root);
    if !repo.is_dir() {
        return Err("workspace-not-dir".into());
    }
    let clean_oid = oid.trim();
    if !(7..=40).contains(&clean_oid.len()) || !clean_oid.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("invalid-checkpoint-oid".into());
    }
    let output = git(repo, &["stash", "apply", clean_oid])?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("checkpoint-restore-failed:{}", stderr.trim()));
    }
    Ok(())
}

#[cfg(test)]
mod base_behind_remote_tests {
    use super::{
        base_behind_remote, create_checkpoint, create_from_branch, list_checkpoints,
        list_local_branches, restore_checkpoint,
    };

    #[test]
    fn restore_checkpoint_rejects_invalid_oids() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().to_string_lossy();
        assert!(restore_checkpoint(&root, "--help").is_err());
        assert!(restore_checkpoint(&root, "abc").is_err());
        assert!(restore_checkpoint(&root, "not-hex-12345").is_err());
    }

    #[test]
    fn checkpoints_validate_label_and_list_empty_repo() {
        let dir = tempfile::tempdir().expect("tempdir");
        let _ = super::git(dir.path(), &["init"]);
        let root = dir.path().to_string_lossy();
        assert!(create_checkpoint(&root, "").is_err());
        assert_eq!(list_checkpoints(&root).unwrap(), Vec::new());
    }

    #[test]
    fn create_from_branch_rejects_unsafe_branch_names() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().to_string_lossy();
        assert!(create_from_branch(&root, "--detach", "wt").is_err());
        assert!(create_from_branch(&root, "../evil", "wt").is_err());
        assert!(create_from_branch(&root, "has space", "wt").is_err());
        assert!(create_from_branch(&root, "", "wt").is_err());
        assert!(create_from_branch(&root, "main", "").is_err());
    }

    #[test]
    fn list_local_branches_returns_vec_for_git_repo() {
        let dir = tempfile::tempdir().expect("tempdir");
        let _ = super::git(dir.path(), &["init"]);
        let list = list_local_branches(&dir.path().to_string_lossy()).unwrap();
        assert!(list.is_empty() || !list[0].is_empty());
    }

    #[test]
    fn returns_none_for_repo_without_upstream() {
        let dir = tempfile::tempdir().expect("tempdir");
        let _ = super::git(dir.path(), &["init"]);
        assert_eq!(
            base_behind_remote(&dir.path().to_string_lossy()).unwrap(),
            None
        );
    }

    #[test]
    fn errors_for_non_directory_root() {
        assert!(base_behind_remote("/nonexistent/phi-worktree-test-path").is_err());
    }
}

fn copy_file(source: &Path, target: &Path) -> Result<(), String> {
    if let Ok(meta) = std::fs::symlink_metadata(target) {
        if meta.file_type().is_symlink() {
            return Err("worktree-symlink-escape".into());
        }
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    std::fs::copy(source, target)
        .map(|_| ())
        .map_err(|error| format!("worktree-copy-failed:{error}"))
}

fn validate_rel_worktree_path(rel: &Path) -> Result<(), String> {
    if rel.as_os_str().is_empty()
        || rel.is_absolute()
        || rel.components().any(|part| {
            matches!(
                part,
                std::path::Component::ParentDir
                    | std::path::Component::RootDir
                    | std::path::Component::Prefix(_)
            )
        })
    {
        return Err("invalid-card-path".into());
    }
    Ok(())
}

fn copy_file_in_worktree(source: &Path, worktree: &Path, rel: &Path) -> Result<(), String> {
    validate_rel_worktree_path(rel)?;
    let wt_canon =
        std::fs::canonicalize(worktree).map_err(|error| format!("worktree-copy-failed:{error}"))?;

    // Reject any symlink component along the relative path inside the worktree.
    let mut cur = wt_canon.clone();
    let components: Vec<_> = rel.components().collect();
    if components.is_empty() {
        return Err("invalid-card-path".into());
    }
    for (idx, comp) in components.iter().enumerate() {
        cur.push(comp.as_os_str());
        let is_last = idx + 1 == components.len();
        match std::fs::symlink_metadata(&cur) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err("worktree-symlink-escape".into());
            }
            Ok(meta) if !is_last && !meta.is_dir() => {
                return Err("worktree-copy-failed:parent-not-dir".into());
            }
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if !is_last {
                    std::fs::create_dir(&cur)
                        .map_err(|error| format!("worktree-copy-failed:{error}"))?;
                }
            }
            Err(err) => return Err(format!("worktree-copy-failed:{err}")),
        }
    }

    let parent = cur
        .parent()
        .ok_or_else(|| "invalid-card-path".to_string())?;
    let parent_canon =
        std::fs::canonicalize(parent).map_err(|error| format!("worktree-copy-failed:{error}"))?;
    if !parent_canon.starts_with(&wt_canon) {
        return Err("worktree-symlink-escape".into());
    }
    let file_name = cur
        .file_name()
        .ok_or_else(|| "invalid-card-path".to_string())?;
    let target = parent_canon.join(file_name);
    if let Ok(meta) = std::fs::symlink_metadata(&target) {
        if meta.file_type().is_symlink() {
            return Err("worktree-symlink-escape".into());
        }
    }

    let tmp_name = format!(
        ".{}.tmp-{}",
        file_name.to_string_lossy(),
        uuid::Uuid::new_v4().simple()
    );
    let tmp_path = parent_canon.join(tmp_name);
    if let Err(error) = std::fs::copy(source, &tmp_path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("worktree-copy-failed:{error}"));
    }
    if let Err(error) = std::fs::rename(&tmp_path, &target) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("worktree-copy-failed:{error}"));
    }
    Ok(())
}

/// 读取仓库根的 `.phi/worktree.yml` / `.yaml`。文件不存在返回 `Ok(None)`，
/// 存在但格式非法返回 `Err`，让派发显式失败而不是静默忽略环境初始化。
pub(crate) fn load_config(repo: &Path) -> Result<Option<WorktreeConfig>, String> {
    for candidate in WORKTREE_CONFIG_CANDIDATES {
        let path = repo.join(candidate);
        if !path.is_file() {
            continue;
        }
        let raw = std::fs::read_to_string(&path)
            .map_err(|error| format!("config-read:{candidate}:{error}"))?;
        let mut config: WorktreeConfig = serde_yaml::from_str(&raw)
            .map_err(|error| format!("config-parse:{candidate}:{error}"))?;
        if config.hook_timeout_seconds == 0 {
            config.hook_timeout_seconds = DEFAULT_HOOK_TIMEOUT_SECONDS;
        } else if config.hook_timeout_seconds > MAX_HOOK_TIMEOUT_SECONDS {
            log::warn!(
                "worktree hookTimeoutSeconds={} exceeds max {}, clamped",
                config.hook_timeout_seconds,
                MAX_HOOK_TIMEOUT_SECONDS
            );
            config.hook_timeout_seconds = MAX_HOOK_TIMEOUT_SECONDS;
        }
        return Ok(Some(config));
    }
    Ok(None)
}

/// 校验配置里声明的相对路径：禁止绝对路径、`..`、`.git`、`.worktrees`。
fn validate_relative_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("empty-path".into());
    }
    let path = Path::new(trimmed);
    if path.is_absolute() {
        return Err(format!("absolute-path-forbidden:{trimmed}"));
    }
    let mut normalized = PathBuf::new();
    let mut first = true;
    for component in path.components() {
        match component {
            Component::Normal(part) => {
                if first && (part == ".git" || part == WORKTREES_DIR) {
                    return Err(format!("reserved-path-forbidden:{trimmed}"));
                }
                first = false;
                normalized.push(part);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("path-escape-forbidden:{trimmed}"));
            }
        }
    }
    if normalized.as_os_str().is_empty() {
        return Err(format!("invalid-path:{trimmed}"));
    }
    Ok(normalized)
}

/// 确认源路径真实落在主仓库之内（拦截指向仓外的软链接）。
fn resolve_inside_repo(repo: &Path, relative: &Path) -> Result<PathBuf, String> {
    let candidate = repo.join(relative);
    if std::fs::symlink_metadata(&candidate).is_err() {
        return Err(format!("source-missing:{}", relative.display()));
    }
    let real_repo = repo
        .canonicalize()
        .map_err(|error| format!("repo-canonicalize:{error}"))?;
    let real_source = candidate
        .canonicalize()
        .map_err(|error| format!("source-canonicalize:{}:{error}", relative.display()))?;
    if !real_source.starts_with(&real_repo) {
        log::warn!(
            "worktree config rejected symlink escape source={} repo={}",
            real_source.display(),
            real_repo.display()
        );
        return Err(format!("source-outside-repo:{}", relative.display()));
    }
    Ok(real_source)
}

fn copy_dir_recursive(repo_real: &Path, source: &Path, target: &Path) -> Result<(), String> {
    std::fs::create_dir_all(target)
        .map_err(|error| format!("copy-dir-create:{}:{error}", target.display()))?;
    for entry in std::fs::read_dir(source)
        .map_err(|error| format!("copy-dir-read:{}:{error}", source.display()))?
    {
        let entry = entry.map_err(|error| format!("copy-dir-entry:{error}"))?;
        let entry_path = entry.path();
        let meta = std::fs::symlink_metadata(&entry_path)
            .map_err(|error| format!("copy-entry-meta:{error}"))?;
        if meta.file_type().is_symlink() {
            // 跳过符号链接避免目录环栈溢出与仓外泄密。
            continue;
        }
        let real_entry = entry_path
            .canonicalize()
            .map_err(|error| format!("copy-entry-canonicalize:{error}"))?;
        if !real_entry.starts_with(repo_real) {
            return Err(format!("source-outside-repo:{}", entry_path.display()));
        }
        let dest = target.join(entry.file_name());
        if real_entry.is_dir() {
            copy_dir_recursive(repo_real, &real_entry, &dest)?;
        } else {
            copy_file(&real_entry, &dest)?;
        }
    }
    Ok(())
}

fn create_dir_symlink(source: &Path, target: &Path) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("symlink-parent:{}:{error}", parent.display()))?;
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(source, target)
            .map_err(|error| format!("symlink-failed:{}:{error}", target.display()))
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_dir(source, target)
            .map_err(|error| format!("symlink-failed:{}:{error}", target.display()))
    }
}

fn hook_environment(
    repo: &Path,
    tree: &Path,
    branch: &str,
    task_id: &str,
) -> Vec<(&'static str, String)> {
    vec![
        ("PHI_REPO_ROOT", repo.to_string_lossy().into_owned()),
        ("PHI_WORKTREE_PATH", tree.to_string_lossy().into_owned()),
        ("PHI_WORKTREE_BRANCH", branch.to_string()),
        ("PHI_WORKTREE_SLUG", slug(task_id)),
        ("PHI_TASK_ID", task_id.to_string()),
    ]
}

fn truncate_bytes(raw: &[u8]) -> String {
    if raw.len() <= HOOK_OUTPUT_LIMIT_BYTES {
        return String::from_utf8_lossy(raw).trim().to_string();
    }
    log::warn!(
        "worktree hook output truncated original_bytes={} limit={}",
        raw.len(),
        HOOK_OUTPUT_LIMIT_BYTES
    );
    let mut text = String::from_utf8_lossy(&raw[..HOOK_OUTPUT_LIMIT_BYTES])
        .trim()
        .to_string();
    text.push_str("...[truncated]");
    text
}

fn run_hook_command(
    cwd: &Path,
    command_text: &str,
    envs: &[(&'static str, String)],
    timeout: Duration,
) -> Result<(), String> {
    let trimmed = command_text.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let output_file =
        tempfile::NamedTempFile::new().map_err(|error| format!("hook-log-file:{error}"))?;
    let stdout_file = output_file
        .reopen()
        .map_err(|error| format!("hook-log-reopen:{error}"))?;
    let stderr_file = output_file
        .reopen()
        .map_err(|error| format!("hook-log-reopen:{error}"))?;

    #[cfg(unix)]
    let mut cmd = {
        use std::os::unix::process::CommandExt;
        let mut c = Command::new("/bin/sh");
        c.arg("-c").arg(trimmed).process_group(0);
        c
    };
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.arg("/C").arg(trimmed);
        c
    };
    cmd.current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout_file))
        .stderr(Stdio::from(stderr_file))
        .env("GIT_TERMINAL_PROMPT", "0");
    for (key, value) in envs {
        cmd.env(key, value);
    }

    let mut child = cmd
        .spawn()
        .map_err(|error| format!("hook-spawn:{trimmed}:{error}"))?;
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if status.success() {
                    return Ok(());
                }
                let raw = std::fs::read(output_file.path()).unwrap_or_default();
                let detail = truncate_bytes(&raw);
                let code = status.code().unwrap_or(-1);
                return if detail.is_empty() {
                    Err(format!("hook-exit-{code}:{trimmed}"))
                } else {
                    Err(format!("hook-exit-{code}:{trimmed}:{detail}"))
                };
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    log::warn!(
                        "worktree hook timed out after {}s cmd={}",
                        timeout.as_secs(),
                        trimmed
                    );
                    #[cfg(unix)]
                    {
                        let pid = child.id() as libc::pid_t;
                        if pid > 0 {
                            unsafe {
                                libc::killpg(pid, libc::SIGKILL);
                            }
                        }
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("hook-timeout:{}s:{trimmed}", timeout.as_secs()));
                }
                std::thread::sleep(Duration::from_millis(HOOK_POLL_INTERVAL_MS));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("hook-wait:{trimmed}:{error}"));
            }
        }
    }
}

/// 在新创建的工作树中执行 `.phi/worktree.yml` 声明的环境初始化。
fn setup_env(repo: &Path, tree: &Path, branch: &str, task_id: &str) -> Result<(), String> {
    let Some(config) = load_config(repo)? else {
        return Ok(());
    };
    let repo_real = repo
        .canonicalize()
        .map_err(|error| format!("repo-canonicalize:{error}"))?;

    for raw in &config.copy_files {
        let rel = validate_relative_path(raw)?;
        let real_source = resolve_inside_repo(repo, &rel)?;
        let target = tree.join(&rel);
        if real_source.is_dir() {
            copy_dir_recursive(&repo_real, &real_source, &target)?;
        } else {
            copy_file_in_worktree(&real_source, tree, &rel)?;
        }
    }

    for raw in &config.symlink_dirs {
        let rel = validate_relative_path(raw)?;
        let real_source = resolve_inside_repo(repo, &rel)?;
        if !real_source.is_dir() {
            return Err(format!("symlink-source-not-dir:{}", rel.display()));
        }
        let target = tree.join(&rel);
        if std::fs::symlink_metadata(&target).is_ok() {
            log::debug!(
                "worktree symlink skipped (target exists) path={}",
                target.display()
            );
            continue;
        }
        create_dir_symlink(&real_source, &target)?;
    }

    let envs = hook_environment(repo, tree, branch, task_id);
    let timeout = Duration::from_secs(config.hook_timeout_seconds);
    for command_text in &config.after_create {
        run_hook_command(tree, command_text, &envs, timeout)?;
    }
    Ok(())
}

/// 刚创建的工作树环境初始化失败时回滚，避免留下半初始化脏树占坑。
fn rollback_created_worktree(repo: &Path, dir: &Path, branch: &str, created_branch: bool) {
    let Ok(base) = worktrees_base_checked(repo) else {
        return;
    };
    if dir.parent() != Some(base.as_path()) {
        return;
    }
    let target = dir.to_string_lossy().into_owned();
    let _ = git(repo, &["worktree", "remove", "--force", &target]);
    if let Ok(meta) = std::fs::symlink_metadata(dir) {
        if !meta.file_type().is_symlink() && meta.is_dir() {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
    let _ = git(repo, &["worktree", "prune"]);
    if let Some(name) = dir.file_name().and_then(|v| v.to_str()) {
        let owner = base.join(format!("{name}.owner"));
        if let Ok(meta) = std::fs::symlink_metadata(&owner) {
            if !meta.file_type().is_symlink() && meta.is_file() {
                let _ = std::fs::remove_file(owner);
            }
        }
    }
    if created_branch && branch.starts_with(BRANCH_PREFIX) {
        let _ = git(repo, &["branch", "-D", branch]);
    }
}

fn run_before_remove(repo: &Path, tree: &Path, branch: Option<&str>) {
    let config = match load_config(repo) {
        Ok(Some(cfg)) if !cfg.before_remove.is_empty() => cfg,
        Ok(_) => return,
        Err(error) => {
            log::warn!("worktree beforeRemove skipped (config invalid): {error}");
            return;
        }
    };
    let task_hint = tree
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("worktree");
    let envs = hook_environment(repo, tree, branch.unwrap_or_default(), task_hint);
    let timeout = Duration::from_secs(config.hook_timeout_seconds);
    for command_text in &config.before_remove {
        if let Err(error) = run_hook_command(tree, command_text, &envs, timeout) {
            log::warn!(
                "worktree beforeRemove failed (continuing removal) path={}: {error}",
                tree.display()
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git_ok(dir: &Path, args: &[&str]) {
        let output = git(dir, args).expect("git");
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
        std::fs::write(temp.path().join("README.md"), "hello\n").expect("write");
        git_ok(temp.path(), &["add", "."]);
        git_ok(temp.path(), &["commit", "-q", "-m", "init"]);
        temp
    }

    #[test]
    fn branch_and_dir_are_predictable() {
        assert_eq!(slug("TASK-12"), "task-12");
        assert_eq!(slug("task 3 - 看板 改版"), "task-3");
        assert_eq!(branch_for("TASK-12"), "phi/task-12");
        assert_eq!(slug("!!!"), "task");
    }

    #[test]
    fn creating_a_worktree_keeps_git_status_clean() {
        let temp = repo();
        let root = temp.path().to_string_lossy().into_owned();
        let tree = ensure(&root, "TASK-1").expect("ensure").expect("worktree");
        assert!(Path::new(&tree.path).is_dir());
        assert_eq!(tree.branch, "phi/task-1");
        // `.worktrees/` 没被忽略时补一条本地忽略：仓库里不能多出未跟踪文件。
        let status = git(temp.path(), &["status", "--porcelain"]).expect("status");
        assert!(
            String::from_utf8_lossy(&status.stdout).trim().is_empty(),
            "untracked: {}",
            String::from_utf8_lossy(&status.stdout)
        );
    }

    #[test]
    fn a_second_run_reuses_the_same_tree_and_branch() {
        let temp = repo();
        let root = temp.path().to_string_lossy().into_owned();
        let first = ensure(&root, "TASK-2").expect("ensure").expect("tree");
        std::fs::write(Path::new(&first.path).join("README.md"), "changed\n").expect("write");
        let second = ensure(&root, "TASK-2").expect("ensure").expect("tree");
        assert_eq!(first, second);
        assert_eq!(
            std::fs::read_to_string(Path::new(&second.path).join("README.md")).expect("read"),
            "changed\n",
            "返工必须接着原来那棵树，不能重开一棵把改动丢了"
        );
    }

    #[test]
    fn two_task_ids_with_the_same_slug_do_not_share_a_tree() {
        let temp = repo();
        let root = temp.path().to_string_lossy().into_owned();
        // `slug` 只留字母数字，这两个 id 折成同一个 `task-9`。
        let first = ensure(&root, "TASK-9").expect("ensure").expect("tree");
        let error = ensure(&root, "TASK-9 看板改版").expect_err("must refuse");
        assert!(
            error.starts_with("worktree-owned-by-other-task"),
            "不能把别人的树交出去：{error}"
        );
        assert_eq!(
            ensure(&root, "TASK-9").expect("again").expect("tree"),
            first,
            "原主返工还是用自己那棵"
        );
    }

    #[test]
    fn removing_a_tree_clears_the_owner_mark() {
        let temp = repo();
        let root = temp.path().to_string_lossy().into_owned();
        let tree = ensure(&root, "TASK-8").expect("ensure").expect("tree");
        remove(&root, &tree.path, Some(&tree.branch)).expect("remove");
        assert!(!temp
            .path()
            .join(WORKTREES_DIR)
            .join("task-8.owner")
            .exists());
    }

    #[test]
    fn an_occupied_path_fails_instead_of_running_in_place() {
        let temp = repo();
        let root = temp.path().to_string_lossy().into_owned();
        std::fs::create_dir_all(temp.path().join(WORKTREES_DIR).join("task-3")).expect("mkdir");
        let error = ensure(&root, "TASK-3").expect_err("must refuse");
        assert!(error.starts_with("worktree-path-occupied"), "{error}");
    }

    #[test]
    fn a_plain_directory_is_not_a_git_repository() {
        let temp = tempfile::tempdir().expect("tempdir");
        let root = temp.path().to_string_lossy().into_owned();
        assert!(ensure(&root, "TASK-1").expect("ensure").is_none());
    }

    #[test]
    fn removing_a_tree_can_take_the_branch_with_it() {
        let temp = repo();
        let root = temp.path().to_string_lossy().into_owned();
        let tree = ensure(&root, "TASK-4").expect("ensure").expect("tree");
        remove(&root, &tree.path, Some(&tree.branch)).expect("remove");
        assert!(!Path::new(&tree.path).exists());
        let branches = git(temp.path(), &["branch", "--list", "phi/*"]).expect("branch");
        assert!(String::from_utf8_lossy(&branches.stdout).trim().is_empty());
    }

    #[test]
    fn removal_refuses_paths_outside_the_worktrees_dir() {
        let temp = repo();
        let root = temp.path().to_string_lossy().into_owned();
        let outside = temp.path().join("elsewhere");
        std::fs::create_dir_all(&outside).expect("mkdir");
        let error = remove(&root, &outside.to_string_lossy(), None).expect_err("must refuse");
        assert_eq!(error, "worktree-foreign-path");
        assert!(outside.is_dir());
    }

    #[test]
    fn removal_refuses_parent_dir_escapes() {
        let temp = repo();
        let root = temp.path().to_string_lossy().into_owned();
        // 字面上以 `.worktrees` 开头，展开后是 temp 之外的目录。
        let outside = temp.path().join("neighbour");
        std::fs::create_dir_all(&outside).expect("mkdir");
        let escape = format!(
            "{}/{}/../neighbour",
            temp.path().to_string_lossy(),
            WORKTREES_DIR
        );
        let error = remove(&root, &escape, None).expect_err("must refuse");
        assert_eq!(error, "worktree-foreign-path");
        assert!(outside.is_dir());
    }

    #[test]
    fn worktree_config_copies_files_symlinks_dirs_and_runs_hooks_once() {
        let temp = repo();
        let root = temp.path().to_string_lossy().into_owned();
        std::fs::write(temp.path().join(".env.local"), "SECRET=demo\n").expect("env");
        let cache = temp.path().join(".shared-cache");
        std::fs::create_dir_all(&cache).expect("cache");
        std::fs::write(cache.join("item.txt"), "cached\n").expect("item");

        let marker = temp.path().join("hook-runs.log");
        let remove_marker = temp.path().join("remove-ran.log");
        std::fs::create_dir_all(temp.path().join(".phi")).expect("phi dir");
        std::fs::write(
            temp.path().join(".phi/worktree.yml"),
            format!(
                "copyFiles:\n  - .env.local\nsymlinkDirs:\n  - .shared-cache\nafterCreate:\n  - printf '%s:%s\\n' \"$PHI_TASK_ID\" \"$PHI_WORKTREE_SLUG\" >> \"{}\"\nbeforeRemove:\n  - printf 'removed\\n' >> \"{}\"\n",
                marker.display(),
                remove_marker.display()
            ),
        )
        .expect("config");

        let tree = ensure(&root, "TASK-21").expect("ensure").expect("tree");
        let tree_path = Path::new(&tree.path);
        assert_eq!(
            std::fs::read_to_string(tree_path.join(".env.local")).expect("copied env"),
            "SECRET=demo\n"
        );
        assert_eq!(
            std::fs::read_to_string(tree_path.join(".shared-cache/item.txt")).expect("symlinked"),
            "cached\n"
        );
        assert!(std::fs::symlink_metadata(tree_path.join(".shared-cache"))
            .expect("meta")
            .file_type()
            .is_symlink());
        assert_eq!(
            std::fs::read_to_string(&marker).expect("marker"),
            "TASK-21:task-21\n"
        );

        // 返工复用同一棵树时，afterCreate 不应重复执行。
        let reused = ensure(&root, "TASK-21").expect("reuse").expect("tree");
        assert_eq!(reused, tree);
        assert_eq!(
            std::fs::read_to_string(&marker).expect("marker once"),
            "TASK-21:task-21\n"
        );

        // 拆树时应触发 beforeRemove。
        remove(&root, &tree.path, Some(&tree.branch)).expect("remove");
        assert_eq!(
            std::fs::read_to_string(&remove_marker).expect("remove marker"),
            "removed\n"
        );
    }

    #[test]
    fn failed_after_create_hook_rolls_back_worktree_and_branch() {
        let temp = repo();
        let root = temp.path().to_string_lossy().into_owned();
        std::fs::create_dir_all(temp.path().join(".phi")).expect("phi dir");
        std::fs::write(
            temp.path().join(".phi/worktree.yml"),
            "afterCreate:\n  - echo 'setup boom' >&2 && exit 7\n",
        )
        .expect("config");

        let error = ensure(&root, "TASK-22").expect_err("hook failure must abort");
        assert!(
            error.starts_with("worktree-hook-failed:hook-exit-7:"),
            "{error}"
        );
        assert!(error.contains("setup boom"), "{error}");
        assert!(
            !temp.path().join(WORKTREES_DIR).join("task-22").exists(),
            "失败的工作树必须回滚清除"
        );
        let branches = git(temp.path(), &["branch", "--list", "phi/task-22"]).expect("branch");
        assert!(
            String::from_utf8_lossy(&branches.stdout).trim().is_empty(),
            "本次新建的分支也必须一并回滚"
        );
    }

    #[test]
    fn worktree_config_blocks_path_traversal_and_symlink_escape() {
        let temp = repo();
        let outside = tempfile::tempdir().expect("outside");
        let secret = outside.path().join("secret.txt");
        std::fs::write(&secret, "top-secret").expect("secret");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&secret, temp.path().join("sneaky-link")).expect("symlink");

        let root = temp.path().to_string_lossy().into_owned();
        std::fs::create_dir_all(temp.path().join(".phi")).expect("phi dir");

        // 1) `..` 路径穿越必须被拒并回滚。
        std::fs::write(
            temp.path().join(".phi/worktree.yml"),
            "copyFiles:\n  - ../secret.txt\n",
        )
        .expect("config");
        let err = ensure(&root, "TASK-23").expect_err("traversal must be rejected");
        assert!(err.contains("path-escape-forbidden"), "{err}");
        assert!(!temp.path().join(WORKTREES_DIR).join("task-23").exists());

        // 2) 指向仓外的软链必须被 canonicalize 拦截。
        #[cfg(unix)]
        {
            std::fs::write(
                temp.path().join(".phi/worktree.yml"),
                "copyFiles:\n  - sneaky-link\n",
            )
            .expect("config");
            let err = ensure(&root, "TASK-24").expect_err("symlink escape must be rejected");
            assert!(err.contains("source-outside-repo"), "{err}");
            assert!(!temp.path().join(WORKTREES_DIR).join("task-24").exists());
        }
    }

    #[test]
    fn validate_branch_ref_rejects_flag_injection_and_traversal() {
        assert_eq!(
            validate_branch_ref("feat/pr-review-42").expect("valid"),
            "feat/pr-review-42"
        );
        for bad in [
            "",
            "   ",
            "@",
            "+main",
            ".hidden",
            "-f",
            "--upload-pack=evil",
            "/leading",
            "trailing/",
            "feat/.hidden",
            "feat/a.lock/b",
            "feat/../../etc/passwd",
            "feat@{0}",
            "branch.lock",
            "has space",
            "has:colon",
            "has~tilde",
            "yaml]break",
            "yaml{break}",
        ] {
            assert!(
                validate_branch_ref(bad).is_err(),
                "expected invalid branch ref to be rejected: {bad:?}"
            );
        }
        assert_eq!(
            validate_remote_name("upstream").expect("upstream"),
            "upstream"
        );
        assert!(validate_remote_name("-bad").is_err());
        assert!(validate_remote_name("a/b").is_err());
    }

    #[test]
    fn ensure_from_source_fetches_pr_head_and_branches_from_pr_commit_not_main() {
        let origin = tempfile::tempdir().expect("origin");
        assert!(git(origin.path(), &["init", "--bare", "-q"])
            .expect("bare init")
            .status
            .success());

        // Clone / working repo on main with commit A (using `upstream` remote to verify multi-remote resolution)
        let work = repo();
        let origin_str = origin.path().to_string_lossy().into_owned();
        assert!(
            git(work.path(), &["remote", "add", "upstream", &origin_str])
                .expect("add upstream")
                .status
                .success()
        );
        let main_head = head_commit(work.path());

        // Simulate a contributor pushing a PR branch + GitHub refs/pull/42/head to upstream
        // from a separate clone so local work repo does NOT have `feat/pr-42` checked out!
        let contributor = repo();
        assert!(git(
            contributor.path(),
            &["remote", "add", "origin", &origin_str]
        )
        .expect("contrib origin")
        .status
        .success());
        std::fs::write(contributor.path().join("pr_only.txt"), "from pr 42\n").expect("write pr");
        assert!(git(contributor.path(), &["add", "pr_only.txt"])
            .expect("add")
            .status
            .success());
        assert!(
            git(contributor.path(), &["commit", "-q", "-m", "pr 42 change"])
                .expect("commit")
                .status
                .success()
        );
        let pr_commit = head_commit(contributor.path());
        assert_ne!(pr_commit, main_head);
        assert!(git(
            contributor.path(),
            &["push", "-q", "origin", "HEAD:refs/pull/42/head"]
        )
        .expect("push pull ref")
        .status
        .success());

        let labels = vec![
            "from-bot".to_string(),
            "github:pr#42".to_string(),
            "base-branch:feat/pr-42".to_string(),
            "base-remote:upstream".to_string(),
        ];
        let (parsed_branch, parsed_remote, parsed_pr) = parse_task_git_origin(&labels);
        assert_eq!(parsed_branch.as_deref(), Some("feat/pr-42"));
        assert_eq!(parsed_remote.as_deref(), Some("upstream"));
        assert_eq!(parsed_pr, Some(42));

        let root_str = work.path().to_string_lossy().into_owned();
        let tree = ensure_from_source(
            &root_str,
            "TASK-99",
            parsed_branch.as_deref(),
            parsed_remote.as_deref(),
            parsed_pr,
        )
        .expect("ensure_from_source")
        .expect("worktree created");

        assert_eq!(tree.base, pr_commit, "diff base must match PR head OID");
        // 再次调用复用已存在的工作树时，返回的 base 仍必须保持 PR commit，不能回退到主仓 HEAD
        let reused = ensure_from_source(
            &root_str,
            "TASK-99",
            parsed_branch.as_deref(),
            parsed_remote.as_deref(),
            parsed_pr,
        )
        .expect("reuse ensure_from_source")
        .expect("reused worktree");
        assert_eq!(
            reused.base, pr_commit,
            "reused worktree base must stay on PR commit rather than main HEAD"
        );
        let pr_file = Path::new(&tree.path).join("pr_only.txt");
        assert!(
            pr_file.is_file(),
            "worktree must contain PR branch file pr_only.txt"
        );
        assert_eq!(
            std::fs::read_to_string(pr_file).expect("read pr file"),
            "from pr 42\n"
        );
    }

    #[cfg(unix)]
    #[test]
    fn sync_back_rejects_symlink_escape_outside_worktree() {
        let temp = tempfile::tempdir().expect("tempdir");
        let repo = temp.path().join("repo");
        std::fs::create_dir_all(&repo).expect("mkdir repo");
        git(&repo, &["init", "-b", "main"]).expect("git init");
        git(&repo, &["config", "user.name", "Test"]).expect("git user.name");
        git(&repo, &["config", "user.email", "t@example.com"]).expect("git user.email");
        std::fs::write(repo.join("README.md"), "ok\n").expect("write readme");
        git(&repo, &["add", "."]).expect("git add");
        git(&repo, &["commit", "-m", "init"]).expect("git commit");

        let secret = temp.path().join("secret.md");
        std::fs::write(&secret, "SECRET_DATA\n").expect("write secret");
        let wt = repo.join(".worktrees").join("task-sym");
        std::fs::create_dir_all(wt.join("backlog/tasks")).expect("mkdir tasks");
        std::os::unix::fs::symlink(&secret, wt.join("backlog/tasks/task-sym.md"))
            .expect("create symlink");

        let ws = Workspace {
            root: repo.clone(),
            dir: repo.join("backlog"),
            config: crate::tasks::document::parse_config("", "repo"),
        };
        let err = sync_back(
            &ws,
            "TASK-SYM",
            "backlog/tasks/task-sym.md",
            &wt.to_string_lossy(),
        )
        .unwrap_err();
        assert_eq!(err, "worktree-symlink-escape");
    }

    #[cfg(unix)]
    #[test]
    fn materialize_refuses_symlink_file_and_symlink_parent_outside_worktree() {
        let temp = tempfile::TempDir::new().expect("temp dir");
        let repo = temp.path().join("repo");
        std::fs::create_dir_all(repo.join("backlog/tasks")).expect("mkdir");
        let card_rel = "backlog/tasks/task-1.md";
        std::fs::write(repo.join(card_rel), "NEW_CARD_CONTENT\n").expect("write card");

        let external = temp.path().join("external.txt");
        std::fs::write(&external, "KEEP_ME\n").expect("write external");

        let ws = Workspace {
            root: repo.clone(),
            dir: repo.join("backlog"),
            config: crate::tasks::document::parse_config("", "repo"),
        };

        // Case 1: target card file itself is a symlink pointing outside the worktree.
        let wt1 = repo.join(".worktrees/task-1");
        std::fs::create_dir_all(wt1.join("backlog/tasks")).expect("mkdir wt1");
        std::os::unix::fs::symlink(&external, wt1.join(card_rel)).expect("symlink file");
        assert!(materialize(&ws, &wt1.to_string_lossy(), card_rel).is_err());
        assert_eq!(
            std::fs::read_to_string(&external).unwrap(),
            "KEEP_ME\n",
            "symlinked card file must not overwrite external target"
        );

        // Case 2: parent directory inside worktree is a symlink pointing outside.
        let external_dir = temp.path().join("ext-dir");
        std::fs::create_dir_all(&external_dir).expect("mkdir ext-dir");
        std::fs::write(external_dir.join("task-1.md"), "KEEP_DIR\n").expect("write ext");
        let wt2 = repo.join(".worktrees/task-2");
        std::fs::create_dir_all(wt2.join("backlog")).expect("mkdir wt2");
        std::os::unix::fs::symlink(&external_dir, wt2.join("backlog/tasks"))
            .expect("symlink parent dir");
        assert!(materialize(&ws, &wt2.to_string_lossy(), card_rel).is_err());
        assert_eq!(
            std::fs::read_to_string(external_dir.join("task-1.md")).unwrap(),
            "KEEP_DIR\n",
            "symlinked parent dir must not overwrite external target"
        );
    }

    #[cfg(unix)]
    #[test]
    fn ensure_and_create_from_branch_reject_symlinked_base_and_owner() {
        // Case A: `.worktrees` replaced with a symlink to an external directory.
        let temp = repo();
        let root = temp.path().to_string_lossy().into_owned();
        let ext_base = tempfile::tempdir().expect("ext base");
        std::os::unix::fs::symlink(ext_base.path(), temp.path().join(WORKTREES_DIR))
            .expect("symlink .worktrees");

        let ensure_err = ensure(&root, "TASK-BASE-SYM").unwrap_err();
        assert_eq!(ensure_err, "worktree-foreign-path");
        let create_err = create_from_branch(&root, "main", "from-sym").unwrap_err();
        assert_eq!(create_err, "worktree-foreign-path");
        assert_eq!(
            std::fs::read_dir(ext_base.path())
                .expect("read ext")
                .count(),
            0,
            "external directory must stay empty"
        );

        // Case B: symlinked `.owner` on an existing registered worktree.
        let temp2 = repo();
        let root2 = temp2.path().to_string_lossy().into_owned();
        let ext_file_dir = tempfile::tempdir().expect("ext owner dir");
        let ext_owner = ext_file_dir.path().join("owner.txt");
        std::fs::write(&ext_owner, "KEEP_OWNER").expect("write ext owner");

        let _tree = ensure(&root2, "TASK-OWN").expect("ensure").expect("tree");
        let owner_path = temp2.path().join(WORKTREES_DIR).join("task-own.owner");
        std::fs::remove_file(&owner_path).expect("rm owner");
        std::os::unix::fs::symlink(&ext_owner, &owner_path).expect("symlink owner");

        let err = ensure(&root2, "TASK-OWN").unwrap_err();
        assert_eq!(err, "worktree-foreign-path");
        assert_eq!(
            std::fs::read_to_string(&ext_owner).expect("read ext owner"),
            "KEEP_OWNER",
            "symlinked .owner must not be overwritten"
        );

        // Case C: pre-existing symlinked `.owner` before creating a new worktree.
        let new_owner_path = temp2.path().join(WORKTREES_DIR).join("task-new.owner");
        std::os::unix::fs::symlink(&ext_owner, &new_owner_path).expect("symlink new owner");
        let err_new = ensure(&root2, "TASK-NEW").unwrap_err();
        assert_eq!(err_new, "worktree-foreign-path");
        assert_eq!(
            std::fs::read_to_string(&ext_owner).expect("read ext owner"),
            "KEEP_OWNER",
            "pre-existing symlinked .owner must not be overwritten"
        );
        assert!(
            !temp2.path().join(WORKTREES_DIR).join("task-new").exists(),
            "failed symlinked owner check must not create worktree"
        );
    }
}
