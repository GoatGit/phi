//! Bots 群组、线程、消息的 SQLite 持久化 + 双层记忆文件读写。
//!
//! 遵循 `database.md`：不建数据库级外键约束，由服务层保证引用一致性与清理。

use std::path::{Path, PathBuf};

use rusqlite::{params, OptionalExtension};

use crate::bots::model::{
    BotAttachment, BotDualMemory, BotGroup, BotMessage, BotThread, GroupMode, MessageSenderKind,
    MessageStatus, ThreadTargetKind, BOT_MEMORY_INJECT_LIMIT, MAX_DESC_CHARS, MAX_GROUP_MEMBERS,
    MAX_TITLE_CHARS,
};
use crate::config::get_app_config_dir;
use crate::database::lock_conn;
use crate::error::AppError;
use crate::super_agent::{agents::slugify, memory, store::now_ms};
use crate::Database;

const GLOBAL_BOTS_DIR: &str = "bots";
const PERSONA_FILE: &str = "persona.md";
const MEMORY_FILE: &str = "memory.md";

/// 跨 Bot / 群组话题全文搜索命中条目（`I-006`）。
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotMessageSearchHit {
    pub message_id: String,
    pub thread_id: String,
    pub target_kind: ThreadTargetKind,
    pub target_id: String,
    pub thread_title: String,
    pub workspace_root: Option<String>,
    pub sender_name: String,
    pub snippet: String,
    pub created_at: i64,
}

fn escape_like_pattern(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn make_search_snippet(content: &str, needle: &str, max_chars: usize) -> String {
    let single_line: String = content.split_whitespace().collect::<Vec<_>>().join(" ");
    let lower_content = single_line.to_lowercase();
    let lower_needle = needle.to_lowercase();
    let Some(byte_idx) = lower_content.find(&lower_needle) else {
        return single_line.chars().take(max_chars).collect();
    };
    let match_char = lower_content[..byte_idx].chars().count();
    let total_chars = single_line.chars().count();
    let half = max_chars / 2;
    let start = match_char.saturating_sub(half);
    let end = (start + max_chars).min(total_chars);
    let core: String = single_line.chars().skip(start).take(end - start).collect();
    let prefix = if start > 0 { "…" } else { "" };
    let suffix = if end < total_chars { "…" } else { "" };
    format!("{prefix}{core}{suffix}")
}

fn db_err(e: impl std::fmt::Display) -> AppError {
    AppError::Database(format!("Bots: {e}"))
}

#[derive(Clone, Debug)]
pub struct TaskOriginNotice {
    pub root: String,
    pub task_id: String,
    pub thread_id: String,
    pub notify_key: String,
    pub state: String,
    pub detail: Option<String>,
    pub attempts: i64,
    pub duration_ms: Option<i64>,
    pub worker_app: Option<String>,
}

pub(crate) fn create_tables(conn: &rusqlite::Connection) -> Result<(), AppError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS bot_groups (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            avatar TEXT NOT NULL DEFAULT '',
            mode TEXT NOT NULL DEFAULT 'mention',
            member_bot_ids TEXT NOT NULL DEFAULT '[]',
            lead_bot_id TEXT,
            max_hops INTEGER NOT NULL DEFAULT 2,
            default_workspace TEXT,
            pinned INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS bot_threads (
            id TEXT PRIMARY KEY,
            target_kind TEXT NOT NULL,
            target_id TEXT NOT NULL,
            title TEXT NOT NULL DEFAULT '',
            workspace_root TEXT,
            snoozed_until INTEGER,
            done_at INTEGER,
            snooze_notified_at INTEGER,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bot_threads_target
            ON bot_threads(target_kind, target_id, updated_at DESC);
        CREATE TABLE IF NOT EXISTS bot_messages (
            id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            sender_kind TEXT NOT NULL,
            sender_bot_id TEXT,
            sender_name TEXT NOT NULL DEFAULT '',
            content TEXT NOT NULL DEFAULT '',
            attachments_json TEXT NOT NULL DEFAULT '[]',
            status TEXT NOT NULL DEFAULT 'done',
            hop_index INTEGER NOT NULL DEFAULT 0,
            duration_ms INTEGER,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bot_messages_thread
            ON bot_messages(thread_id, created_at ASC);
        CREATE TABLE IF NOT EXISTS task_origin_threads (
            root TEXT NOT NULL,
            task_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            last_notified_key TEXT,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (root, task_id)
        );",
    )
    .map_err(db_err)?;
    Ok(())
}

fn new_id(prefix: &str) -> String {
    format!("{prefix}-{}", uuid::Uuid::new_v4().simple())
}

fn normalize_workspace(path: Option<String>) -> Option<String> {
    path.and_then(|raw| {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            return None;
        }
        let cleaned = if trimmed.len() > 1 {
            trimmed.trim_end_matches(['/', '\\'])
        } else {
            trimmed
        };
        if cleaned.is_empty() {
            Some(trimmed.to_string())
        } else {
            Some(cleaned.to_string())
        }
    })
}

fn validate_group(group: &mut BotGroup) -> Result<(), AppError> {
    group.name = group.name.trim().to_string();
    group.description = group.description.trim().to_string();
    group.avatar = group.avatar.trim().to_string();
    group.default_workspace = normalize_workspace(group.default_workspace.take());

    if group.name.is_empty() || group.name.chars().count() > MAX_TITLE_CHARS {
        return Err(AppError::InvalidInput("invalid-group-name".into()));
    }
    if group.description.chars().count() > MAX_DESC_CHARS {
        return Err(AppError::InvalidInput("invalid-group-description".into()));
    }

    // 去重并保序，限制群成员上限
    let mut unique_members = Vec::new();
    for id in &group.member_bot_ids {
        let trimmed = id.trim();
        if !trimmed.is_empty() && !unique_members.iter().any(|existing| existing == trimmed) {
            unique_members.push(trimmed.to_string());
        }
    }
    if unique_members.is_empty() {
        return Err(AppError::InvalidInput("group-members-required".into()));
    }
    if unique_members.len() > MAX_GROUP_MEMBERS {
        return Err(AppError::InvalidInput("group-too-many-members".into()));
    }
    if group.mode == GroupMode::Arena && unique_members.len() < 2 {
        return Err(AppError::InvalidInput(
            "arena-group-requires-two-bots".into(),
        ));
    }
    group.member_bot_ids = unique_members;

    // lead_bot_id 若填写必须属于本群成员，否则回退为 None
    group.lead_bot_id = group
        .lead_bot_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty() && group.member_bot_ids.iter().any(|m| m == id))
        .map(str::to_string);

    let clamped = group.clamped_max_hops();
    if clamped != group.max_hops {
        log::warn!(
            "bot group '{}' max_hops {} out of bounds, clamped to {}",
            group.name,
            group.max_hops,
            clamped
        );
        group.max_hops = clamped;
    }

    Ok(())
}

impl Database {
    // --------------------------------------------------------- bot_groups

    pub fn list_bot_groups(&self) -> Result<Vec<BotGroup>, AppError> {
        let conn = lock_conn!(self.conn);
        let mut stmt = conn
            .prepare(
                "SELECT id, name, description, avatar, mode, member_bot_ids,
                        lead_bot_id, max_hops, default_workspace, pinned,
                        created_at, updated_at
                 FROM bot_groups
                 ORDER BY pinned DESC, updated_at DESC, name ASC",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map([], |row| {
                let mode_raw: String = row.get(4)?;
                let members_raw: String = row.get(5)?;
                let members: Vec<String> = serde_json::from_str(&members_raw).unwrap_or_default();
                let max_hops = row.get::<_, i64>(7)?.clamp(1, 5) as u32;
                Ok(BotGroup {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    description: row.get(2)?,
                    avatar: row.get(3)?,
                    mode: GroupMode::parse(&mode_raw),
                    member_bot_ids: members,
                    lead_bot_id: row.get(6)?,
                    max_hops,
                    default_workspace: row.get(8)?,
                    pinned: row.get::<_, i64>(9)? != 0,
                    created_at: row.get(10)?,
                    updated_at: row.get(11)?,
                })
            })
            .map_err(db_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(db_err)
    }

