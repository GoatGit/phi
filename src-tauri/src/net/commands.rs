use super::identity::{current_platform, local_display_name};
use super::protocol::{
    NetStatus, NodePermissions, PairCreateResult, PairPollResult, PingResult,
    RemoteBotInvokeResult, RemoteBotList, RemoteEngineCatalog, RemoteGroupList,
    RemoteGroupSendResult, RemoteWorkspaceList, TrustedNode, DEFAULT_NET_BROKER_ORIGIN,
};
use super::transport::{
    attach_app_handle, call_peer, current_node_id, ensure_started, ping_peer, runtime_snapshot,
};
use super::trust::{
    list_trusted_nodes, rename_trusted_node, revoke_trusted_node, update_node_permissions,
    upsert_trusted_node,
};
use crate::store::AppState;
use serde::Deserialize;
use serde_json::json;
use std::time::Duration;
use tauri::{AppHandle, State};

fn broker_origin(input: Option<String>) -> String {
    input
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| crate::net::protocol::is_allowed_broker_origin(s))
        .unwrap_or_else(|| DEFAULT_NET_BROKER_ORIGIN.to_string())
}

fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|e| format!("创建网络客户端失败：{e}"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrokerPairCreateResp {
    ok: bool,
    code: Option<String>,
    expires_at: Option<i64>,
    expires_in: Option<u64>,
    error: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrokerPeer {
    node_id: String,
    display_name: String,
    platform: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrokerPairAcceptResp {
    ok: bool,
    peer: Option<BrokerPeer>,
    error: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrokerPairPollResp {
    ok: bool,
    status: Option<String>,
    peer: Option<BrokerPeer>,
    error: Option<String>,
}

#[tauri::command]
pub async fn net_status(state: State<'_, AppState>) -> Result<NetStatus, String> {
    let (running, cached_id, last_error) = runtime_snapshot().await;
    let node_id = match cached_id {
        Some(id) => id,
        None => current_node_id().await?,
    };
    let trusted_count = list_trusted_nodes(state.db.as_ref()).len();
    Ok(NetStatus {
        running,
        node_id,
        display_name: local_display_name(),
        platform: current_platform().to_string(),
        broker_origin: DEFAULT_NET_BROKER_ORIGIN.to_string(),
        trusted_count,
        last_error,
    })
}

#[tauri::command]
pub async fn net_start(app: AppHandle, state: State<'_, AppState>) -> Result<NetStatus, String> {
    attach_app_handle(app).await;
    super::transport::set_user_paused(false);
    let node_id = ensure_started(state.db.clone()).await?;
    let trusted_count = list_trusted_nodes(state.db.as_ref()).len();
    Ok(NetStatus {
        running: true,
        node_id,
        display_name: local_display_name(),
        platform: current_platform().to_string(),
        broker_origin: DEFAULT_NET_BROKER_ORIGIN.to_string(),
        trusted_count,
        last_error: None,
    })
}

#[tauri::command]
pub async fn net_stop(state: State<'_, AppState>) -> Result<NetStatus, String> {
    let node_id = super::transport::stop_runtime().await?;
    let trusted_count = list_trusted_nodes(state.db.as_ref()).len();
    Ok(NetStatus {
        running: false,
        node_id,
        display_name: local_display_name(),
        platform: current_platform().to_string(),
        broker_origin: DEFAULT_NET_BROKER_ORIGIN.to_string(),
        trusted_count,
        last_error: None,
    })
}

#[tauri::command]
pub async fn net_pair_create(
    state: State<'_, AppState>,
    origin: Option<String>,
) -> Result<PairCreateResult, String> {
    let node_id = ensure_started(state.db.clone()).await?;
    let base = broker_origin(origin);
    let resp = http_client()?
        .post(format!("{base}/pair/create"))
        .json(&json!({
            "nodeId": node_id,
            "displayName": local_display_name(),
            "platform": current_platform(),
        }))
        .send()
        .await
        .map_err(|e| format!("连接配对服务失败：{e}"))?;
    let data: BrokerPairCreateResp = resp
        .json()
        .await
        .map_err(|e| format!("解析配对响应失败：{e}"))?;
    if !data.ok {
        return Err(data.error.unwrap_or_else(|| "生成配对码失败".into()));
    }
    Ok(PairCreateResult {
        code: data
            .code
            .ok_or_else(|| "配对服务未返回配对码".to_string())?,
        expires_at: data.expires_at.unwrap_or(0),
        expires_in: data.expires_in.unwrap_or(60),
    })
}

fn resolve_pair_accept_origin(
    explicit_origin: Option<&str>,
    uri_origin: Option<&str>,
) -> Result<String, String> {
    let base = broker_origin(explicit_origin.map(str::to_string));
    if let Some(raw_uri) = uri_origin.map(str::trim).filter(|s| !s.is_empty()) {
        let norm_uri = raw_uri.trim_end_matches('/');
        if !crate::net::protocol::is_allowed_broker_origin(norm_uri)
            || !norm_uri.eq_ignore_ascii_case(&base)
        {
            return Err(
                "untrusted-pairing-origin: 配对二维码指定了非默认或未授权的服务地址，已拒绝静默连接"
                    .into(),
            );
        }
    }
    Ok(base)
}

fn validate_paired_peer_node_id(
    peer_node_id: &str,
    local_node_id: &str,
    expected_node_id: Option<&str>,
) -> Result<String, String> {
    let clean_peer = peer_node_id.trim();
    if clean_peer.parse::<iroh::EndpointId>().is_err() {
        return Err("invalid-peer-node-id: 配对服务返回了非法的节点 ID".into());
    }
    if clean_peer == local_node_id.trim() {
        return Err("cannot_pair_with_self".into());
    }
    if let Some(expected) = expected_node_id.map(str::trim).filter(|s| !s.is_empty()) {
        if clean_peer != expected {
            return Err("pairing-node-id-mismatch: 配对响应节点 ID 与二维码不一致".into());
        }
    }
    Ok(clean_peer.to_string())
}

#[tauri::command]
pub async fn net_pair_accept(
    state: State<'_, AppState>,
    code: String,
    origin: Option<String>,
) -> Result<TrustedNode, String> {
    let parsed = phi_mesh_core::protocol::PairingPayload::parse_input(&code)?;
    let clean_code = parsed.code.as_str();
    let node_id = ensure_started(state.db.clone()).await?;
    let base = resolve_pair_accept_origin(origin.as_deref(), parsed.origin.as_deref())?;
    let resp = http_client()?
        .post(format!("{base}/pair/accept"))
        .json(&json!({
            "code": clean_code,
            "nodeId": node_id,
            "displayName": local_display_name(),
            "platform": current_platform(),
        }))
        .send()
        .await
        .map_err(|e| format!("连接配对服务失败：{e}"))?;
    let data: BrokerPairAcceptResp = resp
        .json()
        .await
        .map_err(|e| format!("解析配对响应失败：{e}"))?;
    if !data.ok {
        let msg = match data.error.as_deref() {
            Some("code_expired_or_not_found") => "配对码不存在或已过期",
            Some("code_already_used") => "该配对码已被使用",
            Some("cannot_pair_with_self") => "不能与本机配对",
            other => other.unwrap_or("配对失败"),
        };
        return Err(msg.to_string());
    }
    let peer = data
        .peer
        .ok_or_else(|| "配对服务未返回对方信息".to_string())?;
    let validated_node_id =
        validate_paired_peer_node_id(&peer.node_id, &node_id, parsed.node_id.as_deref())?;
    let node = TrustedNode {
        node_id: validated_node_id,
        display_name: peer.display_name,
        platform: peer.platform,
        paired_at_ms: chrono::Utc::now().timestamp_millis(),
        permissions: NodePermissions::default(),
        last_seen_ms: Some(chrono::Utc::now().timestamp_millis()),
        last_rtt_ms: None,
        last_path: None,
    };
    upsert_trusted_node(state.db.as_ref(), node)
}

fn commit_polled_pair_peer(
    db: &crate::database::Database,
    local_node_id: &str,
    peer: BrokerPeer,
) -> Result<TrustedNode, String> {
    let validated_node_id = validate_paired_peer_node_id(&peer.node_id, local_node_id, None)?;
    let now_ms = chrono::Utc::now().timestamp_millis();
    upsert_trusted_node(
        db,
        TrustedNode {
            node_id: validated_node_id,
            display_name: peer.display_name,
            platform: peer.platform,
            paired_at_ms: now_ms,
            permissions: NodePermissions::default(),
            last_seen_ms: Some(now_ms),
            last_rtt_ms: None,
            last_path: None,
        },
    )
}

#[tauri::command]
pub async fn net_pair_poll(
    state: State<'_, AppState>,
    code: String,
    origin: Option<String>,
) -> Result<PairPollResult, String> {
    let clean_code = code.trim();
    if clean_code.len() != 6 || !clean_code.chars().all(|c| c.is_ascii_digit()) {
        return Err("请输入 6 位数字配对码".into());
    }
    let node_id = current_node_id().await?;
    let base = broker_origin(origin);
    let resp = http_client()?
        .get(format!("{base}/pair/poll"))
        .query(&[("code", clean_code), ("nodeId", node_id.as_str())])
        .send()
        .await
        .map_err(|e| format!("轮询配对状态失败：{e}"))?;
    let data: BrokerPairPollResp = resp
        .json()
        .await
        .map_err(|e| format!("解析轮询响应失败：{e}"))?;
    if !data.ok {
        return Err(data.error.unwrap_or_else(|| "轮询失败".into()));
    }
    let status = data.status.unwrap_or_else(|| "expired".into());
    if status == "paired" {
        if let Some(peer) = data.peer {
            let saved = commit_polled_pair_peer(state.db.as_ref(), &node_id, peer)?;
            return Ok(PairPollResult {
                status,
                peer: Some(saved),
            });
        }
    }
    Ok(PairPollResult { status, peer: None })
}

#[tauri::command]
pub async fn net_nodes_list(state: State<'_, AppState>) -> Result<Vec<TrustedNode>, String> {
    Ok(list_trusted_nodes(state.db.as_ref()))
}

#[tauri::command]
pub async fn net_node_rename(
    state: State<'_, AppState>,
    node_id: String,
    name: String,
) -> Result<TrustedNode, String> {
    rename_trusted_node(state.db.as_ref(), &node_id, &name)
}

#[tauri::command]
pub async fn net_node_update_permissions(
    state: State<'_, AppState>,
    node_id: String,
    permissions: NodePermissions,
) -> Result<TrustedNode, String> {
    let updated = update_node_permissions(state.db.as_ref(), &node_id, permissions)?;
    if !updated.permissions.terminal {
        super::transport::revoke_peer_terminal_sessions(node_id.trim()).await;
    }
    Ok(updated)
}

#[tauri::command]
pub async fn net_node_revoke(state: State<'_, AppState>, node_id: String) -> Result<bool, String> {
    let removed = revoke_trusted_node(state.db.as_ref(), &node_id)?;
    super::transport::evict_peer_connection(node_id.trim()).await;
    Ok(removed)
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshRelayConfig {
    pub url: Option<String>,
    pub env_override: Option<String>,
    pub effective: String,
}

#[tauri::command]
pub async fn net_get_relay_config(state: State<'_, AppState>) -> Result<MeshRelayConfig, String> {
    let saved = state
        .db
        .get_setting(super::transport::MESH_RELAY_URL_KEY)
        .map_err(|e| e.to_string())?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let env_override = std::env::var("PHI_MESH_RELAY_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let effective = super::transport::resolve_relay_url(state.db.as_ref())
        .unwrap_or_else(|| "default".to_string());
    Ok(MeshRelayConfig {
        url: saved,
        env_override,
        effective,
    })
}

#[tauri::command]
pub async fn net_set_relay_config(
    state: State<'_, AppState>,
    url: Option<String>,
) -> Result<MeshRelayConfig, String> {
    let normalized = match url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(super::transport::validate_relay_url(raw)?),
        None => None,
    };
    state
        .db
        .set_setting(
            super::transport::MESH_RELAY_URL_KEY,
            normalized.as_deref().unwrap_or(""),
        )
        .map_err(|e| e.to_string())?;
    super::transport::restart_endpoint_if_running(state.db.clone()).await?;
    net_get_relay_config(state).await
}

#[tauri::command]
pub async fn net_ping_node(
    state: State<'_, AppState>,
    node_id: String,
) -> Result<PingResult, String> {
    Ok(ping_peer(state.db.clone(), &node_id).await)
}

#[tauri::command]
pub async fn net_remote_engines(
    state: State<'_, AppState>,
    node_id: String,
) -> Result<RemoteEngineCatalog, String> {
    let node = list_trusted_nodes(state.db.as_ref())
        .into_iter()
        .find(|n| n.node_id == node_id.trim())
        .ok_or_else(|| "未找到该受信任设备".to_string())?;
    match call_peer(
        state.db.clone(),
        &node.node_id,
        "engine.list",
        json!({}),
        Duration::from_secs(12),
    )
    .await
    {
        Ok((resp, _)) if resp.ok => {
            let engines = resp
                .payload
                .get("engines")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            Ok(RemoteEngineCatalog {
                node_id: node.node_id,
                display_name: node.display_name,
                platform: node.platform,
                ok: true,
                engines,
                error: None,
            })
        }
        Ok((resp, _)) => Ok(RemoteEngineCatalog {
            node_id: node.node_id,
            display_name: node.display_name,
            platform: node.platform,
            ok: false,
            engines: Vec::new(),
            error: resp.error,
        }),
        Err(err) => Ok(RemoteEngineCatalog {
            node_id: node.node_id,
            display_name: node.display_name,
            platform: node.platform,
            ok: false,
            engines: Vec::new(),
            error: Some(err),
        }),
    }
}

fn is_desktop_host_node(node: &TrustedNode) -> bool {
    !matches!(
        node.platform.trim().to_ascii_lowercase().as_str(),
        "ios" | "android"
    )
}

#[tauri::command]
pub async fn net_all_remote_engines(
    state: State<'_, AppState>,
) -> Result<Vec<RemoteEngineCatalog>, String> {
    let nodes: Vec<TrustedNode> = list_trusted_nodes(state.db.as_ref())
        .into_iter()
        .filter(|n| n.permissions.chat && is_desktop_host_node(n))
        .collect();
    let mut set = tokio::task::JoinSet::new();
    for node in nodes {
        let db = state.db.clone();
        set.spawn(async move {
            let res = call_peer(
                db,
                &node.node_id,
                "engine.list",
                json!({}),
                Duration::from_secs(6),
            )
            .await;
            match res {
                Ok((resp, _)) if resp.ok => {
                    let engines = resp
                        .payload
                        .get("engines")
                        .cloned()
                        .and_then(|v| serde_json::from_value(v).ok())
                        .unwrap_or_default();
                    RemoteEngineCatalog {
                        node_id: node.node_id,
                        display_name: node.display_name,
                        platform: node.platform,
                        ok: true,
                        engines,
                        error: None,
                    }
                }
                Ok((resp, _)) => RemoteEngineCatalog {
                    node_id: node.node_id,
                    display_name: node.display_name,
                    platform: node.platform,
                    ok: false,
                    engines: Vec::new(),
                    error: resp.error,
                },
                Err(err) => RemoteEngineCatalog {
                    node_id: node.node_id,
                    display_name: node.display_name,
                    platform: node.platform,
                    ok: false,
                    engines: Vec::new(),
                    error: Some(err),
                },
            }
        });
    }
    let mut out = Vec::new();
    while let Some(res) = set.join_next().await {
        if let Ok(item) = res {
            out.push(item);
        }
    }
    out.sort_by(|a, b| {
        a.display_name
            .cmp(&b.display_name)
            .then_with(|| a.node_id.cmp(&b.node_id))
    });
    Ok(out)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn net_remote_bot_invoke(
    app: AppHandle,
    state: State<'_, AppState>,
    node_id: String,
    app_id: String,
    bot_id: Option<String>,
    model: Option<String>,
    system: Option<String>,
    prompt: String,
    request_id: Option<String>,
    thread_id: Option<String>,
    workspace_root: Option<String>,
) -> Result<RemoteBotInvokeResult, String> {
    attach_app_handle(app).await;
    let req_id = request_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "bot.invoke",
        json!({
            "requestId": req_id,
            "appId": app_id,
            "botId": bot_id,
            "model": model.filter(|m| !m.trim().is_empty()),
            "system": system.unwrap_or_default(),
            "prompt": prompt,
            "threadId": thread_id,
            "workspaceRoot": workspace_root,
        }),
        Duration::from_secs(120),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "远端执行失败".into()));
    }
    serde_json::from_value(resp.payload).map_err(|e| format!("解析远端回复失败：{e}"))
}

#[tauri::command]
pub async fn net_remote_workspaces(
    state: State<'_, AppState>,
    node_id: String,
) -> Result<RemoteWorkspaceList, String> {
    let node = list_trusted_nodes(state.db.as_ref())
        .into_iter()
        .find(|n| n.node_id == node_id.trim())
        .ok_or_else(|| "未找到该受信任设备".to_string())?;
    match call_peer(
        state.db.clone(),
        &node.node_id,
        "workspace.list",
        json!({}),
        Duration::from_secs(12),
    )
    .await
    {
        Ok((resp, _)) if resp.ok => {
            let workspaces = resp
                .payload
                .get("workspaces")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            Ok(RemoteWorkspaceList {
                node_id: node.node_id,
                display_name: node.display_name,
                ok: true,
                workspaces,
                error: None,
            })
        }
        Ok((resp, _)) => Ok(RemoteWorkspaceList {
            node_id: node.node_id,
            display_name: node.display_name,
            ok: false,
            workspaces: Vec::new(),
            error: resp.error,
        }),
        Err(err) => Ok(RemoteWorkspaceList {
            node_id: node.node_id,
            display_name: node.display_name,
            ok: false,
            workspaces: Vec::new(),
            error: Some(err),
        }),
    }
}

#[tauri::command]
pub async fn net_all_remote_workspaces(
    state: State<'_, AppState>,
) -> Result<Vec<RemoteWorkspaceList>, String> {
    let nodes: Vec<TrustedNode> = list_trusted_nodes(state.db.as_ref())
        .into_iter()
        .filter(|n| n.permissions.tasks && is_desktop_host_node(n))
        .collect();
    let mut set = tokio::task::JoinSet::new();
    for node in nodes {
        let db = state.db.clone();
        set.spawn(async move {
            let res = call_peer(
                db,
                &node.node_id,
                "workspace.list",
                json!({}),
                Duration::from_secs(6),
            )
            .await;
            match res {
                Ok((resp, _)) if resp.ok => {
                    let workspaces = resp
                        .payload
                        .get("workspaces")
                        .cloned()
                        .and_then(|v| serde_json::from_value(v).ok())
                        .unwrap_or_default();
                    RemoteWorkspaceList {
                        node_id: node.node_id,
                        display_name: node.display_name,
                        ok: true,
                        workspaces,
                        error: None,
                    }
                }
                Ok((resp, _)) => RemoteWorkspaceList {
                    node_id: node.node_id,
                    display_name: node.display_name,
                    ok: false,
                    workspaces: Vec::new(),
                    error: resp.error,
                },
                Err(err) => RemoteWorkspaceList {
                    node_id: node.node_id,
                    display_name: node.display_name,
                    ok: false,
                    workspaces: Vec::new(),
                    error: Some(err),
                },
            }
        });
    }
    let mut out = Vec::new();
    while let Some(res) = set.join_next().await {
        if let Ok(item) = res {
            out.push(item);
        }
    }
    out.sort_by(|a, b| {
        a.display_name
            .cmp(&b.display_name)
            .then_with(|| a.node_id.cmp(&b.node_id))
    });
    Ok(out)
}

#[tauri::command]
pub async fn net_remote_task_list(
    state: State<'_, AppState>,
    node_id: String,
    root: String,
) -> Result<serde_json::Value, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "task.list",
        json!({ "root": root }),
        Duration::from_secs(12),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "拉取远端任务失败".into()));
    }
    Ok(resp
        .payload
        .get("tasks")
        .cloned()
        .unwrap_or_else(|| json!([])))
}

