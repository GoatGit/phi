//! 统一任务规格（TaskSpec）：将「触发方式（Trigger）」与「协作模式（Pattern）」解耦，
//! 并与 `BotThread` / Backlog 看板卡 / 两阶段运行记录 / 崩溃对账与断点续做打通。
//!
//! - Trigger: `once`（立即单次） | `timer`（单次定时 / 周期定时） | `signal`（连接器信号触发）
//! - Pattern: `solo`（单 Bot） | `arena`（同题竞跑） | `relay`（多 Bot 接力）
//! - Status:  `running` -> `ok` | `awaiting_user` | `cancelled` | `interrupted` | `error`

use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{Datelike, Local, NaiveDateTime, NaiveTime, TimeZone};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::Emitter;

use crate::bots::model::{GroupMode, MessageSenderKind, MessageStatus, ThreadTargetKind};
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
    pub board_task_id: Option<String>,
    pub max_hops: Option<u32>,
    pub thread_policy: String,
    pub missed_policy: String,
    pub schedule_expr: Option<String>,
    pub signal_source: Option<String>,
    pub signal_filter: Option<String>,
    pub enabled: bool,
    pub active_run_id: Option<String>,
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
    pub board_task_id: Option<String>,
    pub status: String,
    pub summary: String,
    pub error: Option<String>,
    pub error_kind: Option<String>,
    pub trigger_reason: String,
    pub attempt: i64,
    pub idempotency_key: Option<String>,
    pub checkpoint_json: Option<String>,
    pub duration_ms: Option<i64>,
    pub started_at: Option<i64>,
    pub updated_at: Option<i64>,
    pub finished_at: Option<i64>,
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
    pub board_task_id: Option<String>,
    #[serde(default)]
    pub max_hops: Option<u32>,
    #[serde(default)]
    pub thread_policy: Option<String>,
    #[serde(default)]
    pub missed_policy: Option<String>,
    #[serde(default)]
    pub sync_to_board: Option<bool>,
    #[serde(default)]
    pub schedule_expr: Option<String>,
    #[serde(default)]
    pub signal_source: Option<String>,
    #[serde(default)]
    pub signal_filter: Option<String>,
}

fn ensure_column(
    conn: &rusqlite::Connection,
    table: &str,
    col: &str,
    ddl_type: &str,
) -> Result<(), AppError> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(db_err)?;
    let exists = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(db_err)?
        .filter_map(Result::ok)
        .any(|name| name == col);
    if !exists {
        conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {col} {ddl_type};"))
            .map_err(db_err)?;
    }
    Ok(())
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
            board_task_id TEXT,
            max_hops INTEGER,
            thread_policy TEXT NOT NULL DEFAULT 'reuse',
            missed_policy TEXT NOT NULL DEFAULT 'skip',
            schedule_expr TEXT,
            signal_source TEXT,
            signal_filter TEXT,
            enabled INTEGER NOT NULL DEFAULT 1,
            active_run_id TEXT,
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
            board_task_id TEXT,
            status TEXT NOT NULL,
            summary TEXT NOT NULL DEFAULT '',
            error TEXT,
            error_kind TEXT,
            trigger_reason TEXT NOT NULL DEFAULT '',
            attempt INTEGER NOT NULL DEFAULT 1,
            idempotency_key TEXT,
            checkpoint_json TEXT,
            duration_ms INTEGER,
            started_at INTEGER,
            updated_at INTEGER,
            finished_at INTEGER,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_task_spec_runs_spec
            ON task_spec_runs(spec_id, created_at DESC);",
    )
    .map_err(db_err)?;

    // 幂等补齐历史库可能缺少的新列
    ensure_column(conn, "task_specs", "board_task_id", "TEXT")?;
    ensure_column(conn, "task_specs", "max_hops", "INTEGER")?;
    ensure_column(
        conn,
        "task_specs",
        "thread_policy",
        "TEXT NOT NULL DEFAULT 'reuse'",
    )?;
    ensure_column(
        conn,
        "task_specs",
        "missed_policy",
        "TEXT NOT NULL DEFAULT 'skip'",
    )?;
    ensure_column(conn, "task_specs", "active_run_id", "TEXT")?;

    ensure_column(conn, "task_spec_runs", "board_task_id", "TEXT")?;
    ensure_column(conn, "task_spec_runs", "error_kind", "TEXT")?;
    ensure_column(
        conn,
        "task_spec_runs",
        "attempt",
        "INTEGER NOT NULL DEFAULT 1",
    )?;
    ensure_column(conn, "task_spec_runs", "idempotency_key", "TEXT")?;
    ensure_column(conn, "task_spec_runs", "checkpoint_json", "TEXT")?;
    ensure_column(conn, "task_spec_runs", "started_at", "INTEGER")?;
    ensure_column(conn, "task_spec_runs", "updated_at", "INTEGER")?;
    ensure_column(conn, "task_spec_runs", "finished_at", "INTEGER")?;

    conn.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_task_spec_runs_idem
            ON task_spec_runs(idempotency_key) WHERE idempotency_key IS NOT NULL;
         CREATE INDEX IF NOT EXISTS idx_task_spec_runs_status
            ON task_spec_runs(status);",
    )
    .map_err(db_err)?;
    Ok(())
}

