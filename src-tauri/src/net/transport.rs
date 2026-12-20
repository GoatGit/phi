use super::identity::{current_platform, load_or_create_secret_key, local_display_name};
use super::protocol::{MeshRequest, MeshResponse, PingResult, MESH_ALPN};
use super::trust::{is_trusted, list_trusted_nodes, record_node_ping};
use crate::database::Database;
use iroh::endpoint::{presets, Connection};
use iroh::{Endpoint, EndpointId};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tokio::sync::Mutex;

const MAX_FRAME_LEN: usize = 4 * 1024 * 1024;
const IDEMPOTENCY_TTL: Duration = Duration::from_secs(600);

#[derive(Default)]
struct MeshRuntimeState {
    endpoint: Option<Endpoint>,
    node_id: Option<String>,
    last_error: Option<String>,
    app_handle: Option<AppHandle>,
}

fn runtime_slot() -> &'static Mutex<MeshRuntimeState> {
    static SLOT: OnceLock<Mutex<MeshRuntimeState>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(MeshRuntimeState::default()))
}

fn idempotency_cache() -> &'static Mutex<HashMap<String, (Instant, MeshResponse)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, MeshResponse)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub async fn attach_app_handle(app: AppHandle) {
    let mut guard = runtime_slot().lock().await;
    if guard.app_handle.is_none() {
        guard.app_handle = Some(app);
    }
}

pub async fn current_node_id() -> Result<String, String> {
    {
        let guard = runtime_slot().lock().await;
        if let Some(ref id) = guard.node_id {
            return Ok(id.clone());
        }
    }
    let key = load_or_create_secret_key()?;
    let id = key.public().to_string();
    let mut guard = runtime_slot().lock().await;
    guard.node_id = Some(id.clone());
    Ok(id)
}

pub async fn runtime_snapshot() -> (bool, Option<String>, Option<String>) {
    let guard = runtime_slot().lock().await;
    (
        guard.endpoint.is_some(),
        guard.node_id.clone(),
        guard.last_error.clone(),
    )
}

/// 幂等启动本机 iroh QUIC P2P 端点并拉起受信任节点监听循环。
pub async fn ensure_started(db: Arc<Database>) -> Result<String, String> {
    {
        let mut guard = runtime_slot().lock().await;
        if let (Some(ep), Some(ref id)) = (&guard.endpoint, &guard.node_id) {
            if !ep.is_closed() {
                return Ok(id.clone());
            }
            // 端点已关闭（网络切换/休眠异常等），清理后重新绑定
            guard.endpoint = None;
        }
    }

    let secret_key = load_or_create_secret_key()?;
    let node_id = secret_key.public().to_string();
    let endpoint = Endpoint::builder(presets::N0)
        .secret_key(secret_key)
        .alpns(vec![MESH_ALPN.to_vec()])
        .bind()
        .await
        .map_err(|e| format!("启动 P2P 节点失败：{e}"))?;

    let accept_ep = endpoint.clone();
    let accept_db = db.clone();
    tokio::spawn(async move {
        while let Some(incoming) = accept_ep.accept().await {
            let db_inner = accept_db.clone();
            tokio::spawn(async move {
                if let Ok(conn) = incoming.await {
                    let remote_id = conn.remote_id().to_string();
                    if !is_trusted(db_inner.as_ref(), &remote_id) {
                        conn.close(403u32.into(), b"untrusted-node");
                        return;
                    }
                    let _ = handle_connection(conn, remote_id, db_inner).await;
                }
            });
        }
        // accept 循环结束说明端点已关闭：清理全局槽位，便于后续自动重连重新绑定
        let mut guard = runtime_slot().lock().await;
        if guard
            .endpoint
            .as_ref()
            .is_some_and(|ep| ep.is_closed())
        {
            guard.endpoint = None;
        }
    });

    let mut guard = runtime_slot().lock().await;
    guard.endpoint = Some(endpoint);
    guard.node_id = Some(node_id.clone());
    guard.last_error = None;
    Ok(node_id)
}