#[tauri::command]
pub async fn net_remote_task_create(
    state: State<'_, AppState>,
    node_id: String,
    root: String,
    title: String,
    description: Option<String>,
    assignees: Option<Vec<String>>,
) -> Result<serde_json::Value, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "task.create",
        json!({
            "root": root,
            "title": title,
            "description": description,
            "assignees": assignees,
        }),
        Duration::from_secs(15),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "创建远端任务失败".into()));
    }
    Ok(resp
        .payload
        .get("task")
        .cloned()
        .unwrap_or_else(|| json!({})))
}

#[tauri::command]
pub async fn net_remote_task_update_status(
    state: State<'_, AppState>,
    node_id: String,
    root: String,
    task_id: String,
    status: String,
    expected_fingerprint: Option<String>,
) -> Result<serde_json::Value, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "task.update_status",
        json!({
            "root": root,
            "taskId": task_id,
            "status": status,
            "expectedFingerprint": expected_fingerprint,
        }),
        Duration::from_secs(12),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "更新远端任务状态失败".into()));
    }
    Ok(resp
        .payload
        .get("task")
        .cloned()
        .unwrap_or_else(|| json!({})))
}

#[tauri::command]
pub async fn net_remote_connectors(
    state: State<'_, AppState>,
    node_id: String,
) -> Result<serde_json::Value, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "connector.list",
        json!({}),
        Duration::from_secs(12),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "拉取远端连接器失败".into()));
    }
    Ok(resp
        .payload
        .get("connectors")
        .cloned()
        .unwrap_or_else(|| json!([])))
}

