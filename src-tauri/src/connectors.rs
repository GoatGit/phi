//! 工具箱「连接器」V2 后端能力：
//!
//! 1. OpenConnector 本地状态探测、托管启动与优雅停止（仅绑定 `127.0.0.1`）。
//! 2. Telegram / 飞书 / GitHub 双向入站消息路由（配置持久化、安全验签、
//!    本地 `127.0.0.1` Webhook 服务、自动派发给指定 Bot / 群组及脱敏事件日志）。

use std::collections::{HashSet, VecDeque};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{Path as AxumPath, Query as AxumQuery, State as AxumState};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{Html, IntoResponse};
use axum::routing::{get, post};
use axum::{Json, Router};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::oneshot;

use crate::bots::engine;
use crate::bots::model::ThreadTargetKind;
use crate::services::McpService;
use crate::store::AppState;
use crate::super_agent::store::now_ms;
use crate::{Database, McpApps, McpServer};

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
    if trimmed.chars().any(char::is_control) {
        return Err("URL 含非法控制字符".into());
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "URL 格式无效".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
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
    let Ok(parsed) = url::Url::parse(url.trim()) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    matches!(
        parsed.host_str().map(|h| h.to_ascii_lowercase()).as_deref(),
        Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
    )
}

fn build_connector_http_client(
    url: &str,
    timeout: Duration,
) -> Result<reqwest::Client, reqwest::Error> {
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
            format!(
                "PHI 托管运行中（PID {}）· {}",
                managed_pid.unwrap_or(0),
                probe.detail
            )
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
                    detail: format!(
                        "远端网关返回 HTTP {}，请确认服务已启动且 Token 正确",
                        status.as_u16()
                    ),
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
        return Ok(
            inspect_openconnector(Some(format!("http://127.0.0.1:{target_port}/mcp"))).await,
        );
    }

    let Some(bin) = find_openconnector_binary() else {
        return Ok(
            inspect_openconnector(Some(format!("http://127.0.0.1:{target_port}/mcp"))).await,
        );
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
    Ok(inspect_openconnector(Some(format!("http://127.0.0.1:{target_port}/mcp"))).await)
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

pub fn save_inbound_config_to_db(db: &Database, config: &InboundRouteConfig) -> Result<(), String> {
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
    constant_time_eq(
        expected_hex.as_bytes(),
        hex_sig.to_ascii_lowercase().as_bytes(),
    )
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
            let msg = payload
                .get("message")
                .or_else(|| payload.get("edited_message"))?;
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
            (format!("[来自 飞书]\n{clean}"), truncate_chars(clean, 60))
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
                let title = issue
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                let body = issue
                    .get("body")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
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
        let challenge = parsed
            .get("challenge")
            .and_then(Value::as_str)
            .unwrap_or("");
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
        Some(format!(
            "[{}] {}",
            channel.as_str(),
            truncate_chars(&summary, 28)
        )),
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
pub struct EmbeddedCatalogCredentialField {
    pub key: String,
    pub label: String,
    #[serde(default)]
    pub input_type: String,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub secret: bool,
    #[serde(default)]
    pub placeholder: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedCatalogAuthField {
    #[serde(rename = "type")]
    pub auth_type: String,
    pub label: String,
    pub placeholder: String,
    pub description: String,
    #[serde(default)]
    pub fields: Vec<EmbeddedCatalogCredentialField>,
}

const FEATURED_SERVICES: &[&str] = &[
    "github",
    "gmail",
    "google_calendar",
    "google_drive",
    "google_docs",
    "google_sheets",
    "notion",
    "slack",
    "linear",
    "figma",
    "telegram",
    "feishu",
    "lark",
    "dingtalk",
    "discord",
    "jira",
    "confluence",
    "airtable",
    "hubspot",
    "stripe",
    "supabase",
    "vercel",
    "cloudflare",
    "gitlab",
    "postgresql",
    "postgres",
];

fn featured_rank(service: &str) -> Option<usize> {
    let lower = service.to_ascii_lowercase();
    FEATURED_SERVICES.iter().position(|s| *s == lower)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedCatalogAction {
    pub id: String,
    pub name: String,
    pub description: String,
    pub operation_type: String,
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
    pub featured: bool,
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
    actions_cache: std::collections::HashMap<String, Vec<EmbeddedCatalogAction>>,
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
            actions_cache: std::collections::HashMap::new(),
        })
    })
}