    pub fn get_bot_group(&self, id: &str) -> Result<Option<BotGroup>, AppError> {
        let conn = lock_conn!(self.conn);
        conn.query_row(
            "SELECT id, name, description, avatar, mode, member_bot_ids,
                    lead_bot_id, max_hops, default_workspace, pinned,
                    created_at, updated_at
             FROM bot_groups
             WHERE id = ?1",
            params![id],
            |row| {
                let mode_raw: String = row.get(4)?;
                let members_raw: String = row.get(5)?;
                let members: Vec<String> = serde_json::from_str(&members_raw).unwrap_or_default();
                let max_hops = row.get::<_, i64>(7)?.clamp(1, 5) as u32;
                Ok(BotGroup {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    description: row.get(2)?,
                    avatar: row.get(3)?,
                    mode: GroupMode::parse(&mode_raw),
                    member_bot_ids: members,
                    lead_bot_id: row.get(6)?,
                    max_hops,
                    default_workspace: row.get(8)?,
                    pinned: row.get::<_, i64>(9)? != 0,
                    created_at: row.get(10)?,
                    updated_at: row.get(11)?,
                })
            },
        )
        .optional()
        .map_err(db_err)
    }

    pub fn save_bot_group(&self, mut group: BotGroup) -> Result<BotGroup, AppError> {
        validate_group(&mut group)?;
        let now = now_ms();
        let existing_created = if group.id.trim().is_empty() {
            let base = slugify(&group.name);
            let mut candidate = format!("grp-{base}");
            let mut suffix = 2u32;
            while self.get_bot_group(&candidate)?.is_some() {
                candidate = format!("grp-{base}-{suffix}");
                suffix += 1;
            }
            group.id = candidate;
            None
        } else {
            group.id = group.id.trim().to_string();
            self.get_bot_group(&group.id)?.map(|g| g.created_at)
        };

        group.created_at = existing_created.unwrap_or(now);
        group.updated_at = now;
        let members_json = serde_json::to_string(&group.member_bot_ids).map_err(db_err)?;

        let conn = lock_conn!(self.conn);
        conn.execute(
            "INSERT INTO bot_groups (
                id, name, description, avatar, mode, member_bot_ids,
                lead_bot_id, max_hops, default_workspace, pinned,
                created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                description = excluded.description,
                avatar = excluded.avatar,
                mode = excluded.mode,
                member_bot_ids = excluded.member_bot_ids,
                lead_bot_id = excluded.lead_bot_id,
                max_hops = excluded.max_hops,
                default_workspace = excluded.default_workspace,
                pinned = excluded.pinned,
                updated_at = excluded.updated_at",
            params![
                group.id,
                group.name,
                group.description,
                group.avatar,
                group.mode.as_str(),
                members_json,
                group.lead_bot_id,
                group.max_hops as i64,
                group.default_workspace,
                if group.pinned { 1 } else { 0 },
                group.created_at,
                group.updated_at,
            ],
        )
        .map_err(db_err)?;

        Ok(group)
    }

    pub fn delete_bot_group(&self, id: &str) -> Result<(), AppError> {
        let conn = lock_conn!(self.conn);
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        tx.execute(
            "DELETE FROM bot_messages
             WHERE thread_id IN (
                SELECT id FROM bot_threads WHERE target_kind = 'group' AND target_id = ?1
             )",
            params![id],
        )
        .map_err(db_err)?;
        tx.execute(
            "DELETE FROM bot_threads WHERE target_kind = 'group' AND target_id = ?1",
            params![id],
        )
        .map_err(db_err)?;
        tx.execute("DELETE FROM bot_groups WHERE id = ?1", params![id])
            .map_err(db_err)?;
        tx.commit().map_err(db_err)?;
        Ok(())
    }

    // --------------------------------------------------------- task_origin_threads

    fn ensure_task_origin_threads_table(conn: &rusqlite::Connection) -> Result<(), AppError> {
        conn.execute(
            "CREATE TABLE IF NOT EXISTS task_origin_threads (
                root TEXT NOT NULL,
                task_id TEXT NOT NULL,
                thread_id TEXT NOT NULL,
                last_notified_key TEXT,
                created_at INTEGER NOT NULL,
                PRIMARY KEY (root, task_id)
            )",
            [],
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn link_task_origin_thread(
        &self,
        root: &str,
        task_id: &str,
        thread_id: &str,
    ) -> Result<(), AppError> {
        let conn = lock_conn!(self.conn);
        Self::ensure_task_origin_threads_table(&conn)?;
        conn.execute(
            "INSERT INTO task_origin_threads (root, task_id, thread_id, last_notified_key, created_at)
             VALUES (?1, ?2, ?3, NULL, ?4)
             ON CONFLICT(root, task_id) DO UPDATE SET
                thread_id = excluded.thread_id,
                last_notified_key = NULL",
            params![root.trim(), task_id.trim(), thread_id.trim(), now_ms()],
        )
        .map_err(db_err)?;
        Ok(())
    }

    /// 列出已进入终态/待确认态、尚未回流汇报到发起会话的任务。
    pub fn list_unnotified_origin_threads(&self) -> Result<Vec<TaskOriginNotice>, AppError> {
        let conn = lock_conn!(self.conn);
        Self::ensure_task_origin_threads_table(&conn)?;
        let mut stmt = conn
            .prepare(
                "SELECT o.root, o.task_id, o.thread_id, o.last_notified_key,
                        r.state, r.detail, r.attempts, r.started_at, r.ended_at, r.updated_at,
                        r.worker_app
                 FROM task_origin_threads o
                 JOIN router_task_runs r
                   ON r.root = o.root AND r.task_id = o.task_id
                 WHERE r.state IN ('done', 'needs-you', 'failed')",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map([], |row| {
                let state: String = row.get(4)?;
                let attempts: i64 = row.get(6)?;
                let started_at: Option<i64> = row.get(7)?;
                let ended_at: Option<i64> = row.get(8)?;
                let updated_at: i64 = row.get(9)?;
                let key = format!("{state}:{attempts}:{}", ended_at.unwrap_or(updated_at));
                Ok((
                    TaskOriginNotice {
                        root: row.get(0)?,
                        task_id: row.get(1)?,
                        thread_id: row.get(2)?,
                        notify_key: key,
                        state,
                        detail: row.get(5)?,
                        attempts,
                        duration_ms: match (started_at, ended_at) {
                            (Some(s), Some(e)) if e >= s => Some(e - s),
                            _ => None,
                        },
                        worker_app: row.get(10)?,
                    },
                    row.get::<_, Option<String>>(3)?,
                ))
            })
            .map_err(db_err)?;
        let mut out = Vec::new();
        for item in rows {
            let (notice, last_key) = item.map_err(db_err)?;
            if last_key.as_deref() != Some(notice.notify_key.as_str()) {
                out.push(notice);
            }
        }
        Ok(out)
    }

    pub fn mark_task_origin_notified(
        &self,
        root: &str,
        task_id: &str,
        notify_key: &str,
    ) -> Result<(), AppError> {
        let conn = lock_conn!(self.conn);
        Self::ensure_task_origin_threads_table(&conn)?;
        conn.execute(
            "UPDATE task_origin_threads SET last_notified_key = ?3
             WHERE root = ?1 AND task_id = ?2",
            params![root.trim(), task_id.trim(), notify_key],
        )
        .map_err(db_err)?;
        Ok(())
    }

    // --------------------------------------------------------- bot_threads

