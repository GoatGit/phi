//! 后台定时器：每隔一段时间跑一次 tick。
//!
//! 只有一条原则：**调度器自己不做判断**。它只负责按节拍调用 [`crate::super_agent::tick::run`]，
//! 开关、配额、暂停全在那条链路里判断。它也不重试失败——重试是 tick 里退避规则的事。

use std::sync::Arc;
use std::time::Duration;

use tauri::{Emitter, Manager};

use crate::store::AppState;
use crate::super_agent::episode::{Episode, FallbackEpisode, RuleEpisode};
use crate::super_agent::judge::SystemOneJudge;
use crate::super_agent::model::{DEFAULT_MONITOR_SECONDS, MIN_MONITOR_SECONDS};
use crate::super_agent::sidecar::SidecarEpisode;
use crate::super_agent::store;
use crate::super_agent::tick::{self, TickContext};
use crate::super_agent::worker::Workers;

/// 巡检节拍用户可调（默认 2 分钟）：读一次设置，下一次睡眠就能跟着变，不用重启调度器。
pub(crate) fn spawn(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            if let Err(reason) = tick_once(&app).await {
                log::warn!("super-agent tick failed: {reason}");
            }
            tokio::time::sleep(monitor_interval(&app)).await;
        }
    });
}

/// 两次巡检之间等多久。读不到设置就按默认值走：一个设置表读失败不该让调度停摆。
fn monitor_interval(app: &tauri::AppHandle) -> Duration {
    let state = app.state::<AppState>();
    let seconds = match state.db.router_settings() {
        Ok(settings) => settings.monitor_interval_seconds,
        Err(error) => {
            log::warn!("router settings read failed, using default interval: {error}");
            DEFAULT_MONITOR_SECONDS
        }
    };
    Duration::from_secs(seconds.max(MIN_MONITOR_SECONDS) as u64)
}

async fn tick_once(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let db = state.db.clone();
    let judge = SystemOneJudge::new(db.clone());
    let workers = Workers::new(app.clone());
    let episode = episode_for(app);
    let report = tick::run(
        TickContext {
            db: db.as_ref(),
            judge: &judge,
            workers: &workers,
            episode: &episode,
            now: store::now_ms(),
        },
        "timer",
    )
    .await?;
    let has_transitions = !report.report.dispatched.is_empty()
        || !report.report.needs_you.is_empty()
        || report.report.degraded.iter().any(|d| {
            d.starts_with("stalled:")
                || d.starts_with("reconciled:")
                || d.starts_with("settled-queued-done:")
                || d.starts_with("queued-exhausted:")
                || d.starts_with("plan-cycle-started:")
        });
    // 每次 tick 后检查是否有绑定发起会话的任务进入终态/待确认态（按 last_notified_key 去重，
    // 在 NOTIFY_LOCK 内走 spawn_blocking，防止并发 kick 重复汇报或阻塞 async runtime）。
    notify_origin_threads(app, db.clone()).await;
    if has_transitions {
        emit_router_updated(app, "tick");
        if !report.report.needs_you.is_empty() {
            emit_wake_debounced(
                app,
                db.as_ref(),
                crate::net::protocol::WakeEventKind::AwaitUser,
            );
        } else if report.report.degraded.iter().any(|d| {
            d.starts_with("stalled:") || (d.starts_with("reconciled:") && d.ends_with(":failed"))
        }) {
            emit_wake_debounced(
                app,
                db.as_ref(),
                crate::net::protocol::WakeEventKind::TaskFailed,
            );
        }
    }
    // 事件轮询跟在同一拍上（R-EV-1）：新事件建出来的卡由下一拍的 tick 自然接走，
    // 这里不需要也不该另外推一把。
    let settings = db.router_settings().map_err(|error| error.to_string())?;
    if !settings.event_triggers.is_empty() {
        let outcomes = crate::super_agent::event::poll(db.as_ref(), &settings).await;
        if !outcomes.is_empty() {
            emit_router_updated(app, "event-poll");
            log::info!(
                "event poll candidates={}: {}",
                report.report.candidates,
                outcomes
                    .iter()
                    .map(|outcome| format!("{}:{}", outcome.trigger_id, outcome.action))
                    .collect::<Vec<_>>()
                    .join(", ")
            );
        }
    }
    // 定时自动生成每日 1 页纸日报（独立于 TICK_LOCK；放入 blocking 池避免阻塞 async runtime）。
    let db_digest = db.clone();
    let config_dir = crate::config::get_app_config_dir();
    let now_digest = store::now_ms();
    match tokio::task::spawn_blocking(move || {
        crate::super_agent::governance::maybe_run_scheduled_digest(
            db_digest.as_ref(),
            &config_dir,
            now_digest,
        )
    })
    .await
    {
        Ok(Ok(Some((record, push_mobile)))) => {
            log::info!("scheduled daily digest generated date={}", record.date);
            emit_router_updated(app, "governance-digest");
            if push_mobile {
                emit_wake_debounced(
                    app,
                    db.as_ref(),
                    crate::net::protocol::WakeEventKind::TaskDone,
                );
            }
        }
        Ok(Ok(None)) => {}
        Ok(Err(error)) => {
            log::warn!("scheduled daily digest failed: {error}");
        }
        Err(error) => {
            log::warn!("scheduled daily digest task panicked: {error}");
        }
    }
    Ok(())
}