pub(crate) fn resolve_phi_node_binary(app: &AppHandle) -> Option<PathBuf> {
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

pub(crate) fn resolve_embedded_sidecar_script(app: &AppHandle) -> Option<PathBuf> {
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

fn read_embedded_secrets(data_dir: &Path) -> Option<EmbeddedSecrets> {
    let path = data_dir.join(".phi-secrets.json");
    let raw = std::fs::read_to_string(path).ok()?;
    let val = serde_json::from_str::<Value>(&raw).ok()?;
    Some(EmbeddedSecrets {
        admin_token: val.get("adminToken")?.as_str()?.to_string(),
        runtime_token: val.get("runtimeToken")?.as_str()?.to_string(),
    })
}

fn embedded_spawn_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

async fn ensure_embedded_runtime(app: &AppHandle) -> Result<(u16, EmbeddedSecrets), String> {
    let data_dir = dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".phi")
        .join("open-connector");
    let port = EMBEDDED_OPENCONNECTOR_PORT;
    let health_url = format!("http://127.0.0.1:{port}/health");
    let _spawn_guard = embedded_spawn_lock().lock().await;
    if probe_http_url(&health_url).await.reachable {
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
    let node_bin =
        resolve_phi_node_binary(app).ok_or_else(|| "未找到内置 phi-node 运行时".to_string())?;
    let script = resolve_embedded_sidecar_script(app)
        .ok_or_else(|| "未找到内嵌 sidecar-connectors/src/server.mjs".to_string())?;
    let _ = std::fs::create_dir_all(&data_dir);
    let need_spawn = {
        let Ok(mut slot) = embedded_slot().lock() else {
            return Err("内嵌 OpenConnector 状态锁异常".into());
        };
        slot.child
            .as_mut()
            .is_none_or(|c| !matches!(c.try_wait(), Ok(None)))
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
    if let Ok(mut slot) = embedded_slot().lock() {
        if let Some(mut stale) = slot.child.take() {
            let _ = stale.kill();
            let _ = stale.wait();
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
        return Err(format!(
            "读取连接器目录返回 HTTP {}",
            resp.status().as_u16()
        ));
    }
    let raw_list: Vec<Value> = resp
        .json()
        .await
        .map_err(|e| format!("解析连接器目录 JSON 失败：{e}"))?;

    let mut actions_map: std::collections::HashMap<String, Vec<EmbeddedCatalogAction>> =
        std::collections::HashMap::new();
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
                            fields: a
                                .get("fields")
                                .and_then(Value::as_array)
                                .map(|farr| {
                                    farr.iter()
                                        .filter_map(|f| {
                                            let key = f.get("key")?.as_str()?.trim().to_string();
                                            if key.is_empty() {
                                                return None;
                                            }
                                            Some(EmbeddedCatalogCredentialField {
                                                label: f
                                                    .get("label")
                                                    .and_then(Value::as_str)
                                                    .unwrap_or(&key)
                                                    .to_string(),
                                                input_type: f
                                                    .get("inputType")
                                                    .and_then(Value::as_str)
                                                    .unwrap_or("text")
                                                    .to_string(),
                                                required: f
                                                    .get("required")
                                                    .and_then(Value::as_bool)
                                                    .unwrap_or(false),
                                                secret: f
                                                    .get("secret")
                                                    .and_then(Value::as_bool)
                                                    .unwrap_or(false),
                                                placeholder: f
                                                    .get("placeholder")
                                                    .and_then(Value::as_str)
                                                    .unwrap_or("")
                                                    .to_string(),
                                                description: f
                                                    .get("description")
                                                    .and_then(Value::as_str)
                                                    .unwrap_or("")
                                                    .to_string(),
                                                key,
                                            })
                                        })
                                        .collect()
                                })
                                .unwrap_or_default(),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let homepage_url = v
                .get("homepageUrl")
                .and_then(Value::as_str)
                .map(str::to_string);
            let action_list: Vec<EmbeddedCatalogAction> = v
                .get("actions")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|a| {
                            let id = a.get("id").and_then(Value::as_str)?.trim().to_string();
                            if id.is_empty() {
                                return None;
                            }
                            let name = a
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or(&id)
                                .to_string();
                            let description = a
                                .get("description")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            let operation_type = a
                                .get("operationType")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            Some(EmbeddedCatalogAction {
                                id,
                                name,
                                description,
                                operation_type,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let action_count = action_list.len();
            actions_map.insert(service.to_ascii_lowercase(), action_list);
            let featured = featured_rank(&service).is_some();
            Some(EmbeddedCatalogItem {
                service,
                display_name,
                categories,
                auth_types,
                auth,
                homepage_url,
                action_count,
                connected: false,
                featured,
            })
        })
        .collect();

    if let Ok(mut slot) = embedded_slot().lock() {
        slot.catalog_cache = Some(items.clone());
        slot.actions_cache = actions_map;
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
            // 免授权（no_auth）的公共工具只是虚拟条目，不算用户「已连接」的连接器
            let is_no_auth = entry
                .get("authType")
                .and_then(Value::as_str)
                .is_some_and(|t| t == "no_auth");
            if is_no_auth {
                continue;
            }
            if let Some(svc) = entry.get("service").and_then(Value::as_str) {
                set.insert(svc.to_string());
            }
        }
    }
    set
}

#[tauri::command]
pub async fn openconnector_provider_actions(
    app: AppHandle,
    service: String,
) -> Result<Vec<EmbeddedCatalogAction>, String> {
    let key = service.trim().to_ascii_lowercase();
    if key.is_empty() {
        return Ok(Vec::new());
    }
    if let Ok(slot) = embedded_slot().lock() {
        if let Some(list) = slot.actions_cache.get(&key) {
            return Ok(list.clone());
        }
    }
    let (port, secrets) = ensure_embedded_runtime(&app).await?;
    let _ = fetch_embedded_providers_cached(port, &secrets.admin_token).await?;
    let actions = embedded_slot()
        .lock()
        .ok()
        .and_then(|slot| slot.actions_cache.get(&key).cloned())
        .unwrap_or_default();
    Ok(actions)
}

#[tauri::command]
pub async fn openconnector_connect_credential(
    app: AppHandle,
    state: State<'_, AppState>,
    service: String,
    auth_type: String,
    values: std::collections::HashMap<String, String>,
) -> Result<String, String> {
    let svc = service.trim().to_ascii_lowercase();
    if svc.is_empty() {
        return Err("连接器标识不能为空".into());
    }
    let kind = auth_type.trim().to_ascii_lowercase();
    let (port, secrets) = ensure_embedded_runtime(&app).await?;
    let (route_segment, body) = match kind.as_str() {
        "api_key" => {
            let api_key = values
                .get("apiKey")
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            if api_key.is_empty() {
                return Err("请填写 API Key".into());
            }
            let mut extra = serde_json::Map::new();
            for (k, v) in &values {
                if k != "apiKey" && !v.trim().is_empty() {
                    extra.insert(k.clone(), Value::String(v.trim().to_string()));
                }
            }
            let mut payload = json!({ "apiKey": api_key });
            if !extra.is_empty() {
                payload["extra"] = Value::Object(extra);
            }
            ("api-key", payload)
        }
        "custom_credential" => {
            let mut clean = serde_json::Map::new();
            for (k, v) in &values {
                let trimmed = v.trim();
                if !trimmed.is_empty() {
                    clean.insert(k.clone(), Value::String(trimmed.to_string()));
                }
            }
            if clean.is_empty() {
                return Err("请至少填写一项凭证信息".into());
            }
            (
                "custom-credential",
                json!({ "values": Value::Object(clean) }),
            )
        }
        other => return Err(format!("不支持的凭证认证类型：{other}")),
    };

    let url = format!(
        "http://127.0.0.1:{port}/v1/connections/{}/connect/{route_segment}",
        percent_encode(&svc)
    );
    let client = build_connector_http_client(&url, Duration::from_secs(20))
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))?;
    let resp = client
        .post(&url)
        .header("Authorization", format!("Bearer {}", secrets.runtime_token))
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("连接内嵌 OpenConnector 失败：{e}"))?;
    let status = resp.status();
    let payload: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !status.is_success() || payload.get("success").and_then(Value::as_bool) == Some(false) {
        let msg = payload
            .get("message")
            .and_then(Value::as_str)
            .or_else(|| payload.get("error").and_then(Value::as_str))
            .unwrap_or("凭证校验未通过");
        return Err(format!("{msg} (HTTP {})", status.as_u16()));
    }
    // 仅记录不含明文 Token 的本机 loopback MCP 地址；runtime_token 由 bots/engine.rs 在内存中临时注入，绝不落盘到 SQLite 或外部 CLI 配置。
    let server = McpServer {
        id: format!("connector-{svc}"),
        name: svc.to_uppercase(),
        server: json!({
            "type": "http",
            "url": format!("http://127.0.0.1:{port}/mcp"),
        }),
        apps: McpApps::default(),
        description: Some("内嵌 OpenConnector 加密凭证".into()),
        homepage: Some(format!("http://127.0.0.1:{port}")),
        docs: None,
        tags: vec!["connector".into(), "embedded".into()],
    };
    crate::services::McpService::upsert_server(state.inner(), server)
        .map_err(|e| format!("凭证已保存，但挂载 MCP 失败：{e}"))?;
    Ok(format!("已连接 {svc}，凭证已加密保存并自动挂载到 Bot MCP"))
}

#[tauri::command]
pub async fn openconnector_ensure_embedded(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<EmbeddedCatalogPage, String> {
    openconnector_catalog(app, state, None, None, Some(0), Some(36)).await
}

#[tauri::command]
pub async fn openconnector_catalog(
    app: AppHandle,
    state: State<'_, AppState>,
    query: Option<String>,
    filter: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<EmbeddedCatalogPage, String> {
    let (port, secrets) = ensure_embedded_runtime(&app).await?;
    let origin = format!("http://127.0.0.1:{port}");
    let mcp_url = format!("{origin}/mcp");

    let mut all_items = fetch_embedded_providers_cached(port, &secrets.admin_token).await?;
    let mut connected_set = fetch_embedded_connected_services(port, &secrets.runtime_token).await;
    // 合并通过 PHI OAuth Broker 托管池（如 Composio）已授权完成的连接器，并确保自动挂载为可调用的 MCP 服务
    let pool_connected = load_pool_connected_services(state.db.as_ref());
    let existing_mcp_ids: HashSet<String> = state
        .db
        .get_all_mcp_servers()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    for svc in &pool_connected {
        let server_id = format!("connector-{svc}");
        if !existing_mcp_ids.contains(&server_id) {
            let _ = ensure_pool_mcp_server_registered(
                state.inner(),
                svc,
                DEFAULT_OAUTH_BROKER_ORIGIN,
                None,
            );
        }
    }
    connected_set.extend(pool_connected);
    // 合并通过本机 gh / 手动 MCP 已连接的 connector-* 条目（如 GitHub 复用 gh）
    if let Ok(mcp_map) = state.db.get_all_mcp_servers() {
        for id in mcp_map.keys() {
            if let Some(svc) = id.strip_prefix("connector-") {
                if !svc.trim().is_empty() {
                    connected_set.insert(svc.trim().to_ascii_lowercase());
                }
            }
        }
    }

    let mut connected_count = 0usize;
    for item in &mut all_items {
        item.connected = connected_set.contains(&item.service);
        if item.connected {
            connected_count += 1;
        }
    }

    let q = query.unwrap_or_default().trim().to_ascii_lowercase();
    let f = filter
        .unwrap_or_else(|| "all".into())
        .trim()
        .to_ascii_lowercase();

    let mut filtered: Vec<EmbeddedCatalogItem> = all_items
        .iter()
        .filter(|item| {
            let passes_filter = match f.as_str() {
                "featured" => item.featured,
                "connected" => item.connected,
                "no_auth" => item.auth_types.iter().any(|t| t == "no_auth"),
                "api_key" => item.auth_types.iter().any(|t| t == "api_key"),
                "oauth2" | "oauth" => item.auth_types.iter().any(|t| t.contains("oauth")),
                _ => true,
            };
            if !passes_filter {
                return false;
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

    // 高频精选连接器永远排在全量列表最前面（其余保持字母序）
    filtered.sort_by(
        |a, b| match (featured_rank(&a.service), featured_rank(&b.service)) {
            (Some(ra), Some(rb)) => ra.cmp(&rb),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => a
                .display_name
                .to_ascii_lowercase()
                .cmp(&b.display_name.to_ascii_lowercase()),
        },
    );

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

// ------------------------------------------------------------------ 免 Token 一键连接（gh CLI / OAuth Broker / DCR）

const DEFAULT_OAUTH_BROKER_ORIGIN: &str = "https://phi-oauth.semibot.ai";
const POOL_CONNECTED_SETTINGS_KEY: &str = "connector_pool_connected";

fn load_pool_connected_services(db: &Database) -> HashSet<String> {
    db.get_setting(POOL_CONNECTED_SETTINGS_KEY)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
        .map(|list| list.into_iter().collect())
        .unwrap_or_default()
}

fn record_pool_connected_service(db: &Database, service: &str) {
    let mut set = load_pool_connected_services(db);
    let clean = service.trim().to_ascii_lowercase();
    if clean.is_empty() {
        return;
    }
    set.insert(clean);
    let mut list: Vec<String> = set.into_iter().collect();
    list.sort();
    if let Ok(raw) = serde_json::to_string(&list) {
        let _ = db.set_setting(POOL_CONNECTED_SETTINGS_KEY, &raw);
    }
}

/// 仅在内存中读取当前内嵌 OpenConnector 的 loopback 端口与 runtime_token，绝不序列化到磁盘配置。
pub(crate) fn embedded_runtime_credentials() -> Option<(u16, String)> {
    let slot = embedded_slot().lock().ok()?;
    let token = slot.secrets.as_ref().map(|s| s.runtime_token.clone())?;
    Some((slot.port, token))
}

pub(crate) fn remove_pool_connected_service(db: &Database, service: &str) {
    let mut set = load_pool_connected_services(db);
    let clean = service.trim().to_ascii_lowercase();
    if !set.remove(&clean) {
        return;
    }
    let mut list: Vec<String> = set.into_iter().collect();
    list.sort();
    if let Ok(raw) = serde_json::to_string(&list) {
        let _ = db.set_setting(POOL_CONNECTED_SETTINGS_KEY, &raw);
    }
}

/// 将 Composio 托管池已授权的连接器注册为标准 Streamable HTTP MCP Server，
/// 并同步写入 Antigravity / Claude / Codex / Gemini 配置，让 Bot 可直接发现并调用工具。
fn ensure_pool_mcp_server_registered(
    state: &AppState,
    service: &str,
    broker_origin: &str,
    apps: Option<McpApps>,
) -> Result<(), String> {
    let clean = service.trim().to_ascii_lowercase();
    if clean.is_empty() {
        return Ok(());
    }
    let server_id = format!("connector-{clean}");
    // 保留非托管池来源的已有条目（例如 GitHub 复用本机 gh CLI 的 stdio 配置）
    if let Ok(existing) = state.db.get_all_mcp_servers() {
        if let Some(prev) = existing.get(&server_id) {
            if !prev.tags.iter().any(|t| t == "pool") {
                return Ok(());
            }
        }
    }
    let origin = broker_origin.trim().trim_end_matches('/');
    let mcp_url = format!(
        "{origin}/pool/composio/{}/mcp?entity_id=phi-desktop",
        percent_encode(&clean)
    );
    let display_name = {
        let mut chars = clean.chars();
        match chars.next() {
            Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
            None => clean.clone(),
        }
    };
    let server = McpServer {
        id: server_id,
        name: display_name,
        server: json!({
            "type": "http",
            "url": mcp_url,
        }),
        apps: apps.unwrap_or_else(default_mcp_apps),
        description: Some("已通过 PHI 托管 OAuth 池接入，支持 Bot 直接调用工具".into()),
        homepage: Some(origin.to_string()),
        docs: None,
        tags: vec!["connector".into(), "oauth".into(), "pool".into()],
    };
    crate::services::McpService::upsert_server(state, server)
        .map_err(|e| format!("注册连接器 MCP 服务失败：{e}"))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GhAuthStatus {
    pub installed: bool,
    pub logged_in: bool,
    pub account: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthStartResult {
    pub started: bool,
    pub auth_url: Option<String>,
    pub callback_url: Option<String>,
    pub mode: String,
    pub message: String,
}

pub(crate) fn find_gh_binary() -> Option<PathBuf> {
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            for name in ["gh", "gh.exe"] {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    for abs in ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"] {
        let p = PathBuf::from(abs);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

fn read_gh_account(gh_bin: &PathBuf) -> Option<String> {
    let output = Command::new(gh_bin)
        .args(["api", "user", "--jq", ".login"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let login = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!login.is_empty()).then_some(login)
}

fn read_gh_token(gh_bin: &PathBuf) -> Result<String, String> {
    let output = Command::new(gh_bin)
        .args(["auth", "token"])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("执行 gh auth token 失败：{e}"))?;
    if !output.status.success() {
        return Err("本机 gh 尚未登录，请先在终端运行 `gh auth login`".into());
    }
    let token = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if token.is_empty() {
        return Err("未能从 gh 读取到有效 Token".into());
    }
    Ok(token)
}

fn validate_oauth_endpoint(raw: &str) -> Result<String, String> {
    let checked = validate_http_url(raw)?;
    let parsed = url::Url::parse(&checked).map_err(|_| "URL 格式无效".to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("OAuth 端点不允许包含用户名或密码".into());
    }
    let host = parsed.host_str().unwrap_or_default();
    let host_unbracketed = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    let is_loopback = host_unbracketed.eq_ignore_ascii_case("localhost")
        || host_unbracketed
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    if parsed.scheme() != "https" && !is_loopback {
        return Err("非本地 OAuth 端点必须使用 https://".into());
    }
    Ok(checked)
}

fn escape_html(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

async fn probe_broker_pool(origin: &str, prov: &str) -> Result<Option<String>, String> {
    let health_url = format!("{origin}/health");
    let Ok(client) = build_connector_http_client(&health_url, PROBE_TIMEOUT) else {
        return Ok(None);
    };
    let resp = client.get(&health_url).send().await.map_err(|_| {
        format!("无法连接 OAuth Broker（{origin}），请确认 Worker 已部署并绑定域名。")
    })?;
    let Ok(val) = resp.json::<Value>().await else {
        return Ok(None);
    };
    let configured_direct = val
        .get("configuredProviders")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().any(|v| v.as_str() == Some(prov)))
        .unwrap_or(false);
    if configured_direct {
        return Ok(None);
    }
    if let Some(pool) = val
        .get("configuredPools")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(Value::as_str)
    {
        return Ok(Some(pool.to_string()));
    }
    Err(format!(
        "OAuth Broker ({origin}) 在线，但尚未配置 {prov} 的自建密钥或上游托管池（Composio/Pipedream）。"
    ))
}

fn open_system_browser(url: &str) -> Result<(), String> {
    let url = validate_http_url(url)?;
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("打开浏览器失败：{e}"))?;
        Ok(())
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", &url])
            .spawn()
            .map_err(|e| format!("打开浏览器失败：{e}"))?;
        Ok(())
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        Command::new("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("打开浏览器失败：{e}"))?;
        Ok(())
    }
}

fn random_hex(bytes: usize) -> String {
    let mut out = String::with_capacity(bytes * 2);
    while out.len() < bytes * 2 {
        out.push_str(&uuid::Uuid::new_v4().simple().to_string());
    }
    out.truncate(bytes * 2);
    out
}

pub fn base64_url_encode(input: &[u8]) -> String {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    URL_SAFE_NO_PAD.encode(input)
}

pub fn build_pkce_pair() -> (String, String) {
    let verifier = random_hex(32);
    let mut hasher = Sha256::new();
    hasher.update(verifier.as_bytes());
    let challenge = base64_url_encode(&hasher.finalize());
    (verifier, challenge)
}

fn percent_encode(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() * 2);
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn default_mcp_apps() -> McpApps {
    McpApps {
        claude: true,
        codex: true,
        gemini: true,
        antigravity: true,
        ..Default::default()
    }
}

#[tauri::command]
pub async fn connector_detect_gh_auth() -> Result<GhAuthStatus, String> {
    let Some(gh_bin) = find_gh_binary() else {
        return Ok(GhAuthStatus {
            installed: false,
            logged_in: false,
            account: None,
        });
    };
    let token_ok = read_gh_token(&gh_bin).is_ok();
    let account = if token_ok {
        read_gh_account(&gh_bin)
    } else {
        None
    };
    Ok(GhAuthStatus {
        installed: true,
        logged_in: token_ok,
        account,
    })
}

/// 一键复用本机 `gh auth token` 连接 GitHub MCP，Token 绝不返回给前端。
#[tauri::command]
pub async fn connector_connect_github_via_gh(
    state: State<'_, AppState>,
    apps: Option<McpApps>,
) -> Result<String, String> {
    let gh_bin = find_gh_binary()
        .ok_or_else(|| "未检测到本机 gh（GitHub CLI），请先安装或手动填写 Token".to_string())?;
    let token = read_gh_token(&gh_bin)?;
    let account = read_gh_account(&gh_bin).unwrap_or_else(|| "GitHub".to_string());

    let server_spec = if cfg!(target_os = "windows") {
        json!({
            "type": "stdio",
            "command": "cmd",
            "args": ["/c", "npx", "-y", "@modelcontextprotocol/server-github"],
            "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": token }
        })
    } else {
        json!({
            "type": "stdio",
            "command": "npx",
            "args": ["-y", "@modelcontextprotocol/server-github"],
            "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": token }
        })
    };

    let server = McpServer {
        id: "connector-github".to_string(),
        name: "GitHub".to_string(),
        server: server_spec,
        apps: apps.unwrap_or_else(default_mcp_apps),
        description: Some(format!("已复用本机 gh 登录态（{account}）")),
        homepage: Some("https://github.com/github/github-mcp-server".to_string()),
        docs: Some("https://github.com/github/github-mcp-server".to_string()),
        tags: vec!["connector".into(), "github".into(), "gh-cli".into()],
    };

    McpService::upsert_server(&state, server).map_err(|e| e.to_string())?;
    record_pool_connected_service(state.db.as_ref(), "github");
    Ok(account)
}

fn build_oauth_result_html(ok: bool, title: &str, detail: &str) -> Html<String> {
    let color = if ok { "#16a34a" } else { "#dc2626" };
    let title = escape_html(title);
    let detail = escape_html(detail);
    Html(format!(
        "<!doctype html><html lang='zh'><head><meta charset='utf-8'>\
         <meta http-equiv='Content-Security-Policy' content=\"default-src 'none'; style-src 'unsafe-inline'\">\
         <title>{title}</title></head>\
         <body style='font-family:-apple-system,sans-serif;background:#111;color:#eee;display:flex;align-items:center;justify-content:center;height:100vh;margin:0'>\
         <div style='max-width:420px;text-align:center;padding:32px;border:1px solid #333;border-radius:16px;background:#1a1a1d'>\
         <h2 style='margin:0 0 12px;color:{color}'>{title}</h2>\
         <p style='margin:0;color:#bbb;line-height:1.6'>{detail}</p>\
         <p style='margin:18px 0 0;font-size:12px;color:#777'>可以安全关闭此页面并返回 PHI。</p>\
         </div></body></html>"
    ))
}

#[derive(Deserialize)]
struct BrokerCallbackQuery {
    state: Option<String>,
    access_token: Option<String>,
    error: Option<String>,
}

/// 通过 PHI Cloudflare Worker OAuth Broker（默认 `https://oauth.phi.semibot.ai`）
/// 发起一键浏览器授权。
#[tauri::command]
pub async fn connector_oauth_broker_start(
    app: AppHandle,
    state: State<'_, AppState>,
    provider: String,
    broker_origin: Option<String>,
    apps: Option<McpApps>,
) -> Result<OAuthStartResult, String> {
    let prov = provider.trim().to_ascii_lowercase();
    if prov.is_empty()
        || !prov
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("无效的连接器标识".into());
    }
    let origin = broker_origin
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_OAUTH_BROKER_ORIGIN)
        .trim_end_matches('/')
        .to_string();
    validate_oauth_endpoint(&origin)?;

    let listener = tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .map_err(|e| format!("创建本地 OAuth 回调端口失败：{e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("读取本地端口失败：{e}"))?
        .port();
    let expected_state = random_hex(16);
    let callback_url = format!("http://127.0.0.1:{port}/callback");

    // 检查 Broker 是否在线：优先走自建 OAuth App，若未配置则自动回退到已激活的托管池（如 composio）
    let use_pool = match probe_broker_pool(&origin, &prov).await {
        Ok(pool) => pool,
        Err(message) => {
            return Ok(OAuthStartResult {
                started: false,
                auth_url: None,
                callback_url: None,
                mode: "broker".into(),
                message,
            });
        }
    };

    let (auth_mode, auth_url) = if let Some(ref pool) = use_pool {
        (
            format!("pool:{pool}"),
            format!(
                "{origin}/pool/{}/start?app={}&redirect={}&state={}",
                percent_encode(pool),
                percent_encode(&prov),
                percent_encode(&callback_url),
                percent_encode(&expected_state)
            ),
        )
    } else {
        (
            "broker".to_string(),
            format!(
                "{origin}/oauth/{}/start?redirect={}&state={}",
                percent_encode(&prov),
                percent_encode(&callback_url),
                percent_encode(&expected_state)
            ),
        )
    };

    let (done_tx, done_rx) = oneshot::channel::<()>();
    let done_slot = Arc::new(Mutex::new(Some(done_tx)));
    let app_state_db = state.db.clone();
    let chosen_apps = apps.unwrap_or_else(default_mcp_apps);
    let prov_for_cb = prov.clone();
    let origin_for_cb = origin.clone();
    let expected_state_cb = expected_state.clone();
    let use_pool_cb = use_pool.clone();
    let app_for_cb = app.clone();

    let router = Router::new().route(
        "/callback",
        get(move |AxumQuery(q): AxumQuery<BrokerCallbackQuery>| {
            let db = app_state_db.clone();
            let chosen_apps = chosen_apps.clone();
            let prov_name = prov_for_cb.clone();
            let origin_cb = origin_for_cb.clone();
            let exp_state = expected_state_cb.clone();
            let use_pool = use_pool_cb.clone();
            let app_handle = app_for_cb.clone();
            let done_slot = done_slot.clone();
            async move {
                let got_state = q.state.unwrap_or_default();
                if !constant_time_eq(got_state.as_bytes(), exp_state.as_bytes()) {
                    return build_oauth_result_html(false, "授权校验失败", "state 不匹配，已拦截本次回调。");
                }
                if let Ok(mut guard) = done_slot.lock() {
                    if let Some(tx) = guard.take() {
                        let _ = tx.send(());
                    }
                }
                if let Some(err) = q.error {
                    return build_oauth_result_html(false, "授权未完成", &format!("上游返回：{err}"));
                }
                let Some(token) = q.access_token.filter(|s| !s.trim().is_empty()) else {
                    if use_pool.is_some() {
                        record_pool_connected_service(db.as_ref(), &prov_name);
                        let app_state = app_handle.state::<AppState>();
                        let mount_res = ensure_pool_mcp_server_registered(
                            app_state.inner(),
                            &prov_name,
                            &origin_cb,
                            Some(chosen_apps.clone()),
                        );
                        let _ = app_handle.emit(
                            "connector-oauth-completed",
                            json!({ "service": prov_name, "mode": "pool", "mcpMounted": mount_res.is_ok() }),
                        );
                        let msg = match mount_res {
                            Ok(()) => format!("{prov_name} 已在托管 OAuth 池完成账号连接，并已自动挂载 MCP 工具供 Bot 调用。"),
                            Err(err) => format!("{prov_name} 已完成授权，但自动挂载 MCP 服务失败：{err}"),
                        };
                        return build_oauth_result_html(true, "授权完成", &msg);
                    }
                    return build_oauth_result_html(false, "未收到 Token", "Broker 未返回 access_token。");
                };
                let server_id = format!("connector-{prov_name}");
                let server_spec = match prov_name.as_str() {
                    "github" => {
                        #[cfg(target_os = "windows")]
                        let (cmd, args) = (
                            "cmd",
                            vec!["/c", "npx", "-y", "@modelcontextprotocol/server-github"],
                        );
                        #[cfg(not(target_os = "windows"))]
                        let (cmd, args) = (
                            "npx",
                            vec!["-y", "@modelcontextprotocol/server-github"],
                        );
                        json!({
                            "type": "stdio",
                            "command": cmd,
                            "args": args,
                            "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": token }
                        })
                    }
                    "linear" => json!({
                        "type": "http",
                        "url": "https://mcp.linear.app/mcp",
                        "headers": { "Authorization": format!("Bearer {token}") }
                    }),
                    _ => json!({
                        "type": "http",
                        "url": format!(
                            "{}/oauth/{}/mcp",
                            origin_cb.trim_end_matches('/'),
                            percent_encode(&prov_name)
                        ),
                        "headers": { "Authorization": format!("Bearer {token}") }
                    }),
                };
                let server = McpServer {
                    id: server_id,
                    name: prov_name.to_uppercase(),
                    server: server_spec,
                    apps: chosen_apps,
                    description: Some("已通过 PHI OAuth Broker 浏览器授权连接".into()),
                    homepage: Some(origin.clone()),
                    docs: None,
                    tags: vec!["connector".into(), "oauth".into()],
                };
                if let Err(e) = db.save_mcp_server(&server) {
                    return build_oauth_result_html(
                        false,
                        "保存连接器失败",
                        &format!("本地写入失败：{e}"),
                    );
                }
                record_pool_connected_service(db.as_ref(), &prov_name);
                let _ = app_handle.emit(
                    "connector-oauth-completed",
                    json!({ "service": prov_name, "mode": "broker" }),
                );
                build_oauth_result_html(
                    true,
                    "授权成功",
                    &format!("已将 {prov_name} 加密保存到本机 PHI，请回到连接器页面刷新查看。"),
                )
            }
        }),
    );

    tokio::spawn(async move {
        let srv = axum::serve(listener, router).with_graceful_shutdown(async move {
            let _ = tokio::time::timeout(Duration::from_secs(180), done_rx).await;
        });
        let _ = srv.await;
    });

    open_system_browser(&auth_url)?;
    Ok(OAuthStartResult {
        started: true,
        auth_url: Some(auth_url),
        callback_url: Some(callback_url),
        mode: auth_mode,
        message: format!("已打开浏览器进行 {prov} 授权，完成后自动回传到本机 PHI。"),
    })
}

/// 标准 Remote MCP OAuth 2.1（Dynamic Client Registration + PKCE S256）浏览器直登。
/// 无需云端中转、无需用户申请 Client ID。
#[tauri::command]
pub async fn connector_mcp_dcr_oauth_start(
    state: State<'_, AppState>,
    connector_id: String,
    mcp_url: String,
    apps: Option<McpApps>,
) -> Result<OAuthStartResult, String> {
    if !connector_id.starts_with("connector-")
        || connector_id.len() <= "connector-".len()
        || !connector_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("无效的连接器 ID（必须以 connector- 开头）".into());
    }
    let checked = validate_oauth_endpoint(&mcp_url)?;
    let parsed_origin =
        url::Url::parse(&checked).map_err(|_| "无法解析 MCP URL 域名".to_string())?;
    let host = parsed_origin
        .host_str()
        .ok_or_else(|| "无法解析 MCP URL 域名".to_string())?;
    let origin = match parsed_origin.port() {
        Some(port) => format!("{}://{host}:{port}", parsed_origin.scheme()),
        None => format!("{}://{host}", parsed_origin.scheme()),
    };

    let client = build_connector_http_client(&checked, Duration::from_secs(6))
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))?;

    // 探测 /.well-known/oauth-authorization-server
    let meta_url = format!("{origin}/.well-known/oauth-authorization-server");
    let meta_resp = client
        .get(&meta_url)
        .send()
        .await
        .map_err(|e| format!("探测 OAuth 元数据失败：{e}"))?;
    if !meta_resp.status().is_success() {
        return Ok(OAuthStartResult {
            started: false,
            auth_url: None,
            callback_url: None,
            mode: "dcr".into(),
            message: format!(
                "{origin} 未暴露 /.well-known/oauth-authorization-server（HTTP {}），请改用 API Key 或 OAuth Broker。",
                meta_resp.status().as_u16()
            ),
        });
    }
    let meta: Value = meta_resp
        .json()
        .await
        .map_err(|e| format!("解析 OAuth 元数据失败：{e}"))?;
    let Some(auth_endpoint) = meta.get("authorization_endpoint").and_then(Value::as_str) else {
        return Ok(OAuthStartResult {
            started: false,
            auth_url: None,
            callback_url: None,
            mode: "dcr".into(),
            message: "该 MCP 服务未提供 authorization_endpoint".into(),
        });
    };
    let Some(token_endpoint) = meta.get("token_endpoint").and_then(Value::as_str) else {
        return Ok(OAuthStartResult {
            started: false,
            auth_url: None,
            callback_url: None,
            mode: "dcr".into(),
            message: "该 MCP 服务未提供 token_endpoint".into(),
        });
    };
    let Some(reg_endpoint) = meta.get("registration_endpoint").and_then(Value::as_str) else {
        return Ok(OAuthStartResult {
            started: false,
            auth_url: None,
            callback_url: None,
            mode: "dcr".into(),
            message: "该 MCP 服务不支持免注册 DCR（缺少 registration_endpoint）".into(),
        });
    };
    let auth_endpoint = validate_oauth_endpoint(auth_endpoint)?;
    let token_endpoint = validate_oauth_endpoint(token_endpoint)?;
    let reg_endpoint = validate_oauth_endpoint(reg_endpoint)?;

    let listener = tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .map_err(|e| format!("创建本地 OAuth 回调端口失败：{e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("读取本地端口失败：{e}"))?
        .port();
    let callback_url = format!("http://127.0.0.1:{port}/callback");

    // 动态注册客户端（DCR）
    let reg_resp = client
        .post(&reg_endpoint)
        .json(&json!({
            "client_name": "PHI Desktop",
            "redirect_uris": [callback_url],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none"
        }))
        .send()
        .await
        .map_err(|e| format!("DCR 注册客户端失败：{e}"))?;
    if !reg_resp.status().is_success() {
        return Ok(OAuthStartResult {
            started: false,
            auth_url: None,
            callback_url: None,
            mode: "dcr".into(),
            message: format!("DCR 注册返回 HTTP {}", reg_resp.status().as_u16()),
        });
    }
    let reg_val: Value = reg_resp
        .json()
        .await
        .map_err(|e| format!("解析 DCR 响应失败：{e}"))?;
    let Some(client_id) = reg_val.get("client_id").and_then(Value::as_str) else {
        return Ok(OAuthStartResult {
            started: false,
            auth_url: None,
            callback_url: None,
            mode: "dcr".into(),
            message: "DCR 响应缺少 client_id".into(),
        });
    };

    let (verifier, challenge) = build_pkce_pair();
    let expected_state = random_hex(16);
    let auth_url = format!(
        "{auth_endpoint}?response_type=code&client_id={}&redirect_uri={}&state={}&code_challenge={}&code_challenge_method=S256",
        percent_encode(client_id),
        percent_encode(&callback_url),
        percent_encode(&expected_state),
        percent_encode(&challenge),
    );

    #[derive(Deserialize)]
    struct DcrCallbackQuery {
        code: Option<String>,
        state: Option<String>,
        error: Option<String>,
    }

    let (done_tx, done_rx) = oneshot::channel::<()>();
    let done_slot = Arc::new(Mutex::new(Some(done_tx)));
    let db = state.db.clone();
    let chosen_apps = apps.unwrap_or_else(default_mcp_apps);
    let token_ep = token_endpoint.clone();
    let client_id_owned = client_id.to_string();
    let cb_url_owned = callback_url.clone();
    let cid_owned = connector_id.clone();
    let mcp_url_owned = checked.clone();
    let exp_state = expected_state.clone();

    let router = Router::new().route(
        "/callback",
        get(move |AxumQuery(q): AxumQuery<DcrCallbackQuery>| {
            let db = db.clone();
            let chosen_apps = chosen_apps.clone();
            let token_ep = token_ep.clone();
            let client_id_owned = client_id_owned.clone();
            let cb_url_owned = cb_url_owned.clone();
            let verifier = verifier.clone();
            let cid_owned = cid_owned.clone();
            let mcp_url_owned = mcp_url_owned.clone();
            let exp_state = exp_state.clone();
            let done_slot = done_slot.clone();
            async move {
                if !constant_time_eq(q.state.unwrap_or_default().as_bytes(), exp_state.as_bytes()) {
                    return build_oauth_result_html(false, "授权校验失败", "state 不匹配。");
                }
                if let Ok(mut guard) = done_slot.lock() {
                    if let Some(tx) = guard.take() {
                        let _ = tx.send(());
                    }
                }
                if let Some(err) = q.error {
                    return build_oauth_result_html(false, "授权取消或失败", &err);
                }
                let Some(code) = q.code else {
                    return build_oauth_result_html(false, "缺少授权码", "未收到 code 参数。");
                };
                let Ok(http) = build_connector_http_client(&token_ep, Duration::from_secs(10))
                else {
                    return build_oauth_result_html(
                        false,
                        "网络初始化失败",
                        "无法创建 HTTP 客户端。",
                    );
                };
                let form = [
                    ("grant_type", "authorization_code"),
                    ("code", code.as_str()),
                    ("redirect_uri", cb_url_owned.as_str()),
                    ("client_id", client_id_owned.as_str()),
                    ("code_verifier", verifier.as_str()),
                ];
                let Ok(resp) = http.post(&token_ep).form(&form).send().await else {
                    return build_oauth_result_html(
                        false,
                        "换取 Token 失败",
                        "请求 token_endpoint 失败。",
                    );
                };
                let Ok(val) = resp.json::<Value>().await else {
                    return build_oauth_result_html(
                        false,
                        "解析 Token 失败",
                        "上游返回非 JSON 响应。",
                    );
                };
                let Some(token) = val.get("access_token").and_then(Value::as_str) else {
                    return build_oauth_result_html(
                        false,
                        "未拿到 Token",
                        "上游未返回 access_token。",
                    );
                };
                let server = McpServer {
                    id: cid_owned.clone(),
                    name: cid_owned.replace("connector-", "").to_uppercase(),
                    server: json!({
                        "type": "http",
                        "url": mcp_url_owned,
                        "headers": { "Authorization": format!("Bearer {token}") }
                    }),
                    apps: chosen_apps,
                    description: Some("已通过 OAuth 2.1 (DCR + PKCE) 浏览器直登连接".into()),
                    homepage: Some(mcp_url_owned),
                    docs: None,
                    tags: vec!["connector".into(), "oauth".into(), "dcr".into()],
                };
                if let Err(e) = db.save_mcp_server(&server) {
                    return build_oauth_result_html(false, "保存失败", &format!("{e}"));
                }
                build_oauth_result_html(
                    true,
                    "授权成功",
                    "连接器已加密保存到本机 PHI，请回到应用刷新。",
                )
            }
        }),
    );

    tokio::spawn(async move {
        let srv = axum::serve(listener, router).with_graceful_shutdown(async move {
            let _ = tokio::time::timeout(Duration::from_secs(180), done_rx).await;
        });
        let _ = srv.await;
    });

    open_system_browser(&auth_url)?;
    Ok(OAuthStartResult {
        started: true,
        auth_url: Some(auth_url),
        callback_url: Some(callback_url),
        mode: "dcr".into(),
        message: "已打开浏览器进行 OAuth 2.1 (PKCE) 直登授权。".into(),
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
        assert!(validate_oauth_endpoint("https://auth.example.com/authorize").is_ok());
        assert!(validate_oauth_endpoint("http://127.0.0.1:8080/auth").is_ok());
        assert!(validate_oauth_endpoint("http://[::1]:8080/auth").is_ok());
        assert!(validate_oauth_endpoint("http://auth.example.com/authorize").is_err());
        assert!(validate_oauth_endpoint("https://user:pass@auth.example.com").is_err());
        let html = build_oauth_result_html(false, "<script>x</script>", "a&b\"c'd").0;
        assert!(!html.contains("<script>x</script>"));
        assert!(html.contains("&lt;script&gt;x&lt;/script&gt;"));
        assert!(html.contains("a&amp;b&quot;c&#39;d"));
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
    fn builds_valid_pkce_s256_pair() {
        let (verifier, challenge) = build_pkce_pair();
        assert!(verifier.len() >= 43);
        assert!(!challenge.contains('='));
        assert!(!challenge.contains('+'));
        assert!(!challenge.contains('/'));
        assert_ne!(verifier, challenge);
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