#[tauri::command]
pub async fn net_remote_terminal_exec(
    state: State<'_, AppState>,
    node_id: String,
    cwd: Option<String>,
    command: String,
) -> Result<serde_json::Value, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "terminal.exec",
        json!({
            "cwd": cwd,
            "command": command,
        }),
        Duration::from_secs(35),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "远端命令执行失败".into()));
    }
    Ok(resp.payload)
}

#[tauri::command]
pub async fn net_all_remote_bots(state: State<'_, AppState>) -> Result<Vec<RemoteBotList>, String> {
    let nodes: Vec<TrustedNode> = list_trusted_nodes(state.db.as_ref())
        .into_iter()
        .filter(|n| n.permissions.chat && is_desktop_host_node(n))
        .collect();
    let mut set = tokio::task::JoinSet::new();
    for node in nodes {
        let db = state.db.clone();
        set.spawn(async move {
            let res = call_peer(
                db,
                &node.node_id,
                "bot.list",
                json!({}),
                Duration::from_secs(6),
            )
            .await;
            match res {
                Ok((resp, _)) if resp.ok => {
                    let bots = resp
                        .payload
                        .get("bots")
                        .cloned()
                        .and_then(|v| serde_json::from_value(v).ok())
                        .unwrap_or_default();
                    RemoteBotList {
                        node_id: node.node_id,
                        display_name: node.display_name,
                        ok: true,
                        bots,
                        error: None,
                    }
                }
                Ok((resp, _)) => RemoteBotList {
                    node_id: node.node_id,
                    display_name: node.display_name,
                    ok: false,
                    bots: Vec::new(),
                    error: resp.error,
                },
                Err(err) => RemoteBotList {
                    node_id: node.node_id,
                    display_name: node.display_name,
                    ok: false,
                    bots: Vec::new(),
                    error: Some(err),
                },
            }
        });
    }
    let mut out = Vec::new();
    while let Some(res) = set.join_next().await {
        if let Ok(item) = res {
            out.push(item);
        }
    }
    out.sort_by(|a, b| {
        a.display_name
            .cmp(&b.display_name)
            .then_with(|| a.node_id.cmp(&b.node_id))
    });
    Ok(out)
}

