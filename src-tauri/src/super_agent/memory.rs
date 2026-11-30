//! 每个智能体在每个仓库里的一份长期记忆（R-MEM）。
//!
//! 两份文件，都是纯 markdown，放在仓库内可版本管理的位置：
//!
//! - `.phi/agents/<智能体 id>/persona.md`：稳定的做事风格与边界，人写；
//! - `.phi/agents/<智能体 id>/memory.md`：累积的经验，运行结束后追加，人也能删。
//!
//! 四条约定：
//!
//! 1. **注入带出处**（R-MEM-2）。拼进提示词时标明「来自 persona.md / memory.md」，
//!    否则人分不清哪句话是智能体定义里的、哪句话是上次踩坑记下来的。
//! 2. **有上限**（R-MEM-4）。`memory.md` 超过上限时，把最旧的条目搬到
//!    `memory.archive.md`，不是直接截断——截断会切掉一个句子的后半段。
//! 3. **不参与验收**（R-MEM-5）。记忆只进提示词，不读进任何判定分支。
//! 4. **写不进去不影响运行**。记忆是加分项，磁盘满、目录只读都不该让一次运行失败。

use std::path::{Path, PathBuf};

/// 记忆目录相对仓库根的位置。放进仓库是为了能随代码一起提交与 review。
const MEMORY_DIR: &str = ".phi/agents";
/// 归档文件的名字。
const ARCHIVE: &str = "memory.archive.md";
const MEMORY: &str = "memory.md";
const PERSONA: &str = "persona.md";