/// 后台自动启动与断线自愈守护任务：
/// - 启动即拉起 P2P 监听，失败时按指数退避重试
/// - 定期检测端点是否存活并自动重新绑定
/// - 对已配对设备做轻量保活探测，更新在线状态与延迟
pub fn start_background_supervisor(db: Arc<Database>) {
    static STARTED: OnceLock<()> = OnceLock::new();
    if STARTED.set(()).is_err() {
        return;
    }
    tokio::spawn(async move {
        let mut retry_delay_secs = 2u64;
        loop {
            match ensure_started(db.clone()).await {
                Ok(_) => {
                    retry_delay_secs = 2;
                    let nodes = list_trusted_nodes(db.as_ref());
                    for node in nodes {
                        let db_ping = db.clone();
                        let nid = node.node_id;
                        tokio::spawn(async move {
                            let _ = ping_peer(db_ping, &nid).await;
                        });
                    }
                    tokio::time::sleep(Duration::from_secs(45)).await;
                }
                Err(err) => {
                    {
                        let mut guard = runtime_slot().lock().await;
                        guard.last_error = Some(err.clone());
                    }
                    log::warn!("[phi-net] 自动启动/重连 P2P 节点失败，{retry_delay_secs}s 后重试: {err}");
                    tokio::time::sleep(Duration::from_secs(retry_delay_secs)).await;
                    retry_delay_secs = (retry_delay_secs * 2).min(60);
                }
            }
        }
    });
}

fn peer_can_chat(db: &Database, remote_id: &str) -> bool {
    list_trusted_nodes(db)
        .into_iter()
        .find(|n| n.node_id == remote_id)
        .is_some_and(|n| n.permissions.chat)
}

fn peer_can_tasks(db: &Database, remote_id: &str) -> bool {
    list_trusted_nodes(db)
        .into_iter()
        .find(|n| n.node_id == remote_id)
        .is_some_and(|n| n.permissions.tasks)
}

fn peer_can_terminal(db: &Database, remote_id: &str) -> bool {
    list_trusted_nodes(db)
        .into_iter()
        .find(|n| n.node_id == remote_id)
        .is_some_and(|n| n.permissions.terminal)
}

fn peer_can_connectors(db: &Database, remote_id: &str) -> bool {
    list_trusted_nodes(db)
        .into_iter()
        .find(|n| n.node_id == remote_id)
        .is_some_and(|n| n.permissions.connectors)
}

async fn handle_connection(
    conn: Connection,
    remote_id: String,
    db: Arc<Database>,
) -> Result<(), String> {
    loop {
        let (mut send, mut recv) = conn
            .accept_bi()
            .await
            .map_err(|e| format!("accept_bi 结束：{e}"))?;
        let req = read_frame::<MeshRequest>(&mut recv).await?;
        let resp = dispatch_rpc(&remote_id, req, db.as_ref()).await;
        write_frame(&mut send, &resp).await?;
        let _ = send.finish();
    }
}