/// 解析定时表达式并返回下一次触发的毫秒时间戳。
pub fn compute_next_run_at(expr: &str, base_ms: i64) -> Option<i64> {
    let raw = expr.trim().to_ascii_lowercase();
    if raw.is_empty() {
        return None;
    }

    let interval_candidate = raw.strip_prefix("every ").map(str::trim).unwrap_or(&raw);
    if let Some(secs) = parse_duration_secs(interval_candidate) {
        if secs >= 60 {
            return secs
                .checked_mul(1000)
                .and_then(|ms| base_ms.checked_add(ms));
        }
    }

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

    let once_part = raw.strip_prefix("once ").map(str::trim).unwrap_or(&raw);
    if let Ok(dt) = NaiveDateTime::parse_from_str(once_part, "%Y-%m-%d %H:%M") {
        let local_dt = Local
            .from_local_datetime(&dt)
            .single()
            .or_else(|| Local.from_local_datetime(&dt).earliest())?;
        let ts = local_dt.timestamp_millis();
        return if ts > base_ms { Some(ts) } else { None };
    }

    if let Ok(time) = NaiveTime::parse_from_str(&raw, "%H:%M") {
        let now_local = Local.timestamp_millis_opt(base_ms).single()?;
        let today =
            chrono::NaiveDate::from_ymd_opt(now_local.year(), now_local.month(), now_local.day())?;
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

    // 统一兜底复用 tasks::schedule 解析器，兼容 Backlog 卡片格式（如 45 / 90m / 09:30 / 每天 09:30 / YYYY-MM-DD HH:MM）
    if let Ok(Some(spec)) = crate::tasks::schedule::parse(Some(expr), None)
        .or_else(|_| crate::tasks::schedule::parse(None, Some(expr)))
    {
        return spec.due_at(Some(base_ms));
    }

    None
}

pub fn is_recurring_expr(expr: &str) -> bool {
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
    let (num_str, factor) = if let Some(rest) = s.strip_suffix('m') {
        (rest, 60_i64)
    } else if let Some(rest) = s.strip_suffix('h') {
        (rest, 3600_i64)
    } else if let Some(rest) = s.strip_suffix('d') {
        (rest, 86400_i64)
    } else {
        return None;
    };
    let value: i64 = num_str.trim().parse().ok()?;
    if value <= 0 {
        return None;
    }
    value.checked_mul(factor)
}

const SPEC_SELECT: &str = "SELECT id, title, prompt, trigger_kind, pattern, target_kind, target_id,
            participant_bot_ids, workspace_root, board_task_id, max_hops, thread_policy,
            missed_policy, schedule_expr, signal_source, signal_filter,
            enabled, active_run_id, next_run_at, last_run_at, run_count, last_status,
            last_error, created_at, updated_at
     FROM task_specs";

const RUN_SELECT: &str =
    "SELECT id, spec_id, thread_id, board_task_id, status, summary, error, error_kind,
            trigger_reason, attempt, idempotency_key, checkpoint_json, duration_ms,
            started_at, updated_at, finished_at, created_at
     FROM task_spec_runs";

fn row_to_spec(row: &rusqlite::Row<'_>) -> rusqlite::Result<TaskSpec> {
    let trigger_raw: String = row.get(3)?;
    let pattern_raw: String = row.get(4)?;
    let target_kind_raw: String = row.get(5)?;
    let participants_raw: String = row.get(7)?;
    let participants: Vec<String> = serde_json::from_str(&participants_raw).unwrap_or_default();
    let max_hops: Option<i64> = row.get(10)?;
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
        board_task_id: row.get(9)?,
        max_hops: max_hops.and_then(|v| u32::try_from(v).ok()),
        thread_policy: row.get(11)?,
        missed_policy: row.get(12)?,
        schedule_expr: row.get(13)?,
        signal_source: row.get(14)?,
        signal_filter: row.get(15)?,
        enabled: row.get::<_, i64>(16)? != 0,
        active_run_id: row.get(17)?,
        next_run_at: row.get(18)?,
        last_run_at: row.get(19)?,
        run_count: row.get(20)?,
        last_status: row.get(21)?,
        last_error: row.get(22)?,
        created_at: row.get(23)?,
        updated_at: row.get(24)?,
    })
}

fn row_to_run(row: &rusqlite::Row<'_>) -> rusqlite::Result<TaskSpecRun> {
    Ok(TaskSpecRun {
        id: row.get(0)?,
        spec_id: row.get(1)?,
        thread_id: row.get(2)?,
        board_task_id: row.get(3)?,
        status: row.get(4)?,
        summary: row.get(5)?,
        error: row.get(6)?,
        error_kind: row.get(7)?,
        trigger_reason: row.get(8)?,
        attempt: row.get(9)?,
        idempotency_key: row.get(10)?,
        checkpoint_json: row.get(11)?,
        duration_ms: row.get(12)?,
        started_at: row.get(13)?,
        updated_at: row.get(14)?,
        finished_at: row.get(15)?,
        created_at: row.get(16)?,
    })
}

#[derive(Debug, Clone)]
pub enum BeginTaskSpecRunOutcome {
    Started(TaskSpecRun),
    Existing(TaskSpecRun),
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
        // 单 Bot 目标不再静默降级 arena/relay 为 solo
        if input.target_kind == ThreadTargetKind::Bot && input.pattern != ExecutionPattern::Solo {
            return Err(AppError::InvalidInput(
                "multi-bot-pattern-requires-group".into(),
            ));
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
        let workspace_root = match input
            .workspace_root
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(raw) => Some(crate::bots::bridge::validate_registered_workspace(
                self, raw,
            )?),
            None => crate::tasks::commands::default_workspace_root_if_exists().and_then(|def| {
                crate::bots::bridge::validate_registered_workspace(self, &def).ok()
            }),
        };
        let thread_policy = match input.thread_policy.as_deref() {
            Some("new") => "new",
            Some("reuse") => "reuse",
            _ if input.trigger_kind == TriggerKind::Once => "new",
            _ => "reuse",
        };
        let missed_policy = match input.missed_policy.as_deref() {
            Some("run_once") => "run_once",
            _ => "skip",
        };
        let max_hops = input.max_hops.map(|v| v.clamp(1, 5));

