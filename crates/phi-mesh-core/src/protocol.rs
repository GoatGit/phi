use serde::{Deserialize, Serialize};

/// QUIC ALPN 协议标识：仅 PHI 多机与手机端互联流量使用。
pub const MESH_ALPN: &[u8] = b"phi-mesh/1";

/// 控制面默认 Origin（仅用于 6 位码配对、公钥交换与无正文唤醒信号，零业务流量经过）。
pub const DEFAULT_NET_BROKER_ORIGIN: &str = "https://phi-net.semibot.ai";

/// 单帧最大长度上限（4 MiB）。
pub const MAX_FRAME_LEN: usize = 4 * 1024 * 1024;

/// 跨桌面端与手机端共享的 Mesh RPC 操作名单一来源，防止两端字符串漂移。
pub mod ops {
    pub const NODE_HELLO: &str = "node.hello";
    pub const NODE_PING: &str = "node.ping";
    pub const ENGINE_LIST: &str = "engine.list";
    pub const BOT_LIST: &str = "bot.list";
    pub const BOT_INVOKE: &str = "bot.invoke";
    pub const BOT_DISTILL_TASK: &str = "bot.distill_task";
    pub const BOT_PROMOTE_TASK: &str = "bot.promote_task";
    pub const BOT_DISTILL_TASK_BATCH: &str = "bot.distill_task_batch";
    pub const BOT_PROMOTE_TASK_BATCH: &str = "bot.promote_task_batch";
    pub const GROUP_LIST: &str = "group.list";
    pub const GROUP_SEND: &str = "group.send";
    pub const RUN_CANCEL: &str = "run.cancel";
    pub const THREAD_LIST: &str = "thread.list";
    pub const THREAD_MESSAGES: &str = "thread.messages";
    pub const SKILL_LIST: &str = "skill.list";
    pub const CONNECTOR_LIST: &str = "connector.list";
    pub const WORKSPACE_LIST: &str = "workspace.list";
    pub const TASK_LIST: &str = "task.list";
    pub const TASK_CREATE: &str = "task.create";
    pub const TASK_UPDATE_STATUS: &str = "task.update_status";
    pub const TASK_READ: &str = "task.read";
    pub const TASK_DELETE: &str = "task.delete";
    pub const TASKSPEC_LIST: &str = "taskspec.list";
    pub const TASKSPEC_CREATE: &str = "taskspec.create";
    pub const TASKSPEC_TOGGLE: &str = "taskspec.toggle";
    pub const TASKSPEC_DELETE: &str = "taskspec.delete";
    pub const TASKSPEC_RUNS: &str = "taskspec.runs";
    pub const TASKSPEC_RESUME: &str = "taskspec.resume";
    pub const TASKSPEC_RUN: &str = "taskspec.run";
    pub const FS_LIST: &str = "fs.list";
    pub const FS_READ: &str = "fs.read";
    pub const ATTACHMENT_SAVE: &str = "attachment.save";
    pub const GIT_DIFF: &str = "git.diff";
    pub const GITHUB_LIST: &str = "github.list";
    pub const GITHUB_DETAIL: &str = "github.detail";
    pub const GITHUB_CI_LIST: &str = "github.ci_list";
    pub const GITHUB_CI_DETAIL: &str = "github.ci_detail";
    pub const TERMINAL_EXEC: &str = "terminal.exec";
    pub const TERMINAL_STREAM: &str = "terminal.stream";
    pub const TERMINAL_PTY: &str = "terminal.pty";
    pub const PTY_STDIN: &str = "pty.stdin";
    pub const PTY_CLOSE: &str = "pty.close";
}