#[tauri::command]
pub async fn net_all_remote_groups(
    state: State<'_, AppState>,
) -> Result<Vec<RemoteGroupList>, String> {
    let nodes: Vec<TrustedNode> = list_trusted_nodes(state.db.as_ref())
        .into_iter()
        .filter(|n| n.permissions.chat && is_desktop_host_node(n))
        .collect();
    let mut set = tokio::task::JoinSet::new();
    for node in nodes {
        let db = state.db.clone();
        set.spawn(async move {
            let res = call_peer(
                db,
                &node.node_id,
                "group.list",
                json!({}),
                Duration::from_secs(6),
            )
            .await;
            match res {
                Ok((resp, _)) if resp.ok => {
                    let groups = resp
                        .payload
                        .get("groups")
                        .cloned()
                        .and_then(|v| serde_json::from_value(v).ok())
                        .unwrap_or_default();
                    RemoteGroupList {
                        node_id: node.node_id,
                        display_name: node.display_name,
                        ok: true,
                        groups,
                        error: None,
                    }
                }
                Ok((resp, _)) => RemoteGroupList {
                    node_id: node.node_id,
                    display_name: node.display_name,
                    ok: false,
                    groups: Vec::new(),
                    error: resp.error,
                },
                Err(err) => RemoteGroupList {
                    node_id: node.node_id,
                    display_name: node.display_name,
                    ok: false,
                    groups: Vec::new(),
                    error: Some(err),
                },
            }
        });
    }
    let mut out = Vec::new();
    while let Some(res) = set.join_next().await {
        if let Ok(item) = res {
            out.push(item);
        }
    }
    out.sort_by(|a, b| {
        a.display_name
            .cmp(&b.display_name)
            .then_with(|| a.node_id.cmp(&b.node_id))
    });
    Ok(out)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn net_remote_group_send(
    app: AppHandle,
    state: State<'_, AppState>,
    node_id: String,
    group_id: String,
    thread_id: Option<String>,
    workspace_root: Option<String>,
    content: Option<String>,
    mode: Option<String>,
    max_hops: Option<u32>,
    continue_relay: Option<bool>,
    request_id: Option<String>,
) -> Result<RemoteGroupSendResult, String> {
    attach_app_handle(app).await;
    let req_id = request_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "group.send",
        json!({
            "requestId": req_id,
            "groupId": group_id,
            "threadId": thread_id,
            "workspaceRoot": workspace_root,
            "content": content,
            "mode": mode,
            "maxHops": max_hops,
            "continueRelay": continue_relay.unwrap_or(false),
        }),
        Duration::from_secs(180),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "远端群组执行失败".into()));
    }
    serde_json::from_value(resp.payload).map_err(|e| format!("解析远端群组回复失败：{e}"))
}

#[tauri::command]
pub async fn net_remote_run_cancel(
    state: State<'_, AppState>,
    node_id: String,
    request_id: String,
) -> Result<bool, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "run.cancel",
        json!({ "requestId": request_id }),
        Duration::from_secs(6),
    )
    .await?;
    Ok(resp
        .payload
        .get("cancelled")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false))
}

#[tauri::command]
pub async fn net_remote_thread_list(
    state: State<'_, AppState>,
    node_id: String,
    target_kind: String,
    target_id: String,
) -> Result<serde_json::Value, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "thread.list",
        json!({ "targetKind": target_kind, "targetId": target_id }),
        Duration::from_secs(10),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "拉取远端话题失败".into()));
    }
    Ok(resp
        .payload
        .get("threads")
        .cloned()
        .unwrap_or_else(|| json!([])))
}

#[tauri::command]
pub async fn net_remote_thread_messages(
    state: State<'_, AppState>,
    node_id: String,
    thread_id: String,
) -> Result<serde_json::Value, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "thread.messages",
        json!({ "threadId": thread_id }),
        Duration::from_secs(10),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "拉取远端消息失败".into()));
    }
    Ok(resp
        .payload
        .get("messages")
        .cloned()
        .unwrap_or_else(|| json!([])))
}

#[tauri::command]
pub async fn net_remote_task_read(
    state: State<'_, AppState>,
    node_id: String,
    root: String,
    task_id: String,
) -> Result<serde_json::Value, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "task.read",
        json!({ "root": root, "taskId": task_id }),
        Duration::from_secs(10),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "读取远端任务详情失败".into()));
    }
    Ok(resp
        .payload
        .get("detail")
        .cloned()
        .unwrap_or_else(|| json!({})))
}

#[tauri::command]
pub async fn net_remote_task_delete(
    state: State<'_, AppState>,
    node_id: String,
    root: String,
    task_id: String,
) -> Result<bool, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "task.delete",
        json!({ "root": root, "taskId": task_id }),
        Duration::from_secs(10),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "删除远端任务失败".into()));
    }
    Ok(true)
}