async fn dispatch_rpc(remote_id: &str, req: MeshRequest, db: &Database) -> MeshResponse {
    match req.op.as_str() {
        "node.hello" | "node.ping" => MeshResponse {
            id: req.id,
            ok: true,
            payload: json!({
                "protocolVersion": 1,
                "displayName": local_display_name(),
                "platform": current_platform(),
                "timestampMs": chrono::Utc::now().timestamp_millis(),
            }),
            error: None,
        },
        "engine.list" => {
            if !peer_can_chat(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:chat".into()),
                };
            }
            match crate::bots::domain::list_engine_catalog(db) {
                Ok(engines) => MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({ "engines": engines }),
                    error: None,
                },
                Err(e) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(e.to_string()),
                },
            }
        }
        "bot.list" => {
            if !peer_can_chat(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:chat".into()),
                };
            }
            let node_id = current_node_id().await.unwrap_or_default();
            let node_name = local_display_name();
            let bots: Vec<Value> = db
                .router_settings()
                .map(|s| s.agents)
                .unwrap_or_default()
                .into_iter()
                .map(|b| {
                    json!({
                        "nodeId": node_id,
                        "nodeName": node_name,
                        "id": b.id,
                        "name": b.name,
                        "avatar": b.avatar,
                        "appId": b.app_id,
                        "description": b.description,
                    })
                })
                .collect();
            MeshResponse {
                id: req.id,
                ok: true,
                payload: json!({ "bots": bots }),
                error: None,
            }
        }
        "group.list" => {
            if !peer_can_chat(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:chat".into()),
                };
            }
            let node_id = current_node_id().await.unwrap_or_default();
            let node_name = local_display_name();
            let groups: Vec<Value> = db
                .list_bot_groups()
                .unwrap_or_default()
                .into_iter()
                .map(|g| {
                    json!({
                        "nodeId": node_id,
                        "nodeName": node_name,
                        "id": g.id,
                        "name": g.name,
                        "description": g.description,
                        "avatar": g.avatar,
                        "mode": g.mode.as_str(),
                        "memberBotIds": g.member_bot_ids,
                        "leadBotId": g.lead_bot_id,
                        "maxHops": g.clamped_max_hops(),
                    })
                })
                .collect();
            MeshResponse {
                id: req.id,
                ok: true,
                payload: json!({ "groups": groups }),
                error: None,
            }
        }
        "group.send" => {
            if !peer_can_chat(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:chat".into()),
                };
            }
            let request_id = req
                .payload
                .get("requestId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if let Some(ref key) = request_id {
                let mut cache = idempotency_cache().lock().await;
                cache.retain(|_, (ts, _)| ts.elapsed() < IDEMPOTENCY_TTL);
                if let Some((_, cached)) = cache.get(key) {
                    let mut out = cached.clone();
                    out.id = req.id;
                    return out;
                }
            }
            let Some(app_handle) = ({
                let guard = runtime_slot().lock().await;
                guard.app_handle.clone()
            }) else {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("remote-app-not-ready".into()),
                };
            };
            let group_id = req
                .payload
                .get("groupId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if group_id.is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("missing-group-id".into()),
                };
            }
            let Some(group) = db.get_bot_group(group_id).ok().flatten() else {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("group-not-found".into()),
                };
            };
            let continue_relay = req
                .payload
                .get("continueRelay")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let content = req
                .payload
                .get("content")
                .and_then(Value::as_str)
                .map(str::to_string);
            if !continue_relay
                && content.as_deref().unwrap_or("").trim().is_empty()
            {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("empty-content".into()),
                };
            }
            let mode_override = req
                .payload
                .get("mode")
                .and_then(Value::as_str)
                .and_then(|s| match s {
                    "mention" => Some(crate::bots::model::GroupMode::Mention),
                    "arena" => Some(crate::bots::model::GroupMode::Arena),
                    "relay" => Some(crate::bots::model::GroupMode::Relay),
                    _ => None,
                });
            let max_hops_override = req
                .payload
                .get("maxHops")
                .and_then(Value::as_u64)
                .map(|n| n as u32);
            let incoming_thread_id = req
                .payload
                .get("threadId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let thread_id = if let Some(tid) = incoming_thread_id {
                if db.get_bot_thread(tid).ok().flatten().is_some() {
                    tid.to_string()
                } else {
                    match db.create_bot_thread(
                        crate::bots::model::ThreadTargetKind::Group,
                        &group.id,
                        None,
                        group.default_workspace.clone(),
                    ) {
                        Ok(t) => t.id,
                        Err(e) => {
                            return MeshResponse {
                                id: req.id,
                                ok: false,
                                payload: json!({}),
                                error: Some(e.to_string()),
                            };
                        }
                    }
                }
            } else {
                match db.create_bot_thread(
                    crate::bots::model::ThreadTargetKind::Group,
                    &group.id,
                    None,
                    group.default_workspace.clone(),
                ) {
                    Ok(t) => t.id,
                    Err(e) => {
                        return MeshResponse {
                            id: req.id,
                            ok: false,
                            payload: json!({}),
                            error: Some(e.to_string()),
                        };
                    }
                }
            };

            let resp = match crate::bots::engine::send_message(
                &app_handle,
                db,
                &thread_id,
                content,
                continue_relay,
                mode_override,
                max_hops_override,
                None,
            )
            .await
            {
                Ok(result) => {
                    let node_id = current_node_id().await.unwrap_or_default();
                    let replies: Vec<Value> = result
                        .replies
                        .into_iter()
                        .map(|m| {
                            json!({
                                "id": m.id,
                                "senderBotId": m.sender_bot_id,
                                "senderName": m.sender_name,
                                "content": m.content,
                                "status": m.status.as_str(),
                                "durationMs": m.duration_ms,
                                "hopIndex": m.hop_index,
                            })
                        })
                        .collect();
                    MeshResponse {
                        id: req.id,
                        ok: true,
                        payload: json!({
                            "nodeId": node_id,
                            "nodeName": local_display_name(),
                            "threadId": thread_id,
                            "replies": replies,
                            "awaitingUser": result.awaiting_user,
                        }),
                        error: None,
                    }
                }
                Err(err) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(err.to_string()),
                },
            };
            if let Some(key) = request_id {
                let mut cache = idempotency_cache().lock().await;
                cache.insert(key, (Instant::now(), resp.clone()));
            }
            resp
        }
        "bot.invoke" => {
            if !peer_can_chat(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:chat".into()),
                };
            }
            let request_id = req
                .payload
                .get("requestId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if let Some(ref key) = request_id {
                let mut cache = idempotency_cache().lock().await;
                cache.retain(|_, (ts, _)| ts.elapsed() < IDEMPOTENCY_TTL);
                if let Some((_, cached)) = cache.get(key) {
                    let mut out = cached.clone();
                    out.id = req.id;
                    return out;
                }
            }
            let Some(app_handle) = ({
                let guard = runtime_slot().lock().await;
                guard.app_handle.clone()
            }) else {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("remote-app-not-ready".into()),
                };
            };
            let app_id = req
                .payload
                .get("appId")
                .and_then(Value::as_str)
                .unwrap_or("antigravity")
                .trim()
                .to_string();
            let bot_id = req
                .payload
                .get("botId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let system = req
                .payload
                .get("system")
                .and_then(Value::as_str)
                .unwrap_or("");
            let prompt = req
                .payload
                .get("prompt")
                .and_then(Value::as_str)
                .unwrap_or("");
            if prompt.trim().is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("empty-prompt".into()),
                };
            }
            // 优先使用远端真实的 Bot 配置（包含其真实人设、模型、连接器权限）
            let real_bot = bot_id.and_then(|bid| {
                db.router_settings()
                    .ok()
                    .and_then(|s| s.agents.into_iter().find(|a| a.id == bid))
            });
            let (probe_bot, effective_system, effective_app_id) = if let Some(b) = real_bot {
                let sys = if system.trim().is_empty() {
                    b.prompt.clone()
                } else {
                    system.to_string()
                };
                let aid = b.app_id.clone();
                (b, sys, aid)
            } else {
                let mut fallback = crate::super_agent::model::RouterAgent::default();
                fallback.id = "remote-invoke".into();
                fallback.name = "Remote Bot".into();
                fallback.app_id = app_id.clone();
                (fallback, system.to_string(), app_id.clone())
            };

            let resp = match crate::bots::engine::invoke_bot_chat(
                &app_handle,
                &probe_bot,
                &effective_system,
                prompt,
            )
            .await
            {
                Ok((text, elapsed_ms, model)) => {
                    let node_id = current_node_id().await.unwrap_or_default();
                    MeshResponse {
                        id: req.id,
                        ok: true,
                        payload: json!({
                            "nodeId": node_id,
                            "nodeName": local_display_name(),
                            "engineId": effective_app_id,
                            "model": model,
                            "text": text,
                            "elapsedMs": elapsed_ms,
                        }),
                        error: None,
                    }
                }
                Err(err) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(err),
                },
            };
            if let Some(key) = request_id {
                let mut cache = idempotency_cache().lock().await;
                cache.insert(key, (Instant::now(), resp.clone()));
            }
            resp
        }
        "workspace.list" => {
            if !peer_can_tasks(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:tasks".into()),
                };
            }
            let node_id = current_node_id().await.unwrap_or_default();
            let node_name = local_display_name();
            let roots = db.task_workspaces().unwrap_or_default();
            let mut items = Vec::new();
            for root in roots {
                let path = std::path::Path::new(&root);
                let name = path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&root)
                    .to_string();
                let portable_key =
                    crate::bots::domain::resolve_workspace_ref(&node_id, path).portable_key;
                let (open_tasks, done_tasks) =
                    match crate::tasks::commands::open_in(db, &root)
                        .and_then(|ws| crate::tasks::repository::list(&ws))
                    {
                        Ok(tasks) => {
                            let done = tasks
                                .iter()
                                .filter(|t| t.status.eq_ignore_ascii_case("done"))
                                .count();
                            (tasks.len().saturating_sub(done), done)
                        }
                        Err(_) => (0, 0),
                    };
                items.push(json!({
                    "nodeId": node_id,
                    "nodeName": node_name,
                    "root": root,
                    "name": name,
                    "portableKey": portable_key,
                    "openTasks": open_tasks,
                    "doneTasks": done_tasks,
                }));
            }
            MeshResponse {
                id: req.id,
                ok: true,
                payload: json!({ "workspaces": items }),
                error: None,
            }
        }
        "task.list" => {
            if !peer_can_tasks(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:tasks".into()),
                };
            }
            let root = req
                .payload
                .get("root")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if root.is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("missing-workspace-root".into()),
                };
            }
            match crate::tasks::commands::open_in(db, root)
                .and_then(|ws| crate::tasks::repository::list(&ws))
            {
                Ok(tasks) => MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({ "tasks": tasks }),
                    error: None,
                },
                Err(err) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(err),
                },
            }
        }
        "task.create" => {
            if !peer_can_tasks(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:tasks".into()),
                };
            }
            let root = req
                .payload
                .get("root")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let title = req
                .payload
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if root.is_empty() || title.is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("missing-root-or-title".into()),
                };
            }
            let description = req
                .payload
                .get("description")
                .and_then(Value::as_str)
                .map(str::to_string);
            let assignees = req
                .payload
                .get("assignees")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                });
            let input = crate::tasks::model::NewTask {
                discussion_hold: false,
                title: title.to_string(),
                description,
                status: None,
                priority: None,
                assignees,
                labels: None,
                dependencies: None,
                acceptance: None,
                recurrence: None,
                schedule: None,
            };
            match crate::tasks::commands::open_in(db, root)
                .and_then(|ws| crate::tasks::repository::create(&ws, &input))
            {
                Ok(detail) => MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({ "task": detail.task }),
                    error: None,
                },
                Err(err) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(err),
                },
            }
        }
        "connector.list" => {
            if !peer_can_connectors(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:connectors".into()),
                };
            }
            // 仅返回脱敏元信息，绝不跨机返回 Token / Headers / 凭据
            let list: Vec<Value> = db
                .get_all_mcp_servers()
                .unwrap_or_default()
                .into_values()
                .filter(|s| {
                    s.id.starts_with("connector-") || s.tags.iter().any(|t| t == "connector")
                })
                .map(|s| {
                    json!({
                        "id": s.id,
                        "name": s.name,
                        "tags": s.tags,
                        "homepage": s.homepage,
                    })
                })
                .collect();
            MeshResponse {
                id: req.id,
                ok: true,
                payload: json!({ "connectors": list }),
                error: None,
            }
        }
        "terminal.exec" => {
            if !peer_can_terminal(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:terminal".into()),
                };
            }
            let command = req
                .payload
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if command.is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("empty-command".into()),
                };
            }
            let cwd_raw = req
                .payload
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let cwd_path = if let Some(cwd) = cwd_raw {
                match crate::tasks::commands::open_in(db, cwd) {
                    Ok(ws) => ws.root,
                    Err(e) => {
                        return MeshResponse {
                            id: req.id,
                            ok: false,
                            payload: json!({}),
                            error: Some(e),
                        };
                    }
                }
            } else if let Some(home) = std::env::var_os("HOME") {
                std::path::PathBuf::from(home)
            } else {
                std::path::PathBuf::from(".")
            };
            let started = Instant::now();
            let shell = if cfg!(windows) { "cmd" } else { "sh" };
            let flag = if cfg!(windows) { "/C" } else { "-lc" };
            let run = tokio::time::timeout(
                Duration::from_secs(30),
                tokio::process::Command::new(shell)
                    .arg(flag)
                    .arg(command)
                    .current_dir(&cwd_path)
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .output(),
            )
            .await;
            let elapsed_ms = started.elapsed().as_millis() as i64;
            match run {
                Ok(Ok(out)) => {
                    let cap = 64 * 1024;
                    let stdout: String = String::from_utf8_lossy(&out.stdout)
                        .chars()
                        .take(cap)
                        .collect();
                    let stderr: String = String::from_utf8_lossy(&out.stderr)
                        .chars()
                        .take(cap)
                        .collect();
                    MeshResponse {
                        id: req.id,
                        ok: true,
                        payload: json!({
                            "exitCode": out.status.code(),
                            "stdout": stdout,
                            "stderr": stderr,
                            "elapsedMs": elapsed_ms,
                        }),
                        error: None,
                    }
                }
                Ok(Err(e)) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(format!("terminal-spawn-failed:{e}")),
                },
                Err(_) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("terminal-timeout".into()),
                },
            }
        }
        other => MeshResponse {
            id: req.id,
            ok: false,
            payload: json!({}),
            error: Some(format!("unsupported-op:{other}")),
        },
    }
}

