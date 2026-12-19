//! 工具箱「连接器」V2 后端能力：
//!
//! 1. OpenConnector 本地状态探测、托管启动与优雅停止（仅绑定 `127.0.0.1`）。
//! 2. Telegram / 飞书 / GitHub 双向入站消息路由（配置持久化、安全验签、
//!    本地 `127.0.0.1` Webhook 服务、自动派发给指定 Bot / 群组及脱敏事件日志）。

use std::collections::{HashSet, VecDeque};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{Path as AxumPath, State as AxumState};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use tauri::{AppHandle, Manager, State};
use tokio::sync::oneshot;

use crate::bots::engine;
use crate::bots::model::ThreadTargetKind;
use crate::store::AppState;
use crate::super_agent::store::now_ms;
use crate::Database;

type HmacSha256 = Hmac<Sha256>;

const INBOUND_SETTINGS_KEY: &str = "connector_inbound_routes";
const DEFAULT_OPENCONNECTOR_PORT: u16 = 3000;
const DEFAULT_INBOUND_PORT: u16 = 18765;
const MAX_INBOUND_EVENTS: usize = 30;
const MAX_INBOUND_TEXT_CHARS: usize = 4_000;
const PROBE_TIMEOUT: Duration = Duration::from_secs(4);

// ------------------------------------------------------------------ 数据模型

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorProbeResult {
    pub url: String,
    pub reachable: bool,
    pub status_code: Option<u16>,
    pub latency_ms: u64,
    pub detail: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenConnectorStatus {
    pub installed: bool,
    pub binary_path: Option<String>,
    pub managed_running: bool,
    pub managed_pid: Option<u32>,
    pub endpoint_url: String,
    pub reachable: bool,
    pub latency_ms: Option<u64>,
    pub message: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum InboundChannel {
    Telegram,
    Feishu,
    Github,
}

impl InboundChannel {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Telegram => "telegram",
            Self::Feishu => "feishu",
            Self::Github => "github",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "telegram" | "tg" => Some(Self::Telegram),
            "feishu" | "lark" => Some(Self::Feishu),
            "github" | "gh" => Some(Self::Github),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InboundRouteRule {
    pub id: String,
    pub channel: InboundChannel,
    pub target_kind: ThreadTargetKind,
    pub target_id: String,
    pub workspace_root: Option<String>,
    pub enabled: bool,
}

impl Default for InboundRouteRule {
    fn default() -> Self {
        Self {
            id: String::new(),
            channel: InboundChannel::Telegram,
            target_kind: ThreadTargetKind::Bot,
            target_id: "lead".to_string(),
            workspace_root: None,
            enabled: true,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InboundRouteConfig {
    /// 默认关闭：遵循安全原则，必须由用户显式开启。
    pub enabled: bool,
    /// 仅监听 127.0.0.1，避免暴露到局域网。
    pub port: u16,
    /// 入站 Webhook 验签密钥（开启时非空）。
    pub secret_token: String,
    pub routes: Vec<InboundRouteRule>,
}

impl Default for InboundRouteConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DEFAULT_INBOUND_PORT,
            secret_token: String::new(),
            routes: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundEventLog {
    pub id: String,
    pub channel: String,
    pub summary: String,
    pub target_kind: Option<String>,
    pub target_id: Option<String>,
    pub thread_id: Option<String>,
    pub status: String,
    pub timestamp_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundRouterStatus {
    pub running: bool,
    pub listen_addr: Option<String>,
    pub last_error: Option<String>,
    pub config: InboundRouteConfig,
    pub recent_events: Vec<InboundEventLog>,
}

// ------------------------------------------------------------------ 全局托管状态

struct ManagedOpenConnector {
    child: Option<Child>,
    port: u16,
}

struct RunningInboundServer {
    port: u16,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

struct InboundRuntime {
    server: Option<RunningInboundServer>,
    last_error: Option<String>,
    events: VecDeque<InboundEventLog>,
}

fn openconnector_slot() -> &'static Mutex<ManagedOpenConnector> {
    static SLOT: OnceLock<Mutex<ManagedOpenConnector>> = OnceLock::new();
    SLOT.get_or_init(|| {
        Mutex::new(ManagedOpenConnector {
            child: None,
            port: DEFAULT_OPENCONNECTOR_PORT,
        })
    })
}

fn inbound_slot() -> &'static Mutex<InboundRuntime> {
    static SLOT: OnceLock<Mutex<InboundRuntime>> = OnceLock::new();
    SLOT.get_or_init(|| {
        Mutex::new(InboundRuntime {
            server: None,
            last_error: None,
            events: VecDeque::with_capacity(MAX_INBOUND_EVENTS),
        })
    })
}

fn record_inbound_event(event: InboundEventLog) {
    if let Ok(mut rt) = inbound_slot().lock() {
        rt.events.push_front(event);
        while rt.events.len() > MAX_INBOUND_EVENTS {
            rt.events.pop_back();
        }
    }
}

fn validate_http_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("URL 不能为空".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err("仅支持 http:// 或 https:// 协议".into());
    }
    Ok(trimmed.to_string())
}

// ------------------------------------------------------------------ OpenConnector 管理

fn find_openconnector_binary() -> Option<PathBuf> {
    // 1. PATH 查找
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            for name in ["open-connector", "open-connector.exe"] {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    // 2. 常见用户级目录
    if let Some(home) = dirs::home_dir() {
        for rel in [
            ".local/bin/open-connector",
            ".cargo/bin/open-connector",
            ".phi/bin/open-connector",
        ] {
            let candidate = home.join(rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    for abs in [
        "/opt/homebrew/bin/open-connector",
        "/usr/local/bin/open-connector",
    ] {
        let p = PathBuf::from(abs);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

fn refresh_managed_child() -> (bool, Option<u32>, u16) {
    let Ok(mut slot) = openconnector_slot().lock() else {
        return (false, None, DEFAULT_OPENCONNECTOR_PORT);
    };
    if let Some(child) = slot.child.as_mut() {
        match child.try_wait() {
            Ok(None) => return (true, Some(child.id()), slot.port),
            Ok(Some(_)) | Err(_) => {
                slot.child = None;
            }
        }
    }
    (false, None, slot.port)
}

fn is_loopback_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    let rest = lower
        .strip_prefix("http://")
        .or_else(|| lower.strip_prefix("https://"))
        .unwrap_or(&lower);
    let host = rest.split('/').next().unwrap_or(rest);
    let host_only = if let Some(after_open) = host.strip_prefix('[') {
        after_open.split(']').next().unwrap_or(host)
    } else {
        host.split(':').next().unwrap_or(host)
    };
    matches!(host_only, "127.0.0.1" | "localhost" | "::1")
}

fn build_connector_http_client(url: &str, timeout: Duration) -> Result<reqwest::Client, reqwest::Error> {
    let mut builder = reqwest::Client::builder().timeout(timeout);
    if is_loopback_url(url) {
        // 本机 loopback 服务（如 Docker 运行的 OpenConnector）绝不走系统 HTTP 代理
        builder = builder.no_proxy();
    }
    builder.build()
}

async fn probe_http_url(url: &str) -> ConnectorProbeResult {
    let checked = match validate_http_url(url) {
        Ok(u) => u,
        Err(detail) => {
            return ConnectorProbeResult {
                url: url.trim().to_string(),
                reachable: false,
                status_code: None,
                latency_ms: 0,
                detail,
            };
        }
    };

    let client = match build_connector_http_client(&checked, PROBE_TIMEOUT) {
        Ok(c) => c,
        Err(e) => {
            return ConnectorProbeResult {
                url: checked,
                reachable: false,
                status_code: None,
                latency_ms: 0,
                detail: format!("创建探测客户端失败：{e}"),
            };
        }
    };

    let start = Instant::now();
    match client.get(&checked).send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let latency_ms = start.elapsed().as_millis() as u64;
            // 对于 MCP HTTP 端点，即使返回 401/404/405 也说明本地/远程服务已监听在线
            let reachable = status < 500;
            ConnectorProbeResult {
                url: checked,
                reachable,
                status_code: Some(status),
                latency_ms,
                detail: if reachable {
                    format!("端点在线（HTTP {status}）")
                } else {
                    format!("服务端异常（HTTP {status}）")
                },
            }
        }
        Err(e) => ConnectorProbeResult {
            url: checked,
            reachable: false,
            status_code: None,
            latency_ms: start.elapsed().as_millis() as u64,
            detail: format!("无法连接：{e}"),
        },
    }
}

async fn inspect_openconnector(endpoint_url: Option<String>) -> OpenConnectorStatus {
    let binary = find_openconnector_binary();
    let (managed_running, managed_pid, managed_port) = refresh_managed_child();
    let url = endpoint_url
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("http://127.0.0.1:{managed_port}/mcp"));
    let probe = probe_http_url(&url).await;

    let message = if probe.reachable {
        if managed_running {
            format!("PHI 托管运行中（PID {}）· {}", managed_pid.unwrap_or(0), probe.detail)
        } else {
            format!("外部实例在线 · {}", probe.detail)
        }
    } else if managed_running {
        "进程已启动，正在等待端口就绪…".to_string()
    } else if binary.is_some() {
        "已检测到本机 open-connector，点击「一键启动」即可在本地拉起".to_string()
    } else {
        format!(
            "探测 {url} 未连通（{}）；若使用 Docker 启动，请确认端口映射为 3000:3000",
            probe.detail
        )
    };

    OpenConnectorStatus {
        installed: binary.is_some(),
        binary_path: binary.map(|p| p.to_string_lossy().to_string()),
        managed_running,
        managed_pid,
        endpoint_url: url,
        reachable: probe.reachable,
        latency_ms: probe.reachable.then_some(probe.latency_ms),
        message,
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteConnectorTool {
    pub name: String,
    pub description: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteToolsResult {
    pub url: String,
    pub ok: bool,
    pub total: usize,
    pub tools: Vec<RemoteConnectorTool>,
    pub detail: String,
}

#[tauri::command]
pub async fn connector_probe_endpoint(url: String) -> Result<ConnectorProbeResult, String> {
    Ok(probe_http_url(&url).await)
}

/// 从远端 OpenConnector 或标准 HTTP MCP 网关拉取已暴露的工具/连接器清单。
///
/// 优先尝试 OpenConnector 的 `GET <origin>/mcp/tools`，失败时回退到标准 MCP
/// JSON-RPC `POST <url>`（`tools/list`）。
#[tauri::command]
pub async fn connector_list_remote_tools(
    url: String,
    token: Option<String>,
) -> Result<RemoteToolsResult, String> {
    let checked = match validate_http_url(&url) {
        Ok(u) => u,
        Err(detail) => {
            return Ok(RemoteToolsResult {
                url: url.trim().to_string(),
                ok: false,
                total: 0,
                tools: Vec::new(),
                detail,
            });
        }
    };

    let client = match build_connector_http_client(&checked, Duration::from_secs(6)) {
        Ok(c) => c,
        Err(e) => {
            return Ok(RemoteToolsResult {
                url: checked,
                ok: false,
                total: 0,
                tools: Vec::new(),
                detail: format!("创建请求客户端失败：{e}"),
            });
        }
    };

    let auth_header = token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("Bearer {s}"));

    // 1. 尝试 OpenConnector 原生 GET /mcp/tools
    let tools_url = if checked.ends_with("/mcp") {
        format!("{checked}/tools")
    } else if checked.ends_with("/mcp/") {
        format!("{checked}tools")
    } else {
        format!("{}/mcp/tools", checked.trim_end_matches('/'))
    };

    let mut get_req = client.get(&tools_url);
    if let Some(ref auth) = auth_header {
        get_req = get_req.header("Authorization", auth);
    }
    if let Ok(resp) = get_req.send().await {
        if resp.status().is_success() {
            if let Ok(body) = resp.json::<Value>().await {
                let tools = parse_remote_tools_payload(&body);
                if !tools.is_empty() {
                    let total = tools.len();
                    return Ok(RemoteToolsResult {
                        url: tools_url,
                        ok: true,
                        total,
                        tools,
                        detail: format!("已拉取 {total} 个工具"),
                    });
                }
            }
        }
    }

    // 2. 回退到标准 MCP JSON-RPC POST tools/list
    let mut post_req = client
        .post(&checked)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/list",
            "params": {}
        }));
    if let Some(ref auth) = auth_header {
        post_req = post_req.header("Authorization", auth);
    }
    match post_req.send().await {
        Ok(resp) => {
            let status = resp.status();
            if !status.is_success() {
                return Ok(RemoteToolsResult {
                    url: checked,
                    ok: false,
                    total: 0,
                    tools: Vec::new(),
                    detail: format!("远端网关返回 HTTP {}，请确认服务已启动且 Token 正确", status.as_u16()),
                });
            }
            let text = resp.text().await.unwrap_or_default();
            let parsed_json = serde_json::from_str::<Value>(&text).ok().or_else(|| {
                text.lines()
                    .find_map(|line| line.strip_prefix("data:").map(str::trim))
                    .and_then(|s| serde_json::from_str::<Value>(s).ok())
            });
            let Some(val) = parsed_json else {
                return Ok(RemoteToolsResult {
                    url: checked,
                    ok: false,
                    total: 0,
                    tools: Vec::new(),
                    detail: "远端响应不是有效的 MCP JSON 格式".into(),
                });
            };
            let tools = parse_remote_tools_payload(&val);
            let total = tools.len();
            Ok(RemoteToolsResult {
                url: checked,
                ok: true,
                total,
                tools,
                detail: if total > 0 {
                    format!("已拉取 {total} 个工具")
                } else {
                    "已连通，但网关当前暂无已授权/启用的工具".into()
                },
            })
        }
        Err(e) => Ok(RemoteToolsResult {
            url: checked,
            ok: false,
            total: 0,
            tools: Vec::new(),
            detail: format!("连接失败（服务未启动或地址不可达）：{e}"),
        }),
    }
}

pub fn parse_remote_tools_payload(body: &Value) -> Vec<RemoteConnectorTool> {
    let arr = body
        .get("result")
        .and_then(|r| r.get("tools"))
        .or_else(|| body.get("tools"))
        .or_else(|| body.get("data"))
        .and_then(Value::as_array)
        .or_else(|| body.as_array());
    let Some(items) = arr else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let name = item
                .get("name")
                .or_else(|| item.get("id"))
                .and_then(Value::as_str)?
                .trim();
            if name.is_empty() {
                return None;
            }
            let description = item
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            Some(RemoteConnectorTool {
                name: name.to_string(),
                description,
            })
        })
        .collect()
}

#[tauri::command]
pub async fn openconnector_status(
    endpoint_url: Option<String>,
) -> Result<OpenConnectorStatus, String> {
    Ok(inspect_openconnector(endpoint_url).await)
}

#[tauri::command]
pub async fn openconnector_start(port: Option<u16>) -> Result<OpenConnectorStatus, String> {
    let target_port = port.unwrap_or(DEFAULT_OPENCONNECTOR_PORT);
    if target_port < 1024 {
        return Err("端口必须大于等于 1024".into());
    }

    let (already_running, _, _) = refresh_managed_child();
    if already_running {
        return Ok(inspect_openconnector(Some(format!(
            "http://127.0.0.1:{target_port}/mcp"
        )))
        .await);
    }

    let Some(bin) = find_openconnector_binary() else {
        return Ok(inspect_openconnector(Some(format!(
            "http://127.0.0.1:{target_port}/mcp"
        )))
        .await);
    };

    let child = Command::new(&bin)
        .env("HOST", "127.0.0.1")
        .env("PORT", target_port.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("启动 open-connector 失败：{e}"))?;

    if let Ok(mut slot) = openconnector_slot().lock() {
        slot.child = Some(child);
        slot.port = target_port;
    }

    tokio::time::sleep(Duration::from_millis(600)).await;
    Ok(inspect_openconnector(Some(format!(
        "http://127.0.0.1:{target_port}/mcp"
    )))
    .await)
}

#[tauri::command]
pub async fn openconnector_stop() -> Result<OpenConnectorStatus, String> {
    let port = {
        let mut slot = openconnector_slot()
            .lock()
            .map_err(|_| "OpenConnector 状态锁异常".to_string())?;
        if let Some(mut child) = slot.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        slot.port
    };
    Ok(inspect_openconnector(Some(format!("http://127.0.0.1:{port}/mcp"))).await)
}

// ------------------------------------------------------------------ 双向入站路由

pub fn load_inbound_config(db: &Database) -> InboundRouteConfig {
    db.get_setting(INBOUND_SETTINGS_KEY)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<InboundRouteConfig>(&raw).ok())
        .unwrap_or_default()
}

pub fn save_inbound_config_to_db(
    db: &Database,
    config: &InboundRouteConfig,
) -> Result<(), String> {
    if config.port < 1024 {
        return Err("监听端口必须大于等于 1024".into());
    }
    if config.enabled && config.secret_token.trim().len() < 8 {
        return Err("开启入站路由时，验签密钥长度至少 8 位".into());
    }
    let raw = serde_json::to_string(config).map_err(|e| e.to_string())?;
    db.set_setting(INBOUND_SETTINGS_KEY, &raw)
        .map_err(|e| e.to_string())
}

fn build_inbound_status(db: &Database) -> InboundRouterStatus {
    let config = load_inbound_config(db);
    let (running, listen_addr, last_error, recent_events) = match inbound_slot().lock() {
        Ok(rt) => (
            rt.server.is_some(),
            rt.server
                .as_ref()
                .map(|s| format!("http://127.0.0.1:{}", s.port)),
            rt.last_error.clone(),
            rt.events.iter().cloned().collect(),
        ),
        Err(_) => (false, None, Some("入站路由状态锁异常".into()), Vec::new()),
    };
    InboundRouterStatus {
        running,
        listen_addr,
        last_error,
        config,
        recent_events,
    }
}

/// 常量时间字节比较，避免 Secret 时序侧信道。
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// 校验 GitHub `X-Hub-Signature-256`（`sha256=<hex>`）。
pub fn verify_github_hmac_sha256(secret: &str, body: &[u8], header_val: &str) -> bool {
    let Some(hex_sig) = header_val.trim().strip_prefix("sha256=") else {
        return false;
    };
    let Ok(mut mac) = HmacSha256::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(body);
    let expected = mac.finalize().into_bytes();
    let expected_hex: String = expected.iter().map(|b| format!("{b:02x}")).collect();
    constant_time_eq(expected_hex.as_bytes(), hex_sig.to_ascii_lowercase().as_bytes())
}

pub fn verify_inbound_request(
    channel: InboundChannel,
    secret: &str,
    headers: &HeaderMap,
    body: &[u8],
    parsed: &Value,
) -> bool {
    let expected = secret.trim();
    if expected.is_empty() {
        return false;
    }
    let phi_secret = headers
        .get("x-phi-secret")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !phi_secret.is_empty() && constant_time_eq(phi_secret.as_bytes(), expected.as_bytes()) {
        return true;
    }
    match channel {
        InboundChannel::Telegram => {
            let tg_secret = headers
                .get("x-telegram-bot-api-secret-token")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            constant_time_eq(tg_secret.as_bytes(), expected.as_bytes())
        }
        InboundChannel::Github => {
            let sig = headers
                .get("x-hub-signature-256")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            verify_github_hmac_sha256(expected, body, sig)
        }
        InboundChannel::Feishu => {
            let token = parsed
                .get("header")
                .and_then(|h| h.get("token"))
                .or_else(|| parsed.get("token"))
                .and_then(Value::as_str)
                .unwrap_or("");
            constant_time_eq(token.as_bytes(), expected.as_bytes())
        }
    }
}

/// 从各渠道 Webhook Payload 中提取自然语言文本与摘要。
pub fn extract_inbound_text(channel: InboundChannel, payload: &Value) -> Option<(String, String)> {
    let raw = match channel {
        InboundChannel::Telegram => {
            let msg = payload.get("message").or_else(|| payload.get("edited_message"))?;
            let text = msg.get("text").and_then(Value::as_str)?.trim();
            if text.is_empty() {
                return None;
            }
            let from = msg
                .get("from")
                .and_then(|f| f.get("username").or_else(|| f.get("first_name")))
                .and_then(Value::as_str)
                .unwrap_or("Telegram 用户");
            (
                format!("[来自 Telegram · {from}]\n{text}"),
                truncate_chars(text, 60),
            )
        }
        InboundChannel::Feishu => {
            let msg = payload.get("event")?.get("message")?;
            let content_raw = msg.get("content").and_then(Value::as_str)?;
            let text = serde_json::from_str::<Value>(content_raw)
                .ok()
                .and_then(|v| v.get("text").and_then(Value::as_str).map(str::to_string))
                .unwrap_or_else(|| content_raw.to_string());
            let clean = text.trim();
            if clean.is_empty() {
                return None;
            }
            (
                format!("[来自 飞书]\n{clean}"),
                truncate_chars(clean, 60),
            )
        }
        InboundChannel::Github => {
            let repo = payload
                .get("repository")
                .and_then(|r| r.get("full_name"))
                .and_then(Value::as_str)
                .unwrap_or("GitHub");
            if let Some(comment) = payload
                .get("comment")
                .and_then(|c| c.get("body"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let issue_title = payload
                    .get("issue")
                    .or_else(|| payload.get("pull_request"))
                    .and_then(|i| i.get("title"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                (
                    format!("[来自 GitHub · {repo}] {issue_title}\n{comment}"),
                    truncate_chars(comment, 60),
                )
            } else if let Some(issue) = payload.get("issue") {
                let title = issue.get("title").and_then(Value::as_str).unwrap_or("").trim();
                let body = issue.get("body").and_then(Value::as_str).unwrap_or("").trim();
                if title.is_empty() && body.is_empty() {
                    return None;
                }
                (
                    format!("[来自 GitHub Issue · {repo}] {title}\n{body}"),
                    truncate_chars(if !title.is_empty() { title } else { body }, 60),
                )
            } else {
                return None;
            }
        }
    };
    Some((truncate_chars(&raw.0, MAX_INBOUND_TEXT_CHARS), raw.1))
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{collected}…")
    } else {
        collected
    }
}

#[derive(Clone)]
struct InboundHttpState {
    app: AppHandle,
    db: Arc<Database>,
}

async fn inbound_health() -> impl IntoResponse {
    Json(json!({ "ok": true, "service": "phi-inbound-router" }))
}

async fn inbound_webhook(
    AxumState(state): AxumState<InboundHttpState>,
    AxumPath(channel_raw): AxumPath<String>,
    headers: HeaderMap,
    body: Bytes,
) -> impl IntoResponse {
    let Some(channel) = InboundChannel::parse(&channel_raw) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "error": "unknown-channel" })),
        );
    };
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "error": "invalid-json" })),
            );
        }
    };

    let cfg = load_inbound_config(state.db.as_ref());
    if !cfg.enabled {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "ok": false, "error": "inbound-router-disabled" })),
        );
    }

    // 飞书 URL 验证握手（仅校验 token，不派发消息）
    if channel == InboundChannel::Feishu
        && parsed.get("type").and_then(Value::as_str) == Some("url_verification")
    {
        if !verify_inbound_request(channel, &cfg.secret_token, &headers, &body, &parsed) {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "ok": false, "error": "invalid-secret" })),
            );
        }
        let challenge = parsed.get("challenge").and_then(Value::as_str).unwrap_or("");
        return (StatusCode::OK, Json(json!({ "challenge": challenge })));
    }

    if !verify_inbound_request(channel, &cfg.secret_token, &headers, &body, &parsed) {
        record_inbound_event(InboundEventLog {
            id: format!("inb-{}", now_ms()),
            channel: channel.as_str().to_string(),
            summary: "验签失败（已拦截未授权请求）".to_string(),
            target_kind: None,
            target_id: None,
            thread_id: None,
            status: "rejected".to_string(),
            timestamp_ms: now_ms(),
        });
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "error": "invalid-signature" })),
        );
    }

    let Some((content, summary)) = extract_inbound_text(channel, &parsed) else {
        return (
            StatusCode::OK,
            Json(json!({ "ok": true, "ignored": true, "reason": "no-text-content" })),
        );
    };

    let Some(rule) = cfg
        .routes
        .iter()
        .find(|r| r.enabled && r.channel == channel && !r.target_id.trim().is_empty())
        .cloned()
    else {
        record_inbound_event(InboundEventLog {
            id: format!("inb-{}", now_ms()),
            channel: channel.as_str().to_string(),
            summary,
            target_kind: None,
            target_id: None,
            thread_id: None,
            status: "unmatched".to_string(),
            timestamp_ms: now_ms(),
        });
        return (
            StatusCode::OK,
            Json(json!({ "ok": true, "ignored": true, "reason": "no-matching-route" })),
        );
    };

    let thread = match state.db.create_bot_thread(
        rule.target_kind,
        rule.target_id.trim(),
        Some(format!("[{}] {}", channel.as_str(), truncate_chars(&summary, 28))),
        rule.workspace_root.clone(),
    ) {
        Ok(t) => t,
        Err(e) => {
            record_inbound_event(InboundEventLog {
                id: format!("inb-{}", now_ms()),
                channel: channel.as_str().to_string(),
                summary,
                target_kind: Some(rule.target_kind.as_str().to_string()),
                target_id: Some(rule.target_id.clone()),
                thread_id: None,
                status: format!("error:{e}"),
                timestamp_ms: now_ms(),
            });
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "ok": false, "error": e.to_string() })),
            );
        }
    };

    let thread_id = thread.id.clone();
    let app_for_task = state.app.clone();
    let db_for_task = state.db.clone();
    let thread_id_for_task = thread_id.clone();
    tokio::spawn(async move {
        if let Err(e) = engine::send_message(
            &app_for_task,
            db_for_task.as_ref(),
            &thread_id_for_task,
            Some(content),
            false,
            None,
            None,
            None,
        )
        .await
        {
            log::warn!("inbound route dispatch failed: {e}");
        }
    });

    record_inbound_event(InboundEventLog {
        id: format!("inb-{}", now_ms()),
        channel: channel.as_str().to_string(),
        summary,
        target_kind: Some(rule.target_kind.as_str().to_string()),
        target_id: Some(rule.target_id),
        thread_id: Some(thread_id.clone()),
        status: "dispatched".to_string(),
        timestamp_ms: now_ms(),
    });

    (
        StatusCode::ACCEPTED,
        Json(json!({ "ok": true, "threadId": thread_id })),
    )
}