/// 选这一轮用哪个 episode。
///
/// 侧车没随包带上（或脚本不在）就是规则版；带上了就让它当主实现，出任何问题退回规则版。
/// 命令层（手动跑一轮）也走这里：手跑与定时必须用同一套判断，否则「点一下看看会派谁」
/// 看到的不是真的会派谁。
pub(crate) fn episode_for(app: &tauri::AppHandle) -> Box<dyn Episode> {
    let episode: Box<dyn Episode> = match SidecarEpisode::bundled(app) {
        Some(sidecar) => {
            let sidecar = match episode_model(app) {
                Some(model) => sidecar.with_model(model),
                None => sidecar,
            };
            log_choice_once("sidecar");
            Box::new(FallbackEpisode {
                primary: Box::new(sidecar),
                fallback: Box::new(RuleEpisode),
            })
        }
        None => {
            log_choice_once("rules (没有随包带侧车)");
            Box::new(RuleEpisode)
        }
    };
    episode
}

/// 交给侧车去问的模型名。没配就只用确定性策略。
///
/// 两个来源，前一个只给开发用：环境变量 `PHI_ROUTER_MODEL`，以及设置里的
/// `episodeModel`（界面写的是路由组别名 `group/<组名>`，网关自己展开成组内成员）。
///
/// 讨论也读这一份：讨论与派发用的是同一个 Router 模型，只是走另一条没有工具表的路径。
pub(crate) fn episode_model(app: &tauri::AppHandle) -> Option<String> {
    if let Ok(model) = std::env::var("PHI_ROUTER_MODEL") {
        let model = model.trim();
        if !model.is_empty() {
            return Some(model.to_string());
        }
    }

    let state = app.state::<AppState>();
    let settings = state.db.router_settings().ok()?;
    let model = settings.episode_model.trim();
    (!model.is_empty()).then(|| model.to_string())
}

/// 只在第一次说一句用哪条路径。每 30 秒重复一次会把日志刷满，而这件事一辈子只需要知道一次。
fn log_choice_once(choice: &str) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static LOGGED: AtomicBool = AtomicBool::new(false);
    if !LOGGED.swap(true, Ordering::Relaxed) {
        log::info!("router episode: {choice}");
    }
}

/// 供命令层复用：拿一份「真实实现」的运行时。
///
/// 里层会自己选 zellij 还是托管终端，命令层不需要知道。
pub(crate) fn workers_for(app: &tauri::AppHandle) -> Workers {
    Workers::new(app.clone())
}

/// 向前端广播 `router:updated`，终结多视图 10s-30s 盲轮询。
pub(crate) fn emit_router_updated(app: &tauri::AppHandle, reason: &str) {
    let _ = app.emit(
        "router:updated",
        serde_json::json!({
            "reason": reason,
            "at": store::now_ms(),
        }),
    );
}