    pub fn list_bot_threads(
        &self,
        target_kind: ThreadTargetKind,
        target_id: &str,
    ) -> Result<Vec<BotThread>, AppError> {
        let conn = lock_conn!(self.conn);
        let mut stmt = conn
            .prepare(
                "SELECT id, target_kind, target_id, title, workspace_root,
                        snoozed_until, done_at, snooze_notified_at, created_at, updated_at
                 FROM bot_threads
                 WHERE target_kind = ?1 AND target_id = ?2
                 ORDER BY updated_at DESC",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![target_kind.as_str(), target_id], |row| {
                let kind_raw: String = row.get(1)?;
                Ok(BotThread {
                    id: row.get(0)?,
                    target_kind: ThreadTargetKind::parse(&kind_raw)
                        .unwrap_or(ThreadTargetKind::Bot),
                    target_id: row.get(2)?,
                    title: row.get(3)?,
                    workspace_root: row.get(4)?,
                    snoozed_until: row.get(5)?,
                    done_at: row.get(6)?,
                    snooze_notified_at: row.get(7)?,
                    created_at: row.get(8)?,
                    updated_at: row.get(9)?,
                })
            })
            .map_err(db_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(db_err)
    }

    /// 双向多对多查询：反查当前所有挂载了指定工作区的 Bot 与群组对话线程。
    pub fn list_bot_threads_for_workspace(
        &self,
        workspace_root: &str,
    ) -> Result<Vec<BotThread>, AppError> {
        let Some(normalized) = normalize_workspace(Some(workspace_root.to_string())) else {
            return Ok(Vec::new());
        };
        let conn = lock_conn!(self.conn);
        let mut stmt = conn
            .prepare(
                "SELECT id, target_kind, target_id, title, workspace_root,
                        snoozed_until, done_at, snooze_notified_at, created_at, updated_at
                 FROM bot_threads
                 WHERE rtrim(rtrim(workspace_root, '/'), '\\') = ?1
                 ORDER BY updated_at DESC",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![normalized], |row| {
                let kind_raw: String = row.get(1)?;
                Ok(BotThread {
                    id: row.get(0)?,
                    target_kind: ThreadTargetKind::parse(&kind_raw)
                        .unwrap_or(ThreadTargetKind::Bot),
                    target_id: row.get(2)?,
                    title: row.get(3)?,
                    workspace_root: row.get(4)?,
                    snoozed_until: row.get(5)?,
                    done_at: row.get(6)?,
                    snooze_notified_at: row.get(7)?,
                    created_at: row.get(8)?,
                    updated_at: row.get(9)?,
                })
            })
            .map_err(db_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(db_err)
    }

    pub fn get_bot_thread(&self, thread_id: &str) -> Result<Option<BotThread>, AppError> {
        let conn = lock_conn!(self.conn);
        conn.query_row(
            "SELECT id, target_kind, target_id, title, workspace_root,
                    snoozed_until, done_at, snooze_notified_at, created_at, updated_at
             FROM bot_threads
             WHERE id = ?1",
            params![thread_id],
            |row| {
                let kind_raw: String = row.get(1)?;
                Ok(BotThread {
                    id: row.get(0)?,
                    target_kind: ThreadTargetKind::parse(&kind_raw)
                        .unwrap_or(ThreadTargetKind::Bot),
                    target_id: row.get(2)?,
                    title: row.get(3)?,
                    workspace_root: row.get(4)?,
                    snoozed_until: row.get(5)?,
                    done_at: row.get(6)?,
                    snooze_notified_at: row.get(7)?,
                    created_at: row.get(8)?,
                    updated_at: row.get(9)?,
                })
            },
        )
        .optional()
        .map_err(db_err)
    }

