//! Worker「已读未答」提问去重提醒状态机与持久化（Discussion #128）。
//!
//! 设计边界：
//! - 纯运行时状态事件，**不**调用任何额外的 LLM 轮询。
//! - 去重键为 `(question_id, run_id)`，守护进程重启或重复通知不会生成重复提醒。
//! - 只有在上一条提醒已被主控读取后，才开始下一轮超时计时，避免消息刷屏。
//! - 仅投递简短引用（`question_id` 与回复入口），不重复灌入完整提问正文。
//! - 主控处于等待人工审批 / 交接中 / 被阻塞时暂停计时，恢复后保留原待答问题。
//! - 原提问已答复、Worker 退出或任务取消时自动撤回未读提醒，防止唤起旧运行。
//! - 提醒次数达到 `max_reminders` 上限后升级为用户可见的阻塞状态，杜绝无限往返。

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::database::lock_conn;
use crate::error::AppError;
use crate::Database;

/// 默认提醒超时（3 分钟）。
pub const DEFAULT_REMINDER_TIMEOUT_MS: i64 = 180_000;
/// 默认最大提醒次数（超出则转用户可见阻塞态）。
pub const DEFAULT_MAX_REMINDERS: u32 = 3;

fn db_err(e: impl std::fmt::Display) -> AppError {
    AppError::Database(format!("QuestionReminders: {e}"))
}

/// 单个 Worker 阻塞提问的提醒生命周期状态。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionReminderState {
    pub question_id: String,
    pub run_id: String,
    pub worker_app: String,
    pub reply_handle: String,
    /// 主控读取原提问的时刻（毫秒）。未读前不启动超时计时。
    pub read_at: Option<i64>,
    /// 本轮计时的起点（读原提问时刻，或上一条提醒被读取的时刻）。
    pub timer_started_at: Option<i64>,
    /// 主控暂停（等待人工审批 / 交接 / 阻塞）时的冻结时刻，避免恢复后瞬间误触发。
    pub paused_at: Option<i64>,
    /// 上一次发出提醒的时刻。
    pub last_reminded_at: Option<i64>,
    /// 是否存在一条尚未被主控读取的提醒（节流闸门）。
    pub reminder_unread: bool,
    /// 已发送提醒次数。
    pub reminder_count: u32,
    /// 最大提醒次数上限。
    pub max_reminders: u32,
    /// 超时阈值（毫秒）。
    pub timeout_ms: i64,
    /// 是否已撤回（已回复 / Worker 退出 / 任务取消）。
    pub retracted: bool,
    /// 撤回原因（用于审计展示）。
    pub retract_reason: Option<String>,
    /// 是否已升级为用户可见阻塞态。
    pub escalated: bool,
}

/// 投递到主控运行时收件箱的轻量提醒事件（**不包含完整提问正文**）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionReminderNotice {
    pub dedup_key: String,
    pub question_id: String,
    pub run_id: String,
    pub worker_app: String,
    pub reply_handle: String,
    pub attempt: u32,
    pub max_reminders: u32,
    pub emitted_at: i64,
}

/// 一次 `evaluate_reminders` 的纯状态输出动作。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ReminderAction {
    /// 向主控运行收件箱投递一条轻量提醒。
    EmitReminder { notice: QuestionReminderNotice },
    /// 提醒已达上限且仍未回复，升级为用户可见阻塞状态。
    EscalateBlocked {
        question_id: String,
        run_id: String,
        worker_app: String,
        reminder_count: u32,
    },
}

impl QuestionReminderState {
    pub fn new(
        question_id: impl Into<String>,
        run_id: impl Into<String>,
        worker_app: impl Into<String>,
        reply_handle: impl Into<String>,
        timeout_ms: i64,
        max_reminders: u32,
    ) -> Self {
        Self {
            question_id: question_id.into().trim().to_string(),
            run_id: run_id.into().trim().to_string(),
            worker_app: worker_app.into().trim().to_string(),
            reply_handle: reply_handle.into().trim().to_string(),
            read_at: None,
            timer_started_at: None,
            paused_at: None,
            last_reminded_at: None,
            reminder_unread: false,
            reminder_count: 0,
            max_reminders: max_reminders.max(1),
            timeout_ms: timeout_ms.max(1),
            retracted: false,
            retract_reason: None,
            escalated: false,
        }
    }

    pub fn dedup_key(&self, attempt: u32) -> String {
        format!("{}:{}:{attempt}", self.run_id, self.question_id)
    }