/// 串行化终态回流汇报，防止定时 tick 与手动 kick 并发插入重复结果卡。
static NOTIFY_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 当看板任务进入 Done / NeedsYou / Failed 时，把 `## 结果` 与 `## 产物`
/// 自动回流到发起该任务的会话线程，并标记去重键避免重复汇报。
pub(crate) async fn notify_origin_threads(
    app: &tauri::AppHandle,
    db: std::sync::Arc<crate::Database>,
) {
    let _guard = NOTIFY_LOCK.lock().await;
    let events = match tokio::task::spawn_blocking(move || {
        let Ok(pending) = db.list_unnotified_origin_threads() else {
            return Vec::new();
        };
        let mut emitted = Vec::new();
        for notice in pending {
            let Ok(Some(thread)) = db.get_bot_thread(&notice.thread_id) else {
                let _ =
                    db.mark_task_origin_notified(&notice.root, &notice.task_id, &notice.notify_key);
                continue;
            };
            let (title, outcome, artifacts) =
                match crate::tasks::document::open(std::path::Path::new(&notice.root))
                    .and_then(|ws| crate::tasks::repository::read(&ws, &notice.task_id))
                {
                    Ok(detail) => {
                        let raw_out = detail.outcome.unwrap_or_default();
                        let out = if raw_out.chars().count() > 2000 {
                            let clipped: String = raw_out.chars().take(2000).collect();
                            format!("{clipped}…")
                        } else {
                            raw_out
                        };
                        let resolved_arts = crate::tasks::result::resolve_with_worktree(
                            std::path::Path::new(&notice.root),
                            detail.task.worktree.as_deref(),
                            &crate::tasks::result::artifacts(&detail.body),
                        );
                        let arts: Vec<serde_json::Value> = resolved_arts
                            .into_iter()
                            .take(8)
                            .map(|a| serde_json::json!({ "label": a.label, "path": a.path }))
                            .collect();
                        (detail.task.title, out, arts)
                    }
                    Err(_) => (notice.task_id.clone(), String::new(), Vec::new()),
                };
            let payload = serde_json::json!({
                "root": notice.root,
                "taskId": notice.task_id,
                "title": title,
                "state": notice.state,
                "outcome": outcome,
                "artifacts": artifacts,
                "detail": notice.detail,
                "attempts": notice.attempts,
                "durationMs": notice.duration_ms,
                "workerApp": notice.worker_app,
            });
            let content = format!("[[PHI_TASK_RESULT:{payload}]]");
            let sender_name = match notice.state.as_str() {
                "done" => "任务已完成",
                "needs-you" => "任务待你确认",
                _ => "任务执行失败",
            };
            if db
                .insert_bot_message(crate::bots::model::BotMessage {
                    id: uuid::Uuid::new_v4().to_string(),
                    thread_id: thread.id.clone(),
                    sender_kind: crate::bots::model::MessageSenderKind::Bot,
                    sender_bot_id: None,
                    sender_name: sender_name.into(),
                    content,
                    attachments: Vec::new(),
                    status: crate::bots::model::MessageStatus::Done,
                    hop_index: 0,
                    duration_ms: notice.duration_ms,
                    created_at: store::now_ms(),
                })
                .is_ok()
            {
                let wake = match notice.state.as_str() {
                    "done" => Some((
                        crate::net::protocol::WakeEventKind::TaskDone,
                        notice.root.clone(),
                        notice.task_id.clone(),
                    )),
                    "failed" => Some((
                        crate::net::protocol::WakeEventKind::TaskFailed,
                        notice.root.clone(),
                        notice.task_id.clone(),
                    )),
                    _ => None,
                };
                let _ =
                    db.mark_task_origin_notified(&notice.root, &notice.task_id, &notice.notify_key);
                // 同步所属 TaskPlan：auto 步骤注入上游交接摘要；group-approval 步骤向原群发送审批门禁卡。
                if notice.state == "done" {
                    if let Some(gate) = crate::super_agent::task_plan::sync_plan_on_task_done(
                        &db,
                        &notice.root,
                        &notice.task_id,
                    ) {
                        let gate_payload = serde_json::json!({
                            "planId": gate.plan_id,
                            "planTitle": gate.plan_title,
                            "root": gate.root,
                            "stepKey": gate.step_key,
                            "stepTitle": gate.step_title,
                            "taskId": gate.task_id,
                            "cycle": gate.cycle,
                            "outcome": outcome,
                            "artifacts": artifacts,
                            "nextStepTitles": gate.next_step_titles,
                        });
                        let _ = db.insert_bot_message(crate::bots::model::BotMessage {
                            id: uuid::Uuid::new_v4().to_string(),
                            thread_id: gate.thread_id.clone(),
                            sender_kind: crate::bots::model::MessageSenderKind::Bot,
                            sender_bot_id: None,
                            sender_name: "计划待确认".into(),
                            content: format!("[[PHI_PLAN_GATE:{gate_payload}]]"),
                            attachments: Vec::new(),
                            status: crate::bots::model::MessageStatus::Done,
                            hop_index: 0,
                            duration_ms: None,
                            created_at: store::now_ms(),
                        });
                        emitted.push((
                            serde_json::json!({
                                "threadId": gate.thread_id,
                                "targetKind": thread.target_kind.as_str(),
                                "targetId": thread.target_id,
                            }),
                            Some((
                                crate::net::protocol::WakeEventKind::AwaitUser,
                                notice.root.clone(),
                                notice.task_id.clone(),
                            )),
                        ));
                    }
                }
                emitted.push((
                    serde_json::json!({
                        "threadId": thread.id,
                        "targetKind": thread.target_kind.as_str(),
                        "targetId": thread.target_id,
                    }),
                    wake,
                ));
            }
        }
        emitted
    })
    .await
    {
        Ok(list) => list,
        Err(_) => return,
    };
    for (payload, wake) in events {
        if let Some((kind, root, task_id)) = wake {
            let target = if matches!(kind, crate::net::protocol::WakeEventKind::AwaitUser) {
                payload["threadId"]
                    .as_str()
                    .map(|id| crate::net::wake::WakeTarget::Chat(id.to_string()))
            } else {
                Some(crate::net::wake::WakeTarget::Task((root, task_id)))
            };
            emit_wake_for_target(app, kind, target);
        }
        let _ = app.emit("bot:thread-updated", payload);
    }
}

