//! 「这次任务到底交付了什么」——从卡片正文里抽结果摘要与产物清单。
//!
//! 看板以前只显示过程信息（谁在跑、第几次、退出码），用户要的东西埋在几百字
//! 执行日志里。约定很简单，写在派发指令里：
//!
//! ```markdown
//! ## 结果
//!
//! 一句话说明交付了什么。
//!
//! ## 产物
//!
//! - `daily/2026-11-17.md` — 今天的新闻简报
//! - https://example.com/report 在线版本
//! ```
//!
//! 老卡片没有这两个段落：退一步把 `## Conclusion` 当结果摘要，仍然好过只显示
//! 运行状态。产物清单只从「产物」段落里取，不从整篇正文里猜——把一句普通正文
//! 认成文件路径，比少列一个产物更糟。

use std::path::{Component, Path, PathBuf};

use super::frontmatter::sections;

/// 结果摘要的段落标题，按优先级排列。
const RESULT_TITLES: [&str; 6] = [
    "结果",
    "结果说明",
    "交付结果",
    "Outcome",
    "Result",
    "Results",
];
/// 老卡片常用的收尾段落。只在没有上面的结果段落时兜底。
const FALLBACK_RESULT_TITLES: [&str; 3] = ["Conclusion", "结论", "总结"];
/// 产物清单的段落标题。
const ARTIFACT_TITLES: [&str; 6] = [
    "产物",
    "交付物",
    "产物与结果",
    "Artifacts",
    "Deliverables",
    "Output",
];

/// 一条产物。`label` 是给人看的名字，`path` 是卡片里写的原始路径或链接。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ArtifactRef {
    pub label: String,
    pub path: String,
    /// 卡片里用反引号或 markdown 链接明确写出的路径，而不是一句看起来像路径的正文。
    pub explicit: bool,
}

fn matches_title(title: &str, candidates: &[&str]) -> bool {
    let title = title.trim();
    candidates
        .iter()
        .any(|candidate| title.eq_ignore_ascii_case(candidate))
}

/// 结果摘要连同它来自哪一段。
///
/// 调用方要按**这一个**标题去重，而不是按「所有可能是结果的标题」：卡片里同时
/// 有 `## 结果` 和 `## Conclusion` 时，后者是过程记录，不该跟着被删掉。
pub fn outcome_section(body: &str) -> Option<(String, String)> {
    let sections = sections(body);
    for titles in [&RESULT_TITLES[..], &FALLBACK_RESULT_TITLES[..]] {
        if let Some(section) = sections
            .iter()
            .find(|section| matches_title(&section.title, titles))
        {
            let text = section.body.trim();
            if !text.is_empty() {
                return Some((section.title.clone(), text.to_string()));
            }
        }
    }
    None
}

/// 这一段是不是产物清单（详情页会单独渲染成文件列表，正文里不再重复）。
pub fn is_artifact_section(title: &str) -> bool {
    matches_title(title, &ARTIFACT_TITLES)
}

/// 产物清单：先认产物段落里的列表项与链接，产物段是空的再退回结果段落。
///
/// 退回的那一步只认**反引号里写明的路径/链接**：worker 会在结果里用 `` `x.md` ``
/// 点名自己交付了什么，那是用户真正要拿走的东西。产物段是 worker 按约定写的
/// 正式清单，有它就只用它，免得把正文里顺口提到的文件名也混进来。
pub fn artifacts(body: &str) -> Vec<ArtifactRef> {
    let mut found = collect(body, &ARTIFACT_TITLES, false);
    if found.is_empty() {
        found = collect(body, &RESULT_TITLES, true);
        // 老卡片只有 `## Conclusion`：它同样是人写的结果说明。
        if found.is_empty() {
            found = collect(body, &FALLBACK_RESULT_TITLES, true);
        }
    }
    if found.len() > MAX_ARTIFACTS {
        log::warn!(
            "task artifacts truncated: found={} limit={MAX_ARTIFACTS}",
            found.len()
        );
        found.truncate(MAX_ARTIFACTS);
    }
    found
}

/// 按给定标题挑段落，取每段里的产物行。
/// `strict` 为真时只认反引号写明的路径——结果段落是叙述，不是清单。
fn collect(body: &str, titles: &[&str], strict: bool) -> Vec<ArtifactRef> {
    let mut found: Vec<ArtifactRef> = Vec::new();
    for section in sections(body) {
        if !matches_title(&section.title, titles) {
            continue;
        }
        for line in section.body.lines() {
            let parsed = if strict {
                mentioned_path(line)
            } else {
                parse_line(line)
            };
            let Some(artifact) = parsed else {
                continue;
            };
            if found.iter().any(|item| item.path == artifact.path) {
                continue;
            }
            found.push(artifact);
        }
    }
    found
}

