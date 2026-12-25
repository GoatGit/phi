//! PHI Mobile（Tauri 2 Mobile）瘦客户端核心入口。
//!
//! 复用 `phi-mesh-core` 的 `iroh` P2P 协议与配对逻辑，所有模型执行、
//! 工作区文件与 Git 操作均保留在已配对的 PC 端。

use phi_mesh_core::broker;
use phi_mesh_core::client::MeshClient;
use phi_mesh_core::identity::current_platform;
use phi_mesh_core::protocol::ops;
use phi_mesh_core::protocol::{
    is_allowed_broker_origin, NetStatus, PairingPayload, PingResult, PushTokenRegistration,
    TrustedNode, WakeEvent, DEFAULT_NET_BROKER_ORIGIN,
};
use phi_mesh_core::store::{JsonFileTrustStore, TrustStore};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Manager, State};

const DEFAULT_MOBILE_NAME: &str = "PHI";
const CALL_TIMEOUT_FAST: Duration = Duration::from_secs(15);
const CALL_TIMEOUT_CHAT: Duration = Duration::from_secs(180);

/// 自动检测移动端设备名称（用户未手动设置自定义名称时作为默认值）。
fn detect_mobile_display_name() -> String {
    #[cfg(target_os = "android")]
    {
        for prop in ["ro.product.marketname", "ro.product.model"] {
            if let Ok(output) = std::process::Command::new("getprop").arg(prop).output() {
                if output.status.success() {
                    let val = String::from_utf8_lossy(&output.stdout).trim().to_string();
                    if !val.is_empty() {
                        return val;
                    }
                }
            }
        }
        return "Android".to_string();
    }

    #[cfg(target_os = "ios")]
    {
        extern "C" {
            fn sysctlbyname(
                name: *const std::ffi::c_char,
                oldp: *mut std::ffi::c_void,
                oldlenp: *mut usize,
                newp: *mut std::ffi::c_void,
                newlen: usize,
            ) -> std::ffi::c_int;
        }
        let key = b"hw.machine\0";
        let mut len: usize = 0;
        let rc = unsafe {
            sysctlbyname(
                key.as_ptr().cast(),
                std::ptr::null_mut(),
                &mut len,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc == 0 && len > 1 && len <= 128 {
            let mut buf = vec![0u8; len];
            let rc2 = unsafe {
                sysctlbyname(
                    key.as_ptr().cast(),
                    buf.as_mut_ptr().cast(),
                    &mut len,
                    std::ptr::null_mut(),
                    0,
                )
            };
            if rc2 == 0 {
                if let Some(nul) = buf.iter().position(|&b| b == 0) {
                    buf.truncate(nul);
                }
                let model = String::from_utf8_lossy(&buf).trim().to_string();
                if !model.is_empty() {
                    if model == "arm64" || model == "x86_64" {
                        return "iOS Simulator".to_string();
                    }
                    return model;
                }
            }
        }
        return "iPhone".to_string();
    }

    #[allow(unreachable_code)]
    DEFAULT_MOBILE_NAME.to_string()
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobilePrefs {
    pub display_name: Option<String>,
    pub broker_origin: Option<String>,
    pub push_token: Option<String>,
    pub push_enabled: bool,
}

pub struct MobileState {
    config_root: PathBuf,
    trust: Arc<dyn TrustStore>,
    mesh: std::sync::Arc<MeshClient>,
}

impl MobileState {
    pub fn new(config_root: PathBuf) -> Self {
        let trust = Arc::new(JsonFileTrustStore::new(
            config_root.join("trusted_nodes.json"),
        ));
        Self {
            config_root,
            trust,
            mesh: std::sync::Arc::new(MeshClient::new()),
        }
    }

    fn prefs_path(&self) -> PathBuf {
        self.config_root.join("mobile_prefs.json")
    }

    fn load_prefs(&self) -> MobilePrefs {
        fs::read_to_string(self.prefs_path())
            .ok()
            .and_then(|raw| serde_json::from_str::<MobilePrefs>(&raw).ok())
            .unwrap_or_default()
    }

    fn save_prefs(&self, prefs: &MobilePrefs) -> Result<(), String> {
        fs::create_dir_all(&self.config_root).map_err(|e| format!("创建配置目录失败：{e}"))?;
        let raw =
            serde_json::to_string_pretty(prefs).map_err(|e| format!("序列化偏好失败：{e}"))?;
        let tmp = self.prefs_path().with_extension("json.tmp");
        fs::write(&tmp, raw).map_err(|e| format!("写入偏好失败：{e}"))?;
        fs::rename(&tmp, self.prefs_path()).map_err(|e| format!("保存偏好失败：{e}"))?;
        Ok(())
    }

    fn display_name(&self) -> String {
        self.load_prefs()
            .display_name
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(detect_mobile_display_name)
    }

    fn broker_origin(&self, override_origin: Option<String>) -> String {
        override_origin
            .or_else(|| self.load_prefs().broker_origin)
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| is_allowed_broker_origin(s))
            .unwrap_or_else(|| DEFAULT_NET_BROKER_ORIGIN.to_string())
    }

    async fn call_pc(
        &self,
        node_id: &str,
        op: &str,
        payload: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let resp = self
            .mesh
            .call_peer(
                &self.config_root,
                &self.trust,
                node_id,
                op,
                payload,
                timeout,
            )
            .await?;
        if !resp.ok {
            return Err(resp.error.unwrap_or_else(|| format!("远程操作失败：{op}")));
        }
        Ok(resp.payload)
    }
}

#[tauri::command]
async fn mobile_status(state: State<'_, MobileState>) -> Result<NetStatus, String> {
    let (running, node_id, last_error) = state.mesh.runtime_snapshot().await;
    Ok(NetStatus {
        running,
        node_id: node_id.unwrap_or_default(),
        display_name: state.display_name(),
        platform: current_platform().to_string(),
        broker_origin: state.broker_origin(None),
        trusted_count: state.trust.list().len(),
        last_error,
    })
}

#[tauri::command]
async fn mobile_start(state: State<'_, MobileState>) -> Result<NetStatus, String> {
    let node_id = state.mesh.ensure_started(&state.config_root).await?;
    Ok(NetStatus {
        running: true,
        node_id,
        display_name: state.display_name(),
        platform: current_platform().to_string(),
        broker_origin: state.broker_origin(None),
        trusted_count: state.trust.list().len(),
        last_error: None,
    })
}

#[tauri::command]
async fn mobile_set_display_name(
    state: State<'_, MobileState>,
    name: String,
) -> Result<String, String> {
    let clean = name.trim();
    if clean.is_empty() {
        return Err("设备名称不能为空".into());
    }
    let mut prefs = state.load_prefs();
    prefs.display_name = Some(clean.to_string());
    state.save_prefs(&prefs)?;
    Ok(clean.to_string())
}

#[tauri::command]
async fn mobile_pair_accept(
    state: State<'_, MobileState>,
    input: String,
    origin: Option<String>,
) -> Result<TrustedNode, String> {
    let parsed = PairingPayload::parse_input(&input)?;
    let node_id = state.mesh.ensure_started(&state.config_root).await?;
    let base = state.broker_origin(origin.or(parsed.origin));
    let peer = broker::pair_accept(
        Some(&base),
        &parsed.code,
        &node_id,
        &state.display_name(),
        current_platform(),
    )
    .await?;
    state.trust.upsert(peer.clone())?;
    Ok(peer)
}

#[tauri::command]
async fn mobile_nodes_list(state: State<'_, MobileState>) -> Result<Vec<TrustedNode>, String> {
    Ok(state.trust.list())
}

#[tauri::command]
async fn mobile_node_rename(
    state: State<'_, MobileState>,
    node_id: String,
    name: String,
) -> Result<TrustedNode, String> {
    state.trust.rename(&node_id, &name)
}

#[tauri::command]
async fn mobile_node_revoke(
    state: State<'_, MobileState>,
    node_id: String,
) -> Result<bool, String> {
    state.mesh.evict_peer(&node_id).await;
    state.trust.revoke(&node_id)
}

#[tauri::command]
async fn mobile_ping_node(
    state: State<'_, MobileState>,
    node_id: String,
) -> Result<PingResult, String> {
    Ok(state
        .mesh
        .ping_peer(&state.config_root, &state.trust, &node_id)
        .await)
}

/// App 从后台恢复到前台时重建 QUIC 连接并对全部已配对 PC 发起健康探测。
#[tauri::command]
async fn mobile_reconnect_all(state: State<'_, MobileState>) -> Result<Vec<PingResult>, String> {
    state.mesh.reset_connections().await;
    let nodes = state.trust.list();
    // 并行探测全部已配对节点，避免串行等待离线节点超时导致回前台卡顿 4–8s（I-064）
    let mut set = tokio::task::JoinSet::new();
    for node in nodes {
        let mesh = state.mesh.clone();
        let config_root = state.config_root.clone();
        let trust = state.trust.clone();
        let node_id = node.node_id.clone();
        set.spawn(async move { mesh.ping_peer(&config_root, &trust, &node_id).await });
    }
    let mut results = Vec::new();
    while let Some(joined) = set.join_next().await {
        if let Ok(ping) = joined {
            results.push(ping);
        }
    }
    Ok(results)
}

// ---------------------------------------------------------------------------
// 远程对话（Bots / 群组 / 线程 / 发送 / 取消）
// ---------------------------------------------------------------------------

#[tauri::command]
async fn mobile_remote_bots(
    state: State<'_, MobileState>,
    node_id: String,
) -> Result<Value, String> {
    state
        .call_pc(&node_id, ops::BOT_LIST, json!({}), CALL_TIMEOUT_FAST)
        .await
}

#[tauri::command]
async fn mobile_remote_groups(
    state: State<'_, MobileState>,
    node_id: String,
) -> Result<Value, String> {
    state
        .call_pc(&node_id, ops::GROUP_LIST, json!({}), CALL_TIMEOUT_FAST)
        .await
}

#[tauri::command]
async fn mobile_remote_threads(
    state: State<'_, MobileState>,
    node_id: String,
    target_kind: String,
    target_id: String,
) -> Result<Value, String> {
    state
        .call_pc(
            &node_id,
            ops::THREAD_LIST,
            json!({ "targetKind": target_kind, "targetId": target_id }),
            CALL_TIMEOUT_FAST,
        )
        .await
}

#[tauri::command]
async fn mobile_remote_messages(
    state: State<'_, MobileState>,
    node_id: String,
    thread_id: String,
) -> Result<Value, String> {
    state
        .call_pc(
            &node_id,
            ops::THREAD_MESSAGES,
            json!({ "threadId": thread_id }),
            CALL_TIMEOUT_FAST,
        )
        .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn mobile_remote_bot_send(
    state: State<'_, MobileState>,
    node_id: String,
    app_id: String,
    bot_id: Option<String>,
    prompt: String,
    thread_id: Option<String>,
    workspace_root: Option<String>,
    request_id: Option<String>,
) -> Result<Value, String> {
    let req_id = request_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    state
        .call_pc(
            &node_id,
            ops::BOT_INVOKE,
            json!({
                "appId": app_id,
                "botId": bot_id,
                "prompt": prompt,
                "threadId": thread_id,
                "workspaceRoot": workspace_root,
                "requestId": req_id,
            }),
            CALL_TIMEOUT_CHAT,
        )
        .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn mobile_remote_group_send(
    state: State<'_, MobileState>,
    node_id: String,
    group_id: String,
    thread_id: Option<String>,
    workspace_root: Option<String>,
    content: Option<String>,
    mode: Option<String>,
    max_hops: Option<u32>,
    continue_relay: Option<bool>,
    request_id: Option<String>,
) -> Result<Value, String> {
    let req_id = request_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    state
        .call_pc(
            &node_id,
            ops::GROUP_SEND,
            json!({
                "groupId": group_id,
                "threadId": thread_id,
                "workspaceRoot": workspace_root,
                "content": content,
                "mode": mode,
                "maxHops": max_hops,
                "continueRelay": continue_relay.unwrap_or(false),
                "requestId": req_id,
            }),
            CALL_TIMEOUT_CHAT,
        )
        .await
}

#[tauri::command]
async fn mobile_remote_skills(
    state: State<'_, MobileState>,
    node_id: String,
) -> Result<Value, String> {
    state
        .call_pc(&node_id, ops::SKILL_LIST, json!({}), CALL_TIMEOUT_FAST)
        .await
}

#[tauri::command]
async fn mobile_remote_run_cancel(
    state: State<'_, MobileState>,
    node_id: String,
    request_id: String,
) -> Result<Value, String> {
    state
        .call_pc(
            &node_id,
            ops::RUN_CANCEL,
            json!({ "requestId": request_id }),
            CALL_TIMEOUT_FAST,
        )
        .await
}

// ---------------------------------------------------------------------------
// 远程工作区、任务与规则任务
// ---------------------------------------------------------------------------

#[tauri::command]
async fn mobile_remote_workspaces(
    state: State<'_, MobileState>,
    node_id: String,
) -> Result<Value, String> {
    state
        .call_pc(&node_id, ops::WORKSPACE_LIST, json!({}), CALL_TIMEOUT_FAST)
        .await
}

#[tauri::command]
async fn mobile_remote_tasks(
    state: State<'_, MobileState>,
    node_id: String,
    root: String,
) -> Result<Value, String> {
    state
        .call_pc(
            &node_id,
            ops::TASK_LIST,
            json!({ "root": root }),
            CALL_TIMEOUT_FAST,
        )
        .await
}

#[tauri::command]
async fn mobile_remote_task_create(
    state: State<'_, MobileState>,
    node_id: String,
    root: String,
    title: String,
    description: Option<String>,
) -> Result<Value, String> {
    state
        .call_pc(
            &node_id,
            ops::TASK_CREATE,
            json!({
                "root": root,
                "title": title,
                "description": description.unwrap_or_default(),
            }),
            CALL_TIMEOUT_FAST,
        )
        .await
}

#[tauri::command]
async fn mobile_remote_promote_task(
    state: State<'_, MobileState>,
    node_id: String,
    input: Value,
) -> Result<Value, String> {
    state
        .call_pc(&node_id, "bot.promote_task", input, Duration::from_secs(30))
        .await
}

#[tauri::command]
async fn mobile_remote_task_update_status(
    state: State<'_, MobileState>,
    node_id: String,
    root: String,
    task_id: String,
    status: String,
) -> Result<Value, String> {
    state
        .call_pc(
            &node_id,
            ops::TASK_UPDATE_STATUS,
            json!({
                "root": root,
                "taskId": task_id,
                "status": status,
            }),
            CALL_TIMEOUT_FAST,
        )
        .await
}

#[tauri::command]
async fn mobile_remote_task_specs(
    state: State<'_, MobileState>,
    node_id: String,
    target_kind: Option<String>,
    target_id: Option<String>,
) -> Result<Value, String> {
    state
        .call_pc(
            &node_id,
            ops::TASKSPEC_LIST,
            json!({ "targetKind": target_kind, "targetId": target_id }),
            CALL_TIMEOUT_FAST,
        )
        .await
}

#[tauri::command]
async fn mobile_remote_task_spec_toggle(
    state: State<'_, MobileState>,
    node_id: String,
    id: String,
    enabled: bool,
) -> Result<Value, String> {
    state
        .call_pc(
            &node_id,
            ops::TASKSPEC_TOGGLE,
            json!({ "id": id, "enabled": enabled }),
            CALL_TIMEOUT_FAST,
        )
        .await
}

#[tauri::command]
async fn mobile_remote_task_spec_run(
    state: State<'_, MobileState>,
    node_id: String,
    id: String,
) -> Result<Value, String> {
    let request_id = uuid::Uuid::new_v4().to_string();
    state
        .call_pc(
            &node_id,
            ops::TASKSPEC_RUN,
            json!({ "id": id, "requestId": request_id }),
            CALL_TIMEOUT_FAST,
        )
        .await
}

// ---------------------------------------------------------------------------
// 远程审阅（Git Diff 与只读文件浏览）
// ---------------------------------------------------------------------------

#[tauri::command]
async fn mobile_remote_git_diff(
    state: State<'_, MobileState>,
    node_id: String,
    root: String,
) -> Result<Value, String> {
    state
        .call_pc(
            &node_id,
            ops::GIT_DIFF,
            json!({ "root": root }),
            CALL_TIMEOUT_FAST,
        )
        .await
}

#[tauri::command]
async fn mobile_remote_fs_list(
    state: State<'_, MobileState>,
    node_id: String,
    root: String,
    path: Option<String>,
) -> Result<Value, String> {
    state
        .call_pc(
            &node_id,
            ops::FS_LIST,
            json!({ "root": root, "path": path.unwrap_or_default() }),
            CALL_TIMEOUT_FAST,
        )
        .await
}

#[tauri::command]
async fn mobile_remote_fs_read(
    state: State<'_, MobileState>,
    node_id: String,
    root: String,
    path: String,
) -> Result<Value, String> {
    state
        .call_pc(
            &node_id,
            ops::FS_READ,
            json!({ "root": root, "path": path }),
            CALL_TIMEOUT_FAST,
        )
        .await
}

#[tauri::command]
async fn mobile_save_temp_attachment(
    state: State<'_, MobileState>,
    node_id: String,
    filename: String,
    base64_data: String,
) -> Result<Value, String> {
    state
        .call_pc(
            &node_id,
            ops::ATTACHMENT_SAVE,
            json!({ "filename": filename, "base64Data": base64_data }),
            CALL_TIMEOUT_FAST,
        )
        .await
}

#[tauri::command]
async fn mobile_remote_engines(
    state: State<'_, MobileState>,
    node_id: String,
) -> Result<Value, String> {
    state
        .call_pc(&node_id, ops::ENGINE_LIST, json!({}), CALL_TIMEOUT_FAST)
        .await
}

// ---------------------------------------------------------------------------
// 远程终端（受 PC 端显式授予的 terminal 权限控制）
// ---------------------------------------------------------------------------

#[tauri::command]
async fn mobile_remote_terminal_exec(
    state: State<'_, MobileState>,
    node_id: String,
    cwd: Option<String>,
    command: String,
) -> Result<Value, String> {
    state
        .call_pc(
            &node_id,
            ops::TERMINAL_EXEC,
            json!({ "cwd": cwd, "command": command }),
            Duration::from_secs(60),
        )
        .await
}

// ---------------------------------------------------------------------------
// Phase 2：零正文唤醒推送令牌注册与收件箱轮询
// ---------------------------------------------------------------------------

#[tauri::command]
async fn mobile_get_prefs(state: State<'_, MobileState>) -> Result<MobilePrefs, String> {
    Ok(state.load_prefs())
}

#[tauri::command]
async fn mobile_register_push_token(
    state: State<'_, MobileState>,
    token: String,
    enabled: bool,
) -> Result<MobilePrefs, String> {
    let mut prefs = state.load_prefs();
    let had_token = prefs
        .push_token
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    let clean = token.trim().to_string();
    let signing_key =
        phi_mesh_core::identity::load_or_create_secret_key_in(&state.config_root).ok();
    if enabled && !clean.is_empty() {
        let node_id = state.mesh.ensure_started(&state.config_root).await?;
        let platform = match current_platform() {
            "ios" => "ios",
            _ => "android",
        };
        broker::register_push_token(
            Some(&state.broker_origin(None)),
            &PushTokenRegistration {
                node_id,
                platform: platform.to_string(),
                token: clean.clone(),
            },
            signing_key.as_ref(),
        )
        .await?;
    } else if !enabled && (had_token || !clean.is_empty()) {
        // 离线或 Broker 异常时仍允许先在本地关闭唤醒通知，避免开关弹回
        if let Ok(node_id) = state.mesh.ensure_started(&state.config_root).await {
            if let Err(err) = broker::unregister_push_token(
                Some(&state.broker_origin(None)),
                &node_id,
                signing_key.as_ref(),
            )
            .await
            {
                eprintln!("[phi-mobile] 远端注销推送令牌失败（已本地关闭）：{err}");
            }
        }
    }
    prefs.push_enabled = enabled;
    if !clean.is_empty() {
        prefs.push_token = Some(clean);
    }
    state.save_prefs(&prefs)?;
    Ok(prefs)
}

#[tauri::command]
async fn mobile_poll_wake_inbox(state: State<'_, MobileState>) -> Result<Vec<WakeEvent>, String> {
    let node_id = state.mesh.ensure_started(&state.config_root).await?;
    let signing_key =
        phi_mesh_core::identity::load_or_create_secret_key_in(&state.config_root).ok();
    broker::poll_wake_inbox(
        Some(&state.broker_origin(None)),
        &node_id,
        signing_key.as_ref(),
    )
    .await
}

fn resolve_config_root(app: &AppHandle) -> PathBuf {
    app.path()
        .app_config_dir()
        .unwrap_or_else(|_| PathBuf::from(".phi-mobile"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // iroh 1.7 pulls reqwest 0.13 with `rustls-no-provider`; install the ring
    // provider before any mesh/HTTP client initializes (matches desktop lib.rs).
    let _ = rustls::crypto::ring::default_provider().install_default();
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            let root = resolve_config_root(app.handle());
            app.manage(MobileState::new(root));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            mobile_status,
            mobile_start,
            mobile_set_display_name,
            mobile_pair_accept,
            mobile_nodes_list,
            mobile_node_rename,
            mobile_node_revoke,
            mobile_ping_node,
            mobile_reconnect_all,
            mobile_remote_bots,
            mobile_remote_groups,
            mobile_remote_skills,
            mobile_remote_threads,
            mobile_remote_messages,
            mobile_remote_bot_send,
            mobile_remote_group_send,
            mobile_remote_run_cancel,
            mobile_remote_workspaces,
            mobile_remote_tasks,
            mobile_remote_task_create,
            mobile_remote_promote_task,
            mobile_remote_task_update_status,
            mobile_remote_task_specs,
            mobile_remote_task_spec_toggle,
            mobile_remote_task_spec_run,
            mobile_remote_git_diff,
            mobile_remote_fs_list,
            mobile_remote_fs_read,
            mobile_save_temp_attachment,
            mobile_remote_engines,
            mobile_remote_terminal_exec,
            mobile_get_prefs,
            mobile_register_push_token,
            mobile_poll_wake_inbox,
        ])
        .run(tauri::generate_context!())
        .expect("error while running PHI Mobile");
}