    pub fn create_bot_thread(
        &self,
        target_kind: ThreadTargetKind,
        target_id: &str,
        title: Option<String>,
        workspace_root: Option<String>,
    ) -> Result<BotThread, AppError> {
        let target_id = target_id.trim();
        if target_id.is_empty() {
            return Err(AppError::InvalidInput("thread-target-required".into()));
        }
        let now = now_ms();
        let thread = BotThread {
            id: new_id("thr"),
            target_kind,
            target_id: target_id.to_string(),
            title: title
                .unwrap_or_default()
                .trim()
                .chars()
                .take(MAX_TITLE_CHARS)
                .collect(),
            workspace_root: normalize_workspace(workspace_root),
            snoozed_until: None,
            done_at: None,
            snooze_notified_at: None,
            created_at: now,
            updated_at: now,
        };
        let conn = lock_conn!(self.conn);
        conn.execute(
            "INSERT INTO bot_threads (
                id, target_kind, target_id, title, workspace_root,
                snoozed_until, done_at, snooze_notified_at, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, NULL, ?6, ?7)",
            params![
                thread.id,
                thread.target_kind.as_str(),
                thread.target_id,
                thread.title,
                thread.workspace_root,
                thread.created_at,
                thread.updated_at,
            ],
        )
        .map_err(db_err)?;
        Ok(thread)
    }

    /// 设置/清除会话「稍后提醒」时间（Discussion #129）。
    /// 注意：纯注意力管理元数据，绝不取消、中断或修改后台 Bot 执行状态。
    pub fn set_bot_thread_snooze(
        &self,
        thread_id: &str,
        snoozed_until: Option<i64>,
    ) -> Result<BotThread, AppError> {
        let now = now_ms();
        let clean = snoozed_until.filter(|ts| *ts > 0);
        {
            let conn = lock_conn!(self.conn);
            let updated = conn
                .execute(
                    "UPDATE bot_threads
                     SET snoozed_until = ?1,
                         done_at = CASE WHEN ?1 IS NOT NULL THEN NULL ELSE done_at END,
                         snooze_notified_at = NULL,
                         updated_at = ?2
                     WHERE id = ?3",
                    params![clean, now, thread_id.trim()],
                )
                .map_err(db_err)?;
            if updated == 0 {
                return Err(AppError::InvalidInput("thread-not-found".into()));
            }
        }
        self.get_bot_thread(thread_id.trim())?
            .ok_or_else(|| AppError::InvalidInput("thread-not-found".into()))
    }

    /// 设置/清除会话「标记完成」归档状态（Discussion #129）。
    /// 注意：纯注意力管理元数据，绝不影响后台 Bot 运行。
    pub fn set_bot_thread_done(&self, thread_id: &str, done: bool) -> Result<BotThread, AppError> {
        let now = now_ms();
        let done_at = if done { Some(now) } else { None };
        {
            let conn = lock_conn!(self.conn);
            let updated = conn
                .execute(
                    "UPDATE bot_threads
                     SET done_at = ?1,
                         snoozed_until = CASE WHEN ?1 IS NOT NULL THEN NULL ELSE snoozed_until END,
                         snooze_notified_at = CASE WHEN ?1 IS NOT NULL THEN NULL ELSE snooze_notified_at END,
                         updated_at = ?2
                     WHERE id = ?3",
                    params![done_at, now, thread_id.trim()],
                )
                .map_err(db_err)?;
            if updated == 0 {
                return Err(AppError::InvalidInput("thread-not-found".into()));
            }
        }
        self.get_bot_thread(thread_id.trim())?
            .ok_or_else(|| AppError::InvalidInput("thread-not-found".into()))
    }

    /// 收到新的待审批/提问/失败事件时，立即将延后或已完成的会话浮回待处理视图。
    pub fn resurface_bot_thread(&self, thread_id: &str) -> Result<bool, AppError> {
        let conn = lock_conn!(self.conn);
        let changed = conn
            .execute(
                "UPDATE bot_threads
                 SET snoozed_until = NULL, done_at = NULL, snooze_notified_at = NULL
                 WHERE id = ?1 AND (snoozed_until IS NOT NULL OR done_at IS NOT NULL)",
                params![thread_id.trim()],
            )
            .map_err(db_err)?;
        Ok(changed > 0)
    }

    /// 原子领取所有到期且尚未提醒的延后会话（按 `(thread_id, snoozed_until)` 跨重启去重）。
    pub fn claim_due_snoozed_threads(&self, now_ms: i64) -> Result<Vec<BotThread>, AppError> {
        let due_ids: Vec<(String, i64)> = {
            let conn = lock_conn!(self.conn);
            let mut stmt = conn
                .prepare(
                    "SELECT id, snoozed_until FROM bot_threads
                     WHERE snoozed_until IS NOT NULL
                       AND snoozed_until <= ?1
                       AND (snooze_notified_at IS NULL OR snooze_notified_at != snoozed_until)",
                )
                .map_err(db_err)?;
            let rows = stmt
                .query_map(params![now_ms], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
                })
                .map_err(db_err)?;
            rows.collect::<Result<Vec<_>, _>>().map_err(db_err)?
        };
        let mut out = Vec::new();
        for (id, due_at) in due_ids {
            let claimed = {
                let conn = lock_conn!(self.conn);
                conn.execute(
                    "UPDATE bot_threads
                     SET snooze_notified_at = ?2, snoozed_until = NULL
                     WHERE id = ?1
                       AND snoozed_until = ?2
                       AND (snooze_notified_at IS NULL OR snooze_notified_at != ?2)",
                    params![id, due_at],
                )
                .map_err(db_err)?
            };
            if claimed > 0 {
                if let Some(thr) = self.get_bot_thread(&id)? {
                    out.push(thr);
                }
            }
        }
        Ok(out)
    }

    /// 一键清理所有未绑定项目的临时速聊会话，并级联清理其关联附件快照（Discussion #129/#130）。
    pub fn delete_quick_chat_threads(&self) -> Result<usize, AppError> {
        let (deleted, snap_paths) = {
            let mut conn = lock_conn!(self.conn);
            let tx = conn.transaction().map_err(db_err)?;
            let mut paths = Vec::new();
            let has_snaps: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='bot_attachment_snapshots'",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            if has_snaps > 0 {
                let mut stmt = tx
                    .prepare(
                        "SELECT snapshot_path FROM bot_attachment_snapshots
                         WHERE thread_id IN (
                            SELECT id FROM bot_threads WHERE workspace_root IS NULL OR trim(workspace_root) = ''
                         )",
                    )
                    .map_err(db_err)?;
                let rows = stmt
                    .query_map([], |r| r.get::<_, String>(0))
                    .map_err(db_err)?;
                for row in rows {
                    paths.push(row.map_err(db_err)?);
                }
                drop(stmt);
                tx.execute(
                    "DELETE FROM bot_attachment_snapshots
                     WHERE thread_id IN (
                        SELECT id FROM bot_threads WHERE workspace_root IS NULL OR trim(workspace_root) = ''
                     )",
                    [],
                )
                .map_err(db_err)?;
            }
            tx.execute(
                "DELETE FROM bot_messages
                 WHERE thread_id IN (
                    SELECT id FROM bot_threads WHERE workspace_root IS NULL OR trim(workspace_root) = ''
                 )",
                [],
            )
            .map_err(db_err)?;
            let deleted = tx
                .execute(
                    "DELETE FROM bot_threads WHERE workspace_root IS NULL OR trim(workspace_root) = ''",
                    [],
                )
                .map_err(db_err)?;
            tx.commit().map_err(db_err)?;
            (deleted, paths)
        };
        crate::bots::attachments::remove_snapshot_files_best_effort(&snap_paths);
        Ok(deleted)
    }

    pub fn mount_bot_thread_workspace(
        &self,
        thread_id: &str,
        workspace_root: Option<String>,
    ) -> Result<BotThread, AppError> {
        let normalized = normalize_workspace(workspace_root);
        let now = now_ms();
        {
            let conn = lock_conn!(self.conn);
            let updated = conn
                .execute(
                    "UPDATE bot_threads
                     SET workspace_root = ?1, updated_at = ?2
                     WHERE id = ?3",
                    params![normalized, now, thread_id],
                )
                .map_err(db_err)?;
            if updated == 0 {
                return Err(AppError::InvalidInput("thread-not-found".into()));
            }
        }
        self.get_bot_thread(thread_id)?
            .ok_or_else(|| AppError::InvalidInput("thread-not-found".into()))
    }

    pub fn rename_bot_thread(&self, thread_id: &str, title: &str) -> Result<BotThread, AppError> {
        let trimmed: String = title
            .lines()
            .next()
            .unwrap_or("")
            .trim()
            .chars()
            .take(MAX_TITLE_CHARS)
            .collect();
        if trimmed.is_empty() {
            return Err(AppError::InvalidInput("empty-thread-title".into()));
        }
        let now = now_ms();
        {
            let conn = lock_conn!(self.conn);
            let updated = conn
                .execute(
                    "UPDATE bot_threads
                     SET title = ?1, updated_at = ?2
                     WHERE id = ?3",
                    params![trimmed, now, thread_id],
                )
                .map_err(db_err)?;
            if updated == 0 {
                return Err(AppError::InvalidInput("thread-not-found".into()));
            }
        }
        self.get_bot_thread(thread_id)?
            .ok_or_else(|| AppError::InvalidInput("thread-not-found".into()))
    }

    pub fn update_bot_thread_title_if_empty(
        &self,
        thread_id: &str,
        candidate_title: &str,
    ) -> Result<(), AppError> {
        let trimmed: String = candidate_title
            .lines()
            .next()
            .unwrap_or("")
            .trim()
            .chars()
            .take(48)
            .collect();
        if trimmed.is_empty() {
            return Ok(());
        }
        let now = now_ms();
        let conn = lock_conn!(self.conn);
        conn.execute(
            "UPDATE bot_threads
             SET title = CASE WHEN trim(title) = '' THEN ?1 ELSE title END,
                 updated_at = ?2
             WHERE id = ?3",
            params![trimmed, now, thread_id],
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn touch_bot_thread(&self, thread_id: &str) -> Result<(), AppError> {
        let conn = lock_conn!(self.conn);
        conn.execute(
            "UPDATE bot_threads SET updated_at = ?1 WHERE id = ?2",
            params![now_ms(), thread_id],
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn delete_bot_thread(&self, thread_id: &str) -> Result<(), AppError> {
        let snap_paths = {
            let conn = lock_conn!(self.conn);
            let tx = conn.unchecked_transaction().map_err(db_err)?;
            let mut paths = Vec::new();
            let has_snaps: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='bot_attachment_snapshots'",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            if has_snaps > 0 {
                let mut stmt = tx
                    .prepare(
                        "SELECT snapshot_path FROM bot_attachment_snapshots WHERE thread_id = ?1",
                    )
                    .map_err(db_err)?;
                let rows = stmt
                    .query_map(params![thread_id], |r| r.get::<_, String>(0))
                    .map_err(db_err)?;
                for row in rows {
                    paths.push(row.map_err(db_err)?);
                }
                drop(stmt);
                tx.execute(
                    "DELETE FROM bot_attachment_snapshots WHERE thread_id = ?1",
                    params![thread_id],
                )
                .map_err(db_err)?;
            }
            tx.execute(
                "DELETE FROM bot_messages WHERE thread_id = ?1",
                params![thread_id],
            )
            .map_err(db_err)?;
            tx.execute("DELETE FROM bot_threads WHERE id = ?1", params![thread_id])
                .map_err(db_err)?;
            tx.commit().map_err(db_err)?;
            paths
        };
        crate::bots::attachments::remove_snapshot_files_best_effort(&snap_paths);
        Ok(())
    }

    /// 原子批量删除多个 Bot 话题及其消息与附件快照（`I-004`）：
    /// 自动去重与忽略空白 ID，在单 SQLite 事务内执行，返回实际删除的话题数。
    pub fn delete_bot_threads(&self, thread_ids: &[String]) -> Result<usize, AppError> {
        let mut seen = std::collections::HashSet::new();
        let ids: Vec<&str> = thread_ids
            .iter()
            .map(|id| id.trim())
            .filter(|id| !id.is_empty() && seen.insert(*id))
            .collect();
        if ids.is_empty() {
            return Ok(0);
        }
        let (deleted, snap_paths) = {
            let mut conn = lock_conn!(self.conn);
            let tx = conn.transaction().map_err(db_err)?;
            let has_snaps: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='bot_attachment_snapshots'",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            let mut paths = Vec::new();
            let mut deleted = 0usize;
            for id in ids {
                if has_snaps > 0 {
                    let mut stmt = tx
                        .prepare(
                            "SELECT snapshot_path FROM bot_attachment_snapshots WHERE thread_id = ?1",
                        )
                        .map_err(db_err)?;
                    let rows = stmt
                        .query_map(params![id], |r| r.get::<_, String>(0))
                        .map_err(db_err)?;
                    for row in rows {
                        paths.push(row.map_err(db_err)?);
                    }
                    drop(stmt);
                    tx.execute(
                        "DELETE FROM bot_attachment_snapshots WHERE thread_id = ?1",
                        params![id],
                    )
                    .map_err(db_err)?;
                }
                tx.execute("DELETE FROM bot_messages WHERE thread_id = ?1", params![id])
                    .map_err(db_err)?;
                deleted += tx
                    .execute("DELETE FROM bot_threads WHERE id = ?1", params![id])
                    .map_err(db_err)?;
            }
            tx.commit().map_err(db_err)?;
            (deleted, paths)
        };
        crate::bots::attachments::remove_snapshot_files_best_effort(&snap_paths);
        Ok(deleted)
    }

    /// 跨全部 Bot 与群组话题搜索消息内容（`I-006`）。
    /// 对 `%` / `_` / `\` 做 `LIKE ... ESCAPE '\'` 转义，空查询返回空列表，结果按最新优先排序。
    pub fn search_bot_messages(
        &self,
        query: &str,
        limit: usize,
    ) -> Result<Vec<BotMessageSearchHit>, AppError> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        let capped = limit.clamp(1, 100) as i64;
        let pattern = format!("%{}%", escape_like_pattern(trimmed));
        let conn = lock_conn!(self.conn);
        let mut stmt = conn
            .prepare(
                "SELECT m.id, m.thread_id, t.target_kind, t.target_id, t.title,
                        t.workspace_root, m.sender_name, m.content, m.created_at
                 FROM bot_messages m
                 INNER JOIN bot_threads t ON t.id = m.thread_id
                 WHERE m.content LIKE ?1 ESCAPE '\\'
                 ORDER BY m.created_at DESC, m.rowid DESC
                 LIMIT ?2",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![pattern, capped], |row| {
                let kind_raw: String = row.get(2)?;
                let content: String = row.get(7)?;
                Ok(BotMessageSearchHit {
                    message_id: row.get(0)?,
                    thread_id: row.get(1)?,
                    target_kind: ThreadTargetKind::parse(&kind_raw)
                        .unwrap_or(ThreadTargetKind::Bot),
                    target_id: row.get(3)?,
                    thread_title: row.get(4)?,
                    workspace_root: row.get(5)?,
                    sender_name: row.get(6)?,
                    snippet: make_search_snippet(&content, trimmed, 120),
                    created_at: row.get(8)?,
                })
            })
            .map_err(db_err)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(db_err)?);
        }
        Ok(out)
    }

    // --------------------------------------------------------- bot_messages

    pub fn list_bot_messages(&self, thread_id: &str) -> Result<Vec<BotMessage>, AppError> {
        let conn = lock_conn!(self.conn);
        let mut stmt = conn
            .prepare(
                "SELECT id, thread_id, sender_kind, sender_bot_id, sender_name,
                        content, attachments_json, status, hop_index, duration_ms, created_at
                 FROM bot_messages
                 WHERE thread_id = ?1
                 ORDER BY created_at ASC, rowid ASC",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![thread_id], |row| {
                let kind_raw: String = row.get(2)?;
                let attach_raw: String = row.get(6)?;
                let status_raw: String = row.get(7)?;
                let attachments: Vec<BotAttachment> =
                    serde_json::from_str(&attach_raw).unwrap_or_default();
                Ok(BotMessage {
                    id: row.get(0)?,
                    thread_id: row.get(1)?,
                    sender_kind: MessageSenderKind::parse(&kind_raw),
                    sender_bot_id: row.get(3)?,
                    sender_name: row.get(4)?,
                    content: row.get(5)?,
                    attachments,
                    status: MessageStatus::parse(&status_raw),
                    hop_index: row.get::<_, i64>(8)?.max(0) as u32,
                    duration_ms: row.get(9)?,
                    created_at: row.get(10)?,
                })
            })
            .map_err(db_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(db_err)
    }

    pub fn insert_bot_message(&self, mut msg: BotMessage) -> Result<BotMessage, AppError> {
        if msg.id.trim().is_empty() {
            msg.id = new_id("msg");
        }
        if msg.created_at <= 0 {
            msg.created_at = now_ms();
        }
        let attach_json = serde_json::to_string(&msg.attachments).map_err(db_err)?;
        {
            let conn = lock_conn!(self.conn);
            conn.execute(
                "INSERT INTO bot_messages (
                    id, thread_id, sender_kind, sender_bot_id, sender_name,
                    content, attachments_json, status, hop_index, duration_ms, created_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    msg.id,
                    msg.thread_id,
                    msg.sender_kind.as_str(),
                    msg.sender_bot_id,
                    msg.sender_name,
                    msg.content,
                    attach_json,
                    msg.status.as_str(),
                    msg.hop_index as i64,
                    msg.duration_ms,
                    msg.created_at,
                ],
            )
            .map_err(db_err)?;
        }
        self.touch_bot_thread(&msg.thread_id)?;
        // 若产生了新的错误或待用户确认/审批消息，立即将延后/已完成的会话浮回待处理视图。
        if matches!(
            msg.status,
            MessageStatus::Error | MessageStatus::AwaitingUser
        ) {
            if let Err(err) = self.resurface_bot_thread(&msg.thread_id) {
                log::warn!("failed to resurface bot thread {}: {err}", msg.thread_id);
            }
        }
        Ok(msg)
    }

    /// 更新指定消息中的 `!命令` 附件快照（用于慢命令从 `running` 进入终态时回写数据库）。
    pub fn update_local_cmd_message(
        &self,
        message_id: &str,
        content: &str,
        updated_att: BotAttachment,
        duration_ms: i64,
    ) -> Result<(), AppError> {
        let attach_json = serde_json::to_string(&[updated_att]).map_err(db_err)?;
        let conn = lock_conn!(self.conn);
        conn.execute(
            "UPDATE bot_messages SET content = ?1, attachments_json = ?2, duration_ms = ?3 WHERE id = ?4",
            params![content, attach_json, duration_ms, message_id],
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn select_arena_winner(
        &self,
        message_id: &str,
        winner_bot_id: &str,
    ) -> Result<BotMessage, AppError> {
        let winner_bot_id = winner_bot_id.trim();
        if winner_bot_id.is_empty() {
            return Err(AppError::InvalidInput("winner-bot-id-required".into()));
        }

        let mut msg = {
            let conn = lock_conn!(self.conn);
            conn.query_row(
                "SELECT id, thread_id, sender_kind, sender_bot_id, sender_name,
                        content, attachments_json, status, hop_index, duration_ms, created_at
                 FROM bot_messages
                 WHERE id = ?1",
                params![message_id],
                |row| {
                    let kind_raw: String = row.get(2)?;
                    let attach_raw: String = row.get(6)?;
                    let status_raw: String = row.get(7)?;
                    let attachments: Vec<BotAttachment> =
                        serde_json::from_str(&attach_raw).unwrap_or_default();
                    Ok(BotMessage {
                        id: row.get(0)?,
                        thread_id: row.get(1)?,
                        sender_kind: MessageSenderKind::parse(&kind_raw),
                        sender_bot_id: row.get(3)?,
                        sender_name: row.get(4)?,
                        content: row.get(5)?,
                        attachments,
                        status: MessageStatus::parse(&status_raw),
                        hop_index: row.get::<_, i64>(8)?.max(0) as u32,
                        duration_ms: row.get(9)?,
                        created_at: row.get(10)?,
                    })
                },
            )
            .optional()
            .map_err(db_err)?
            .ok_or_else(|| AppError::InvalidInput("message-not-found".into()))?
        };

        let mut matched_content: Option<(String, String, String)> = None;
        for attachment in &mut msg.attachments {
            if let BotAttachment::ArenaCompare {
                candidates,
                winner_bot_id: ref mut slot,
                ..
            } = attachment
            {
                if let Some(winner) = candidates.iter().find(|c| c.bot_id == winner_bot_id) {
                    if winner.error.is_some() || winner.content.trim().is_empty() {
                        return Err(AppError::InvalidInput("arena-candidate-failed".into()));
                    }
                    *slot = Some(winner.bot_id.clone());
                    matched_content = Some((
                        winner.bot_name.clone(),
                        winner.content.clone(),
                        winner.model.clone(),
                    ));
                }
            }
        }

        let (winner_name, winner_content, winner_model) = matched_content
            .ok_or_else(|| AppError::InvalidInput("arena-winner-not-in-candidates".into()))?;

        let winner_engine = self
            .router_settings()
            .ok()
            .and_then(|s| s.agent(winner_bot_id))
            .map(|a| a.app_id)
            .filter(|id| !id.trim().is_empty())
            .unwrap_or_else(|| "claude".to_string());

        let mut updated_meta = false;
        for attachment in &mut msg.attachments {
            if let BotAttachment::ExecutionMeta {
                engine_id, model, ..
            } = attachment
            {
                *engine_id = winner_engine.clone();
                *model = winner_model.clone();
                updated_meta = true;
            }
        }
        if !updated_meta {
            if let Ok(node) = crate::bots::domain::local_node_identity() {
                let ws_key = self
                    .get_bot_thread(&msg.thread_id)
                    .ok()
                    .flatten()
                    .and_then(|t| t.workspace_root)
                    .map(|r| {
                        crate::bots::domain::resolve_workspace_ref(
                            &node.node_id,
                            std::path::Path::new(&r),
                        )
                        .portable_key
                    });
                msg.attachments.push(BotAttachment::ExecutionMeta {
                    node_id: node.node_id,
                    node_name: node.display_name,
                    engine_id: winner_engine,
                    model: winner_model,
                    workspace_key: ws_key,
                });
            }
        }

        msg.sender_bot_id = Some(winner_bot_id.to_string());
        msg.sender_name = winner_name;
        msg.content = winner_content;

        let attach_json = serde_json::to_string(&msg.attachments).map_err(db_err)?;
        let conn = lock_conn!(self.conn);
        conn.execute(
            "UPDATE bot_messages
             SET sender_bot_id = ?1, sender_name = ?2, content = ?3, attachments_json = ?4
             WHERE id = ?5",
            params![
                msg.sender_bot_id,
                msg.sender_name,
                msg.content,
                attach_json,
                msg.id,
            ],
        )
        .map_err(db_err)?;

        Ok(msg)
    }

    /// 解除线程中所有处于 `awaiting-user` 状态的 Relay 挂起标记，供用户手动结束接力或继续前清理旧横幅。
    pub fn dismiss_relay_awaiting(&self, thread_id: &str) -> Result<usize, AppError> {
        let conn = lock_conn!(self.conn);
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        let rows: Vec<(String, String, String)> = {
            let mut stmt = tx
                .prepare(
                    "SELECT id, status, attachments_json FROM bot_messages WHERE thread_id = ?1",
                )
                .map_err(db_err)?;
            let mapped = stmt
                .query_map(params![thread_id], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })
                .map_err(db_err)?;
            mapped.collect::<Result<Vec<_>, _>>().map_err(db_err)?
        };
        let mut updated = 0usize;
        for (id, status_str, attach_raw) in rows {
            let mut status = MessageStatus::parse(&status_str);
            let mut attachments: Vec<BotAttachment> =
                serde_json::from_str(&attach_raw).unwrap_or_default();
            let mut changed = status == MessageStatus::AwaitingUser;
            if changed {
                status = MessageStatus::Done;
            }
            for att in &mut attachments {
                if let BotAttachment::RelayHandoff {
                    awaiting_user: ref mut flag,
                    ..
                } = att
                {
                    if *flag {
                        *flag = false;
                        changed = true;
                    }
                }
            }
            if changed {
                let attach_json = serde_json::to_string(&attachments).map_err(db_err)?;
                tx.execute(
                    "UPDATE bot_messages SET status = ?1, attachments_json = ?2 WHERE id = ?3",
                    params![status.as_str(), attach_json, id],
                )
                .map_err(db_err)?;
                updated += 1;
            }
        }
        tx.commit().map_err(db_err)?;
        Ok(updated)
    }

    /// 级联清理被删除 Bot 的全部关联引用：删除其单 Bot 线程、移出群成员、顺延主持人、
    /// 将成员不足 2 人的 Arena 群降级为 Mention、并删除彻底变空的群组。
    pub fn purge_bot_references(&self, bot_id: &str) -> Result<(), AppError> {
        let trimmed = bot_id.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        for thread in self.list_bot_threads(ThreadTargetKind::Bot, trimmed)? {
            self.delete_bot_thread(&thread.id)?;
        }
        for mut group in self.list_bot_groups()? {
            if !group.member_bot_ids.iter().any(|m| m == trimmed) {
                continue;
            }
            group.member_bot_ids.retain(|m| m != trimmed);
            if group.member_bot_ids.is_empty() {
                self.delete_bot_group(&group.id)?;
                continue;
            }
            if group.lead_bot_id.as_deref() == Some(trimmed) {
                group.lead_bot_id = group.member_bot_ids.first().cloned();
            }
            if group.mode == GroupMode::Arena && group.member_bot_ids.len() < 2 {
                group.mode = GroupMode::Mention;
            }
            self.save_bot_group(group)?;
        }
        Ok(())
    }
}