        // 挂载工作区且允许同步看板时，自动建/关联一张 Backlog 卡片
        let mut board_task_id = input
            .board_task_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let want_board_sync = input
            .sync_to_board
            .unwrap_or(input.trigger_kind == TriggerKind::Once);
        if board_task_id.is_none() && want_board_sync {
            if let Some(ref ws_root) = workspace_root {
                let assignee = if input.target_kind == ThreadTargetKind::Bot {
                    Some(target_id)
                } else {
                    None
                };
                let detail = crate::bots::bridge::promote_message_to_task(
                    self,
                    ws_root,
                    &final_title,
                    prompt,
                    assignee,
                )?;
                board_task_id = Some(detail.task.id);
            }
        }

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
                participant_bot_ids, workspace_root, board_task_id, max_hops, thread_policy,
                missed_policy, schedule_expr, signal_source, signal_filter,
                enabled, active_run_id, next_run_at, last_run_at, run_count, last_status,
                last_error, created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, 1, NULL, ?17, NULL, 0, NULL, NULL, ?18, ?18)",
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
                board_task_id,
                max_hops.map(i64::from),
                thread_policy,
                missed_policy,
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
            &format!("{SPEC_SELECT} WHERE id = ?1"),
            params![id.trim()],
            row_to_spec,
        )
        .optional()
        .map_err(db_err)
    }

    pub fn get_task_spec_run(&self, id: &str) -> Result<Option<TaskSpecRun>, AppError> {
        let conn = lock_conn!(self.conn);
        conn.query_row(
            &format!("{RUN_SELECT} WHERE id = ?1"),
            params![id.trim()],
            row_to_run,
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
        match (
            target_kind,
            target_id.map(str::trim).filter(|s| !s.is_empty()),
        ) {
            (Some(tk), Some(tid)) => {
                let mut stmt = conn
                    .prepare(&format!(
                        "{SPEC_SELECT} WHERE target_kind = ?1 AND target_id = ?2 ORDER BY updated_at DESC"
                    ))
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
                    .prepare(&format!("{SPEC_SELECT} ORDER BY updated_at DESC"))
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
            .prepare(&format!(
                "{RUN_SELECT} WHERE spec_id = ?1 ORDER BY created_at DESC LIMIT ?2"
            ))
            .map_err(db_err)?;
        let rows = stmt
            .query_map(
                params![spec_id.trim(), limit.clamp(1, 50) as i64],
                row_to_run,
            )
            .map_err(db_err)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(db_err)?);
        }
        Ok(out)
    }

    /// 两阶段执行第 1 阶段：原子抢占 `active_run_id` 并写入 `status = 'running'` 运行记录，返回真实落库记录。
    pub fn begin_task_spec_run(
        &self,
        spec: &TaskSpec,
        thread_id: &str,
        trigger_reason: &str,
        idempotency_key: Option<&str>,
        attempt: i64,
    ) -> Result<TaskSpecRun, AppError> {
        match self.begin_task_spec_run_checked(
            spec,
            thread_id,
            trigger_reason,
            idempotency_key,
            attempt,
        )? {
            BeginTaskSpecRunOutcome::Started(run) | BeginTaskSpecRunOutcome::Existing(run) => {
                Ok(run)
            }
        }
    }

    pub fn begin_task_spec_run_checked(
        &self,
        spec: &TaskSpec,
        thread_id: &str,
        trigger_reason: &str,
        idempotency_key: Option<&str>,
        attempt: i64,
    ) -> Result<BeginTaskSpecRunOutcome, AppError> {
        let idem = idempotency_key
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let now = now_ms();
        let conn = lock_conn!(self.conn);
        if let Some(ref k) = idem {
            if let Some(existing) = conn
                .query_row(
                    &format!("{RUN_SELECT} WHERE idempotency_key = ?1"),
                    params![k],
                    row_to_run,
                )
                .optional()
                .map_err(db_err)?
            {
                return Ok(BeginTaskSpecRunOutcome::Existing(existing));
            }
        }
        let run_id = new_id("tsrun");
        let is_non_recurring_timer = spec.trigger_kind == TriggerKind::Timer
            && !spec.schedule_expr.as_deref().is_some_and(is_recurring_expr);

        // 原子抢占 active_run_id；若为一次性定时任务同时置 enabled=0 防崩溃后永久卡死
        let claimed = conn
            .execute(
                "UPDATE task_specs
                 SET active_run_id = ?1,
                     enabled = CASE WHEN ?2 = 1 THEN 0 ELSE enabled END,
                     updated_at = ?3
                 WHERE id = ?4 AND active_run_id IS NULL",
                params![run_id, i64::from(is_non_recurring_timer), now, spec.id],
            )
            .map_err(db_err)?;
        if claimed == 0 {
            return Err(AppError::InvalidInput("task-spec-already-running".into()));
        }

        let insert_res = conn.execute(
            "INSERT INTO task_spec_runs (
                id, spec_id, thread_id, board_task_id, status, summary, error, error_kind,
                trigger_reason, attempt, idempotency_key, checkpoint_json, duration_ms,
                started_at, updated_at, finished_at, created_at
            ) VALUES (?1, ?2, ?3, ?4, 'running', '', NULL, NULL, ?5, ?6, ?7, NULL, NULL, ?8, ?8, NULL, ?8)",
            params![
                run_id,
                spec.id,
                thread_id,
                spec.board_task_id,
                trigger_reason,
                attempt.max(1),
                idem,
                now,
            ],
        );
        if let Err(e) = insert_res {
            let _ = conn.execute(
                "UPDATE task_specs SET active_run_id = NULL WHERE id = ?1 AND active_run_id = ?2",
                params![spec.id, run_id],
            );
            return Err(db_err(e));
        }
        drop(conn);
        let run = self
            .get_task_spec_run(&run_id)?
            .ok_or_else(|| db_err("inserted-run-missing"))?;
        Ok(BeginTaskSpecRunOutcome::Started(run))
    }

    /// 两阶段执行第 2 阶段：按真实 `run_id` 更新终态并释放 `active_run_id`。
    #[allow(clippy::too_many_arguments)]
    pub fn finish_task_spec_run(
        &self,
        spec_id: &str,
        run_id: &str,
        status: &str,
        summary: &str,
        error: Option<&str>,
        error_kind: Option<&str>,
        checkpoint_json: Option<&str>,
        duration_ms: i64,
        next_run_at_override: Option<Option<i64>>,
    ) -> Result<TaskSpecRun, AppError> {
        let now = now_ms();
        let conn = lock_conn!(self.conn);
        conn.execute(
            "UPDATE task_spec_runs
             SET status = ?1, summary = ?2, error = ?3, error_kind = ?4,
                 checkpoint_json = ?5, duration_ms = ?6, updated_at = ?7, finished_at = ?7
             WHERE id = ?8",
            params![
                status,
                summary.chars().take(400).collect::<String>(),
                error,
                error_kind,
                checkpoint_json,
                duration_ms,
                now,
                run_id,
            ],
        )
        .map_err(db_err)?;

        if let Some(next_opt) = next_run_at_override {
            conn.execute(
                "UPDATE task_specs
                 SET active_run_id = CASE WHEN active_run_id = ?1 THEN NULL ELSE active_run_id END,
                     last_run_at = ?2, run_count = run_count + 1, last_status = ?3,
                     last_error = ?4, next_run_at = ?5, updated_at = ?2
                 WHERE id = ?6",
                params![run_id, now, status, error, next_opt, spec_id],
            )
            .map_err(db_err)?;
        } else {
            conn.execute(
                "UPDATE task_specs
                 SET active_run_id = CASE WHEN active_run_id = ?1 THEN NULL ELSE active_run_id END,
                     last_run_at = ?2, run_count = run_count + 1, last_status = ?3,
                     last_error = ?4, updated_at = ?2
                 WHERE id = ?5",
                params![run_id, now, status, error, spec_id],
            )
            .map_err(db_err)?;
        }
        drop(conn);
        self.get_task_spec_run(run_id)?
            .ok_or_else(|| db_err("finished-run-missing"))
    }

    /// 进程启动对账：将崩溃前遗留的 `running` 运行记录标记为 `interrupted` 并释放 `active_run_id`。
    pub fn reconcile_interrupted_runs(&self) -> Result<usize, AppError> {
        let now = now_ms();
        let conn = lock_conn!(self.conn);
        let affected = conn
            .execute(
                "UPDATE task_spec_runs
                 SET status = 'interrupted',
                     error = COALESCE(error, '进程重启导致运行中断，可点击断点续做'),
                     error_kind = 'app_restarted',
                     updated_at = ?1,
                     finished_at = ?1
                 WHERE status = 'running'",
                params![now],
            )
            .map_err(db_err)?;
        let _ = conn.execute(
            "UPDATE task_specs SET active_run_id = NULL, updated_at = ?1 WHERE active_run_id IS NOT NULL",
            params![now],
        );
        Ok(affected)
    }

    /// 原子抢占到期定时器，避免并发双跑。
    pub fn claim_due_timer_spec(&self, spec: &TaskSpec, now_ms_val: i64) -> Result<bool, AppError> {
        let Some(expected_due) = spec.next_run_at else {
            return Ok(false);
        };
        let next_preview = spec
            .schedule_expr
            .as_deref()
            .filter(|e| is_recurring_expr(e))
            .and_then(|e| compute_next_run_at(e, now_ms_val));
        let conn = lock_conn!(self.conn);
        let rows = conn
            .execute(
                "UPDATE task_specs
                 SET next_run_at = ?1, updated_at = ?2
                 WHERE id = ?3 AND enabled = 1 AND active_run_id IS NULL AND next_run_at = ?4",
                params![next_preview, now_ms_val, spec.id, expected_due],
            )
            .map_err(db_err)?;
        Ok(rows > 0)
    }

    pub fn due_timer_task_specs(&self, now_ms_val: i64) -> Result<Vec<TaskSpec>, AppError> {
        let conn = lock_conn!(self.conn);
        let mut stmt = conn
            .prepare(&format!(
                "{SPEC_SELECT}
                 WHERE enabled = 1 AND trigger_kind = 'timer'
                   AND active_run_id IS NULL
                   AND next_run_at IS NOT NULL AND next_run_at <= ?1
                 ORDER BY next_run_at ASC"
            ))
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

    /// SQL 下推信号来源过滤，避免全表加载内存筛选。
    pub fn matching_signal_task_specs(
        &self,
        source: &str,
        detail: &str,
    ) -> Result<Vec<TaskSpec>, AppError> {
        let src_clean = source.trim().to_ascii_lowercase();
        let detail_lower = detail.to_ascii_lowercase();
        let conn = lock_conn!(self.conn);
        let mut stmt = conn
            .prepare(&format!(
                "{SPEC_SELECT}
                 WHERE enabled = 1 AND trigger_kind = 'signal'
                   AND (signal_source = '*' OR signal_source = ?1)"
            ))
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![src_clean], row_to_spec)
            .map_err(db_err)?;
        let mut out = Vec::new();
        for row in rows {
            let spec = row.map_err(db_err)?;
            if let Some(ref f) = spec.signal_filter {
                let needle = f.trim().to_ascii_lowercase();
                if !needle.is_empty() && !detail_lower.contains(&needle) {
                    continue;
                }
            }
            out.push(spec);
        }
        Ok(out)
    }
}