/// 向受信任远端节点发起单次 P2P QUIC RPC 调用。
pub async fn call_peer(
    db: Arc<Database>,
    target_node_id: &str,
    op: &str,
    payload: Value,
    timeout: Duration,
) -> Result<(MeshResponse, u64), String> {
    let target_clean = target_node_id.trim();
    if !is_trusted(db.as_ref(), target_clean) {
        return Err("设备不在受信任列表中".into());
    }
    ensure_started(db.clone()).await?;
    let endpoint = {
        let guard = runtime_slot().lock().await;
        guard.endpoint.clone()
    }
    .ok_or_else(|| "P2P 节点未就绪".to_string())?;
    let endpoint_id = target_clean
        .parse::<EndpointId>()
        .map_err(|_| "节点 ID 格式无效".to_string())?;

    let started = Instant::now();
    let conn = tokio::time::timeout(
        Duration::from_secs(12),
        endpoint.connect(endpoint_id, MESH_ALPN),
    )
    .await
    .map_err(|_| "连接超时，对方可能离线".to_string())?
    .map_err(|e| format!("连接失败：{e}"))?;

    let req = MeshRequest {
        id: uuid::Uuid::new_v4().to_string(),
        op: op.to_string(),
        payload,
    };
    let resp = tokio::time::timeout(timeout, async {
        let (mut send, mut recv) = conn
            .open_bi()
            .await
            .map_err(|e| format!("打开流失败：{e}"))?;
        write_frame(&mut send, &req).await?;
        let _ = send.finish();
        read_frame::<MeshResponse>(&mut recv).await
    })
    .await
    .map_err(|_| "远端响应超时".to_string())??;

    let rtt_ms = started.elapsed().as_millis() as u64;
    conn.close(0u32.into(), b"rpc-done");
    Ok((resp, rtt_ms))
}