fn stop_inbound_server_inner() {
    if let Ok(mut rt) = inbound_slot().lock() {
        if let Some(mut srv) = rt.server.take() {
            if let Some(tx) = srv.shutdown_tx.take() {
                let _ = tx.send(());
            }
        }
    }
}

async fn start_inbound_server_inner(
    app: AppHandle,
    db: Arc<Database>,
    port: u16,
) -> Result<(), String> {
    stop_inbound_server_inner();
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("绑定 127.0.0.1:{port} 失败：{e}"))?;

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let state = InboundHttpState { app, db };
    let router = Router::new()
        .route("/health", get(inbound_health))
        .route("/webhooks/:channel", post(inbound_webhook))
        .with_state(state);

    tokio::spawn(async move {
        let server = axum::serve(listener, router).with_graceful_shutdown(async move {
            let _ = shutdown_rx.await;
        });
        if let Err(e) = server.await {
            log::warn!("inbound router server exited with error: {e}");
        }
    });

    if let Ok(mut rt) = inbound_slot().lock() {
        rt.server = Some(RunningInboundServer {
            port,
            shutdown_tx: Some(shutdown_tx),
        });
        rt.last_error = None;
    }
    Ok(())
}

#[tauri::command]
pub async fn connector_inbound_status(
    state: State<'_, AppState>,
) -> Result<InboundRouterStatus, String> {
    Ok(build_inbound_status(state.db.as_ref()))
}