/// 智能体 id → 目录名。只保留字母数字（含中日韩文字）与 `-`、`_`，其余折成 `-`。
///
/// 两条都是硬要求：id 来自界面输入，不能变成路径穿越；不同 id 也不能落到同一个
/// 目录——id 允许中文与下划线（见 `agents::RouterAgent::validate`），只留 ASCII
/// 会把所有中文名的智能体一起折成 `agent`，让它们共用一份 persona.md / memory.md。
pub(crate) fn slug(agent_id: &str) -> String {
    let mut out = String::new();
    for ch in agent_id.trim().chars() {
        if ch.is_alphanumeric() {
            out.extend(ch.to_lowercase());
        } else if ch == '_' {
            out.push('_');
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "agent".into()
    } else {
        trimmed
    }
}

pub(crate) fn dir(root: &str, agent_id: &str) -> PathBuf {
    Path::new(root).join(MEMORY_DIR).join(slug(agent_id))
}

pub(crate) fn read_persona(root: &str, agent_id: &str) -> Option<String> {
    let text = std::fs::read_to_string(dir(root, agent_id).join(PERSONA)).ok()?;
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

/// 读 `memory.md`（不截断）。注入时按上限取尾部，见 [`injection`]。
pub(crate) fn read_memory(root: &str, agent_id: &str) -> Option<String> {
    let text = std::fs::read_to_string(dir(root, agent_id).join(MEMORY)).ok()?;
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

pub(crate) fn write_persona(root: &str, agent_id: &str, text: &str) -> Result<(), String> {
    write_file(&dir(root, agent_id).join(PERSONA), text)
}

/// 拼进派发提示词的那一段（R-MEM-2）。
///
/// 没有记忆文件时返回 `None`：给 worker 塞一段「（没有记忆）」只是噪声。
/// `limit` 是 `memory.md` 的字符上限，超出时保留**最新的**部分——旧的已经归档，
/// 还能从 `memory.archive.md` 里翻。
pub(crate) fn injection(root: &str, agent_id: &str, limit: usize) -> Option<String> {
    let persona = read_persona(root, agent_id);
    let memory = read_memory(root, agent_id);
    let mut out = String::new();
    if let Some(persona) = persona {
        out.push_str(
            "\n\n以下是这个智能体的 persona.md（稳定风格与边界，与上方的角色定义不重复）：\n",
        );
        out.push_str(&persona);
    }
    if limit > 0 {
        if let Some(memory) = memory {
            let tail = tail_within(&memory, limit);
            if !tail.trim().is_empty() {
                out.push_str(
                    "\n\n以下是这个智能体在这个项目里累积的 memory.md（过去踩过的坑与约定；\
                     它是经验，不是本次任务的验收标准）：\n",
                );
                out.push_str(&tail);
                out.push('\n');
            }
        }
    }
    (!out.is_empty()).then_some(out)
}

/// 从尾部截出不超过 `limit` 个字符的一段，并且尽量从条目边界开始。
fn tail_within(text: &str, limit: usize) -> String {
    let count = text.chars().count();
    if count <= limit {
        return text.to_string();
    }
    let skip = count - limit;
    let tail: String = text.chars().skip(skip).collect();
    // 切在半个条目上会读成一句没头没尾的话：往后挪到最近的 `## ` 标题。
    match tail.find("\n## ") {
        Some(index) => tail[index + 1..].to_string(),
        None => tail,
    }
}

/// 一条要追加的经验。
pub(crate) struct Lesson<'a> {
    /// 来源卡片 id，写进条目里便于回查。
    pub task_id: &'a str,
    /// 这一轮学到了什么。多行会被逐一缩进成列表项。
    pub text: &'a str,
}

/// 追加一条经验，并在超限时把最旧的条目归档（R-MEM-3/4）。
///
/// 返回写入后的 `memory.md` 全文，调用方可以据此记日志。
pub(crate) fn append(
    root: &str,
    agent_id: &str,
    lesson: &Lesson<'_>,
    limit: usize,
) -> Result<String, String> {
    let directory = dir(root, agent_id);
    std::fs::create_dir_all(&directory).map_err(|error| format!("memory-dir:{error}"))?;
    let path = directory.join(MEMORY);
    let current = std::fs::read_to_string(&path).unwrap_or_default();
    // 文件头单独一行：归档按 `## ` 切块，第一块永远是头，不能是「最旧的那条经验」，
    // 否则最旧的一条会被当成头永远留着，归档里永远看不到它（R-MEM-4）。
    let mut next = if current.trim().is_empty() {
        "# memory\n".to_string()
    } else {
        current.clone()
    };
    if !next.trim().is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    next.push_str(&format!(
        "\n## {} · {}\n",
        chrono::Local::now().format("%Y-%m-%d"),
        lesson.task_id
    ));
    for line in lesson.text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        next.push_str("- ");
        next.push_str(line);
        next.push('\n');
    }

    let (kept, archived) = split_for_limit(&next, limit);
    write_file(&path, &kept)?;
    if !archived.trim().is_empty() {
        let archive_path = directory.join(ARCHIVE);
        let mut previous = std::fs::read_to_string(&archive_path).unwrap_or_default();
        if !previous.is_empty() && !previous.ends_with('\n') {
            previous.push('\n');
        }
        previous.push_str(&archived);
        write_file(&archive_path, &previous)?;
    }
    Ok(kept)
}

/// 按 `## ` 条目切分：保留能放进上限的最新一段，其余返回为「该归档的」。
///
/// `limit` 为 0 表示不限长度（设置里关掉了上限），整份保留。
fn split_for_limit(text: &str, limit: usize) -> (String, String) {
    if limit == 0 || text.chars().count() <= limit {
        return (text.to_string(), String::new());
    }
    // 按标题切块，第一块是文件头（`# memory`），它永远跟着保留。
    let mut blocks: Vec<String> = Vec::new();
    let mut current = String::new();
    for line in text.lines() {
        if line.starts_with("## ") && !current.trim().is_empty() {
            blocks.push(std::mem::take(&mut current));
        }
        current.push_str(line);
        current.push('\n');
    }
    if !current.trim().is_empty() {
        blocks.push(current);
    }
    if blocks.len() < 2 {
        // 只有一个块还超限：没有「更旧的」可归档，整份保留。
        // 硬截断会切坏一条正在用的经验，宁可让注入侧去截。
        return (text.to_string(), String::new());
    }
    let header = blocks[0].clone();
    let mut kept: Vec<String> = Vec::new();
    let mut used = header.chars().count();
    for block in blocks.iter().skip(1).rev() {
        let size = block.chars().count();
        if used + size > limit && !kept.is_empty() {
            break;
        }
        used += size;
        kept.push(block.clone());
    }
    kept.reverse();
    let archived: Vec<String> = blocks[1..blocks.len() - kept.len()].to_vec();
    let mut kept_text = header;
    for block in kept {
        kept_text.push_str(&block);
    }
    (kept_text, archived.concat())
}

fn write_file(path: &Path, text: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("memory-dir:{error}"))?;
    }
    crate::tasks::repository::write_atomic(path, text)
        .map_err(|error| format!("memory-write:{error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> tempfile::TempDir {
        tempfile::tempdir().expect("tempdir")
    }

    #[test]
    fn slug_never_escapes_the_directory() {
        assert_eq!(slug("../etc/passwd"), "etc-passwd");
        assert_eq!(slug("Engineer"), "engineer");
        assert_eq!(slug("!!!"), "agent");
        assert_eq!(slug("../../"), "agent");
    }

    #[test]
    fn different_agents_never_share_a_memory_directory() {
        // 中文名的智能体是正常路径（id 由名称派生），不能被一起折成 `agent`。
        assert_eq!(slug("文档写手"), "文档写手");
        assert_ne!(slug("文档写手"), slug("代码审查"));
        // 下划线与连字符是两个合法的不同 id，不能折叠到同一目录。
        assert_eq!(slug("doc_editor"), "doc_editor");
        assert_ne!(slug("doc_editor"), slug("doc-editor"));

        let temp = temp();
        let root = temp.path().to_string_lossy().into_owned();
        write_persona(&root, "文档写手", "写中文文档。").expect("persona");
        assert!(read_persona(&root, "文档写手").is_some());
        assert!(
            read_persona(&root, "代码审查").is_none(),
            "另一个智能体读到了别人的 persona"
        );
    }

    #[test]
    fn nothing_to_inject_without_files() {
        let temp = temp();
        let root = temp.path().to_string_lossy().into_owned();
        assert!(injection(&root, "engineer", 4000).is_none());
    }

    #[test]
    fn persona_and_memory_are_both_labelled() {
        let temp = temp();
        let root = temp.path().to_string_lossy().into_owned();
        write_persona(&root, "engineer", "先读代码，再动手。").expect("persona");
        append(
            &root,
            "engineer",
            &Lesson {
                task_id: "TASK-1",
                text: "这个仓库要先跑 pnpm build:subscriptions。",
            },
            4000,
        )
        .expect("append");
        let injected = injection(&root, "engineer", 4000).expect("injection");
        assert!(injected.contains("persona.md"));
        assert!(injected.contains("memory.md"));
        assert!(injected.contains("先读代码"));
        assert!(injected.contains("pnpm build:subscriptions"));
        assert!(injected.contains("TASK-1"));
    }

    #[test]
    fn overflow_is_archived_not_truncated() {
        let temp = temp();
        let root = temp.path().to_string_lossy().into_owned();
        for index in 0..8 {
            append(
                &root,
                "engineer",
                &Lesson {
                    task_id: &format!("TASK-{index}"),
                    text: &format!("第 {index} 条经验：{}", "细节".repeat(60)),
                },
                600,
            )
            .expect("append");
        }
        let kept = read_memory(&root, "engineer").expect("memory");
        assert!(
            kept.chars().count() <= 900,
            "kept {} chars",
            kept.chars().count()
        );
        // 最新的那条一定还在，最旧的被搬进了归档。
        assert!(kept.contains("TASK-7"));
        let archive =
            std::fs::read_to_string(dir(&root, "engineer").join(ARCHIVE)).expect("archive");
        assert!(archive.contains("TASK-0"));
        // 归档是搬移不是复制：同一条不能两处都在。
        assert!(!kept.contains("TASK-0") || !archive.contains("TASK-0"));
    }

    #[test]
    fn injection_keeps_the_newest_bytes() {
        let temp = temp();
        let root = temp.path().to_string_lossy().into_owned();
        for index in 0..6 {
            append(
                &root,
                "engineer",
                &Lesson {
                    task_id: &format!("TASK-{index}"),
                    text: &format!("经验 {index} {}", "x".repeat(200)),
                },
                0,
            )
            .expect("append");
        }
        let injected = injection(&root, "engineer", 500).expect("injection");
        assert!(injected.contains("TASK-5"));
        assert!(!injected.contains("TASK-0"));
    }
}