pub async fn ping_peer(db: Arc<Database>, target_node_id: &str) -> PingResult {
    match call_peer(db.clone(), target_node_id, "node.ping", json!({}), Duration::from_secs(8))
        .await
    {
        Ok((resp, rtt_ms)) if resp.ok => {
            let path = "direct".to_string();
            let _ = record_node_ping(db.as_ref(), target_node_id, rtt_ms, &path);
            PingResult {
                node_id: target_node_id.trim().to_string(),
                ok: true,
                rtt_ms: Some(rtt_ms),
                path,
                error: None,
            }
        }
        Ok((resp, _)) => PingResult {
            node_id: target_node_id.trim().to_string(),
            ok: false,
            rtt_ms: None,
            path: "unknown".into(),
            error: resp.error,
        },
        Err(err) => PingResult {
            node_id: target_node_id.trim().to_string(),
            ok: false,
            rtt_ms: None,
            path: "unknown".into(),
            error: Some(err),
        },
    }
}

async fn write_frame<T: serde::Serialize>(
    send: &mut iroh::endpoint::SendStream,
    value: &T,
) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|e| format!("序列化失败：{e}"))?;
    if bytes.len() > MAX_FRAME_LEN {
        return Err("帧超过大小限制".into());
    }
    let len = (bytes.len() as u32).to_be_bytes();
    send.write_all(&len)
        .await
        .map_err(|e| format!("写入长度头失败：{e}"))?;
    send.write_all(&bytes)
        .await
        .map_err(|e| format!("写入消息体失败：{e}"))?;
    Ok(())
}