/// 一张卡最多列这么多产物：再多也不适合放在详情抽屉里看。
pub const MAX_ARTIFACTS: usize = 20;
const MAX_PATH_CHARS: usize = 512;

/// 结果段落里的兜底取法：整行里第一个反引号写明的路径或链接。
///
/// 结论是给人读的叙述（`- 新增根目录 `x.md`，收录 7 条新闻`），不是清单，
/// 所以这里不要求列表标记，也不拿后面的说明当标签——只认反引号里那个路径。
fn mentioned_path(line: &str) -> Option<ArtifactRef> {
    let trimmed = line.trim();
    let start = trimmed.find('`')?;
    let after = &trimmed[start + 1..];
    let end = after.find('`')?;
    let path = &after[..end];
    let label = after[end + 1..]
        .trim()
        .trim_start_matches(['，', ',', '。', '；', ';', '—', '-', ':', '：', ' '])
        .trim()
        .to_string();
    build(label, path, true)
}

fn parse_line(line: &str) -> Option<ArtifactRef> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    // 只要列表项；正文里顺手写的一句话不算产物。
    let rest = strip_list_marker(trimmed)?;

    // `[名字](路径)`
    if let Some(open) = rest.find("](") {
        if rest.starts_with('[') {
            let label = rest[1..open].trim().to_string();
            let after = &rest[open + 2..];
            let path = after.split(')').next()?.trim();
            return build(label, path, true);
        }
    }
    // `` `路径` — 说明 ``
    if let Some(start) = rest.find('`') {
        let after = &rest[start + 1..];
        if let Some(end) = after.find('`') {
            let path = &after[..end];
            let label = after[end + 1..]
                .trim()
                .trim_start_matches(['—', '-', ':', '：', ' '])
                .trim()
                .to_string();
            return build(label, path, true);
        }
    }
    // `路径 — 说明` / `路径：说明` / 只有路径
    let (path, label) = split_description(rest);
    build(label.to_string(), path, false)
}

fn strip_list_marker(line: &str) -> Option<&str> {
    let rest = line
        .strip_prefix("- ")
        .or_else(|| line.strip_prefix("* "))
        .or_else(|| line.strip_prefix("+ "));
    if let Some(rest) = rest {
        return Some(rest.trim());
    }
    // `1. path`
    let digits = line.chars().take_while(char::is_ascii_digit).count();
    if digits > 0 {
        let rest = &line[digits..];
        if let Some(rest) = rest.strip_prefix(". ") {
            return Some(rest.trim());
        }
    }
    None
}

fn split_description(value: &str) -> (&str, &str) {
    for separator in [" — ", " – ", " - ", "：", ": "] {
        if let Some((path, label)) = value.split_once(separator) {
            return (path.trim(), label.trim());
        }
    }
    (value.trim(), "")
}

fn build(label: String, path: &str, explicit: bool) -> Option<ArtifactRef> {
    let path = path.trim().trim_matches('`').trim_matches('"').trim();
    if path.is_empty() || path.chars().count() > MAX_PATH_CHARS || path.contains('\n') {
        return None;
    }
    if is_url(path) {
        let label = if label.is_empty() {
            path.to_string()
        } else {
            label
        };
        return Some(ArtifactRef {
            label,
            path: path.to_string(),
            explicit,
        });
    }
    // 路径里带空白又没加反引号时基本是一句话，不当产物。用反引号明确写出来的
    // 不受这条限：文件名本身就可以有空格（`今日AI新闻简报 2026-11-17.md`）。
    if path.contains(char::is_whitespace) && !explicit {
        return None;
    }
    if path.starts_with('/') || path.contains("..") {
        return None;
    }
    if !path.contains('.') && !path.contains('/') {
        return None;
    }
    let label = if label.is_empty() {
        Path::new(path)
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_string())
    } else {
        label
    };
    Some(ArtifactRef {
        label,
        path: path.to_string(),
        explicit,
    })
}

fn is_url(path: &str) -> bool {
    path.starts_with("http://") || path.starts_with("https://")
}

