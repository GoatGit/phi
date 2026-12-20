//! 统一任务规格（TaskSpec）：将「触发方式（Trigger）」与「协作模式（Pattern）」解耦。
//!
//! - Trigger: `once`（立即单次） | `timer`（单次定时 / 周期定时） | `signal`（连接器信号触发）
//! - Pattern: `solo`（单 Bot） | `arena`（同题竞跑） | `relay`（多 Bot 接力）
//!
//! 支持全局模式（`workspace_root = None`）与工作区模式，并提供后台调度器、信号触发入口与运行历史记录。

use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{Datelike, Local, NaiveDateTime, NaiveTime, TimeZone};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::Emitter;

use crate::bots::model::{
    GroupMode, MessageSenderKind, MessageStatus, ThreadTargetKind,
};
use crate::database::lock_conn;
use crate::error::AppError;
use crate::super_agent::store::now_ms;
use crate::Database;

fn db_err(e: impl std::fmt::Display) -> AppError {
    AppError::Database(format!("TaskSpecs: {e}"))
}

fn new_id(prefix: &str) -> String {
    format!("{prefix}-{}", uuid::Uuid::new_v4().simple())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TriggerKind {
    Once,
    Timer,
    Signal,
}

impl TriggerKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Once => "once",
            Self::Timer => "timer",
            Self::Signal => "signal",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "once" => Ok(Self::Once),
            "timer" => Ok(Self::Timer),
            "signal" => Ok(Self::Signal),
            other => Err(AppError::InvalidInput(format!(
                "invalid-trigger-kind:{other}"
            ))),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExecutionPattern {
    Solo,
    Arena,
    Relay,
}

impl ExecutionPattern {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Solo => "solo",
            Self::Arena => "arena",
            Self::Relay => "relay",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "solo" => Ok(Self::Solo),
            "arena" => Ok(Self::Arena),
            "relay" => Ok(Self::Relay),
            other => Err(AppError::InvalidInput(format!(
                "invalid-execution-pattern:{other}"
            ))),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskSpec {
    pub id: String,
    pub title: String,
    pub prompt: String,
    pub trigger_kind: TriggerKind,
    pub pattern: ExecutionPattern,
    pub target_kind: ThreadTargetKind,
    pub target_id: String,
    pub participant_bot_ids: Vec<String>,
    pub workspace_root: Option<String>,
    pub schedule_expr: Option<String>,
    pub signal_source: Option<String>,
    pub signal_filter: Option<String>,
    pub enabled: bool,
    pub next_run_at: Option<i64>,
    pub last_run_at: Option<i64>,
    pub run_count: i64,
    pub last_status: Option<String>,
    pub last_error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskSpecRun {
    pub id: String,
    pub spec_id: String,
    pub thread_id: Option<String>,
    pub status: String,
    pub summary: String,
    pub error: Option<String>,
    pub trigger_reason: String,
    pub duration_ms: Option<i64>,
    pub created_at: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTaskSpecInput {
    pub title: String,
    pub prompt: String,
    pub trigger_kind: TriggerKind,
    pub pattern: ExecutionPattern,
    pub target_kind: ThreadTargetKind,
    pub target_id: String,
    #[serde(default)]
    pub participant_bot_ids: Vec<String>,
    #[serde(default)]
    pub workspace_root: Option<String>,
    #[serde(default)]
    pub schedule_expr: Option<String>,
    #[serde(default)]
    pub signal_source: Option<String>,
    #[serde(default)]
    pub signal_filter: Option<String>,
}

pub(crate) fn create_tables(conn: &rusqlite::Connection) -> Result<(), AppError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS task_specs (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            prompt TEXT NOT NULL,
            trigger_kind TEXT NOT NULL,
            pattern TEXT NOT NULL,
            target_kind TEXT NOT NULL,
            target_id TEXT NOT NULL,
            participant_bot_ids TEXT NOT NULL DEFAULT '[]',
            workspace_root TEXT,
            schedule_expr TEXT,
            signal_source TEXT,
            signal_filter TEXT,
            enabled INTEGER NOT NULL DEFAULT 1,
            next_run_at INTEGER,
            last_run_at INTEGER,
            run_count INTEGER NOT NULL DEFAULT 0,
            last_status TEXT,
            last_error TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_task_specs_target
            ON task_specs(target_kind, target_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_task_specs_due
            ON task_specs(enabled, trigger_kind, next_run_at);

        CREATE TABLE IF NOT EXISTS task_spec_runs (
            id TEXT PRIMARY KEY,
            spec_id TEXT NOT NULL,
            thread_id TEXT,
            status TEXT NOT NULL,
            summary TEXT NOT NULL DEFAULT '',
            error TEXT,
            trigger_reason TEXT NOT NULL DEFAULT '',
            duration_ms INTEGER,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_task_spec_runs_spec
            ON task_spec_runs(spec_id, created_at DESC);",
    )
    .map_err(db_err)?;
    Ok(())
}

/// 解析定时表达式并返回下一次触发的毫秒时间戳。
/// 支持：
/// - `every 30m` / `every 2h` / `every 1d`（以及中文/简写 `30m` / `2h` / `1d`）
/// - `daily HH:MM`（或 `每天 HH:MM`）
/// - `once YYYY-MM-DD HH:MM`（或 `YYYY-MM-DD HH:MM`）
pub fn compute_next_run_at(expr: &str, base_ms: i64) -> Option<i64> {
    let raw = expr.trim().to_ascii_lowercase();
    if raw.is_empty() {
        return None;
    }

    // every 30m / every 2h / every 1d
    let interval_candidate = raw.strip_prefix("every ").map(str::trim).unwrap_or(&raw);
    if let Some(secs) = parse_duration_secs(interval_candidate) {
        if secs >= 60 {
            return Some(base_ms + secs * 1000);
        }
    }

    // daily HH:MM
    let daily_part = raw
        .strip_prefix("daily ")
        .or_else(|| expr.trim().strip_prefix("每天"))
        .map(str::trim);
    if let Some(hhmm) = daily_part {
        if let Ok(time) = NaiveTime::parse_from_str(hhmm, "%H:%M") {
            let now_local = Local.timestamp_millis_opt(base_ms).single()?;
            let today_dt = now_local.date_naive().and_time(time);
            let candidate = Local
                .from_local_datetime(&today_dt)
                .single()
                .or_else(|| Local.from_local_datetime(&today_dt).earliest())?;
            if candidate.timestamp_millis() > base_ms {
                return Some(candidate.timestamp_millis());
            }
            let tomorrow = now_local.date_naive().succ_opt()?.and_time(time);
            let next = Local
                .from_local_datetime(&tomorrow)
                .single()
                .or_else(|| Local.from_local_datetime(&tomorrow).earliest())?;
            return Some(next.timestamp_millis());
        }
    }

    // once YYYY-MM-DD HH:MM
    let once_part = raw.strip_prefix("once ").map(str::trim).unwrap_or(&raw);
    if let Ok(dt) = NaiveDateTime::parse_from_str(once_part, "%Y-%m-%d %H:%M") {
        let local_dt = Local
            .from_local_datetime(&dt)
            .single()
            .or_else(|| Local.from_local_datetime(&dt).earliest())?;
        let ts = local_dt.timestamp_millis();
        return if ts > base_ms { Some(ts) } else { None };
    }

    // 兜底：若形如 "HH:MM"，按每天 HH:MM 解释
    if let Ok(time) = NaiveTime::parse_from_str(&raw, "%H:%M") {
        let now_local = Local.timestamp_millis_opt(base_ms).single()?;
        let today = chrono::NaiveDate::from_ymd_opt(
            now_local.year(),
            now_local.month(),
            now_local.day(),
        )?;
        let today_dt = today.and_time(time);
        let candidate = Local.from_local_datetime(&today_dt).single()?;
        if candidate.timestamp_millis() > base_ms {
            return Some(candidate.timestamp_millis());
        }
        let tomorrow = today.succ_opt()?.and_time(time);
        return Local
            .from_local_datetime(&tomorrow)
            .single()
            .map(|d| d.timestamp_millis());
    }

    None
}

fn is_recurring_expr(expr: &str) -> bool {
    let raw = expr.trim().to_ascii_lowercase();
    if raw.starts_with("once ") {
        return false;
    }
    if raw.starts_with("every ") || raw.starts_with("daily ") || expr.trim().starts_with("每天") {
        return true;
    }
    parse_duration_secs(&raw).is_some() || NaiveTime::parse_from_str(&raw, "%H:%M").is_ok()
}

fn parse_duration_secs(s: &str) -> Option<i64> {
    let s = s.trim();
    if s.len() < 2 {
        return None;
    }
    let (num_str, unit) = s.split_at(s.len() - 1);
    let value: i64 = num_str.trim().parse().ok()?;
    if value <= 0 {
        return None;
    }
    match unit {
        "m" => Some(value * 60),
        "h" => Some(value * 3600),
        "d" => Some(value * 86400),
        _ => None,
    }
}

fn row_to_spec(row: &rusqlite::Row<'_>) -> rusqlite::Result<TaskSpec> {
    let trigger_raw: String = row.get(3)?;
    let pattern_raw: String = row.get(4)?;
    let target_kind_raw: String = row.get(5)?;
    let participants_raw: String = row.get(7)?;
    let participants: Vec<String> = serde_json::from_str(&participants_raw).unwrap_or_default();
    Ok(TaskSpec {
        id: row.get(0)?,
        title: row.get(1)?,
        prompt: row.get(2)?,
        trigger_kind: TriggerKind::parse(&trigger_raw).unwrap_or(TriggerKind::Once),
        pattern: ExecutionPattern::parse(&pattern_raw).unwrap_or(ExecutionPattern::Solo),
        target_kind: ThreadTargetKind::parse(&target_kind_raw).unwrap_or(ThreadTargetKind::Bot),
        target_id: row.get(6)?,
        participant_bot_ids: participants,
        workspace_root: row.get(8)?,
        schedule_expr: row.get(9)?,
        signal_source: row.get(10)?,
        signal_filter: row.get(11)?,
        enabled: row.get::<_, i64>(12)? != 0,
        next_run_at: row.get(13)?,
        last_run_at: row.get(14)?,
        run_count: row.get(15)?,
        last_status: row.get(16)?,
        last_error: row.get(17)?,
        created_at: row.get(18)?,
        updated_at: row.get(19)?,
    })
}

impl Database {
    pub fn create_task_spec(&self, input: CreateTaskSpecInput) -> Result<TaskSpec, AppError> {
        let title = input.title.trim();
        let prompt = input.prompt.trim();
        if prompt.is_empty() {
            return Err(AppError::InvalidInput("empty-task-prompt".into()));
        }
        let target_id = input.target_id.trim();
        if target_id.is_empty() {
            return Err(AppError::InvalidInput("missing-target-id".into()));
        }
        let final_title: String = if title.is_empty() {
            prompt.chars().take(36).collect()
        } else {
            title.chars().take(80).collect()
        };
        let now = now_ms();
        let schedule_expr = input
            .schedule_expr
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let signal_source = input
            .signal_source
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());
        let signal_filter = input
            .signal_filter
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let workspace_root = input
            .workspace_root
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let next_run_at = if input.trigger_kind == TriggerKind::Timer {
            schedule_expr
                .as_deref()
                .and_then(|expr| compute_next_run_at(expr, now))
        } else {
            None
        };
        let id = new_id("tspec");
        let participants_json =
            serde_json::to_string(&input.participant_bot_ids).unwrap_or_else(|_| "[]".into());
        let conn = lock_conn!(self.conn);
        conn.execute(
            "INSERT INTO task_specs (
                id, title, prompt, trigger_kind, pattern, target_kind, target_id,
                participant_bot_ids, workspace_root, schedule_expr, signal_source, signal_filter,
                enabled, next_run_at, last_run_at, run_count, last_status, last_error,
                created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 1, ?13, NULL, 0, NULL, NULL, ?14, ?14)",
            params![
                id,
                final_title,
                prompt,
                input.trigger_kind.as_str(),
                input.pattern.as_str(),
                input.target_kind.as_str(),
                target_id,
                participants_json,
                workspace_root,
                schedule_expr,
                signal_source,
                signal_filter,
                next_run_at,
                now,
            ],
        )
        .map_err(db_err)?;
        drop(conn);
        self.get_task_spec(&id)?
            .ok_or_else(|| db_err("inserted-task-spec-missing"))
    }

    pub fn get_task_spec(&self, id: &str) -> Result<Option<TaskSpec>, AppError> {
        let conn = lock_conn!(self.conn);
        conn.query_row(
            "SELECT id, title, prompt, trigger_kind, pattern, target_kind, target_id,
                    participant_bot_ids, workspace_root, schedule_expr, signal_source, signal_filter,
                    enabled, next_run_at, last_run_at, run_count, last_status, last_error,
                    created_at, updated_at
             FROM task_specs WHERE id = ?1",
            params![id.trim()],
            row_to_spec,
        )
        .optional()
        .map_err(db_err)
    }

    pub fn list_task_specs(
        &self,
        target_kind: Option<ThreadTargetKind>,
        target_id: Option<&str>,
    ) -> Result<Vec<TaskSpec>, AppError> {
        let conn = lock_conn!(self.conn);
        let mut out = Vec::new();
        match (target_kind, target_id.map(str::trim).filter(|s| !s.is_empty())) {
            (Some(tk), Some(tid)) => {
                let mut stmt = conn
                    .prepare(
                        "SELECT id, title, prompt, trigger_kind, pattern, target_kind, target_id,
                                participant_bot_ids, workspace_root, schedule_expr, signal_source, signal_filter,
                                enabled, next_run_at, last_run_at, run_count, last_status, last_error,
                                created_at, updated_at
                         FROM task_specs
                         WHERE target_kind = ?1 AND target_id = ?2
                         ORDER BY updated_at DESC",
                    )
                    .map_err(db_err)?;
                let rows = stmt
                    .query_map(params![tk.as_str(), tid], row_to_spec)
                    .map_err(db_err)?;
                for row in rows {
                    out.push(row.map_err(db_err)?);
                }
            }
            _ => {
                let mut stmt = conn
                    .prepare(
                        "SELECT id, title, prompt, trigger_kind, pattern, target_kind, target_id,
                                participant_bot_ids, workspace_root, schedule_expr, signal_source, signal_filter,
                                enabled, next_run_at, last_run_at, run_count, last_status, last_error,
                                created_at, updated_at
                         FROM task_specs
                         ORDER BY updated_at DESC",
                    )
                    .map_err(db_err)?;
                let rows = stmt.query_map([], row_to_spec).map_err(db_err)?;
                for row in rows {
                    out.push(row.map_err(db_err)?);
                }
            }
        }
        Ok(out)
    }

    pub fn toggle_task_spec(&self, id: &str, enabled: bool) -> Result<TaskSpec, AppError> {
        let existing = self
            .get_task_spec(id)?
            .ok_or_else(|| AppError::InvalidInput("task-spec-not-found".into()))?;
        let now = now_ms();
        let next_run_at = if enabled && existing.trigger_kind == TriggerKind::Timer {
            existing
                .schedule_expr
                .as_deref()
                .and_then(|expr| compute_next_run_at(expr, now))
                .or(existing.next_run_at)
        } else {
            existing.next_run_at
        };
        let conn = lock_conn!(self.conn);
        conn.execute(
            "UPDATE task_specs SET enabled = ?1, next_run_at = ?2, updated_at = ?3 WHERE id = ?4",
            params![i64::from(enabled), next_run_at, now, existing.id],
        )
        .map_err(db_err)?;
        drop(conn);
        self.get_task_spec(&existing.id)?
            .ok_or_else(|| db_err("updated-task-spec-missing"))
    }

    pub fn delete_task_spec(&self, id: &str) -> Result<bool, AppError> {
        let conn = lock_conn!(self.conn);
        let deleted = conn
            .execute("DELETE FROM task_specs WHERE id = ?1", params![id.trim()])
            .map_err(db_err)?;
        let _ = conn.execute(
            "DELETE FROM task_spec_runs WHERE spec_id = ?1",
            params![id.trim()],
        );
        Ok(deleted > 0)
    }

    pub fn list_task_spec_runs(
        &self,
        spec_id: &str,
        limit: usize,
    ) -> Result<Vec<TaskSpecRun>, AppError> {
        let conn = lock_conn!(self.conn);
        let mut stmt = conn
            .prepare(
                "SELECT id, spec_id, thread_id, status, summary, error, trigger_reason, duration_ms, created_at
                 FROM task_spec_runs
                 WHERE spec_id = ?1
                 ORDER BY created_at DESC
                 LIMIT ?2",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![spec_id.trim(), limit.clamp(1, 50) as i64], |r| {
                Ok(TaskSpecRun {
                    id: r.get(0)?,
                    spec_id: r.get(1)?,
                    thread_id: r.get(2)?,
                    status: r.get(3)?,
                    summary: r.get(4)?,
                    error: r.get(5)?,
                    trigger_reason: r.get(6)?,
                    duration_ms: r.get(7)?,
                    created_at: r.get(8)?,
                })
            })
            .map_err(db_err)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(db_err)?);
        }
        Ok(out)
    }

    pub fn record_task_spec_run(
        &self,
        spec_id: &str,
        thread_id: Option<&str>,
        status: &str,
        summary: &str,
        error: Option<&str>,
        trigger_reason: &str,
        duration_ms: Option<i64>,
        next_run_at_override: Option<Option<i64>>,
        disable_after_run: bool,
    ) -> Result<(), AppError> {
        let now = now_ms();
        let conn = lock_conn!(self.conn);
        conn.execute(
            "INSERT INTO task_spec_runs (
                id, spec_id, thread_id, status, summary, error, trigger_reason, duration_ms, created_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                new_id("tsrun"),
                spec_id,
                thread_id,
                status,
                summary.chars().take(400).collect::<String>(),
                error,
                trigger_reason,
                duration_ms,
                now,
            ],
        )
        .map_err(db_err)?;
        if let Some(next_opt) = next_run_at_override {
            conn.execute(
                "UPDATE task_specs
                 SET last_run_at = ?1, run_count = run_count + 1, last_status = ?2,
                     last_error = ?3, next_run_at = ?4, enabled = CASE WHEN ?5 = 1 THEN 0 ELSE enabled END,
                     updated_at = ?1
                 WHERE id = ?6",
                params![now, status, error, next_opt, i64::from(disable_after_run), spec_id],
            )
            .map_err(db_err)?;
        } else {
            conn.execute(
                "UPDATE task_specs
                 SET last_run_at = ?1, run_count = run_count + 1, last_status = ?2,
                     last_error = ?3, enabled = CASE WHEN ?4 = 1 THEN 0 ELSE enabled END,
                     updated_at = ?1
                 WHERE id = ?5",
                params![now, status, error, i64::from(disable_after_run), spec_id],
            )
            .map_err(db_err)?;
        }
        Ok(())
    }

    pub fn due_timer_task_specs(&self, now_ms_val: i64) -> Result<Vec<TaskSpec>, AppError> {
        let conn = lock_conn!(self.conn);
        let mut stmt = conn
            .prepare(
                "SELECT id, title, prompt, trigger_kind, pattern, target_kind, target_id,
                        participant_bot_ids, workspace_root, schedule_expr, signal_source, signal_filter,
                        enabled, next_run_at, last_run_at, run_count, last_status, last_error,
                        created_at, updated_at
                 FROM task_specs
                 WHERE enabled = 1 AND trigger_kind = 'timer'
                   AND next_run_at IS NOT NULL AND next_run_at <= ?1
                 ORDER BY next_run_at ASC",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![now_ms_val], row_to_spec)
            .map_err(db_err)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(db_err)?);
        }
        Ok(out)
    }

    pub fn matching_signal_task_specs(
        &self,
        source: &str,
        detail: &str,
    ) -> Result<Vec<TaskSpec>, AppError> {
        let src_clean = source.trim().to_ascii_lowercase();
        let detail_lower = detail.to_ascii_lowercase();
        let all = self.list_task_specs(None, None)?;
        Ok(all
            .into_iter()
            .filter(|s| {
                if !s.enabled || s.trigger_kind != TriggerKind::Signal {
                    return false;
                }
                let Some(ref rule_src) = s.signal_source else {
                    return false;
                };
                if rule_src != "*" && rule_src != &src_clean {
                    return false;
                }
                if let Some(ref f) = s.signal_filter {
                    let needle = f.trim().to_ascii_lowercase();
                    if !needle.is_empty() && !detail_lower.contains(&needle) {
                        return false;
                    }
                }
                true
            })
            .collect())
    }
}