/// 校验控制面 Broker Origin：仅允许 `https://`，或本地回环地址的 `http://`（防止明文降级）。
pub fn is_allowed_broker_origin(raw: &str) -> bool {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return false;
    }
    if let Some(rest) = trimmed.strip_prefix("https://") {
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
        return !authority.is_empty() && !authority.contains('@') && !authority.contains('\\');
    }
    if let Some(rest) = trimmed.strip_prefix("http://") {
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
        if authority.contains('@') || authority.contains('\\') {
            return false;
        }
        let host = if let Some(after) = authority.strip_prefix('[') {
            let Some((h, tail)) = after.split_once(']') else {
                return false;
            };
            if !tail.is_empty() {
                let Some(port) = tail.strip_prefix(':') else {
                    return false;
                };
                if port.is_empty() || !port.chars().all(|c| c.is_ascii_digit()) {
                    return false;
                }
            }
            h
        } else {
            authority.split(':').next().unwrap_or("")
        };
        return matches!(host, "localhost" | "127.0.0.1" | "::1");
    }
    false
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NodePermissions {
    #[serde(default = "default_true")]
    pub chat: bool,
    #[serde(default = "default_true")]
    pub tasks: bool,
    #[serde(default)]
    pub terminal: bool,
    #[serde(default)]
    pub connectors: bool,
}

fn default_true() -> bool {
    true
}