// ------------------------------------------------------------------ 双层记忆

/// 全局 Bot 记忆目录：`~/.phi/bots/<slug>/`
pub fn global_bot_memory_dir(bot_id: &str) -> PathBuf {
    global_bot_memory_dir_in(&get_app_config_dir(), bot_id)
}

pub(crate) fn global_bot_memory_dir_in(config_root: &Path, bot_id: &str) -> PathBuf {
    config_root.join(GLOBAL_BOTS_DIR).join(memory::slug(bot_id))
}

fn read_trimmed_file(path: &Path) -> String {
    std::fs::read_to_string(path)
        .ok()
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

fn write_optional_file(path: &Path, text: &str) -> Result<(), AppError> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        if path.exists() {
            std::fs::remove_file(path).map_err(|e| AppError::IoContext {
                context: format!("删除空记忆文件 {}", path.display()),
                source: e,
            })?;
        }
        return Ok(());
    }
    crate::bots::domain::write_text_atomic(path, &format!("{trimmed}\n"))?;
    Ok(())
}

/// 读取双层记忆：全局层总是读取；工作区叠加层仅在提供 `workspace_root` 时读取。
pub fn read_dual_memory(bot_id: &str, workspace_root: Option<&str>) -> BotDualMemory {
    read_dual_memory_in(&get_app_config_dir(), bot_id, workspace_root)
}