/// 执行单条 TaskSpec，将结果落入目标 Bot / 群组线程并记录运行历史。
pub async fn execute_task_spec(
    app: &tauri::AppHandle,
    db: &Database,
    spec: &TaskSpec,
    trigger_reason: &str,
) -> Result<TaskSpecRun, String> {
    let started = Instant::now();
    let now = now_ms();
    let thread_title = format!("[{}] {}", spec.trigger_kind.as_str(), spec.title);
    let thread = db
        .create_bot_thread(
            spec.target_kind,
            &spec.target_id,
            Some(thread_title),
            spec.workspace_root.clone(),
        )
        .map_err(|e| e.to_string())?;

    let mode_override = match spec.pattern {
        ExecutionPattern::Solo => None,
        ExecutionPattern::Arena => Some(GroupMode::Arena),
        ExecutionPattern::Relay => Some(GroupMode::Relay),
    };
    let contender_override = if spec.pattern == ExecutionPattern::Arena
        && !spec.participant_bot_ids.is_empty()
    {
        Some(spec.participant_bot_ids.clone())
    } else {
        None
    };

    let content = format!("【{} · {}】\n{}", spec.title, trigger_reason, spec.prompt);
    let outcome = if spec.target_kind == ThreadTargetKind::Group {
        crate::bots::engine::send_message(
            app,
            db,
            &thread.id,
            Some(content),
            false,
            mode_override,
            None,
            contender_override.as_deref(),
        )
        .await
        .map(|res| {
            res.replies
                .first()
                .map(|m| m.content.clone())
                .unwrap_or_default()
        })
        .map_err(|e| e.to_string())
    } else {
        // 单 Bot：写入用户触发消息，调用底层引擎并写入回复
        let _ = db.insert_bot_message(crate::bots::model::BotMessage {
            id: uuid::Uuid::new_v4().to_string(),
            thread_id: thread.id.clone(),
            sender_kind: MessageSenderKind::User,
            sender_bot_id: None,
            sender_name: "任务触发".into(),
            content: content.clone(),
            attachments: Vec::new(),
            status: MessageStatus::Done,
            hop_index: 0,
            duration_ms: None,
            created_at: now,
        });
        let bot_opt = db
            .router_settings()
            .ok()
            .and_then(|s| s.agents.into_iter().find(|a| a.id == spec.target_id));
        match bot_opt {
            Some(bot) => {
                let res = crate::bots::engine::invoke_bot_chat_with_stream(
                    app,
                    &bot,
                    &bot.prompt,
                    &content,
                    Some(&thread.id),
                )
                .await;
                match res {
                    Ok((reply_text, elapsed_ms, _model)) => {
                        let _ = db.insert_bot_message(crate::bots::model::BotMessage {
                            id: uuid::Uuid::new_v4().to_string(),
                            thread_id: thread.id.clone(),
                            sender_kind: MessageSenderKind::Bot,
                            sender_bot_id: Some(bot.id.clone()),
                            sender_name: bot.name.clone(),
                            content: reply_text.clone(),
                            attachments: Vec::new(),
                            status: MessageStatus::Done,
                            hop_index: 0,
                            duration_ms: Some(elapsed_ms),
                            created_at: now_ms(),
                        });
                        Ok(reply_text)
                    }
                    Err(e) => {
                        let _ = db.insert_bot_message(crate::bots::model::BotMessage {
                            id: uuid::Uuid::new_v4().to_string(),
                            thread_id: thread.id.clone(),
                            sender_kind: MessageSenderKind::Bot,
                            sender_bot_id: Some(bot.id.clone()),
                            sender_name: bot.name.clone(),
                            content: e.clone(),
                            attachments: Vec::new(),
                            status: MessageStatus::Error,
                            hop_index: 0,
                            duration_ms: None,
                            created_at: now_ms(),
                        });
                        Err(e)
                    }
                }
            }
            None => Err("target-bot-not-found".into()),
        }
    };

    let elapsed = started.elapsed().as_millis() as i64;
    let is_timer = spec.trigger_kind == TriggerKind::Timer;
    let recurring = spec
        .schedule_expr
        .as_deref()
        .is_some_and(is_recurring_expr);
    let next_override = if is_timer {
        if recurring {
            Some(
                spec.schedule_expr
                    .as_deref()
                    .and_then(|expr| compute_next_run_at(expr, now_ms())),
            )
        } else {
            Some(None)
        }
    } else {
        None
    };
    let disable_after = is_timer && !recurring;

    let (status, summary, error) = match outcome {
        Ok(text) => ("ok", text.chars().take(240).collect::<String>(), None),
        Err(e) => ("error", String::new(), Some(e)),
    };

    let _ = db.record_task_spec_run(
        &spec.id,
        Some(&thread.id),
        status,
        &summary,
        error.as_deref(),
        trigger_reason,
        Some(elapsed),
        next_override,
        disable_after,
    );

    let _ = app.emit(
        "bot:thread-updated",
        serde_json::json!({
            "threadId": thread.id,
            "targetKind": spec.target_kind.as_str(),
            "targetId": spec.target_id,
        }),
    );
    let _ = app.emit(
        "taskspec:updated",
        serde_json::json!({ "specId": spec.id }),
    );

    Ok(TaskSpecRun {
        id: new_id("tsrun"),
        spec_id: spec.id.clone(),
        thread_id: Some(thread.id),
        status: status.into(),
        summary,
        error,
        trigger_reason: trigger_reason.into(),
        duration_ms: Some(elapsed),
        created_at: now_ms(),
    })
}

