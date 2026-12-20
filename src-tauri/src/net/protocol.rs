use serde::{Deserialize, Serialize};

/// QUIC ALPN 协议标识：仅 PHI 多机互联流量使用。
pub const MESH_ALPN: &[u8] = b"phi-mesh/1";

/// 控制面默认 Origin（仅用于 6 位码配对与公钥交换，零业务流量经过）。
pub const DEFAULT_NET_BROKER_ORIGIN: &str = "https://phi-net.semibot.ai";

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

#[derive(Clone, Debug, Serialize, Deserialize)]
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

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEngineCatalog {
    pub node_id: String,
    pub display_name: String,
    pub platform: String,
    pub ok: bool,
    pub engines: Vec<crate::bots::domain::EngineCatalogEntry>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBotInvokeResult {
    pub node_id: String,
    pub node_name: String,
    pub engine_id: String,
    pub model: String,
    pub text: String,
    pub elapsed_ms: i64,
    #[serde(default)]
    pub thread_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkspaceItem {
    pub node_id: String,
    pub node_name: String,
    pub root: String,
    pub name: String,
    pub portable_key: String,
    pub open_tasks: usize,
    pub done_tasks: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkspaceList {
    pub node_id: String,
    pub display_name: String,
    pub ok: bool,
    pub workspaces: Vec<RemoteWorkspaceItem>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBotItem {
    pub node_id: String,
    pub node_name: String,
    pub id: String,
    pub name: String,
    pub avatar: String,
    pub app_id: String,
    pub description: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBotList {
    pub node_id: String,
    pub display_name: String,
    pub ok: bool,
    pub bots: Vec<RemoteBotItem>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteGroupItem {
    pub node_id: String,
    pub node_name: String,
    pub id: String,
    pub name: String,
    pub description: String,
    pub avatar: String,
    pub mode: String,
    pub member_bot_ids: Vec<String>,
    pub lead_bot_id: Option<String>,
    pub max_hops: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteGroupList {
    pub node_id: String,
    pub display_name: String,
    pub ok: bool,
    pub groups: Vec<RemoteGroupItem>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteGroupReply {
    pub id: String,
    pub sender_bot_id: Option<String>,
    pub sender_name: String,
    pub content: String,
    pub status: String,
    pub duration_ms: Option<i64>,
    pub hop_index: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteGroupSendResult {
    pub node_id: String,
    pub node_name: String,
    pub thread_id: String,
    pub replies: Vec<RemoteGroupReply>,
    pub awaiting_user: bool,
}