/// 带 30s 同类防抖的移动端零正文唤醒（防止百人并发时手机通知风暴）。
pub(crate) fn emit_wake_debounced(
    app: &tauri::AppHandle,
    _db: &crate::Database,
    kind: crate::net::protocol::WakeEventKind,
) {
    emit_wake_for_target(app, kind, None);
}

pub(crate) fn emit_wake_for_target(
    app: &tauri::AppHandle,
    kind: crate::net::protocol::WakeEventKind,
    task: Option<crate::net::wake::WakeTarget>,
) {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    const WAKE_COOLDOWN_MS: i64 = 30_000;
    static LAST_WAKE: OnceLock<Mutex<HashMap<&'static str, i64>>> = OnceLock::new();
    let bucket = match kind {
        crate::net::protocol::WakeEventKind::AwaitUser => "await_user",
        crate::net::protocol::WakeEventKind::TaskDone => "task_done",
        crate::net::protocol::WakeEventKind::TaskFailed => "task_failed",
        crate::net::protocol::WakeEventKind::GroupReply => "group_reply",
    };
    let now = store::now_ms();
    let allow = {
        let mut map = LAST_WAKE
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let prev = map.get(bucket).copied().unwrap_or(0);
        if now >= prev && now.saturating_sub(prev) < WAKE_COOLDOWN_MS {
            false
        } else {
            map.insert(bucket, now);
            true
        }
    };
    if !allow {
        return;
    }
    let db_arc = app.state::<AppState>().db.clone();
    tauri::async_runtime::spawn(async move {
        if let Ok(from_id) = crate::net::transport::current_node_id().await {
            crate::net::wake::emit_mobile_wake_async(db_arc.as_ref(), from_id, None, kind, task);
        }
    });
}

/// 任务开始跑时立刻 tick 一次，不用等下一个节拍。
pub(crate) fn kick(app: &tauri::AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(reason) = tick_once(&app).await {
            log::warn!("super-agent kick failed: {reason}");
        }
    });
}

/// `Arc<Database>` 在这里只用来推导类型，避免上层再 import 一次。
#[allow(dead_code)]
fn _assert_db_shared(db: &Arc<crate::Database>) -> usize {
    Arc::strong_count(db)
}