#[tauri::command]
pub async fn net_remote_fs_list(
    state: State<'_, AppState>,
    node_id: String,
    root: String,
    path: Option<String>,
) -> Result<serde_json::Value, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "fs.list",
        json!({ "root": root, "path": path.unwrap_or_default() }),
        Duration::from_secs(10),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "读取远端目录失败".into()));
    }
    Ok(resp
        .payload
        .get("entries")
        .cloned()
        .unwrap_or_else(|| json!([])))
}

#[tauri::command]
pub async fn net_remote_fs_read(
    state: State<'_, AppState>,
    node_id: String,
    root: String,
    path: String,
) -> Result<serde_json::Value, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "fs.read",
        json!({ "root": root, "path": path }),
        Duration::from_secs(12),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "读取远端文件失败".into()));
    }
    Ok(resp.payload)
}

#[tauri::command]
pub async fn net_remote_git_diff(
    state: State<'_, AppState>,
    node_id: String,
    root: String,
) -> Result<serde_json::Value, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "git.diff",
        json!({ "root": root }),
        Duration::from_secs(20),
    )
    .await?;
    if !resp.ok {
        return Err(resp
            .error
            .unwrap_or_else(|| "获取远端 Git Diff 失败".into()));
    }
    Ok(resp.payload)
}

#[tauri::command]
pub async fn net_remote_terminal_stream(
    app: AppHandle,
    state: State<'_, AppState>,
    node_id: String,
    cwd: Option<String>,
    command: String,
    stream_id: String,
) -> Result<serde_json::Value, String> {
    use tauri::Emitter;
    let emitter_app = app.clone();
    let emit_node = node_id.clone();
    let emit_stream = stream_id.clone();
    let exit = super::transport::call_peer_stream(
        state.db.clone(),
        &node_id,
        "terminal.stream",
        json!({
            "cwd": cwd,
            "command": command,
            "requestId": stream_id,
        }),
        Duration::from_secs(130),
        move |chunk| {
            let _ = emitter_app.emit(
                "net:terminal-chunk",
                json!({
                    "streamId": emit_stream,
                    "nodeId": emit_node,
                    "ok": chunk.ok,
                    "payload": chunk.payload,
                    "error": chunk.error,
                }),
            );
        },
    )
    .await?;
    if !exit.ok {
        return Err(exit
            .error
            .unwrap_or_else(|| "远端终端流执行失败".to_string()));
    }
    Ok(exit.payload)
}

#[tauri::command]
pub async fn workspace_fs_list(
    state: State<'_, AppState>,
    root: String,
    path: Option<String>,
) -> Result<serde_json::Value, String> {
    let ws_root = std::path::PathBuf::from(
        crate::bots::bridge::validate_registered_workspace(state.db.as_ref(), root.trim())
            .map_err(|e| e.to_string())?,
    );
    let rel = path.unwrap_or_default();
    let (entries, _truncated) = tokio::task::spawn_blocking(move || {
        super::transport::list_workspace_dir_safe(&ws_root, &rel)
    })
    .await
    .map_err(|e| format!("目录读取任务失败：{e}"))??;
    Ok(json!(entries))
}

/// 工作区文件内容全文搜索命中条目（`I-006`）。
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchHit {
    pub path: String,
    pub line: usize,
    pub snippet: String,
}

const WS_SEARCH_MAX_FILE_BYTES: u64 = 512 * 1024;
const WS_SEARCH_MAX_SCANNED_FILES: usize = 5_000;
const WS_SEARCH_SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".worktrees",
    ".next",
    ".venv",
    "__pycache__",
];

/// 在本地工作区内执行纯 Rust 安全文件内容搜索（`I-006`）：
/// 跳过构建产物目录、符号链接、>512KB 大文件与二进制文件；大小写不敏感子串匹配。
pub fn search_workspace_text(
    root: &std::path::Path,
    query: &str,
    limit: usize,
) -> Result<Vec<WorkspaceSearchHit>, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let needle = trimmed.to_lowercase();
    let capped_hits = limit.clamp(1, 200);
    let mut hits = Vec::new();
    let mut scanned = 0usize;
    let mut stack = vec![root.to_path_buf()];

    while let Some(dir) = stack.pop() {
        if hits.len() >= capped_hits || scanned >= WS_SEARCH_MAX_SCANNED_FILES {
            break;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if hits.len() >= capped_hits || scanned >= WS_SEARCH_MAX_SCANNED_FILES {
                break;
            }
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                let name = path.file_name().and_then(|v| v.to_str()).unwrap_or("");
                if WS_SEARCH_SKIP_DIRS.contains(&name) {
                    continue;
                }
                stack.push(path);
                continue;
            }
            if !meta.is_file() || meta.len() > WS_SEARCH_MAX_FILE_BYTES {
                continue;
            }
            scanned += 1;
            let Ok(bytes) = std::fs::read(&path) else {
                continue;
            };
            if bytes.contains(&0) {
                continue;
            }
            let Ok(text) = std::str::from_utf8(&bytes) else {
                continue;
            };
            let rel = path
                .strip_prefix(root)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| path.to_string_lossy().into_owned());
            for (idx, line) in text.lines().enumerate() {
                if line.to_lowercase().contains(&needle) {
                    let snippet: String = line.trim().chars().take(160).collect();
                    hits.push(WorkspaceSearchHit {
                        path: rel.clone(),
                        line: idx + 1,
                        snippet,
                    });
                    if hits.len() >= capped_hits {
                        break;
                    }
                }
            }
        }
    }
    Ok(hits)
}