pub fn read_dual_memory_in(
    config_root: &Path,
    bot_id: &str,
    workspace_root: Option<&str>,
) -> BotDualMemory {
    let global_dir = global_bot_memory_dir_in(config_root, bot_id);
    let global_persona = read_trimmed_file(&global_dir.join(PERSONA_FILE));
    let global_memory = read_trimmed_file(&global_dir.join(MEMORY_FILE));

    let normalized_ws = workspace_root
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.contains('\0'));

    let (workspace_persona, workspace_memory, workspace_dir) = match normalized_ws {
        Some(root) => {
            let ws_dir = memory::dir(root, bot_id);
            (
                memory::read_persona(root, bot_id).unwrap_or_default(),
                memory::read_memory(root, bot_id).unwrap_or_default(),
                Some(ws_dir.to_string_lossy().into_owned()),
            )
        }
        None => (String::new(), String::new(), None),
    };

    BotDualMemory {
        bot_id: bot_id.to_string(),
        global_persona,
        global_memory,
        global_dir: global_dir.to_string_lossy().into_owned(),
        workspace_root: normalized_ws.map(str::to_string),
        workspace_persona,
        workspace_memory,
        workspace_dir,
        inject_limit: BOT_MEMORY_INJECT_LIMIT,
    }
}

/// 保存指定层的记忆。`scope = "global"` 写全局目录，`scope = "workspace"` 写当前挂载工作区目录。
pub fn save_dual_memory(
    bot_id: &str,
    scope: &str,
    workspace_root: Option<&str>,
    persona: &str,
    memory_text: &str,
) -> Result<BotDualMemory, AppError> {
    save_dual_memory_in(
        &get_app_config_dir(),
        bot_id,
        scope,
        workspace_root,
        persona,
        memory_text,
    )
}

