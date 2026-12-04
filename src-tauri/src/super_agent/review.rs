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

use std::path::Path;

use serde::Serialize;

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

/// 只排除两类路径：卡片目录（机器写的）与工作树目录自身（永远不会进 diff，
/// 但显式排除一次更稳）。
fn exclude_pathspecs(card_file: &str) -> Vec<String> {
    let mut excludes = vec![":(exclude).worktrees".to_string()];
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
        let added = std::fs::read_to_string(dir.join(path))
            .map(|content| content.lines().count() as i64)
            // 二进制 / 读不了：行数记 0，文件本身仍然列出来。
            .unwrap_or(0);
        files.push(DiffFile {
            path: path.to_string(),
            added,
            deleted: 0,
            untracked: true,
        });
    }
    files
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
    let mut inside = false;
    for line in body.lines() {
        let trimmed = line.trim();
        if !inside {
            if trimmed.eq_ignore_ascii_case("```phi-verify") {
                inside = true;
            }
            continue;
        }
        if trimmed.starts_with("```") {
            inside = false;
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
        let status = parts.next().unwrap_or_default();
        let note = parts.next().unwrap_or_default();
        out.push(crate::super_agent::model::VerifyCommand {
            command: clean_command(command),
            status: normalize_status(status),
            note: note.to_string(),
        });
    }
    out
}

fn parse_evidence_section(body: &str) -> Vec<crate::super_agent::model::VerifyCommand> {
    let mut out = Vec::new();
    let mut inside = false;
    for line in body.lines() {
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
    let path = tree.join(&note.file);
    let content = std::fs::read_to_string(path).ok()?;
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
}
