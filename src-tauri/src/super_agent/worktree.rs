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

use std::path::{Path, PathBuf};
use std::process::Command;

use crate::tasks::document::Workspace;

/// 分支名前缀。清理时只删这个前缀的分支，别人的一律不碰。
const BRANCH_PREFIX: &str = "phi/";
/// 工作树目录，放在仓库内但被忽略，方便「在文件管理器中打开」。
const WORKTREES_DIR: &str = ".worktrees";

/// 一棵已经就绪的工作树。
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Worktree {
    /// 绝对路径。
    pub path: String,
    pub branch: String,
    /// 开树那一刻仓库 HEAD。审阅 diff 以它为基线（R-RV-6）：
    /// 拿工作区当前状态当基线，人一边看一边就会被别的改动污染。
    pub base: String,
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
fn head_commit(repo: &Path) -> String {
    let Ok(output) = git(repo, &["rev-parse", "HEAD"]) else {
        return String::new();
    };
    if !output.status.success() {
        return String::new();
    }
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

pub(crate) fn git(dir: &Path, args: &[&str]) -> Result<std::process::Output, String> {
    // 无人值守：git 一旦弹认证提示就会卡住整轮派发。
    Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|error| format!("git-unavailable:{error}"))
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

/// 记这棵树的目录名属于哪张卡。放在 `<仓库>/.worktrees/` 下而不是树里：
/// 树里多一个未跟踪文件，`git status` 就不干净了。
fn owner_path(repo: &Path, task_id: &str) -> PathBuf {
    repo.join(WORKTREES_DIR)
        .join(format!("{}.owner", slug(task_id)))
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
pub(crate) fn ensure(root: &str, task_id: &str) -> Result<Option<Worktree>, String> {
    let Some(repo) = repository_root(root)? else {
        return Ok(None);
    };
    let branch = branch_for(task_id);
    let base = head_commit(&repo);
    let dir = repo.join(WORKTREES_DIR).join(slug(task_id));
    let path = dir.to_string_lossy().into_owned();
    let owner = owner_path(&repo, task_id);
    ignore_worktrees_dir(&repo);

    if dir.is_dir() {
        if !registered(&repo, &dir) {
            // 目录在、登记没了：多数是手工删过或仓库被移动过。剪掉失效登记再判。
            let _ = git(&repo, &["worktree", "prune"]);
        }
        if registered(&repo, &dir) {
            if let Ok(previous) = std::fs::read_to_string(&owner) {
                let previous = previous.trim();
                if !previous.is_empty() && previous != task_id.trim() {
                    return Err(format!("worktree-owned-by-other-task:{previous}"));
                }
            }
            // 老版本的树没有主人标记：写上一份，下次就能比对。
            let _ = std::fs::write(&owner, task_id.trim());
            return Ok(Some(Worktree { path, branch, base }));
        }
        return Err(format!("worktree-path-occupied:{path}"));
    }
    if dir.exists() {
        return Err(format!("worktree-path-occupied:{path}"));
    }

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
        args.push(branch.clone());
    }
    args.push(path.clone());
    if branch_exists {
        // 上次的运行留了这个分支（配置要求保留），返工就接着它干。
        args.push(branch.clone());
    } else {
        args.push("HEAD".into());
    }
    let borrowed: Vec<&str> = args.iter().map(String::as_str).collect();
    let output = git(&repo, &borrowed)?;
    if !output.status.success() {
        return Err(format!("worktree-create-failed:{}", stderr(&output)));
    }
    let _ = std::fs::write(&owner, task_id.trim());
    Ok(Some(Worktree { path, branch, base }))
}

/// 把主工作区的卡片与 backlog 配置带进工作树。
///
/// `backlog/` 通常不在版本里（Backlog.md 的布局本就是这样），所以新检出的一棵树
/// 里没有这张卡。不带进去，worker 会读不到卡、也写不出结论。
pub(crate) fn materialize(workspace: &Workspace, worktree: &str, file: &str) -> Result<(), String> {
    let source = workspace.root.join(file);
    if !source.is_file() {
        return Err("card-missing".into());
    }
    let tree = Path::new(worktree);
    copy_file(&source, &tree.join(file))?;

    let relative = workspace
        .dir
        .strip_prefix(&workspace.root)
        .map_err(|_| "no-backlog".to_string())?;
    let config = workspace.dir.join("config.yml");
    if config.is_file() {
        copy_file(&config, &tree.join(relative).join("config.yml"))?;
    }
    // 自定义目录时仓库根还有一份 `backlog.config.yml` 指向真实目录。
    for name in ["backlog.config.yml", "backlog.config.yaml"] {
        let file = workspace.root.join(name);
        if file.is_file() {
            copy_file(&file, &tree.join(name))?;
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
    let target = Path::new(worktree).join(file);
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
    // `git rev-parse --show-toplevel` 给的是真实路径（macOS 上 `/var` 会变成
    // `/private/var`），而卡片里存的是当时写进去的那个前缀。两边都按「最近一个
    // 存在的祖先」归一一次再比，否则临时目录建出来的仓会永远比不中。
    resolve_nearest(&dir).starts_with(resolve_nearest(&repo.join(WORKTREES_DIR)))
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
pub(crate) fn remove(root: &str, path: &str, branch: Option<&str>) -> Result<(), String> {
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
    if !dir.starts_with(&base) {
        return Err("worktree-foreign-path".into());
    }
    // 目录已经存在时再比一次真实路径：符号链接等也能把 `starts_with` 骗过去。
    if let (Ok(real_dir), Ok(real_base)) = (dir.canonicalize(), base.canonicalize()) {
        if !real_dir.starts_with(&real_base) {
            return Err("worktree-foreign-path".into());
        }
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

fn copy_file(source: &Path, target: &Path) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    std::fs::copy(source, target)
        .map(|_| ())
        .map_err(|error| format!("worktree-copy-failed:{error}"))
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
}
