//! PC 端共享协议重导出 + 桌面端专用远程响应 DTO。
//! 核心协议类型（`MESH_ALPN`、`NodePermissions`、`TrustedNode`、`MeshRequest`、
//! `MeshResponse`、`PairingPayload`、`WakeEvent` 等）统一来自 `phi_mesh_core::protocol`。

pub use phi_mesh_core::protocol::*;

use serde::{Deserialize, Serialize};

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