fn resolve_thread_for_spec(db: &Database, spec: &TaskSpec) -> Result<String, String> {
    if spec.thread_policy == "reuse" {
        if let Ok(existing_threads) = db.list_bot_threads(spec.target_kind, &spec.target_id) {
            let marker = format!("[{}] {}", spec.trigger_kind.as_str(), spec.title);
            if let Some(found) = existing_threads.into_iter().find(|t| t.title == marker) {
                return Ok(found.id);
            }
        }
    }
    let thread_title = format!("[{}] {}", spec.trigger_kind.as_str(), spec.title);
    db.create_bot_thread(
        spec.target_kind,
        &spec.target_id,
        Some(thread_title),
        spec.workspace_root.clone(),
    )
    .map(|t| t.id)
    .map_err(|e| e.to_string())
}

/// 执行单条 TaskSpec（两阶段原子落库，支持幂等键、线程复用与 Relay `awaiting_user` 状态透传）。
pub async fn execute_task_spec(
    app: &tauri::AppHandle,
    db: &Database,
    spec: &TaskSpec,
    trigger_reason: &str,
) -> Result<TaskSpecRun, String> {
    execute_task_spec_inner(app, db, spec, trigger_reason, None, None, false, 1, true).await
}

pub async fn execute_task_spec_with_options(
    app: &tauri::AppHandle,
    db: &Database,
    spec: &TaskSpec,
    trigger_reason: &str,
    idempotency_key: Option<&str>,
) -> Result<TaskSpecRun, String> {
    execute_task_spec_with_options_and_connectors(
        app,
        db,
        spec,
        trigger_reason,
        idempotency_key,
        true,
    )
    .await
}