/// 把产物路径落到磁盘上：在仓库（或其校验后的独立工作树）里的文件给出大小，
/// 找不到就如实标 `exists=false`。
///
/// 路径来自卡片正文（不可信输入），所以这里只 stat，不读内容；越出仓库的路径
/// 一律拒绝，避免把工作区外的文件状态当看板信息展示出来。
#[cfg_attr(not(test), allow(dead_code))]
pub fn resolve(root: &Path, refs: &[ArtifactRef]) -> Vec<super::model::TaskArtifact> {
    resolve_with_worktree(root, None, refs)
}

/// 同 [`resolve`]，但当主仓库下找不到时允许回退到任务自己的独立工作树（必须位于 `root` 内）。
pub fn resolve_with_worktree(
    root: &Path,
    worktree: Option<&str>,
    refs: &[ArtifactRef],
) -> Vec<super::model::TaskArtifact> {
    let wt_dir = safe_worktree_dir(root, worktree);
    refs.iter()
        .map(|artifact| {
            let url = is_url(&artifact.path).then(|| artifact.path.clone());
            let size = if url.is_some() {
                None
            } else {
                resolve_file_in_bases(root, wt_dir.as_deref(), &artifact.path)
                    .and_then(|path| std::fs::metadata(path).ok())
                    .filter(|meta| meta.is_file())
                    .map(|meta| meta.len())
            };
            super::model::TaskArtifact {
                label: artifact.label.clone(),
                path: artifact.path.clone(),
                exists: url.is_some() || size.is_some(),
                size,
                url,
            }
        })
        .collect()
}

fn safe_worktree_dir(root: &Path, worktree: Option<&str>) -> Option<PathBuf> {
    let raw = worktree?.trim();
    if raw.is_empty() {
        return None;
    }
    let dir = resolve_inside(root, raw)?;
    let wt_base = normalize(&root.join(".worktrees"))?;
    let real_base = wt_base.canonicalize().ok()?;
    let real_dir = dir.canonicalize().ok()?;
    if !real_dir.starts_with(&real_base) || real_dir == real_base {
        return None;
    }
    real_dir.is_dir().then_some(real_dir)
}