pub(crate) fn save_dual_memory_in(
    config_root: &Path,
    bot_id: &str,
    scope: &str,
    workspace_root: Option<&str>,
    persona: &str,
    memory_text: &str,
) -> Result<BotDualMemory, AppError> {
    match scope.trim() {
        "global" => {
            let dir = global_bot_memory_dir_in(config_root, bot_id);
            write_optional_file(&dir.join(PERSONA_FILE), persona)?;
            write_optional_file(&dir.join(MEMORY_FILE), memory_text)?;
        }
        "workspace" => {
            let root = workspace_root
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.contains('\0'))
                .ok_or_else(|| AppError::InvalidInput("workspace-not-mounted".into()))?;
            let persona_path =
                memory::checked_file(root, bot_id, PERSONA_FILE).map_err(AppError::InvalidInput)?;
            let memory_path =
                memory::checked_file(root, bot_id, MEMORY_FILE).map_err(AppError::InvalidInput)?;
            write_optional_file(&persona_path, persona)?;
            write_optional_file(&memory_path, memory_text)?;
        }
        other => {
            return Err(AppError::InvalidInput(format!(
                "invalid-memory-scope: {other}"
            )));
        }
    }
    Ok(read_dual_memory_in(config_root, bot_id, workspace_root))
}

/// 一键向指定层 `memory.md` 追加一条沉淀经验（不覆盖既有内容）。
pub fn append_dual_memory(
    bot_id: &str,
    scope: &str,
    workspace_root: Option<&str>,
    entry: &str,
) -> Result<BotDualMemory, AppError> {
    append_dual_memory_in(&get_app_config_dir(), bot_id, scope, workspace_root, entry)
}

fn bot_memory_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

fn read_existing_memory_strict(path: &Path) -> Result<String, AppError> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(String::new()),
        Err(e) => {
            return Err(AppError::IoContext {
                context: format!("检查记忆文件 {}", path.display()),
                source: e,
            });
        }
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(AppError::InvalidInput(format!(
            "memory-path-invalid:{}",
            path.display()
        )));
    }
    if meta.len() > memory::MAX_MEMORY_READ_BYTES {
        return Err(AppError::InvalidInput(format!(
            "memory-file-too-large:{}",
            path.display()
        )));
    }
    use std::io::Read;
    let file = std::fs::File::open(path).map_err(|e| AppError::IoContext {
        context: format!("读取记忆文件 {}", path.display()),
        source: e,
    })?;
    let mut bytes = Vec::new();
    file.take(memory::MAX_MEMORY_READ_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| AppError::IoContext {
            context: format!("读取记忆文件 {}", path.display()),
            source: e,
        })?;
    if bytes.len() as u64 > memory::MAX_MEMORY_READ_BYTES {
        return Err(AppError::InvalidInput(format!(
            "memory-file-too-large:{}",
            path.display()
        )));
    }
    let text = String::from_utf8(bytes).map_err(|_| {
        AppError::InvalidInput(format!("memory-file-invalid-utf8:{}", path.display()))
    })?;
    Ok(text.trim().to_string())
}

pub fn append_dual_memory_in(
    config_root: &Path,
    bot_id: &str,
    scope: &str,
    workspace_root: Option<&str>,
    entry: &str,
) -> Result<BotDualMemory, AppError> {
    let _guard = bot_memory_lock().lock().unwrap_or_else(|e| e.into_inner());
    let snippet = entry.trim();
    if snippet.is_empty() {
        return Err(AppError::InvalidInput("memory-entry-empty".into()));
    }
    let clipped: String = snippet.chars().take(2000).collect();
    let date = chrono::Local::now().format("%Y-%m-%d").to_string();
    let block = format!("## {date}\n- {}", clipped.replace('\n', "\n  "));

    let memory_path = match scope.trim() {
        "global" => global_bot_memory_dir_in(config_root, bot_id).join(MEMORY_FILE),
        "workspace" => {
            let root = workspace_root
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.contains('\0'))
                .ok_or_else(|| AppError::InvalidInput("workspace-not-mounted".into()))?;
            memory::checked_file(root, bot_id, MEMORY_FILE).map_err(AppError::InvalidInput)?
        }
        other => {
            return Err(AppError::InvalidInput(format!(
                "invalid-memory-scope: {other}"
            )));
        }
    };
    let existing = read_existing_memory_strict(&memory_path)?;
    let merged = if existing.is_empty() {
        block
    } else {
        format!("{existing}\n\n{block}")
    };
    // 仅原子更新 memory.md，绝不重写或删除 persona.md。
    crate::bots::domain::write_text_atomic(&memory_path, &format!("{merged}\n"))?;
    Ok(read_dual_memory_in(config_root, bot_id, workspace_root))
}

fn clip_tail(text: &str, limit: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= limit {
        return text.to_string();
    }
    chars[chars.len() - limit..].iter().collect()
}

/// 组装带出处标记的双层记忆提示词片段。
///
/// 强约束：未挂载工作区时绝不读取或注入任何项目级记忆。
pub fn compose_dual_memory_prompt(bot_id: &str, workspace_root: Option<&str>) -> Option<String> {
    compose_dual_memory_prompt_in(&get_app_config_dir(), bot_id, workspace_root)
}