#[tauri::command]
pub async fn workspace_fs_search(
    state: State<'_, AppState>,
    root: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<WorkspaceSearchHit>, String> {
    let ws_root = std::path::PathBuf::from(
        crate::bots::bridge::validate_registered_workspace(state.db.as_ref(), root.trim())
            .map_err(|e| e.to_string())?,
    );
    let max_hits = limit.unwrap_or(50);
    tokio::task::spawn_blocking(move || search_workspace_text(&ws_root, &query, max_hits))
        .await
        .map_err(|e| format!("文件搜索任务失败：{e}"))?
}

#[tauri::command]
pub async fn workspace_fs_read(
    state: State<'_, AppState>,
    root: String,
    path: String,
) -> Result<serde_json::Value, String> {
    let ws_root = std::path::PathBuf::from(
        crate::bots::bridge::validate_registered_workspace(state.db.as_ref(), root.trim())
            .map_err(|e| e.to_string())?,
    );
    let rel = path.trim().to_string();
    let rel_for_task = rel.clone();
    let (content, size, truncated, is_binary) = tokio::task::spawn_blocking(move || {
        super::transport::read_workspace_file_safe(&ws_root, &rel_for_task)
    })
    .await
    .map_err(|e| format!("文件读取任务失败：{e}"))??;
    Ok(json!({
        "path": rel,
        "content": content,
        "size": size,
        "truncated": truncated,
        "isBinary": is_binary,
    }))
}

#[tauri::command]
pub async fn net_remote_pty_open(
    app: AppHandle,
    state: State<'_, AppState>,
    node_id: String,
    cwd: Option<String>,
    session_id: String,
) -> Result<bool, String> {
    use tauri::Emitter;
    let emitter_app = app.clone();
    let emit_node = node_id.clone();
    let emit_sid = session_id.clone();
    super::transport::open_remote_pty(state.db.clone(), &node_id, session_id, cwd, move |chunk| {
        let _ = emitter_app.emit(
            "net:pty-data",
            json!({
                "sessionId": emit_sid,
                "nodeId": emit_node,
                "ok": chunk.ok,
                "payload": chunk.payload,
                "error": chunk.error,
            }),
        );
    })
    .await?;
    Ok(true)
}

#[tauri::command]
pub async fn net_remote_pty_write(session_id: String, data: String) -> Result<bool, String> {
    super::transport::write_remote_pty(&session_id, data).await?;
    Ok(true)
}

#[tauri::command]
pub async fn net_remote_pty_close(session_id: String) -> Result<bool, String> {
    Ok(super::transport::close_remote_pty(&session_id).await)
}

pub(crate) fn mime_for_extension(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".svg") {
        "image/svg+xml"
    } else if lower.ends_with(".bmp") {
        "image/bmp"
    } else if lower.ends_with(".ico") {
        "image/x-icon"
    } else if lower.ends_with(".pdf") {
        "application/pdf"
    } else if lower.ends_with(".mp3") {
        "audio/mpeg"
    } else if lower.ends_with(".wav") {
        "audio/wav"
    } else if lower.ends_with(".m4a") {
        "audio/mp4"
    } else if lower.ends_with(".aac") {
        "audio/aac"
    } else if lower.ends_with(".ogg") {
        "audio/ogg"
    } else if lower.ends_with(".flac") {
        "audio/flac"
    } else if lower.ends_with(".mp4") {
        "video/mp4"
    } else if lower.ends_with(".webm") {
        "video/webm"
    } else if lower.ends_with(".mov") {
        "video/quicktime"
    } else if lower.ends_with(".docx") {
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    } else if lower.ends_with(".xlsx") {
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    } else if lower.ends_with(".pptx") {
        "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    } else {
        "application/octet-stream"
    }
}

/// 读取工作区内二进制文件（图片 / 音视频 / PDF / Office OpenXML），返回 base64 与 MIME（上限 16 MiB）。
#[tauri::command]
pub async fn workspace_fs_read_binary(
    state: State<'_, AppState>,
    root: String,
    path: String,
) -> Result<serde_json::Value, String> {
    const MAX_BINARY_BYTES: u64 = 16 * 1024 * 1024;
    let ws_root = std::path::PathBuf::from(
        crate::bots::bridge::validate_registered_workspace(state.db.as_ref(), root.trim())
            .map_err(|e| e.to_string())?,
    );
    let rel = path.trim().to_string();
    tokio::task::spawn_blocking(move || {
        use base64::Engine as _;
        let target = super::transport::resolve_workspace_subpath(&ws_root, &rel)?;
        let meta = std::fs::metadata(&target).map_err(|e| format!("读取文件信息失败：{e}"))?;
        if !meta.is_file() {
            return Err("target-is-not-file".into());
        }
        if meta.len() > MAX_BINARY_BYTES {
            return Err("文件超过 16MB 预览上限，请使用外部应用打开".into());
        }
        let bytes = std::fs::read(&target).map_err(|e| format!("读取文件失败：{e}"))?;
        let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
        let mime = mime_for_extension(&rel);
        Ok::<serde_json::Value, String>(json!({
            "path": rel,
            "mimeType": mime,
            "base64": encoded,
            "size": bytes.len(),
        }))
    })
    .await
    .map_err(|e| format!("读取二进制文件失败：{e}"))?
}

#[tauri::command]
pub async fn workspace_fs_write(
    state: State<'_, AppState>,
    root: String,
    path: String,
    content: String,
) -> Result<bool, String> {
    const MAX_WRITE_BYTES: usize = 2 * 1024 * 1024;
    if content.len() > MAX_WRITE_BYTES {
        return Err("文件内容超过 2MB 写入上限".into());
    }
    let ws_root = std::path::PathBuf::from(
        crate::bots::bridge::validate_registered_workspace(state.db.as_ref(), root.trim())
            .map_err(|e| e.to_string())?,
    );
    let rel = path.trim().to_string();
    tokio::task::spawn_blocking(move || {
        use std::io::Write;
        let target = super::transport::resolve_workspace_subpath(&ws_root, &rel)?;
        let raw_joined = ws_root.join(rel.trim_start_matches(['/', '\\']));
        if let Ok(sym_meta) = std::fs::symlink_metadata(&raw_joined) {
            if sym_meta.file_type().is_symlink() {
                return Err("拒绝覆写符号链接文件".into());
            }
        }
        let meta = std::fs::metadata(&target).map_err(|e| format!("读取文件信息失败：{e}"))?;
        if !meta.is_file() {
            return Err("target-is-not-file".into());
        }
        // 原子写入：先写同目录临时文件并 sync_all，再 rename 替换，防半写入损坏原文件
        let parent = target
            .parent()
            .ok_or_else(|| "无法解析父目录".to_string())?;
        let tmp_path = parent.join(format!(".phi-tmp-{}", uuid::Uuid::new_v4()));
        let write_res = (|| -> Result<(), String> {
            let mut file =
                std::fs::File::create(&tmp_path).map_err(|e| format!("创建临时文件失败：{e}"))?;
            file.write_all(content.as_bytes())
                .map_err(|e| format!("写入临时文件失败：{e}"))?;
            file.sync_all()
                .map_err(|e| format!("刷新临时文件失败：{e}"))?;
            drop(file);
            std::fs::rename(&tmp_path, &target).map_err(|e| format!("替换目标文件失败：{e}"))?;
            Ok(())
        })();
        if write_res.is_err() {
            let _ = std::fs::remove_file(&tmp_path);
        }
        write_res?;
        Ok::<bool, String>(true)
    })
    .await
    .map_err(|e| format!("文件保存任务失败：{e}"))?
}

// ─── 远程 TaskSpec 规则与技能列表 ──────────────────────────────────────────

#[tauri::command]
pub async fn net_remote_skills(
    state: State<'_, AppState>,
    node_id: String,
) -> Result<Vec<serde_json::Value>, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "skill.list",
        json!({}),
        Duration::from_secs(12),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "拉取远端技能失败".into()));
    }
    Ok(resp
        .payload
        .get("skills")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default())
}

#[tauri::command]
pub async fn net_remote_task_specs(
    state: State<'_, AppState>,
    node_id: String,
    target_kind: Option<String>,
    target_id: Option<String>,
) -> Result<Vec<crate::bots::task_specs::TaskSpec>, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "taskspec.list",
        json!({ "targetKind": target_kind, "targetId": target_id }),
        Duration::from_secs(12),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "拉取远端任务规则失败".into()));
    }
    let arr = resp
        .payload
        .get("specs")
        .cloned()
        .unwrap_or_else(|| json!([]));
    serde_json::from_value(arr).map_err(|e| format!("解析远端任务规则失败：{e}"))
}

#[tauri::command]
pub async fn net_remote_task_spec_create(
    state: State<'_, AppState>,
    node_id: String,
    input: serde_json::Value,
) -> Result<crate::bots::task_specs::TaskSpec, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "taskspec.create",
        input,
        Duration::from_secs(15),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "创建远端任务规则失败".into()));
    }
    let val = resp
        .payload
        .get("spec")
        .cloned()
        .ok_or_else(|| "远端返回缺少 spec".to_string())?;
    serde_json::from_value(val).map_err(|e| format!("解析远端任务规则失败：{e}"))
}