pub async fn execute_task_spec_with_options_and_connectors(
    app: &tauri::AppHandle,
    db: &Database,
    spec: &TaskSpec,
    trigger_reason: &str,
    idempotency_key: Option<&str>,
    allow_connectors: bool,
) -> Result<TaskSpecRun, String> {
    execute_task_spec_inner(
        app,
        db,
        spec,
        trigger_reason,
        idempotency_key,
        None,
        false,
        1,
        allow_connectors,
    )
    .await
}

/// 断点续做：复用原线程并按 checkpoint（如 Relay awaiting_user）继续推进。
pub async fn resume_task_spec_run(
    app: &tauri::AppHandle,
    db: &Database,
    run_id: &str,
) -> Result<TaskSpecRun, String> {
    resume_task_spec_run_with_connectors(app, db, run_id, true).await
}

pub async fn resume_task_spec_run_with_connectors(
    app: &tauri::AppHandle,
    db: &Database,
    run_id: &str,
    allow_connectors: bool,
) -> Result<TaskSpecRun, String> {
    let prev = db
        .get_task_spec_run(run_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "task-spec-run-not-found".to_string())?;
    let spec = db
        .get_task_spec(&prev.spec_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "task-spec-not-found".to_string())?;
    let continue_relay = prev.status == "awaiting_user" && spec.pattern == ExecutionPattern::Relay;
    execute_task_spec_inner(
        app,
        db,
        &spec,
        "resume",
        None,
        prev.thread_id.as_deref(),
        continue_relay,
        prev.attempt + 1,
        allow_connectors,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn execute_task_spec_inner(
    app: &tauri::AppHandle,
    db: &Database,
    spec: &TaskSpec,
    trigger_reason: &str,
    idempotency_key: Option<&str>,
    reuse_thread_id: Option<&str>,
    continue_relay: bool,
    attempt: i64,
    allow_connectors: bool,
) -> Result<TaskSpecRun, String> {
    let started = Instant::now();
    let thread_id = match reuse_thread_id {
        Some(tid) if !tid.trim().is_empty() => tid.trim().to_string(),
        _ => resolve_thread_for_spec(db, spec)?,
    };

    let run = match db
        .begin_task_spec_run_checked(spec, &thread_id, trigger_reason, idempotency_key, attempt)
        .map_err(|e| e.to_string())?
    {
        BeginTaskSpecRunOutcome::Started(run) => run,
        BeginTaskSpecRunOutcome::Existing(existing) => return Ok(existing),
    };

    let _ = app.emit(
        "taskspec:updated",
        serde_json::json!({ "specId": spec.id, "runId": run.id, "status": "running" }),
    );

    let mode_override = match spec.pattern {
        ExecutionPattern::Solo => None,
        ExecutionPattern::Arena => Some(GroupMode::Arena),
        ExecutionPattern::Relay => Some(GroupMode::Relay),
    };
    let contender_override =
        if spec.pattern == ExecutionPattern::Arena && !spec.participant_bot_ids.is_empty() {
            Some(spec.participant_bot_ids.clone())
        } else {
            None
        };

    let content = if continue_relay {
        None
    } else {
        Some(format!(
            "【{} · {}】\n{}",
            spec.title, trigger_reason, spec.prompt
        ))
    };

    let mut awaiting_user = false;
    let outcome = if spec.target_kind == ThreadTargetKind::Group {
        crate::bots::engine::send_message_for_remote(
            app,
            db,
            &thread_id,
            content,
            continue_relay,
            mode_override,
            spec.max_hops,
            contender_override.as_deref(),
            allow_connectors,
            true,
        )
        .await
        .map(|res| {
            awaiting_user = res.awaiting_user;
            res.replies
                .last()
                .map(|m| m.content.clone())
                .unwrap_or_default()
        })
        .map_err(|e| e.to_string())
    } else {
        let prompt_text = content.unwrap_or_else(|| spec.prompt.clone());
        let _ = db.insert_bot_message(crate::bots::model::BotMessage {
            id: uuid::Uuid::new_v4().to_string(),
            thread_id: thread_id.clone(),
            sender_kind: MessageSenderKind::User,
            sender_bot_id: None,
            sender_name: "任务触发".into(),
            content: prompt_text.clone(),
            attachments: Vec::new(),
            status: MessageStatus::Done,
            hop_index: 0,
            duration_ms: None,
            created_at: now_ms(),
        });
        let bot_opt = db
            .router_settings()
            .ok()
            .and_then(|s| s.agents.into_iter().find(|a| a.id == spec.target_id));
        match bot_opt {
            Some(mut bot) => {
                crate::bots::engine::enforce_remote_connector_policy(&mut bot, allow_connectors);
                let ws = spec.workspace_root.as_deref();
                let mem = crate::bots::store::compose_dual_memory_prompt(&bot.id, ws);
                let sys = crate::bots::engine::compose_bot_system_prompt(
                    &bot,
                    ws,
                    None,
                    mem.as_deref(),
                    None,
                );
                let res = crate::bots::engine::invoke_bot_chat_with_stream_and_workspace(
                    app,
                    &bot,
                    &sys,
                    &prompt_text,
                    Some(&thread_id),
                    ws,
                )
                .await;
                match res {
                    Ok((reply_text, elapsed_ms, _model)) => {
                        let _ = db.insert_bot_message(crate::bots::model::BotMessage {
                            id: uuid::Uuid::new_v4().to_string(),
                            thread_id: thread_id.clone(),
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
                        let status = if e.to_ascii_lowercase().contains("cancelled") {
                            MessageStatus::Done
                        } else {
                            MessageStatus::Error
                        };
                        let _ = db.insert_bot_message(crate::bots::model::BotMessage {
                            id: uuid::Uuid::new_v4().to_string(),
                            thread_id: thread_id.clone(),
                            sender_kind: MessageSenderKind::Bot,
                            sender_bot_id: Some(bot.id.clone()),
                            sender_name: bot.name.clone(),
                            content: e.clone(),
                            attachments: Vec::new(),
                            status,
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
    let recurring = spec.schedule_expr.as_deref().is_some_and(is_recurring_expr);
    let next_override = if is_timer && recurring {
        Some(
            spec.schedule_expr
                .as_deref()
                .and_then(|expr| compute_next_run_at(expr, now_ms())),
        )
    } else if is_timer {
        Some(None)
    } else {
        None
    };

    let (status, summary, error, error_kind, checkpoint_json) = match outcome {
        Ok(text) if awaiting_user => {
            let ckpt = serde_json::json!({
                "threadId": thread_id,
                "awaitingUser": true,
                "pattern": spec.pattern.as_str(),
            })
            .to_string();
            (
                "awaiting_user",
                text.chars().take(240).collect::<String>(),
                None,
                None,
                Some(ckpt),
            )
        }
        Ok(text) => (
            "ok",
            text.chars().take(240).collect::<String>(),
            None,
            None,
            None,
        ),
        Err(e) if e.to_ascii_lowercase().contains("cancelled") => {
            let ckpt = serde_json::json!({
                "threadId": thread_id,
                "cancelled": true,
                "pattern": spec.pattern.as_str(),
            })
            .to_string();
            (
                "cancelled",
                String::new(),
                Some(e),
                Some("cancelled"),
                Some(ckpt),
            )
        }
        Err(e) => {
            let ckpt = serde_json::json!({
                "threadId": thread_id,
                "pattern": spec.pattern.as_str(),
            })
            .to_string();
            (
                "error",
                String::new(),
                Some(e),
                Some("execution_error"),
                Some(ckpt),
            )
        }
    };

    let finished = db
        .finish_task_spec_run(
            &spec.id,
            &run.id,
            status,
            &summary,
            error.as_deref(),
            error_kind,
            checkpoint_json.as_deref(),
            elapsed,
            next_override,
        )
        .map_err(|e| {
            log::warn!(
                "task_spec finish_run failed spec={} run={}: {e}",
                spec.id,
                run.id
            );
            e.to_string()
        })?;

    let _ = app.emit(
        "bot:thread-updated",
        serde_json::json!({
            "threadId": thread_id,
            "targetKind": spec.target_kind.as_str(),
            "targetId": spec.target_id,
        }),
    );
    let _ = app.emit(
        "taskspec:updated",
        serde_json::json!({ "specId": spec.id, "runId": finished.id, "status": finished.status }),
    );

    Ok(finished)
}

/// 触发连接器信号事件，匹配所有启用的 `signal` 规则并异步执行。
pub async fn fire_signal_event(
    app: tauri::AppHandle,
    db: Arc<Database>,
    source: String,
    detail: String,
) -> usize {
    let matched = match db.matching_signal_task_specs(&source, &detail) {
        Ok(list) => list,
        Err(e) => {
            log::warn!("fire_signal_event query failed source={source}: {e}");
            return 0;
        }
    };
    let count = matched.len();
    let reason = format!("signal:{source}");
    for spec in matched {
        let app_c = app.clone();
        let db_c = db.clone();
        let r = reason.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(e) = execute_task_spec(&app_c, &db_c, &spec, &r).await {
                log::warn!("signal task_spec failed spec={}: {e}", spec.id);
            }
        });
    }
    count
}

/// 启动后台 `timer` 任务调度循环（启动时先执行一次崩溃对账）。
pub fn spawn_scheduler(app: tauri::AppHandle, db: Arc<Database>) {
    tauri::async_runtime::spawn(async move {
        match db.reconcile_interrupted_runs() {
            Ok(n) if n > 0 => {
                log::info!("task_specs startup reconciliation marked {n} interrupted run(s)");
                let _ = app.emit("taskspec:updated", serde_json::json!({ "reconciled": n }));
            }
            Ok(_) => {}
            Err(e) => log::warn!("task_specs startup reconciliation failed: {e}"),
        }

        let mut interval = tokio::time::interval(Duration::from_secs(30));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            let now = now_ms();
            let due = match db.due_timer_task_specs(now) {
                Ok(list) => list,
                Err(e) => {
                    log::warn!("due_timer_task_specs query failed: {e}");
                    continue;
                }
            };
            for spec in due {
                match db.claim_due_timer_spec(&spec, now) {
                    Ok(true) => {}
                    Ok(false) => continue,
                    Err(e) => {
                        log::warn!("claim_due_timer_spec failed spec={}: {e}", spec.id);
                        continue;
                    }
                }
                let app_c = app.clone();
                let db_c = db.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = execute_task_spec(&app_c, &db_c, &spec, "timer").await {
                        log::warn!("timer task_spec failed spec={}: {e}", spec.id);
                    }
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
    fn reject_arena_or_relay_on_single_bot_target() {
        let db = Database::memory().expect("memory db");
        let err = db
            .create_task_spec(CreateTaskSpecInput {
                title: "非法竞跑".into(),
                prompt: "测试".into(),
                trigger_kind: TriggerKind::Once,
                pattern: ExecutionPattern::Arena,
                target_kind: ThreadTargetKind::Bot,
                target_id: "bot-lead".into(),
                participant_bot_ids: vec![],
                workspace_root: None,
                board_task_id: None,
                max_hops: None,
                thread_policy: None,
                missed_policy: None,
                sync_to_board: Some(false),
                schedule_expr: None,
                signal_source: None,
                signal_filter: None,
            })
            .expect_err("should reject arena on single bot");
        assert!(err.to_string().contains("multi-bot-pattern-requires-group"));
    }

    #[test]
    fn two_phase_run_prevents_overlap_and_reconciles_crashes() {
        let db = Database::memory().expect("memory db");
        let spec = db
            .create_task_spec(CreateTaskSpecInput {
                title: "一次性定时".into(),
                prompt: "生成日报".into(),
                trigger_kind: TriggerKind::Timer,
                pattern: ExecutionPattern::Solo,
                target_kind: ThreadTargetKind::Bot,
                target_id: "bot-lead".into(),
                participant_bot_ids: vec![],
                workspace_root: None,
                board_task_id: None,
                max_hops: None,
                thread_policy: None,
                missed_policy: None,
                sync_to_board: Some(false),
                schedule_expr: Some("once 2030-01-01 09:00".into()),
                signal_source: None,
                signal_filter: None,
            })
            .expect("create spec");

        let run = db
            .begin_task_spec_run(&spec, "th-1", "timer", Some("idem-1"), 1)
            .expect("begin run");
        assert_eq!(run.status, "running");

        // 一次性定时在 begin 时已置 enabled=0，崩溃也不会卡死
        let after_begin = db.get_task_spec(&spec.id).unwrap().unwrap();
        assert!(!after_begin.enabled);
        assert_eq!(after_begin.active_run_id.as_deref(), Some(run.id.as_str()));

        // 防重入：并发第二次 begin 拒绝
        let dup = db.begin_task_spec_run(&spec, "th-2", "manual", None, 1);
        assert!(dup.is_err());

        // 幂等键返回同一 run
        let replay = db
            .begin_task_spec_run(&spec, "th-1", "timer", Some("idem-1"), 1)
            .expect("idem replay");
        assert_eq!(replay.id, run.id);

        // 模拟进程重启对账
        let reconciled = db.reconcile_interrupted_runs().expect("reconcile");
        assert_eq!(reconciled, 1);
        let after_crash = db.get_task_spec_run(&run.id).unwrap().unwrap();
        assert_eq!(after_crash.status, "interrupted");
        assert_eq!(after_crash.error_kind.as_deref(), Some("app_restarted"));
        assert!(db
            .get_task_spec(&spec.id)
            .unwrap()
            .unwrap()
            .active_run_id
            .is_none());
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
                board_task_id: None,
                max_hops: None,
                thread_policy: None,
                missed_policy: None,
                sync_to_board: Some(false),
                schedule_expr: None,
                signal_source: Some("gmail".into()),
                signal_filter: Some("invoice".into()),
            })
            .expect("create spec");
        assert_eq!(spec.thread_policy, "reuse");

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

    #[test]
    fn atomic_claim_due_timer_spec_blocks_double_fire() {
        let db = Database::memory().expect("memory db");
        let spec = db
            .create_task_spec(CreateTaskSpecInput {
                title: "每小时巡检".into(),
                prompt: "检查状态".into(),
                trigger_kind: TriggerKind::Timer,
                pattern: ExecutionPattern::Solo,
                target_kind: ThreadTargetKind::Bot,
                target_id: "bot-lead".into(),
                participant_bot_ids: vec![],
                workspace_root: None,
                board_task_id: None,
                max_hops: None,
                thread_policy: None,
                missed_policy: None,
                sync_to_board: Some(false),
                schedule_expr: Some("every 1h".into()),
                signal_source: None,
                signal_filter: None,
            })
            .expect("create spec");
        let now = spec.next_run_at.expect("next_run_at") + 1000;
        assert!(db.claim_due_timer_spec(&spec, now).expect("first claim"));
        assert!(!db
            .claim_due_timer_spec(&spec, now)
            .expect("second claim must fail"));
    }

    #[test]
    fn rejects_unregistered_workspace_for_task_spec_create() {
        let db = Database::memory().expect("memory db");
        let unregistered = tempfile::tempdir().expect("tempdir");
        let unregistered_root = unregistered.path().to_string_lossy().into_owned();

        for sync_to_board in [false, true] {
            let err = db
                .create_task_spec(CreateTaskSpecInput {
                    title: "越权工作区".into(),
                    prompt: "读取文件".into(),
                    trigger_kind: TriggerKind::Timer,
                    pattern: ExecutionPattern::Solo,
                    target_kind: ThreadTargetKind::Bot,
                    target_id: "bot-lead".into(),
                    participant_bot_ids: vec![],
                    workspace_root: Some(unregistered_root.clone()),
                    board_task_id: None,
                    max_hops: None,
                    thread_policy: None,
                    missed_policy: None,
                    sync_to_board: Some(sync_to_board),
                    schedule_expr: Some("every 1h".into()),
                    signal_source: None,
                    signal_filter: None,
                })
                .expect_err("unregistered workspace must be rejected");
            assert!(
                err.to_string().contains("workspace-not-registered"),
                "unexpected error for sync_to_board={sync_to_board}: {err}"
            );
        }

        assert!(db
            .list_task_specs(None, None)
            .expect("list specs")
            .is_empty());
    }

    #[test]
    fn propagates_board_promotion_error_and_allows_registered_workspace() {
        let db = Database::memory().expect("memory db");
        let registered = tempfile::tempdir().expect("tempdir");
        let canon_root = std::fs::canonicalize(registered.path())
            .expect("canon")
            .to_string_lossy()
            .into_owned();
        db.add_task_workspace(&canon_root).expect("register ws");

        let ok_spec = db
            .create_task_spec(CreateTaskSpecInput {
                title: "合法工作区".into(),
                prompt: "巡检任务".into(),
                trigger_kind: TriggerKind::Timer,
                pattern: ExecutionPattern::Solo,
                target_kind: ThreadTargetKind::Bot,
                target_id: "bot-lead".into(),
                participant_bot_ids: vec![],
                workspace_root: Some(registered.path().to_string_lossy().into_owned()),
                board_task_id: None,
                max_hops: None,
                thread_policy: None,
                missed_policy: None,
                sync_to_board: Some(false),
                schedule_expr: Some("every 1h".into()),
                signal_source: None,
                signal_filter: None,
            })
            .expect("registered workspace should succeed");
        assert_eq!(ok_spec.workspace_root.as_deref(), Some(canon_root.as_str()));

        // Regular file at backlog/ makes promote_message_to_task fail.
        std::fs::write(registered.path().join("backlog"), "not a directory")
            .expect("write blocker file");
        let err = db
            .create_task_spec(CreateTaskSpecInput {
                title: "看板同步失败".into(),
                prompt: "建卡".into(),
                trigger_kind: TriggerKind::Once,
                pattern: ExecutionPattern::Solo,
                target_kind: ThreadTargetKind::Bot,
                target_id: "bot-lead".into(),
                participant_bot_ids: vec![],
                workspace_root: Some(canon_root),
                board_task_id: None,
                max_hops: None,
                thread_policy: None,
                missed_policy: None,
                sync_to_board: Some(true),
                schedule_expr: None,
                signal_source: None,
                signal_filter: None,
            })
            .expect_err("board promotion failure must not be swallowed");
        assert!(!err.to_string().is_empty());
        assert_eq!(db.list_task_specs(None, None).expect("list specs").len(), 1);
    }

    #[test]
    fn idempotency_key_returns_existing_when_run_is_still_running() {
        let db = Database::memory().expect("memory db");
        let spec = db
            .create_task_spec(CreateTaskSpecInput {
                title: "幂等测试".into(),
                prompt: "检查".into(),
                trigger_kind: TriggerKind::Timer,
                pattern: ExecutionPattern::Solo,
                target_kind: ThreadTargetKind::Bot,
                target_id: "bot-lead".into(),
                participant_bot_ids: vec![],
                workspace_root: None,
                board_task_id: None,
                max_hops: None,
                thread_policy: None,
                missed_policy: None,
                sync_to_board: Some(false),
                schedule_expr: Some("every 1h".into()),
                signal_source: None,
                signal_filter: None,
            })
            .expect("create spec");

        let first = match db
            .begin_task_spec_run_checked(&spec, "th-1", "timer", Some("idem-x"), 1)
            .expect("first begin")
        {
            BeginTaskSpecRunOutcome::Started(run) => run,
            BeginTaskSpecRunOutcome::Existing(_) => panic!("first call must start a new run"),
        };
        assert_eq!(first.status, "running");

        match db
            .begin_task_spec_run_checked(&spec, "th-1", "timer", Some("idem-x"), 1)
            .expect("duplicate begin")
        {
            BeginTaskSpecRunOutcome::Existing(existing) => assert_eq!(existing.id, first.id),
            BeginTaskSpecRunOutcome::Started(_) => {
                panic!("duplicate idempotency_key while running must return Existing")
            }
        }
    }

    #[test]
    fn parse_duration_handles_multibyte_utf8_and_overflow_without_panic() {
        let base_ms = 1_700_000_000_000_i64;
        for expr in [
            "30分",
            "1小时",
            "every 1小时",
            "1天",
            "每周一",
            "m",
            "h",
            "d",
        ] {
            assert_eq!(parse_duration_secs(expr), None, "expr={expr}");
            assert!(
                !is_recurring_expr(expr) || expr.starts_with("every "),
                "expr={expr}"
            );
        }
        assert_eq!(compute_next_run_at("every 1小时", base_ms), None);
        assert_eq!(
            compute_next_run_at("1小时", base_ms),
            Some(base_ms + 3_600_000)
        );
        assert_eq!(compute_next_run_at("99999999999999999m", base_ms), None);
        assert_eq!(compute_next_run_at("99999999999999999h", base_ms), None);
        assert_eq!(compute_next_run_at("99999999999999999d", base_ms), None);
        assert_eq!(
            compute_next_run_at("every 15m", base_ms),
            Some(base_ms + 15 * 60 * 1000)
        );
        assert_eq!(
            compute_next_run_at("2h", base_ms),
            Some(base_ms + 2 * 3600 * 1000)
        );
    }
}