    /// 主控读取原提问后启动计时（幂等：重复调用不会重置已启动的计时）。
    pub fn mark_question_read(&mut self, now_ms: i64) {
        if self.retracted || self.escalated || self.read_at.is_some() {
            return;
        }
        self.read_at = Some(now_ms);
        self.timer_started_at = Some(now_ms);
    }

    /// 主控读取上一条提醒后解除节流闸门，并从此刻重新计时。
    pub fn mark_reminder_read(&mut self, now_ms: i64) {
        if self.retracted || self.escalated || !self.reminder_unread {
            return;
        }
        self.reminder_unread = false;
        self.timer_started_at = Some(now_ms);
        self.paused_at = None;
    }

    /// 撤回提醒（原提问已回复、Worker 已退出或任务已取消）。
    pub fn retract(&mut self, reason: impl Into<String>) {
        if self.retracted {
            return;
        }
        self.retracted = true;
        self.reminder_unread = false;
        self.paused_at = None;
        self.retract_reason = Some(reason.into());
    }

    /// 用可注入时钟 `now_ms` 推进一步状态机。
    pub fn tick(&mut self, now_ms: i64, coordinator_blocked: bool) -> Option<ReminderAction> {
        if self.retracted || self.escalated {
            return None;
        }
        let started = self.timer_started_at?;

        if coordinator_blocked {
            if self.paused_at.is_none() {
                self.paused_at = Some(now_ms);
            }
            return None;
        }

        // 从暂停状态恢复时，将冻结期间的时长顺延，防止恢复瞬间误触发。
        if let Some(paused_at) = self.paused_at.take() {
            let paused_dur = now_ms.saturating_sub(paused_at).max(0);
            let shifted = started.saturating_add(paused_dur);
            self.timer_started_at = Some(shifted);
            if now_ms.saturating_sub(shifted) < self.timeout_ms {
                return None;
            }
        }

        // 上一条提醒未被主控读取前，严禁发第二条。
        if self.reminder_unread {
            return None;
        }

        let effective_start = self.timer_started_at?;
        if now_ms.saturating_sub(effective_start) < self.timeout_ms {
            return None;
        }

        if self.reminder_count >= self.max_reminders {
            self.escalated = true;
            return Some(ReminderAction::EscalateBlocked {
                question_id: self.question_id.clone(),
                run_id: self.run_id.clone(),
                worker_app: self.worker_app.clone(),
                reminder_count: self.reminder_count,
            });
        }

        let attempt = self.reminder_count + 1;
        self.reminder_count = attempt;
        self.last_reminded_at = Some(now_ms);
        self.reminder_unread = true;
        Some(ReminderAction::EmitReminder {
            notice: QuestionReminderNotice {
                dedup_key: self.dedup_key(attempt),
                question_id: self.question_id.clone(),
                run_id: self.run_id.clone(),
                worker_app: self.worker_app.clone(),
                reply_handle: self.reply_handle.clone(),
                attempt,
                max_reminders: self.max_reminders,
                emitted_at: now_ms,
            },
        })
    }
}

pub(crate) fn create_tables(conn: &rusqlite::Connection) -> Result<(), AppError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS router_question_reminders (
            question_id TEXT NOT NULL,
            run_id TEXT NOT NULL,
            worker_app TEXT NOT NULL DEFAULT '',
            reply_handle TEXT NOT NULL DEFAULT '',
            read_at INTEGER,
            timer_started_at INTEGER,
            paused_at INTEGER,
            last_reminded_at INTEGER,
            reminder_unread INTEGER NOT NULL DEFAULT 0,
            reminder_count INTEGER NOT NULL DEFAULT 0,
            max_reminders INTEGER NOT NULL DEFAULT 3,
            timeout_ms INTEGER NOT NULL DEFAULT 180000,
            retracted INTEGER NOT NULL DEFAULT 0,
            retract_reason TEXT,
            escalated INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (question_id, run_id)
        );
        CREATE INDEX IF NOT EXISTS idx_router_question_reminders_active
            ON router_question_reminders(retracted, escalated);",
    )
    .map_err(db_err)?;
    Ok(())
}

fn row_to_state(row: &rusqlite::Row<'_>) -> rusqlite::Result<QuestionReminderState> {
    Ok(QuestionReminderState {
        question_id: row.get(0)?,
        run_id: row.get(1)?,
        worker_app: row.get(2)?,
        reply_handle: row.get(3)?,
        read_at: row.get(4)?,
        timer_started_at: row.get(5)?,
        paused_at: row.get(6)?,
        last_reminded_at: row.get(7)?,
        reminder_unread: row.get::<_, i64>(8)? != 0,
        reminder_count: row.get::<_, i64>(9)?.max(0) as u32,
        max_reminders: row.get::<_, i64>(10)?.max(1) as u32,
        timeout_ms: row.get::<_, i64>(11)?.max(1),
        retracted: row.get::<_, i64>(12)? != 0,
        retract_reason: row.get(13)?,
        escalated: row.get::<_, i64>(14)? != 0,
    })
}