#[tauri::command]
pub async fn net_remote_task_spec_toggle(
    state: State<'_, AppState>,
    node_id: String,
    id: String,
    enabled: bool,
) -> Result<crate::bots::task_specs::TaskSpec, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "taskspec.toggle",
        json!({ "id": id, "enabled": enabled }),
        Duration::from_secs(12),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "更新远端任务规则失败".into()));
    }
    let val = resp
        .payload
        .get("spec")
        .cloned()
        .ok_or_else(|| "远端返回缺少 spec".to_string())?;
    serde_json::from_value(val).map_err(|e| format!("解析远端任务规则失败：{e}"))
}

#[tauri::command]
pub async fn net_remote_task_spec_delete(
    state: State<'_, AppState>,
    node_id: String,
    id: String,
) -> Result<bool, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "taskspec.delete",
        json!({ "id": id }),
        Duration::from_secs(12),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "删除远端任务规则失败".into()));
    }
    Ok(resp
        .payload
        .get("deleted")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false))
}

#[tauri::command]
pub async fn net_remote_task_spec_runs(
    state: State<'_, AppState>,
    node_id: String,
    spec_id: String,
    limit: Option<usize>,
) -> Result<Vec<crate::bots::task_specs::TaskSpecRun>, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "taskspec.runs",
        json!({ "specId": spec_id, "limit": limit.unwrap_or(20) }),
        Duration::from_secs(12),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "拉取远端运行记录失败".into()));
    }
    let val = resp
        .payload
        .get("runs")
        .cloned()
        .unwrap_or_else(|| json!([]));
    serde_json::from_value(val).map_err(|e| format!("解析远端运行记录失败：{e}"))
}

#[tauri::command]
pub async fn net_remote_task_spec_resume(
    state: State<'_, AppState>,
    node_id: String,
    run_id: String,
) -> Result<crate::bots::task_specs::TaskSpecRun, String> {
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "taskspec.resume",
        json!({ "runId": run_id }),
        Duration::from_secs(600),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "续做远端任务失败".into()));
    }
    let val = resp
        .payload
        .get("run")
        .cloned()
        .ok_or_else(|| "远端返回缺少 run".to_string())?;
    serde_json::from_value(val).map_err(|e| format!("解析远端运行记录失败：{e}"))
}

#[tauri::command]
pub async fn net_remote_task_spec_run(
    state: State<'_, AppState>,
    node_id: String,
    id: String,
    request_id: Option<String>,
) -> Result<crate::bots::task_specs::TaskSpecRun, String> {
    let req_id = request_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        "taskspec.run",
        json!({ "id": id, "requestId": req_id }),
        Duration::from_secs(600),
    )
    .await?;
    if !resp.ok {
        return Err(resp.error.unwrap_or_else(|| "触发远端任务失败".into()));
    }
    let val = resp
        .payload
        .get("run")
        .cloned()
        .ok_or_else(|| "远端返回缺少 run".to_string())?;
    serde_json::from_value(val).map_err(|e| format!("解析远端运行记录失败：{e}"))
}

const ALLOWED_PEER_CALL_OPS: &[&str] = &[
    "thread.create",
    "thread.rename",
    "thread.delete",
    "thread.mount_workspace",
    "bot.list",
    "bot.threads_for_workspace",
    "bot.workspace_status",
    phi_mesh_core::protocol::ops::BOT_DISTILL_TASK,
    phi_mesh_core::protocol::ops::BOT_PROMOTE_TASK,
    phi_mesh_core::protocol::ops::BOT_DISTILL_TASK_BATCH,
    phi_mesh_core::protocol::ops::BOT_PROMOTE_TASK_BATCH,
    "bot.memory.get",
    "bot.memory.save",
    "task.list",
    "task.inbox",
    "task.read",
    "task.archive",
    "task.set_schedule",
    "github.list",
    "github.detail",
    "github.ci_list",
    "github.ci_detail",
    "router.status",
    "router.start",
    "router.pause",
    "router.resume",
    "router.force_end",
    "router.resolve",
    "router.assign",
    "review.deliver",
    "fs.write",
    "fs.search",
];

/// 本地工作区 Git 状态与 Diff（只读，严格校验已登记工作区路径，带 15s 超时与 256KB 截断）。
#[tauri::command]
pub async fn workspace_git_diff(
    state: State<'_, AppState>,
    root: String,
    path: Option<String>,
    staged: Option<bool>,
) -> Result<serde_json::Value, String> {
    const MAX_DIFF_BYTES: usize = 256 * 1024;
    let ws_root = std::path::PathBuf::from(
        crate::bots::bridge::validate_registered_workspace(state.db.as_ref(), root.trim())
            .map_err(|e| e.to_string())?,
    );
    let target_rel = path.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    if let Some(ref rel) = target_rel {
        // 阻止路径穿越；允许已删除文件的相对路径通过语法检查（仅拒绝 .. 与绝对路径）
        let p = std::path::Path::new(rel);
        if p.is_absolute()
            || rel.contains('\0')
            || p.components().any(|c| {
                matches!(
                    c,
                    std::path::Component::ParentDir
                        | std::path::Component::RootDir
                        | std::path::Component::Prefix(_)
                )
            })
        {
            return Err("invalid-path".into());
        }
    }
    let staged_only = staged.unwrap_or(false);

    async fn run_git(
        cwd: &std::path::Path,
        args: Vec<String>,
    ) -> Result<Result<std::process::Output, std::io::Error>, tokio::time::error::Elapsed> {
        let mut cmd = tokio::process::Command::new("git");
        cmd.args(args)
            .current_dir(cwd)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        tokio::time::timeout(Duration::from_secs(15), cmd.output()).await
    }

    let status_out = run_git(
        &ws_root,
        vec![
            "-c".into(),
            "core.quotePath=false".into(),
            "status".into(),
            "--short".into(),
            "--branch".into(),
        ],
    )
    .await;
    let (is_repo, status_text) = match status_out {
        Ok(Ok(o)) if o.status.success() => (true, String::from_utf8_lossy(&o.stdout).to_string()),
        _ => (false, String::new()),
    };
    if !is_repo {
        return Ok(json!({
            "isRepo": false,
            "branch": "",
            "files": [],
            "diff": "",
            "truncated": false,
        }));
    }

    let mut branch = String::new();
    let mut files: Vec<serde_json::Value> = Vec::new();
    for (idx, line) in status_text.lines().enumerate() {
        if idx == 0 && line.starts_with("## ") {
            branch = line
                .trim_start_matches("## ")
                .split("...")
                .next()
                .unwrap_or("")
                .trim()
                .to_string();
            continue;
        }
        if line.len() < 4 {
            continue;
        }
        let code = line[..2].trim();
        let file_path = line[3..].trim();
        if file_path.is_empty() {
            continue;
        }
        files.push(json!({
            "status": if code.is_empty() { "M" } else { code },
            "path": file_path,
        }));
    }

    let mut diff_args: Vec<String> = vec![
        "-c".into(),
        "core.quotePath=false".into(),
        "diff".into(),
        "--no-color".into(),
    ];
    if staged_only {
        diff_args.push("--cached".into());
    }
    if let Some(ref rel) = target_rel {
        diff_args.push("--".into());
        diff_args.push(rel.clone());
    }

    let diff_out = run_git(&ws_root, diff_args).await;
    let (mut diff_text, mut truncated) = match diff_out {
        Ok(Ok(o)) if o.status.success() => {
            let bytes = o.stdout;
            if bytes.len() <= MAX_DIFF_BYTES {
                (String::from_utf8_lossy(&bytes).to_string(), false)
            } else {
                let mut end = MAX_DIFF_BYTES;
                while end > 0 && std::str::from_utf8(&bytes[..end]).is_err() {
                    end -= 1;
                }
                (String::from_utf8_lossy(&bytes[..end]).to_string(), true)
            }
        }
        _ => (String::new(), false),
    };

    // 单文件未跟踪时，补充 --no-index diff 以便直接预览新文件全部新增行
    if diff_text.is_empty() && !staged_only {
        if let Some(ref rel) = target_rel {
            let is_untracked = files.iter().any(|f| {
                f.get("path").and_then(serde_json::Value::as_str) == Some(rel.as_str())
                    && f.get("status").and_then(serde_json::Value::as_str) == Some("??")
            });
            if is_untracked {
                let null_dev = if cfg!(windows) { "NUL" } else { "/dev/null" };
                let out = run_git(
                    &ws_root,
                    vec![
                        "-c".into(),
                        "core.quotePath=false".into(),
                        "diff".into(),
                        "--no-color".into(),
                        "--no-index".into(),
                        "--".into(),
                        null_dev.into(),
                        rel.clone(),
                    ],
                )
                .await;
                if let Ok(Ok(o)) = out {
                    let bytes = o.stdout;
                    if bytes.len() <= MAX_DIFF_BYTES {
                        diff_text = String::from_utf8_lossy(&bytes).to_string();
                        truncated = false;
                    } else {
                        let mut end = MAX_DIFF_BYTES;
                        while end > 0 && std::str::from_utf8(&bytes[..end]).is_err() {
                            end -= 1;
                        }
                        diff_text = String::from_utf8_lossy(&bytes[..end]).to_string();
                        truncated = true;
                    }
                }
            }
        }
    }

    Ok(json!({
        "isRepo": true,
        "branch": branch,
        "files": files,
        "diff": diff_text,
        "truncated": truncated,
    }))
}