pub(crate) fn compose_dual_memory_prompt_in(
    config_root: &Path,
    bot_id: &str,
    workspace_root: Option<&str>,
) -> Option<String> {
    let dual = read_dual_memory_in(config_root, bot_id, workspace_root);
    let mut out = String::new();

    if !dual.global_persona.is_empty() {
        out.push_str("\n\n[全局 persona.md（跨项目生效）]\n");
        out.push_str(&clip_tail(&dual.global_persona, BOT_MEMORY_INJECT_LIMIT));
    }
    if !dual.global_memory.is_empty() {
        out.push_str("\n\n[全局 memory.md（跨项目长期经验）]\n");
        out.push_str(&clip_tail(&dual.global_memory, BOT_MEMORY_INJECT_LIMIT));
    }
    if let Some(root) = dual.workspace_root.as_deref() {
        if !dual.workspace_persona.is_empty() {
            out.push_str(&format!(
                "\n\n[工作区叠加 persona.md（当前工作区: {root}）]\n"
            ));
            out.push_str(&clip_tail(&dual.workspace_persona, BOT_MEMORY_INJECT_LIMIT));
        }
        if !dual.workspace_memory.is_empty() {
            out.push_str(&format!(
                "\n\n[工作区叠加 memory.md（当前工作区: {root}）]\n"
            ));
            out.push_str(&clip_tail(&dual.workspace_memory, BOT_MEMORY_INJECT_LIMIT));
        }
    }

    (!out.is_empty()).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_origin_threads_dedups_and_renotifies_on_new_attempt() -> Result<(), AppError> {
        let db = Database::memory().expect("in-memory db");
        {
            let conn = lock_conn!(db.conn);
            conn.execute(
                "INSERT INTO router_task_runs
                 (task_id, root, state, worker_app, attempts, detail, started_at, ended_at, updated_at)
                 VALUES ('TASK-9', '/tmp/ws', 'working', 'antigravity', 1, NULL, 1000, NULL, 1500)",
                [],
            )
            .expect("insert working run");
        }

        db.link_task_origin_thread("/tmp/ws", "TASK-9", "thread-1")
            .expect("link origin");
        // working 态不应回流
        assert!(db
            .list_unnotified_origin_threads()
            .expect("list working")
            .is_empty());

        // 进入 done 态后应出现 1 条待汇报
        {
            let conn = lock_conn!(db.conn);
            conn.execute(
                "UPDATE router_task_runs
                 SET state = 'done', ended_at = 5000, updated_at = 5000
                 WHERE root = '/tmp/ws' AND task_id = 'TASK-9'",
                [],
            )
            .expect("mark done");
        }
        let first = db.list_unnotified_origin_threads().expect("list done");
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].thread_id, "thread-1");
        assert_eq!(first[0].state, "done");
        assert_eq!(first[0].duration_ms, Some(4000));

        // 标记已汇报后去重生效
        db.mark_task_origin_notified("/tmp/ws", "TASK-9", &first[0].notify_key)
            .expect("mark notified");
        assert!(db
            .list_unnotified_origin_threads()
            .expect("list after notify")
            .is_empty());

        // 重试产生新终态（attempts=2, failed）后应再次回流
        {
            let conn = lock_conn!(db.conn);
            conn.execute(
                "UPDATE router_task_runs
                 SET state = 'failed', attempts = 2, detail = 'boom', ended_at = 9000, updated_at = 9000
                 WHERE root = '/tmp/ws' AND task_id = 'TASK-9'",
                [],
            )
            .expect("mark failed retry");
        }
        let second = db.list_unnotified_origin_threads().expect("list retry");
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].state, "failed");
        assert_eq!(second[0].attempts, 2);
        assert_eq!(second[0].detail.as_deref(), Some("boom"));
        Ok(())
    }

    #[test]
    fn snooze_and_done_resurface_on_actionable_event_and_dedup_wakeup() -> Result<(), AppError> {
        let db = Database::memory()?;
        let thr = db.create_bot_thread(ThreadTargetKind::Bot, "lead", Some("速聊".into()), None)?;
        assert!(thr.workspace_root.is_none());

        let due_at = 50_000i64;
        let snoozed = db.set_bot_thread_snooze(&thr.id, Some(due_at))?;
        assert_eq!(snoozed.snoozed_until, Some(due_at));
        assert!(snoozed.done_at.is_none());

        // 未到期前不会被领取
        assert!(db.claim_due_snoozed_threads(49_999)?.is_empty());
        // 到期后原子领取一次，再次调用不会重复提醒
        let woken = db.claim_due_snoozed_threads(50_000)?;
        assert_eq!(woken.len(), 1);
        assert_eq!(woken[0].id, thr.id);
        assert!(db.claim_due_snoozed_threads(60_000)?.is_empty());

        // 设为明天提醒后，若发生报错/待审批消息，立即浮回待处理视图（不取消运行）
        db.set_bot_thread_snooze(&thr.id, Some(999_999_999))?;
        db.insert_bot_message(BotMessage {
            id: String::new(),
            thread_id: thr.id.clone(),
            sender_kind: MessageSenderKind::Bot,
            sender_bot_id: Some("lead".into()),
            sender_name: "Lead".into(),
            content: "需要审批".into(),
            attachments: Vec::new(),
            status: MessageStatus::AwaitingUser,
            hop_index: 0,
            duration_ms: None,
            created_at: 0,
        })?;
        let resurfaced = db.get_bot_thread(&thr.id)?.expect("exists");
        assert!(resurfaced.snoozed_until.is_none());
        assert!(resurfaced.done_at.is_none());

        // 标记完成后，绑定工作区仍保留历史消息与任务身份
        db.set_bot_thread_done(&thr.id, true)?;
        let mounted = db.mount_bot_thread_workspace(&thr.id, Some("/tmp/repo".into()))?;
        assert_eq!(mounted.id, thr.id);
        assert_eq!(mounted.workspace_root.as_deref(), Some("/tmp/repo"));
        assert_eq!(db.list_bot_messages(&thr.id)?.len(), 1);

        // 一键清理仅删除未绑定项目的临时会话，保留已绑定会话
        let quick =
            db.create_bot_thread(ThreadTargetKind::Bot, "lead", Some("临时".into()), None)?;
        assert_eq!(db.delete_quick_chat_threads()?, 1);
        assert!(db.get_bot_thread(&quick.id)?.is_none());
        assert!(db.get_bot_thread(&thr.id)?.is_some());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn workspace_dual_memory_blocks_symlinks() {
        use std::os::unix::fs::symlink;

        let config = tempfile::tempdir().expect("config");
        let ws = tempfile::tempdir().expect("ws");
        let outside = tempfile::tempdir().expect("outside");
        let secret = outside.path().join("secret.md");
        std::fs::write(&secret, "HOST_SECRET").expect("write secret");
        let ws_root = ws.path().to_string_lossy().into_owned();

        // 1. persona.md 为指向外部文件的软链
        let lead_dir = ws.path().join(".phi/agents/lead");
        std::fs::create_dir_all(&lead_dir).expect("mkdir lead");
        symlink(&secret, lead_dir.join(PERSONA_FILE)).expect("symlink persona");

        let dual = read_dual_memory_in(config.path(), "lead", Some(&ws_root));
        assert!(
            dual.workspace_persona.is_empty(),
            "symlinked workspace persona must read empty"
        );
        let save_err = save_dual_memory_in(
            config.path(),
            "lead",
            "workspace",
            Some(&ws_root),
            "ATTACK",
            "",
        );
        assert!(
            save_err.is_err(),
            "saving through symlinked persona must fail"
        );
        assert_eq!(
            std::fs::read_to_string(&secret).expect("secret"),
            "HOST_SECRET"
        );

        // 2. 父目录 .phi/agents/lead2 为指向外部目录的软链
        let agents_dir = ws.path().join(".phi/agents");
        symlink(outside.path(), agents_dir.join("lead2")).expect("symlink parent");
        std::fs::write(outside.path().join(MEMORY_FILE), "OUTSIDE_SECRET").expect("outside mem");

        let dual2 = read_dual_memory_in(config.path(), "lead2", Some(&ws_root));
        assert!(
            dual2.workspace_memory.is_empty(),
            "memory under symlinked dir must read empty"
        );
        let save_err2 = save_dual_memory_in(
            config.path(),
            "lead2",
            "workspace",
            Some(&ws_root),
            "p",
            "m",
        );
        assert!(
            save_err2.is_err(),
            "saving into symlinked parent dir must fail"
        );
        assert!(
            !outside.path().join(PERSONA_FILE).exists(),
            "outside dir must not be written"
        );
    }

    #[test]
    fn append_dual_memory_preserves_unreadable_persona_and_rejects_invalid_memory() {
        let config = tempfile::tempdir().expect("config");
        let ws = tempfile::tempdir().expect("ws");
        let ws_root = ws.path().to_string_lossy().into_owned();
        let lead_dir = ws.path().join(".phi/agents/lead");
        std::fs::create_dir_all(&lead_dir).expect("mkdir lead");

        // 1. Oversized persona.md must NOT be deleted when appending to memory.md.
        let persona_path = lead_dir.join(PERSONA_FILE);
        let big_persona = vec![b'A'; (memory::MAX_MEMORY_READ_BYTES as usize) + 64];
        std::fs::write(&persona_path, &big_persona).expect("write big persona");
        append_dual_memory_in(
            config.path(),
            "lead",
            "workspace",
            Some(&ws_root),
            "lesson 1",
        )
        .expect("append must succeed without touching persona.md");
        assert_eq!(
            std::fs::read(&persona_path).expect("persona survives"),
            big_persona
        );
        let mem_text = std::fs::read_to_string(lead_dir.join(MEMORY_FILE)).expect("memory written");
        assert!(mem_text.contains("lesson 1"));

        // 2. Non-UTF-8 memory.md (<= 1 MiB) must fail closed without overwriting existing bytes.
        let bad_bytes = vec![0xff, 0xfe, 0x80, b'x'];
        std::fs::write(lead_dir.join(MEMORY_FILE), &bad_bytes).expect("write invalid utf8");
        let err = append_dual_memory_in(
            config.path(),
            "lead",
            "workspace",
            Some(&ws_root),
            "should not overwrite",
        )
        .expect_err("invalid UTF-8 memory.md must error");
        assert!(err.to_string().contains("invalid-utf8"), "got: {err}");
        assert_eq!(
            std::fs::read(lead_dir.join(MEMORY_FILE)).expect("read preserved bad bytes"),
            bad_bytes
        );
    }
}
