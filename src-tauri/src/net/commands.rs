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
        .filter(|s| s.starts_with("https://") || s.starts_with("http://"))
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
        code: data.code.ok_or_else(|| "配对服务未返回配对码".to_string())?,
        expires_at: data.expires_at.unwrap_or(0),
        expires_in: data.expires_in.unwrap_or(60),
    })
}

#[tauri::command]
pub async fn net_pair_accept(
    state: State<'_, AppState>,
    code: String,
    origin: Option<String>,
) -> Result<TrustedNode, String> {
    let clean_code = code.trim();
    if clean_code.len() != 6 || !clean_code.chars().all(|c| c.is_ascii_digit()) {
        return Err("请输入 6 位数字配对码".into());
    }
    let node_id = ensure_started(state.db.clone()).await?;
    let base = broker_origin(origin);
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
    let peer = data.peer.ok_or_else(|| "配对服务未返回对方信息".to_string())?;
    let node = TrustedNode {
        node_id: peer.node_id,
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

#[tauri::command]
pub async fn net_pair_poll(
    state: State<'_, AppState>,
    code: String,
    origin: Option<String>,
) -> Result<PairPollResult, String> {
    let node_id = current_node_id().await?;
    let base = broker_origin(origin);
    let resp = http_client()?
        .get(format!("{base}/pair/poll"))
        .query(&[("code", code.trim()), ("nodeId", node_id.as_str())])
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
            let saved = upsert_trusted_node(
                state.db.as_ref(),
                TrustedNode {
                    node_id: peer.node_id,
                    display_name: peer.display_name,
                    platform: peer.platform,
                    paired_at_ms: chrono::Utc::now().timestamp_millis(),
                    permissions: NodePermissions::default(),
                    last_seen_ms: Some(chrono::Utc::now().timestamp_millis()),
                    last_rtt_ms: None,
                    last_path: None,
                },
            )?;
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
    update_node_permissions(state.db.as_ref(), &node_id, permissions)
}

#[tauri::command]
pub async fn net_node_revoke(
    state: State<'_, AppState>,
    node_id: String,
) -> Result<bool, String> {
    revoke_trusted_node(state.db.as_ref(), &node_id)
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

#[tauri::command]
pub async fn net_all_remote_engines(
    state: State<'_, AppState>,
) -> Result<Vec<RemoteEngineCatalog>, String> {
    let nodes: Vec<TrustedNode> = list_trusted_nodes(state.db.as_ref())
        .into_iter()
        .filter(|n| n.permissions.chat)
        .collect();
    let mut out = Vec::with_capacity(nodes.len());
    for node in nodes {
        let res = call_peer(
            state.db.clone(),
            &node.node_id,
            "engine.list",
            json!({}),
            Duration::from_secs(8),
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
                out.push(RemoteEngineCatalog {
                    node_id: node.node_id,
                    display_name: node.display_name,
                    platform: node.platform,
                    ok: true,
                    engines,
                    error: None,
                });
            }
            Ok((resp, _)) => out.push(RemoteEngineCatalog {
                node_id: node.node_id,
                display_name: node.display_name,
                platform: node.platform,
                ok: false,
                engines: Vec::new(),
                error: resp.error,
            }),
            Err(err) => out.push(RemoteEngineCatalog {
                node_id: node.node_id,
                display_name: node.display_name,
                platform: node.platform,
                ok: false,
                engines: Vec::new(),
                error: Some(err),
            }),
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn net_remote_bot_invoke(
    app: AppHandle,
    state: State<'_, AppState>,
    node_id: String,
    app_id: String,
    bot_id: Option<String>,
    system: Option<String>,
    prompt: String,
    request_id: Option<String>,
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
            "system": system.unwrap_or_default(),
            "prompt": prompt,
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
        .filter(|n| n.permissions.tasks)
        .collect();
    let mut out = Vec::with_capacity(nodes.len());
    for node in nodes {
        let res = call_peer(
            state.db.clone(),
            &node.node_id,
            "workspace.list",
            json!({}),
            Duration::from_secs(8),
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
                out.push(RemoteWorkspaceList {
                    node_id: node.node_id,
                    display_name: node.display_name,
                    ok: true,
                    workspaces,
                    error: None,
                });
            }
            Ok((resp, _)) => out.push(RemoteWorkspaceList {
                node_id: node.node_id,
                display_name: node.display_name,
                ok: false,
                workspaces: Vec::new(),
                error: resp.error,
            }),
            Err(err) => out.push(RemoteWorkspaceList {
                node_id: node.node_id,
                display_name: node.display_name,
                ok: false,
                workspaces: Vec::new(),
                error: Some(err),
            }),
        }
    }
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
    Ok(resp.payload.get("tasks").cloned().unwrap_or_else(|| json!([])))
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
    Ok(resp.payload.get("task").cloned().unwrap_or_else(|| json!({})))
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
pub async fn net_all_remote_bots(
    state: State<'_, AppState>,
) -> Result<Vec<RemoteBotList>, String> {
    let nodes: Vec<TrustedNode> = list_trusted_nodes(state.db.as_ref())
        .into_iter()
        .filter(|n| n.permissions.chat)
        .collect();
    let mut out = Vec::with_capacity(nodes.len());
    for node in nodes {
        let res = call_peer(
            state.db.clone(),
            &node.node_id,
            "bot.list",
            json!({}),
            Duration::from_secs(8),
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
                out.push(RemoteBotList {
                    node_id: node.node_id,
                    display_name: node.display_name,
                    ok: true,
                    bots,
                    error: None,
                });
            }
            Ok((resp, _)) => out.push(RemoteBotList {
                node_id: node.node_id,
                display_name: node.display_name,
                ok: false,
                bots: Vec::new(),
                error: resp.error,
            }),
            Err(err) => out.push(RemoteBotList {
                node_id: node.node_id,
                display_name: node.display_name,
                ok: false,
                bots: Vec::new(),
                error: Some(err),
            }),
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn net_all_remote_groups(
    state: State<'_, AppState>,
) -> Result<Vec<RemoteGroupList>, String> {
    let nodes: Vec<TrustedNode> = list_trusted_nodes(state.db.as_ref())
        .into_iter()
        .filter(|n| n.permissions.chat)
        .collect();
    let mut out = Vec::with_capacity(nodes.len());
    for node in nodes {
        let res = call_peer(
            state.db.clone(),
            &node.node_id,
            "group.list",
            json!({}),
            Duration::from_secs(8),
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
                out.push(RemoteGroupList {
                    node_id: node.node_id,
                    display_name: node.display_name,
                    ok: true,
                    groups,
                    error: None,
                });
            }
            Ok((resp, _)) => out.push(RemoteGroupList {
                node_id: node.node_id,
                display_name: node.display_name,
                ok: false,
                groups: Vec::new(),
                error: resp.error,
            }),
            Err(err) => out.push(RemoteGroupList {
                node_id: node.node_id,
                display_name: node.display_name,
                ok: false,
                groups: Vec::new(),
                error: Some(err),
            }),
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn net_remote_group_send(
    app: AppHandle,
    state: State<'_, AppState>,
    node_id: String,
    group_id: String,
    thread_id: Option<String>,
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