/// 受信任远端节点 RPC 透传（本地白名单 + 远端强权限与路径沙盒双重校验）。
#[tauri::command]
pub async fn net_peer_call(
    state: State<'_, AppState>,
    node_id: String,
    op: String,
    payload: Option<serde_json::Value>,
    timeout_ms: Option<u64>,
) -> Result<serde_json::Value, String> {
    let op_trimmed = op.trim();
    if !ALLOWED_PEER_CALL_OPS.contains(&op_trimmed) {
        return Err(format!("op-not-allowed:{op_trimmed}"));
    }
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(20_000).clamp(1_000, 180_000));
    let (resp, _) = call_peer(
        state.db.clone(),
        &node_id,
        op_trimmed,
        payload.unwrap_or_else(|| json!({})),
        timeout,
    )
    .await?;
    if !resp.ok {
        return Err(resp
            .error
            .unwrap_or_else(|| format!("远端调用失败：{op_trimmed}")));
    }
    Ok(resp.payload)
}

#[cfg(test)]
mod peer_call_allowlist_tests {
    use super::ALLOWED_PEER_CALL_OPS;
    use phi_mesh_core::protocol::ops;

    #[test]
    fn allowed_peer_call_ops_covers_remote_github_tracker_and_task_distill_flow() {
        for required in [
            ops::GITHUB_LIST,
            ops::GITHUB_DETAIL,
            ops::GITHUB_CI_LIST,
            ops::GITHUB_CI_DETAIL,
            ops::BOT_LIST,
            ops::TASK_LIST,
            ops::BOT_DISTILL_TASK,
            ops::BOT_PROMOTE_TASK,
            ops::BOT_DISTILL_TASK_BATCH,
            ops::BOT_PROMOTE_TASK_BATCH,
        ] {
            assert!(
                ALLOWED_PEER_CALL_OPS.contains(&required),
                "ALLOWED_PEER_CALL_OPS missing {required}"
            );
        }
    }

    #[test]
    fn pair_accept_rejects_untrusted_origin_and_invalid_or_mismatched_peer_node_id() {
        let default = crate::net::protocol::DEFAULT_NET_BROKER_ORIGIN;
        // Untrusted URI origin without explicit confirmation must be rejected.
        assert!(super::resolve_pair_accept_origin(None, Some("https://attacker.example")).is_err());
        // Matching default origin or explicitly passed origin is allowed.
        assert_eq!(
            super::resolve_pair_accept_origin(None, Some(default)).unwrap(),
            default
        );
        assert_eq!(
            super::resolve_pair_accept_origin(
                Some("https://custom.example"),
                Some("https://custom.example/")
            )
            .unwrap(),
            "https://custom.example"
        );
        assert!(super::resolve_pair_accept_origin(
            Some("https://custom.example"),
            Some("https://other.example")
        )
        .is_err());

        let local_id = iroh::SecretKey::from_bytes(&[1u8; 32]).public().to_string();
        let peer_id = iroh::SecretKey::from_bytes(&[2u8; 32]).public().to_string();
        let other_id = iroh::SecretKey::from_bytes(&[3u8; 32]).public().to_string();

        assert!(
            super::validate_paired_peer_node_id("not-an-endpoint-id", &local_id, None).is_err()
        );
        assert!(super::validate_paired_peer_node_id(&local_id, &local_id, None).is_err());
        assert!(super::validate_paired_peer_node_id(&peer_id, &local_id, Some(&other_id)).is_err());
        assert_eq!(
            super::validate_paired_peer_node_id(&peer_id, &local_id, Some(&peer_id)).unwrap(),
            peer_id
        );
    }

    #[test]
    fn pair_poll_rejects_invalid_or_self_peer_node_id_without_persisting() {
        let db = crate::database::Database::memory().expect("mem db");
        let local_id = iroh::SecretKey::from_bytes(&[1u8; 32]).public().to_string();
        let peer_id = iroh::SecretKey::from_bytes(&[2u8; 32]).public().to_string();

        assert!(super::commit_polled_pair_peer(
            &db,
            &local_id,
            super::BrokerPeer {
                node_id: "not-an-endpoint-id".into(),
                display_name: "evil".into(),
                platform: "linux".into(),
            },
        )
        .is_err());
        assert!(super::commit_polled_pair_peer(
            &db,
            &local_id,
            super::BrokerPeer {
                node_id: local_id.clone(),
                display_name: "self".into(),
                platform: "macos".into(),
            },
        )
        .is_err());
        assert!(super::list_trusted_nodes(&db).is_empty());

        let saved = super::commit_polled_pair_peer(
            &db,
            &local_id,
            super::BrokerPeer {
                node_id: peer_id.clone(),
                display_name: "phone".into(),
                platform: "ios".into(),
            },
        )
        .expect("valid peer should persist");
        assert_eq!(saved.node_id, peer_id);
        assert_eq!(super::list_trusted_nodes(&db).len(), 1);
    }
}