impl Default for NodePermissions {
    fn default() -> Self {
        Self {
            chat: true,
            tasks: true,
            terminal: false,
            connectors: false,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrustedNode {
    /// iroh 节点公钥（EndpointId 字符串）。
    pub node_id: String,
    pub display_name: String,
    pub platform: String,
    pub paired_at_ms: i64,
    #[serde(default)]
    pub permissions: NodePermissions,
    #[serde(default)]
    pub last_seen_ms: Option<i64>,
    #[serde(default)]
    pub last_rtt_ms: Option<u64>,
    #[serde(default)]
    pub last_path: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetStatus {
    pub running: bool,
    pub node_id: String,
    pub display_name: String,
    pub platform: String,
    pub broker_origin: String,
    pub trusted_count: usize,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairCreateResult {
    pub code: String,
    pub expires_at: i64,
    pub expires_in: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairPollResult {
    /// "pending" | "paired" | "expired"
    pub status: String,
    pub peer: Option<TrustedNode>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PingResult {
    pub node_id: String,
    pub ok: bool,
    pub rtt_ms: Option<u64>,
    /// "direct" | "relay" | "unknown"
    pub path: String,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshRequest {
    pub id: String,
    pub op: String,
    #[serde(default)]
    pub payload: serde_json::Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshResponse {
    pub id: String,
    pub ok: bool,
    #[serde(default)]
    pub payload: serde_json::Value,
    #[serde(default)]
    pub error: Option<String>,
}

/// 手机端扫码配对 URI 结构：`phi://pair?code=123456&origin=...&name=...`。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairingPayload {
    pub code: String,
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub node_id: Option<String>,
}

impl PairingPayload {
    /// 从纯 6 位数字配对码或 `phi://pair?...` 二维码 URI 中解析出配对参数。
    pub fn parse_input(input: &str) -> Result<Self, String> {
        let trimmed = input.trim();
        if trimmed.len() == 6 && trimmed.chars().all(|c| c.is_ascii_digit()) {
            return Ok(Self {
                code: trimmed.to_string(),
                origin: None,
                name: None,
                node_id: None,
            });
        }
        let rest = trimmed
            .strip_prefix("phi://pair?")
            .or_else(|| trimmed.strip_prefix("PHI://pair?"))
            .ok_or_else(|| "请输入 6 位数字配对码或扫描 PHI 配对二维码".to_string())?;

        let mut code: Option<String> = None;
        let mut origin: Option<String> = None;
        let mut name: Option<String> = None;
        let mut node_id: Option<String> = None;

        for pair in rest.split('&') {
            let Some((k, v)) = pair.split_once('=') else {
                continue;
            };
            let decoded = percent_decode(v);
            match k {
                "code" => code = Some(decoded.trim().to_string()),
                "origin" => {
                    let clean = decoded.trim().trim_end_matches('/');
                    if is_allowed_broker_origin(clean) {
                        origin = Some(clean.to_string());
                    }
                }
                "name" => {
                    let clean = decoded.trim();
                    if !clean.is_empty() {
                        name = Some(clean.to_string());
                    }
                }
                "node" | "nodeId" => {
                    let clean = decoded.trim();
                    if !clean.is_empty() {
                        node_id = Some(clean.to_string());
                    }
                }
                _ => {}
            }
        }

        let code = code
            .filter(|c| c.len() == 6 && c.chars().all(|ch| ch.is_ascii_digit()))
            .ok_or_else(|| "配对二维码缺少有效的 6 位配对码".to_string())?;

        Ok(Self {
            code,
            origin,
            name,
            node_id,
        })
    }

    /// 序列化为可编码到二维码的 `phi://pair?...` URI。
    pub fn to_uri(&self) -> String {
        let mut parts = vec![format!("code={}", percent_encode(&self.code))];
        if let Some(origin) = self.origin.as_deref().filter(|s| !s.trim().is_empty()) {
            parts.push(format!("origin={}", percent_encode(origin.trim())));
        }
        if let Some(name) = self.name.as_deref().filter(|s| !s.trim().is_empty()) {
            parts.push(format!("name={}", percent_encode(name.trim())));
        }
        if let Some(node_id) = self.node_id.as_deref().filter(|s| !s.trim().is_empty()) {
            parts.push(format!("node={}", percent_encode(node_id.trim())));
        }
        format!("phi://pair?{}", parts.join("&"))
    }
}

/// 零正文唤醒推送事件类型（绝不包含聊天正文、代码或密钥）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WakeEventKind {
    AwaitUser,
    TaskDone,
    TaskFailed,
    GroupReply,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WakeEvent {
    pub id: String,
    pub from_node_id: String,
    pub target_node_id: String,
    pub kind: WakeEventKind,
    pub created_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PushTokenRegistration {
    pub node_id: String,
    #[serde(default)]
    pub allowed_senders: Vec<PushSender>,
    /// "ios" | "android"
    pub platform: String,
    pub token: String,
}

/// A push registration carries only IDs and the two relevant notification permissions.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PushSender {
    pub node_id: String,
    pub chat: bool,
    pub tasks: bool,
}

impl From<TrustedNode> for PushSender {
    fn from(node: TrustedNode) -> Self {
        Self {
            node_id: node.node_id,
            chat: node.permissions.chat,
            tasks: node.permissions.tasks,
        }
    }
}

/// 判断文本是否包含 `[[AWAIT_USER]]` 确认信号。
pub fn has_await_user_signal(text: &str) -> bool {
    text.contains("[[AWAIT_USER]]")
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => {
                use std::fmt::Write;
                let _ = write!(&mut out, "%{byte:02X}");
            }
        }
    }
    out
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_payload_parses_six_digit_code() {
        let p = PairingPayload::parse_input(" 482910 ").expect("parse code");
        assert_eq!(p.code, "482910");
        assert!(p.origin.is_none());
    }

    #[test]
    fn pairing_payload_roundtrips_uri_with_unicode_name() {
        let original = PairingPayload {
            code: "019283".into(),
            origin: Some("https://phi-net.semibot.ai".into()),
            name: Some("杨的工作 Mac".into()),
            node_id: Some("abc123456789".into()),
        };
        let uri = original.to_uri();
        assert!(uri.starts_with("phi://pair?code=019283"));
        let parsed = PairingPayload::parse_input(&uri).expect("parse uri");
        assert_eq!(parsed, original);
    }

    #[test]
    fn pairing_payload_rejects_invalid_input() {
        assert!(PairingPayload::parse_input("12345").is_err());
        assert!(PairingPayload::parse_input("https://evil.test/?code=123456").is_err());
        assert!(PairingPayload::parse_input("phi://pair?code=abcdef").is_err());
    }

    #[test]
    fn broker_origin_allows_https_and_loopback_http_only() {
        assert!(is_allowed_broker_origin("https://phi-net.semibot.ai"));
        assert!(is_allowed_broker_origin("http://localhost:8787"));
        assert!(is_allowed_broker_origin("http://127.0.0.1:8787/"));
        assert!(is_allowed_broker_origin("http://[::1]:8787"));
        assert!(!is_allowed_broker_origin("http://[::1]garbage"));
        assert!(!is_allowed_broker_origin("http://127.0.0.1\\@evil.example"));
        assert!(!is_allowed_broker_origin("http://evil.example"));
        assert!(!is_allowed_broker_origin("http://127.0.0.1@evil.example"));
        assert!(!is_allowed_broker_origin("javascript:alert(1)"));
    }
}