async fn read_frame<T: serde::de::DeserializeOwned>(
    recv: &mut iroh::endpoint::RecvStream,
) -> Result<T, String> {
    let mut len_buf = [0u8; 4];
    recv.read_exact(&mut len_buf)
        .await
        .map_err(|e| format!("读取长度头失败：{e}"))?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > MAX_FRAME_LEN {
        return Err("帧长度无效".into());
    }
    let mut buf = vec![0u8; len];
    recv.read_exact(&mut buf)
        .await
        .map_err(|e| format!("读取消息体失败：{e}"))?;
    serde_json::from_slice(&buf).map_err(|e| format!("解析帧失败：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn engine_list_denies_peer_without_chat_permission() {
        let db = Database::memory().expect("mem db");
        let req = MeshRequest {
            id: "r1".into(),
            op: "engine.list".into(),
            payload: json!({}),
        };
        let resp = dispatch_rpc("untrusted-peer", req, &db).await;
        assert!(!resp.ok);
        assert_eq!(resp.error.as_deref(), Some("permission-denied:chat"));
    }

    #[tokio::test]
    async fn bot_invoke_denies_peer_without_chat_permission() {
        let db = Database::memory().expect("mem db");
        let req = MeshRequest {
            id: "r2".into(),
            op: "bot.invoke".into(),
            payload: json!({ "appId": "antigravity", "prompt": "hi" }),
        };
        let resp = dispatch_rpc("untrusted-peer", req, &db).await;
        assert!(!resp.ok);
        assert_eq!(resp.error.as_deref(), Some("permission-denied:chat"));
    }

    #[tokio::test]
    async fn workspace_and_task_rpcs_deny_peer_without_tasks_permission() {
        let db = Database::memory().expect("mem db");
        for op in ["workspace.list", "task.list", "task.create"] {
            let req = MeshRequest {
                id: format!("r-{op}"),
                op: op.into(),
                payload: json!({ "root": "/tmp", "title": "test" }),
            };
            let resp = dispatch_rpc("untrusted-peer", req, &db).await;
            assert!(!resp.ok);
            assert_eq!(resp.error.as_deref(), Some("permission-denied:tasks"));
        }
    }

    #[tokio::test]
    async fn connector_and_terminal_rpcs_deny_by_default() {
        let db = Database::memory().expect("mem db");
        let conn_resp = dispatch_rpc(
            "untrusted-peer",
            MeshRequest {
                id: "rc".into(),
                op: "connector.list".into(),
                payload: json!({}),
            },
            &db,
        )
        .await;
        assert!(!conn_resp.ok);
        assert_eq!(
            conn_resp.error.as_deref(),
            Some("permission-denied:connectors")
        );

        let term_resp = dispatch_rpc(
            "untrusted-peer",
            MeshRequest {
                id: "rt".into(),
                op: "terminal.exec".into(),
                payload: json!({ "command": "echo hi" }),
            },
            &db,
        )
        .await;
        assert!(!term_resp.ok);
        assert_eq!(
            term_resp.error.as_deref(),
            Some("permission-denied:terminal")
        );
    }

    #[tokio::test]
    async fn group_rpcs_deny_peer_without_chat_permission() {
        let db = Database::memory().expect("mem db");
        for op in ["group.list", "group.send"] {
            let resp = dispatch_rpc(
                "untrusted-peer",
                MeshRequest {
                    id: format!("rg-{op}"),
                    op: op.into(),
                    payload: json!({ "groupId": "g1", "content": "hi" }),
                },
                &db,
            )
            .await;
            assert!(!resp.ok);
            assert_eq!(resp.error.as_deref(), Some("permission-denied:chat"));
        }
    }
}