fn resolve_file_in_bases(root: &Path, worktree: Option<&Path>, path: &str) -> Option<PathBuf> {
    if let Some(p) = resolve_inside(root, path) {
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(wt) = worktree {
        if let Some(p) = resolve_inside(wt, path) {
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

/// 仓库内的**已存在文件**，用于「在文件管理器中显示」与产物预览。
///
/// 卡片正文里的产物路径是不可信输入，这里除了越界检查还要确认它真的存在：
/// 把一个不存在的路径交给系统，只会弹一个没有意义的错误。
#[cfg_attr(not(test), allow(dead_code))]
pub fn within_workspace(root: &Path, path: &str) -> Result<PathBuf, String> {
    within_workspace_or_worktree(root, None, path)
}

/// 同 [`within_workspace`]，但允许回退到位于 `root` 内的任务工作树目录。
pub fn within_workspace_or_worktree(
    root: &Path,
    worktree: Option<&str>,
    path: &str,
) -> Result<PathBuf, String> {
    let wt_dir = safe_worktree_dir(root, worktree);
    let in_root = resolve_inside(root, path);
    let in_wt = wt_dir.as_deref().and_then(|wt| resolve_inside(wt, path));
    if in_root.is_none() && in_wt.is_none() {
        return Err("invalid-artifact".into());
    }
    if let Some(p) = in_root.filter(|p| p.is_file()) {
        return Ok(p);
    }
    if let Some(p) = in_wt.filter(|p| p.is_file()) {
        return Ok(p);
    }
    Err("artifact-not-found".into())
}

/// 仓库内的绝对路径 / 相对路径，超出仓库一律 `None`。
fn resolve_inside(root: &Path, path: &str) -> Option<PathBuf> {
    let candidate = Path::new(path);
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        root.join(candidate)
    };
    let normalized = normalize(&joined)?;
    let normalized_root = normalize(root)?;
    if !normalized.starts_with(&normalized_root) {
        return None;
    }
    // 词法上在仓库内还不够：仓库里可以有一个指向外部的软链接，`a/link.md`
    // 和 `../secret.md` 看一眼没区别。能规范化就再比一次真实路径；文件不存在时
    // `canonicalize` 会失败，那一路照旧交给调用方按「文件不存在」处理。
    match (normalized.canonicalize(), normalized_root.canonicalize()) {
        (Ok(real), Ok(real_root)) => real.starts_with(&real_root).then_some(real),
        _ => Some(normalized),
    }
}

/// 消掉 `.` 与 `..`，不访问文件系统（`canonicalize` 会要求文件已经存在）。
fn normalize(path: &Path) -> Option<PathBuf> {
    let mut output = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !output.pop() {
                    return None;
                }
            }
            other => output.push(other.as_os_str()),
        }
    }
    Some(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn outcome(body: &str) -> Option<String> {
        outcome_section(body).map(|(_, text)| text)
    }

    const CARD: &str = "## Description\n\n做点事。\n\n## 结果\n\n整理出 7 条新闻，附来源。\n\n## 产物\n\n- `daily/2026-11-17.md` — 今日简报\n- [在线版本](https://example.com/report)\n- 见上面的说明\n\n## 执行记录\n\n跑了 3 分钟。\n";

    #[test]
    fn the_outcome_prefers_the_dedicated_section() {
        assert_eq!(outcome(CARD).as_deref(), Some("整理出 7 条新闻，附来源。"));
    }

    #[test]
    fn old_cards_fall_back_to_the_conclusion() {
        let body = "## Description\n\nx\n\n## Conclusion\n\n做完了，产物是 a.md。\n";
        assert_eq!(outcome(body).as_deref(), Some("做完了，产物是 a.md。"));
        // 被当成结果的那一段要能被准确指出来，正文才知道去重哪一段。
        assert_eq!(
            outcome_section(body).map(|(title, _)| title).as_deref(),
            Some("Conclusion")
        );
    }

    #[test]
    fn artifacts_come_only_from_the_artifact_section() {
        let items = artifacts(CARD);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].path, "daily/2026-11-17.md");
        assert_eq!(items[0].label, "今日简报");
        assert_eq!(items[1].path, "https://example.com/report");
        assert_eq!(items[1].label, "在线版本");
    }

    #[test]
    fn prose_is_not_mistaken_for_an_artifact() {
        let body = "## 产物\n\n- 这一轮没有生成文件\n- run tests\n";
        assert!(artifacts(body).is_empty());
    }

    #[test]
    fn paths_outside_the_repository_are_not_resolved() {
        let temp = tempfile::tempdir().unwrap();
        let refs = vec![
            ArtifactRef {
                label: "inside".into(),
                path: "report.md".into(),
                explicit: true,
            },
            ArtifactRef {
                label: "escape".into(),
                path: "../secret.md".into(),
                explicit: true,
            },
        ];
        std::fs::write(temp.path().join("report.md"), "hi").unwrap();
        let resolved = resolve(temp.path(), &refs);
        assert!(resolved[0].exists);
        assert_eq!(resolved[0].size, Some(2));
        assert!(!resolved[1].exists);
    }

    /// 仓库里可能藏着指向外部的软链接：词法检查看不出越界，规范化后必须拦住，
    /// 否则卡片正文写一个 `link.md` 就能让「在文件管理器中显示」打开工作区外的文件。
    #[cfg(unix)]
    #[test]
    fn a_symlink_escaping_the_repository_is_refused() {
        let temp = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let secret = outside.path().join("secret.md");
        std::fs::write(&secret, "top secret").unwrap();
        std::os::unix::fs::symlink(&secret, temp.path().join("link.md")).unwrap();
        assert_eq!(
            within_workspace(temp.path(), "link.md").unwrap_err(),
            "invalid-artifact"
        );
        let refs = vec![ArtifactRef {
            label: "link".into(),
            path: "link.md".into(),
            explicit: true,
        }];
        let resolved = resolve(temp.path(), &refs);
        assert!(!resolved[0].exists, "软链接不应被当成仓库内的产物");
        assert_eq!(resolved[0].size, None);
    }

    #[test]
    fn revealing_requires_a_file_inside_the_repository() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::write(temp.path().join("a.md"), "x").unwrap();
        assert!(within_workspace(temp.path(), "a.md").is_ok());
        assert_eq!(
            within_workspace(temp.path(), "missing.md").unwrap_err(),
            "artifact-not-found"
        );
        assert_eq!(
            within_workspace(temp.path(), "../a.md").unwrap_err(),
            "invalid-artifact"
        );
    }

    #[test]
    fn duplicate_artifacts_are_listed_once() {
        let body = "## 产物\n\n- a.md\n- a.md\n- b.md\n";
        assert_eq!(artifacts(body).len(), 2);
    }

    /// worker 没写「产物」段、只在结论里用反引号点名了文件：那份文件就是用户
    /// 要拿走的东西，不能因为少写一个段落就让产物栏空着。
    #[test]
    fn a_file_named_in_the_outcome_count_is_still_an_artifact() {
        let body = "## Conclusion\n\n**本轮改动：**\n- 新增根目录 `今日AI新闻简报-2026-11-17.md`，收录 7 条新闻。\n- 未改动其他任务卡。\n";
        let items = artifacts(body);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].path, "今日AI新闻简报-2026-11-17.md");
        // 兜底只认反引号点名的路径，正文里顺口说的「跑了一圈」不算。
        assert_eq!(items[0].label, "收录 7 条新闻。");
    }

    /// 用线上那张真实卡片验证：worker 只写了 `## Conclusion`，产物藏在「本轮改动」里。
    #[test]
    fn the_live_card_is_verified_against_its_own_text() {
        let body = "## Description\n\n按可逆假设自主推进。\n\n## Acceptance Criteria\n\n- [x] 生成简报。\n\n## Conclusion\n\n2026-11-17 01:45 执行完成。\n\n**本轮改动：**\n- 新增根目录 `今日AI新闻简报-2026-11-17.md`，收录 7 条互不重复新闻。\n- 未改动其他任务卡和历史简报。\n";
        let items = artifacts(body);
        assert_eq!(items.len(), 1, "got {items:?}");
        assert_eq!(items[0].path, "今日AI新闻简报-2026-11-17.md");
    }

    #[test]
    fn prose_in_the_outcome_is_not_mistaken_for_an_artifact() {
        let body = "## 结果\n\n做完了。产物是 a.md，另外 3 条新闻见上面的说明。\n";
        assert!(artifacts(body).is_empty());
    }

    #[test]
    fn a_real_artifact_section_wins_over_the_outcome() {
        let body = "## 结果\n\n另见 `随手提到.md`。\n\n## 产物\n\n- `正式的.md` — 要交付的那个\n";
        let items = artifacts(body);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].path, "正式的.md");
    }

    #[test]
    fn an_empty_artifact_section_falls_back_to_the_outcome() {
        let body = "## 结果\n\n产出 `x.md`。\n\n## 产物\n\n无产物\n";
        let items = artifacts(body);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].path, "x.md");
    }

    #[test]
    fn resolve_and_within_workspace_fall_back_to_validated_worktree() {
        let root_dir = tempfile::tempdir().unwrap();
        let outside_dir = tempfile::tempdir().unwrap();
        let wt_dir = root_dir.path().join(".worktrees/task-3");
        std::fs::create_dir_all(wt_dir.join("backlog/reports")).unwrap();
        std::fs::write(wt_dir.join("backlog/reports/gap.md"), "# gap").unwrap();
        std::fs::write(root_dir.path().join("main.md"), "# main").unwrap();
        std::fs::write(outside_dir.path().join("secret.md"), "nope").unwrap();

        let refs = vec![
            ArtifactRef {
                label: "gap".into(),
                path: "backlog/reports/gap.md".into(),
                explicit: true,
            },
            ArtifactRef {
                label: "main".into(),
                path: "main.md".into(),
                explicit: true,
            },
        ];
        // 无 worktree 时 worktree-only 报告找不到
        let without_wt = resolve(root_dir.path(), &refs);
        assert!(!without_wt[0].exists);
        assert!(without_wt[1].exists);

        // 带合法 worktree 后二者均可见
        let wt_str = wt_dir.to_string_lossy().into_owned();
        let with_wt = resolve_with_worktree(root_dir.path(), Some(&wt_str), &refs);
        assert!(with_wt[0].exists);
        assert_eq!(with_wt[0].size, Some(5));
        assert!(with_wt[1].exists);

        assert!(within_workspace_or_worktree(
            root_dir.path(),
            Some(&wt_str),
            "backlog/reports/gap.md"
        )
        .is_ok());

        // 仓库外 worktree 与 ../ 越界必须拒绝
        let outside_str = outside_dir.path().to_string_lossy().into_owned();
        let escaped = resolve_with_worktree(
            root_dir.path(),
            Some(&outside_str),
            &[ArtifactRef {
                label: "secret".into(),
                path: "secret.md".into(),
                explicit: true,
            }],
        );
        assert!(!escaped[0].exists);
        assert!(
            within_workspace_or_worktree(root_dir.path(), Some(&wt_str), "../secret.md").is_err()
        );
    }
}