impl Database {
    /// 幂等登记一个 Worker 待回复提问（重启或网络重传不会覆盖已有计数）。
    pub fn upsert_question_reminder(
        &self,
        state: &QuestionReminderState,
        now_ms: i64,
    ) -> Result<(), AppError> {
        let conn = lock_conn!(self.conn);
        create_tables(&conn)?;
        conn.execute(
            "INSERT INTO router_question_reminders (
                question_id, run_id, worker_app, reply_handle,
                read_at, timer_started_at, paused_at, last_reminded_at,
                reminder_unread, reminder_count, max_reminders, timeout_ms,
                retracted, retract_reason, escalated, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
             ON CONFLICT(question_id, run_id) DO NOTHING",
            params![
                state.question_id,
                state.run_id,
                state.worker_app,
                state.reply_handle,
                state.read_at,
                state.timer_started_at,
                state.paused_at,
                state.last_reminded_at,
                if state.reminder_unread { 1 } else { 0 },
                state.reminder_count as i64,
                state.max_reminders as i64,
                state.timeout_ms,
                if state.retracted { 1 } else { 0 },
                state.retract_reason,
                if state.escalated { 1 } else { 0 },
                now_ms,
            ],
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn save_question_reminder_state(
        &self,
        state: &QuestionReminderState,
        now_ms: i64,
    ) -> Result<(), AppError> {
        let conn = lock_conn!(self.conn);
        create_tables(&conn)?;
        conn.execute(
            "UPDATE router_question_reminders SET
                worker_app = ?3,
                reply_handle = ?4,
                read_at = ?5,
                timer_started_at = ?6,
                paused_at = ?7,
                last_reminded_at = ?8,
                reminder_unread = ?9,
                reminder_count = ?10,
                max_reminders = ?11,
                timeout_ms = ?12,
                retracted = ?13,
                retract_reason = ?14,
                escalated = ?15,
                updated_at = ?16
             WHERE question_id = ?1 AND run_id = ?2 AND retracted = 0 AND escalated = 0",
            params![
                state.question_id,
                state.run_id,
                state.worker_app,
                state.reply_handle,
                state.read_at,
                state.timer_started_at,
                state.paused_at,
                state.last_reminded_at,
                if state.reminder_unread { 1 } else { 0 },
                state.reminder_count as i64,
                state.max_reminders as i64,
                state.timeout_ms,
                if state.retracted { 1 } else { 0 },
                state.retract_reason,
                if state.escalated { 1 } else { 0 },
                now_ms,
            ],
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn get_question_reminder(
        &self,
        question_id: &str,
        run_id: &str,
    ) -> Result<Option<QuestionReminderState>, AppError> {
        let conn = lock_conn!(self.conn);
        create_tables(&conn)?;
        conn.query_row(
            "SELECT question_id, run_id, worker_app, reply_handle,
                    read_at, timer_started_at, paused_at, last_reminded_at,
                    reminder_unread, reminder_count, max_reminders, timeout_ms,
                    retracted, retract_reason, escalated
             FROM router_question_reminders
             WHERE question_id = ?1 AND run_id = ?2",
            params![question_id.trim(), run_id.trim()],
            row_to_state,
        )
        .optional()
        .map_err(db_err)
    }

    /// 在单一写事务内原子推进所有活跃提问提醒，消除并发撤回/读取时的 TOCTOU 竞态。
    pub fn tick_question_reminders(
        &self,
        now_ms: i64,
        coordinator_blocked: bool,
    ) -> Result<Vec<ReminderAction>, AppError> {
        let mut conn = lock_conn!(self.conn);
        create_tables(&conn)?;
        let tx = conn.transaction().map_err(db_err)?;
        let mut states = {
            let mut stmt = tx
                .prepare(
                    "SELECT question_id, run_id, worker_app, reply_handle,
                            read_at, timer_started_at, paused_at, last_reminded_at,
                            reminder_unread, reminder_count, max_reminders, timeout_ms,
                            retracted, retract_reason, escalated
                     FROM router_question_reminders
                     WHERE retracted = 0 AND escalated = 0
                     ORDER BY question_id ASC, run_id ASC",
                )
                .map_err(db_err)?;
            let rows = stmt.query_map([], row_to_state).map_err(db_err)?;
            rows.collect::<Result<Vec<_>, _>>().map_err(db_err)?
        };

        let mut actions = Vec::new();
        for state in &mut states {
            let before = state.clone();
            if let Some(action) = state.tick(now_ms, coordinator_blocked) {
                actions.push(action);
            }
            if *state != before {
                tx.execute(
                    "UPDATE router_question_reminders SET
                        read_at = ?3, timer_started_at = ?4, paused_at = ?5,
                        last_reminded_at = ?6, reminder_unread = ?7, reminder_count = ?8,
                        retracted = ?9, retract_reason = ?10, escalated = ?11, updated_at = ?12
                     WHERE question_id = ?1 AND run_id = ?2 AND retracted = 0 AND escalated = 0",
                    params![
                        state.question_id,
                        state.run_id,
                        state.read_at,
                        state.timer_started_at,
                        state.paused_at,
                        state.last_reminded_at,
                        if state.reminder_unread { 1 } else { 0 },
                        state.reminder_count as i64,
                        if state.retracted { 1 } else { 0 },
                        state.retract_reason,
                        if state.escalated { 1 } else { 0 },
                        now_ms,
                    ],
                )
                .map_err(db_err)?;
            }
        }
        tx.commit().map_err(db_err)?;
        Ok(actions)
    }

    /// 原子标记主控已读取某条提问（启动计时）。
    pub fn mark_question_reminder_question_read(
        &self,
        question_id: &str,
        run_id: &str,
        now_ms: i64,
    ) -> Result<(), AppError> {
        let conn = lock_conn!(self.conn);
        create_tables(&conn)?;
        conn.execute(
            "UPDATE router_question_reminders
             SET read_at = COALESCE(read_at, ?3),
                 timer_started_at = COALESCE(timer_started_at, ?3),
                 updated_at = ?3
             WHERE question_id = ?1 AND run_id = ?2 AND retracted = 0 AND escalated = 0",
            params![question_id.trim(), run_id.trim(), now_ms],
        )
        .map_err(db_err)?;
        Ok(())
    }

    /// 原子标记主控已读取上一条提醒（允许下一轮计时）。
    pub fn mark_question_reminder_read(
        &self,
        question_id: &str,
        run_id: &str,
        now_ms: i64,
    ) -> Result<(), AppError> {
        let conn = lock_conn!(self.conn);
        create_tables(&conn)?;
        conn.execute(
            "UPDATE router_question_reminders
             SET reminder_unread = 0,
                 timer_started_at = ?3,
                 paused_at = NULL,
                 updated_at = ?3
             WHERE question_id = ?1 AND run_id = ?2
               AND retracted = 0 AND escalated = 0 AND reminder_unread = 1",
            params![question_id.trim(), run_id.trim(), now_ms],
        )
        .map_err(db_err)?;
        Ok(())
    }

    /// 原子撤回指定提问的提醒（已回复 / Worker 退出 / 任务取消）。
    pub fn retract_question_reminder(
        &self,
        question_id: &str,
        run_id: &str,
        reason: &str,
        now_ms: i64,
    ) -> Result<bool, AppError> {
        let conn = lock_conn!(self.conn);
        create_tables(&conn)?;
        let updated = conn
            .execute(
                "UPDATE router_question_reminders
                 SET retracted = 1,
                     reminder_unread = 0,
                     paused_at = NULL,
                     retract_reason = ?3,
                     updated_at = ?4
                 WHERE question_id = ?1 AND run_id = ?2 AND retracted = 0",
                params![question_id.trim(), run_id.trim(), reason, now_ms],
            )
            .map_err(db_err)?;
        Ok(updated > 0)
    }

    /// 列出仍需展示给主控或用户的活跃/已升级提醒。
    pub fn list_active_question_reminders(&self) -> Result<Vec<QuestionReminderState>, AppError> {
        let conn = lock_conn!(self.conn);
        create_tables(&conn)?;
        let mut stmt = conn
            .prepare(
                "SELECT question_id, run_id, worker_app, reply_handle,
                        read_at, timer_started_at, paused_at, last_reminded_at,
                        reminder_unread, reminder_count, max_reminders, timeout_ms,
                        retracted, retract_reason, escalated
                 FROM router_question_reminders
                 WHERE retracted = 0
                 ORDER BY escalated DESC, updated_at DESC",
            )
            .map_err(db_err)?;
        let rows = stmt.query_map([], row_to_state).map_err(db_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(db_err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_workers_a_and_b_only_remind_read_and_timed_out_question() {
        let db = Database::memory().expect("db");
        let a =
            QuestionReminderState::new("q-a", "run-a", "claude", "reply://run-a/q-a", 10_000, 3);
        let b = QuestionReminderState::new("q-b", "run-b", "codex", "reply://run-b/q-b", 10_000, 3);
        db.upsert_question_reminder(&a, 0).expect("insert a");
        db.upsert_question_reminder(&b, 0).expect("insert b");

        // 主控只读取了 A，未读取 B；A 超时后只提醒 A，绝不提醒 B。
        db.mark_question_reminder_question_read("q-a", "run-a", 1_000)
            .expect("read a");
        assert!(db
            .tick_question_reminders(10_999, false)
            .unwrap()
            .is_empty());

        let actions = db.tick_question_reminders(11_000, false).unwrap();
        assert_eq!(actions.len(), 1);
        match &actions[0] {
            ReminderAction::EmitReminder { notice } => {
                assert_eq!(notice.question_id, "q-a");
                assert_eq!(notice.run_id, "run-a");
                assert_eq!(notice.attempt, 1);
                assert_eq!(notice.dedup_key, "run-a:q-a:1");
                assert_eq!(notice.reply_handle, "reply://run-a/q-a");
            }
            other => panic!("unexpected action: {other:?}"),
        }

        // 重启/重复 upsert 不得重置计数，且上一条提醒未读前绝不追加第二条。
        db.upsert_question_reminder(&a, 20_000).expect("re-upsert");
        assert!(db
            .tick_question_reminders(50_000, false)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn paused_while_coordinator_blocked_and_resumes_without_instant_fire() {
        let mut s =
            QuestionReminderState::new("q-1", "run-1", "claude", "reply://run-1/q-1", 10_000, 3);
        s.mark_question_read(0);
        // 第 4 秒进入等待人工审批，冻结计时。
        assert!(s.tick(4_000, true).is_none());
        // 即使过去 60 秒，阻塞期间绝不发提醒。
        assert!(s.tick(60_000, true).is_none());
        // 第 60 秒解除阻塞，恢复计时：剩余仍需 6 秒（60_000 + 6_000 = 66_000）。
        assert!(s.tick(60_000, false).is_none());
        assert!(s.tick(65_999, false).is_none());
        assert!(matches!(
            s.tick(66_000, false),
            Some(ReminderAction::EmitReminder { .. })
        ));
    }

    #[test]
    fn bounded_reminders_escalate_to_blocked_and_no_infinite_ping_pong() {
        let mut s =
            QuestionReminderState::new("q-2", "run-2", "codex", "reply://run-2/q-2", 5_000, 2);
        s.mark_question_read(0);

        // 第 1 次提醒
        assert!(matches!(
            s.tick(5_000, false),
            Some(ReminderAction::EmitReminder { notice }) if notice.attempt == 1
        ));
        // 读取第 1 次提醒后重新计时
        s.mark_reminder_read(6_000);
        assert!(s.tick(10_999, false).is_none());
        // 第 2 次提醒
        assert!(matches!(
            s.tick(11_000, false),
            Some(ReminderAction::EmitReminder { notice }) if notice.attempt == 2
        ));
        // 读取第 2 次提醒仍未答复 → 超时后升级为用户可见阻塞态
        s.mark_reminder_read(12_000);
        assert!(matches!(
            s.tick(17_000, false),
            Some(ReminderAction::EscalateBlocked {
                reminder_count: 2,
                ..
            })
        ));
        // 升级后不再重复发射事件
        assert!(s.tick(99_999, false).is_none());
    }

    #[test]
    fn retract_cancels_unread_reminder_and_prevents_resurrecting_old_run() {
        let db = Database::memory().expect("db");
        let s = QuestionReminderState::new("q-3", "run-3", "gemini", "reply://run-3/q-3", 5_000, 3);
        db.upsert_question_reminder(&s, 0).expect("insert");
        db.mark_question_reminder_question_read("q-3", "run-3", 0)
            .expect("read");
        assert!(db.tick_question_reminders(5_000, false).unwrap().len() == 1);

        // Worker 退出 / 问题已回答 / 任务取消 → 自动撤回
        assert!(db
            .retract_question_reminder("q-3", "run-3", "worker-exited", 6_000)
            .unwrap());
        let after = db.get_question_reminder("q-3", "run-3").unwrap().unwrap();
        assert!(after.retracted);
        assert!(!after.reminder_unread);
        assert_eq!(after.retract_reason.as_deref(), Some("worker-exited"));
        // 后续 tick 不再唤起旧运行
        assert!(db
            .tick_question_reminders(99_999, false)
            .unwrap()
            .is_empty());
    }
}