/// 触发连接器信号事件，匹配所有启用的 `signal` 规则并异步执行。
pub async fn fire_signal_event(
    app: tauri::AppHandle,
    db: Arc<Database>,
    source: String,
    detail: String,
) -> usize {
    let matched = db
        .matching_signal_task_specs(&source, &detail)
        .unwrap_or_default();
    let count = matched.len();
    let reason = format!("signal:{source}");
    for spec in matched {
        let app_c = app.clone();
        let db_c = db.clone();
        let r = reason.clone();
        tauri::async_runtime::spawn(async move {
            let _ = execute_task_spec(&app_c, &db_c, &spec, &r).await;
        });
    }
    count
}

/// 启动后台 `timer` 任务调度循环（每 30 秒检查一次到期规则）。
pub fn spawn_scheduler(app: tauri::AppHandle, db: Arc<Database>) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(30));
        loop {
            interval.tick().await;
            let now = now_ms();
            let due = match db.due_timer_task_specs(now) {
                Ok(list) => list,
                Err(_) => continue,
            };
            for spec in due {
                // 先推进 next_run_at 防止长任务在下一轮被重复触发
                let next_preview = spec
                    .schedule_expr
                    .as_deref()
                    .filter(|e| is_recurring_expr(e))
                    .and_then(|e| compute_next_run_at(e, now));
                if let Ok(conn) = db.conn.lock() {
                    let _ = conn.execute(
                        "UPDATE task_specs SET next_run_at = ?1, updated_at = ?2 WHERE id = ?3",
                        params![next_preview, now, spec.id],
                    );
                }
                let app_c = app.clone();
                let db_c = db.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = execute_task_spec(&app_c, &db_c, &spec, "timer").await;
                });
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compute_next_run_parses_interval_daily_and_once() {
        let base = 1_700_000_000_000;
        let m30 = compute_next_run_at("every 30m", base).expect("30m");
        assert_eq!(m30, base + 30 * 60 * 1000);
        let h2 = compute_next_run_at("2h", base).expect("2h");
        assert_eq!(h2, base + 2 * 3600 * 1000);
        assert!(compute_next_run_at("daily 09:00", base).is_some());
        assert!(is_recurring_expr("every 30m"));
        assert!(is_recurring_expr("daily 09:00"));
        assert!(!is_recurring_expr("once 2030-01-01 09:00"));
    }

    #[test]
    fn task_spec_crud_and_signal_matching_roundtrip() {
        let db = Database::memory().expect("memory db");
        let spec = db
            .create_task_spec(CreateTaskSpecInput {
                title: "Gmail 发票提醒".into(),
                prompt: "提取金额并汇总".into(),
                trigger_kind: TriggerKind::Signal,
                pattern: ExecutionPattern::Solo,
                target_kind: ThreadTargetKind::Bot,
                target_id: "bot-lead".into(),
                participant_bot_ids: vec![],
                workspace_root: None,
                schedule_expr: None,
                signal_source: Some("gmail".into()),
                signal_filter: Some("invoice".into()),
            })
            .expect("create spec");

        let matched = db
            .matching_signal_task_specs("gmail", "New Invoice #1024")
            .expect("match");
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].id, spec.id);

        let missed = db
            .matching_signal_task_specs("gmail", "Weekly newsletter")
            .expect("miss");
        assert!(missed.is_empty());

        let paused = db.toggle_task_spec(&spec.id, false).expect("pause");
        assert!(!paused.enabled);
        assert!(db
            .matching_signal_task_specs("gmail", "New Invoice #1024")
            .expect("paused miss")
            .is_empty());

        assert!(db.delete_task_spec(&spec.id).expect("delete"));
        assert!(db.get_task_spec(&spec.id).expect("get").is_none());
    }
}