#[tauri::command]
pub async fn connector_inbound_save(
    app: AppHandle,
    state: State<'_, AppState>,
    config: InboundRouteConfig,
) -> Result<InboundRouterStatus, String> {
    save_inbound_config_to_db(state.db.as_ref(), &config)?;
    if config.enabled {
        if let Err(e) = start_inbound_server_inner(app, state.db.clone(), config.port).await {
            if let Ok(mut rt) = inbound_slot().lock() {
                rt.last_error = Some(e.clone());
            }
            return Err(e);
        }
    } else {
        stop_inbound_server_inner();
    }
    Ok(build_inbound_status(state.db.as_ref()))
}

const EMBEDDED_OPENCONNECTOR_PORT: u16 = 38910;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedCatalogAuthField {
    #[serde(rename = "type")]
    pub auth_type: String,
    pub label: String,
    pub placeholder: String,
    pub description: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedCatalogItem {
    pub service: String,
    pub display_name: String,
    pub categories: Vec<String>,
    pub auth_types: Vec<String>,
    pub auth: Vec<EmbeddedCatalogAuthField>,
    pub homepage_url: Option<String>,
    pub action_count: usize,
    pub connected: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedCatalogPage {
    pub ready: bool,
    pub origin: String,
    pub mcp_url: String,
    pub total_providers: usize,
    pub filtered_total: usize,
    pub connected_count: usize,
    pub items: Vec<EmbeddedCatalogItem>,
    pub message: String,
}

struct EmbeddedSecrets {
    admin_token: String,
    runtime_token: String,
}

struct EmbeddedOpenConnectorRuntime {
    child: Option<Child>,
    port: u16,
    data_dir: Option<PathBuf>,
    secrets: Option<EmbeddedSecrets>,
    catalog_cache: Option<Vec<EmbeddedCatalogItem>>,
}

fn embedded_slot() -> &'static Mutex<EmbeddedOpenConnectorRuntime> {
    static SLOT: OnceLock<Mutex<EmbeddedOpenConnectorRuntime>> = OnceLock::new();
    SLOT.get_or_init(|| {
        Mutex::new(EmbeddedOpenConnectorRuntime {
            child: None,
            port: EMBEDDED_OPENCONNECTOR_PORT,
            data_dir: None,
            secrets: None,
            catalog_cache: None,
        })
    })
}

fn resolve_phi_node_binary(app: &AppHandle) -> Option<PathBuf> {
    let exe_name = if cfg!(target_os = "windows") {
        "phi-node.exe"
    } else {
        "phi-node"
    };
    if let Ok(cur) = std::env::current_exe() {
        if let Some(dir) = cur.parent() {
            let candidate = dir.join(exe_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    let triple = if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            "aarch64-apple-darwin"
        } else {
            "x86_64-apple-darwin"
        }
    } else if cfg!(target_os = "windows") {
        "x86_64-pc-windows-msvc.exe"
    } else {
        "x86_64-unknown-linux-gnu"
    };
    let dev_bin = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("binaries")
        .join(format!("phi-node-{triple}"));
    if dev_bin.is_file() {
        return Some(dev_bin);
    }
    let _ = app;
    None
}

fn resolve_embedded_sidecar_script(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(res_dir) = app.path().resource_dir() {
        let bundled = res_dir
            .join("sidecar-connectors")
            .join("src")
            .join("server.mjs");
        if bundled.is_file() {
            return Some(bundled);
        }
    }
    let dev_script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()?
        .join("sidecar-connectors")
        .join("src")
        .join("server.mjs");
    if dev_script.is_file() {
        return Some(dev_script);
    }
    None
}

fn read_embedded_secrets(data_dir: &PathBuf) -> Option<EmbeddedSecrets> {
    let path = data_dir.join(".phi-secrets.json");
    let raw = std::fs::read_to_string(path).ok()?;
    let val = serde_json::from_str::<Value>(&raw).ok()?;
    Some(EmbeddedSecrets {
        admin_token: val.get("adminToken")?.as_str()?.to_string(),
        runtime_token: val.get("runtimeToken")?.as_str()?.to_string(),
    })
}

async fn ensure_embedded_runtime(app: &AppHandle) -> Result<(u16, EmbeddedSecrets), String> {
    let data_dir = dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".phi")
        .join("open-connector");
    let port = EMBEDDED_OPENCONNECTOR_PORT;
    let health_url = format!("http://127.0.0.1:{port}/health");

    // 1. 若已在运行且健康，直接复用
    let already_alive = probe_http_url(&health_url).await.reachable;
    if already_alive {
        if let Some(secrets) = read_embedded_secrets(&data_dir) {
            if let Ok(mut slot) = embedded_slot().lock() {
                slot.data_dir = Some(data_dir);
                slot.secrets = Some(EmbeddedSecrets {
                    admin_token: secrets.admin_token.clone(),
                    runtime_token: secrets.runtime_token.clone(),
                });
            }
            return Ok((port, secrets));
        }
    }

    let node_bin = resolve_phi_node_binary(app)
        .ok_or_else(|| "未找到内置 phi-node 运行时".to_string())?;
    let script = resolve_embedded_sidecar_script(app)
        .ok_or_else(|| "未找到内嵌 sidecar-connectors/src/server.mjs".to_string())?;

    let _ = std::fs::create_dir_all(&data_dir);

    let need_spawn = {
        let Ok(mut slot) = embedded_slot().lock() else {
            return Err("内嵌 OpenConnector 状态锁异常".into());
        };
        match slot.child.as_mut() {
            Some(c) => !matches!(c.try_wait(), Ok(None)),
            None => true,
        }
    };

    if need_spawn {
        let child = Command::new(&node_bin)
            .arg(&script)
            .env("PHI_OC_DATA_DIR", &data_dir)
            .env("PHI_OC_PORT", port.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("拉起内嵌 OpenConnector 失败：{e}"))?;
        if let Ok(mut slot) = embedded_slot().lock() {
            slot.child = Some(child);
            slot.port = port;
            slot.data_dir = Some(data_dir.clone());
        }
    }

    // 最多等待 ~6 秒直到健康检查通过
    for _ in 0..20 {
        tokio::time::sleep(Duration::from_millis(300)).await;
        if probe_http_url(&health_url).await.reachable {
            if let Some(secrets) = read_embedded_secrets(&data_dir) {
                if let Ok(mut slot) = embedded_slot().lock() {
                    slot.secrets = Some(EmbeddedSecrets {
                        admin_token: secrets.admin_token.clone(),
                        runtime_token: secrets.runtime_token.clone(),
                    });
                }
                return Ok((port, secrets));
            }
        }
    }

    Err("内嵌 OpenConnector 启动超时，请重试".into())
}

async fn fetch_embedded_providers_cached(
    port: u16,
    admin_token: &str,
) -> Result<Vec<EmbeddedCatalogItem>, String> {
    if let Ok(slot) = embedded_slot().lock() {
        if let Some(ref cached) = slot.catalog_cache {
            return Ok(cached.clone());
        }
    }

    let url = format!("http://127.0.0.1:{port}/api/providers");
    let client = build_connector_http_client(&url, Duration::from_secs(10))
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))?;
    let resp = client
        .get(&url)
        .header("Authorization", format!("Bearer {admin_token}"))
        .send()
        .await
        .map_err(|e| format!("读取连接器目录失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("读取连接器目录返回 HTTP {}", resp.status().as_u16()));
    }
    let raw_list: Vec<Value> = resp
        .json()
        .await
        .map_err(|e| format!("解析连接器目录 JSON 失败：{e}"))?;

    let items: Vec<EmbeddedCatalogItem> = raw_list
        .into_iter()
        .filter_map(|v| {
            let service = v.get("service")?.as_str()?.trim().to_string();
            if service.is_empty() {
                return None;
            }
            let display_name = v
                .get("displayName")
                .and_then(Value::as_str)
                .unwrap_or(&service)
                .to_string();
            let categories = v
                .get("categories")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let auth_types = v
                .get("authTypes")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let auth = v
                .get("auth")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .map(|a| EmbeddedCatalogAuthField {
                            auth_type: a
                                .get("type")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string(),
                            label: a
                                .get("label")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string(),
                            placeholder: a
                                .get("placeholder")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string(),
                            description: a
                                .get("description")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string(),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let homepage_url = v
                .get("homepageUrl")
                .and_then(Value::as_str)
                .map(str::to_string);
            let action_count = v
                .get("actions")
                .and_then(Value::as_array)
                .map(|a| a.len())
                .unwrap_or(0);
            Some(EmbeddedCatalogItem {
                service,
                display_name,
                categories,
                auth_types,
                auth,
                homepage_url,
                action_count,
                connected: false,
            })
        })
        .collect();

    if let Ok(mut slot) = embedded_slot().lock() {
        slot.catalog_cache = Some(items.clone());
    }
    Ok(items)
}

async fn fetch_embedded_connected_services(port: u16, runtime_token: &str) -> HashSet<String> {
    let url = format!("http://127.0.0.1:{port}/v1/apps?limit=500");
    let Ok(client) = build_connector_http_client(&url, Duration::from_secs(5)) else {
        return HashSet::new();
    };
    let Ok(resp) = client
        .get(&url)
        .header("Authorization", format!("Bearer {runtime_token}"))
        .send()
        .await
    else {
        return HashSet::new();
    };
    let Ok(val) = resp.json::<Value>().await else {
        return HashSet::new();
    };
    let mut set = HashSet::new();
    if let Some(arr) = val.get("data").and_then(Value::as_array) {
        for entry in arr {
            if let Some(svc) = entry.get("service").and_then(Value::as_str) {
                set.insert(svc.to_string());
            }
        }
    }
    set
}

#[tauri::command]
pub async fn openconnector_ensure_embedded(app: AppHandle) -> Result<EmbeddedCatalogPage, String> {
    openconnector_catalog(app, None, None, Some(0), Some(36)).await
}

#[tauri::command]
pub async fn openconnector_catalog(
    app: AppHandle,
    query: Option<String>,
    filter: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<EmbeddedCatalogPage, String> {
    let (port, secrets) = ensure_embedded_runtime(&app).await?;
    let origin = format!("http://127.0.0.1:{port}");
    let mcp_url = format!("{origin}/mcp");

    let mut all_items = fetch_embedded_providers_cached(port, &secrets.admin_token).await?;
    let connected_set = fetch_embedded_connected_services(port, &secrets.runtime_token).await;

    let mut connected_count = 0usize;
    for item in &mut all_items {
        item.connected = connected_set.contains(&item.service);
        if item.connected {
            connected_count += 1;
        }
    }

    let q = query.unwrap_or_default().trim().to_ascii_lowercase();
    let f = filter.unwrap_or_else(|| "all".into()).trim().to_ascii_lowercase();

    let filtered: Vec<EmbeddedCatalogItem> = all_items
        .iter()
        .filter(|item| {
            match f.as_str() {
                "connected" => {
                    if !item.connected {
                        return false;
                    }
                }
                "no_auth" => {
                    if !item.auth_types.iter().any(|t| t == "no_auth") {
                        return false;
                    }
                }
                "api_key" => {
                    if !item.auth_types.iter().any(|t| t == "api_key") {
                        return false;
                    }
                }
                "oauth2" | "oauth" => {
                    if !item.auth_types.iter().any(|t| t.contains("oauth")) {
                        return false;
                    }
                }
                _ => {}
            }
            if q.is_empty() {
                return true;
            }
            item.service.to_ascii_lowercase().contains(&q)
                || item.display_name.to_ascii_lowercase().contains(&q)
                || item
                    .categories
                    .iter()
                    .any(|c| c.to_ascii_lowercase().contains(&q))
        })
        .cloned()
        .collect();

    let total_providers = all_items.len();
    let filtered_total = filtered.len();
    let start = offset.unwrap_or(0).min(filtered_total);
    let page_size = limit.unwrap_or(36).clamp(1, 120);
    let page_items = filtered.into_iter().skip(start).take(page_size).collect();

    Ok(EmbeddedCatalogPage {
        ready: true,
        origin,
        mcp_url,
        total_providers,
        filtered_total,
        connected_count,
        items: page_items,
        message: format!("内嵌 OpenConnector 运行中 · 共 {total_providers} 个连接器"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn validates_http_url_only() {
        assert!(validate_http_url("http://127.0.0.1:3000/mcp").is_ok());
        assert!(validate_http_url("https://example.com/mcp").is_ok());
        assert!(validate_http_url("file:///etc/passwd").is_err());
        assert!(validate_http_url("").is_err());
    }

    #[test]
    fn verifies_github_hmac_sha256_and_rejects_tampering() {
        let secret = "super-secret-123";
        let body = br#"{"action":"opened","issue":{"title":"Bug","body":"crash"}}"#;
        let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(body);
        let hex: String = mac
            .finalize()
            .into_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let sig = format!("sha256={hex}");
        assert!(verify_github_hmac_sha256(secret, body, &sig));
        assert!(!verify_github_hmac_sha256(secret, b"tampered", &sig));
        assert!(!verify_github_hmac_sha256("wrong", body, &sig));
    }

    #[test]
    fn verifies_telegram_and_feishu_secrets() {
        let mut tg_headers = HeaderMap::new();
        tg_headers.insert(
            "x-telegram-bot-api-secret-token",
            HeaderValue::from_static("my-token-99"),
        );
        assert!(verify_inbound_request(
            InboundChannel::Telegram,
            "my-token-99",
            &tg_headers,
            b"{}",
            &json!({})
        ));
        assert!(!verify_inbound_request(
            InboundChannel::Telegram,
            "wrong",
            &tg_headers,
            b"{}",
            &json!({})
        ));

        let feishu_body = json!({ "header": { "token": "fs-token-88" } });
        assert!(verify_inbound_request(
            InboundChannel::Feishu,
            "fs-token-88",
            &HeaderMap::new(),
            b"{}",
            &feishu_body
        ));
    }

    #[test]
    fn extracts_messages_from_telegram_feishu_and_github() {
        let tg = json!({
            "message": { "from": { "username": "alice" }, "text": "帮我看看 PR #42" }
        });
        let (tg_text, tg_sum) = extract_inbound_text(InboundChannel::Telegram, &tg).unwrap();
        assert!(tg_text.contains("alice"));
        assert!(tg_text.contains("PR #42"));
        assert_eq!(tg_sum, "帮我看看 PR #42");

        let fs = json!({
            "event": { "message": { "content": "{\"text\":\"整理今天会议纪要\"}" } }
        });
        let (fs_text, _) = extract_inbound_text(InboundChannel::Feishu, &fs).unwrap();
        assert!(fs_text.contains("整理今天会议纪要"));

        let gh = json!({
            "repository": { "full_name": "org/phi" },
            "issue": { "title": "Fix panic", "body": "steps to repro" }
        });
        let (gh_text, gh_sum) = extract_inbound_text(InboundChannel::Github, &gh).unwrap();
        assert!(gh_text.contains("org/phi"));
        assert_eq!(gh_sum, "Fix panic");
    }

    #[test]
    fn default_inbound_config_is_disabled_and_validates_secret() {
        let cfg = InboundRouteConfig::default();
        assert!(!cfg.enabled);
        assert_eq!(cfg.port, DEFAULT_INBOUND_PORT);
        let db = Database::memory().unwrap();
        let bad = InboundRouteConfig {
            enabled: true,
            port: 18765,
            secret_token: "short".into(),
            routes: vec![],
        };
        assert!(save_inbound_config_to_db(&db, &bad).is_err());
    }

    #[test]
    fn detects_loopback_urls_to_bypass_system_proxy() {
        assert!(is_loopback_url("http://127.0.0.1:3000/mcp"));
        assert!(is_loopback_url("http://localhost:3000/mcp/tools"));
        assert!(is_loopback_url("http://[::1]:3000/mcp"));
        assert!(!is_loopback_url("https://composio.dev/mcp"));
    }

    #[test]
    fn parses_openconnector_and_mcp_tools_payload() {
        let rpc = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": {
                "tools": [
                    { "name": "github_list_issues", "description": "List repository issues" },
                    { "name": "slack_post_message", "description": "Post message to channel" }
                ]
            }
        });
        let parsed = parse_remote_tools_payload(&rpc);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].name, "github_list_issues");

        let rest = json!({
            "tools": [
                { "name": "search_connectors", "description": "Search 1500+ SaaS providers" }
            ]
        });
        assert_eq!(parse_remote_tools_payload(&rest).len(), 1);
    }
}
