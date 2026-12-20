use super::identity::{current_platform, load_or_create_secret_key, local_display_name};
use super::protocol::{MeshRequest, MeshResponse, PingResult, MESH_ALPN};
use super::trust::{is_trusted, record_node_ping};
use crate::database::Database;
use iroh::endpoint::{presets, Connection};
use iroh::{Endpoint, EndpointId};
use serde_json::json;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

const MAX_FRAME_LEN: usize = 4 * 1024 * 1024;

#[derive(Default)]
struct MeshRuntimeState {
    endpoint: Option<Endpoint>,
    node_id: Option<String>,
    last_error: Option<String>,
}

fn runtime_slot() -> &'static Mutex<MeshRuntimeState> {
    static SLOT: OnceLock<Mutex<MeshRuntimeState>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(MeshRuntimeState::default()))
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
        let guard = runtime_slot().lock().await;
        if let (Some(_ep), Some(ref id)) = (&guard.endpoint, &guard.node_id) {
            return Ok(id.clone());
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
                    let _ = handle_connection(conn, db_inner).await;
                }
            });
        }
    });

    let mut guard = runtime_slot().lock().await;
    guard.endpoint = Some(endpoint);
    guard.node_id = Some(node_id.clone());
    guard.last_error = None;
    Ok(node_id)
}

async fn handle_connection(conn: Connection, _db: Arc<Database>) -> Result<(), String> {
    loop {
        let (mut send, mut recv) = conn
            .accept_bi()
            .await
            .map_err(|e| format!("accept_bi 结束：{e}"))?;
        let req = read_frame::<MeshRequest>(&mut recv).await?;
        let resp = match req.op.as_str() {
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
            other => MeshResponse {
                id: req.id,
                ok: false,
                payload: json!({}),
                error: Some(format!("unsupported-op:{other}")),
            },
        };
        write_frame(&mut send, &resp).await?;
        let _ = send.finish();
    }
}

pub async fn ping_peer(db: Arc<Database>, target_node_id: &str) -> PingResult {
    let target_clean = target_node_id.trim();
    if !is_trusted(db.as_ref(), target_clean) {
        return PingResult {
            node_id: target_clean.to_string(),
            ok: false,
            rtt_ms: None,
            path: "unknown".into(),
            error: Some("设备不在受信任列表中".into()),
        };
    }
    let endpoint = {
        if let Err(e) = ensure_started(db.clone()).await {
            return PingResult {
                node_id: target_clean.to_string(),
                ok: false,
                rtt_ms: None,
                path: "unknown".into(),
                error: Some(e),
            };
        }
        let guard = runtime_slot().lock().await;
        guard.endpoint.clone()
    };
    let Some(endpoint) = endpoint else {
        return PingResult {
            node_id: target_clean.to_string(),
            ok: false,
            rtt_ms: None,
            path: "unknown".into(),
            error: Some("P2P 节点未就绪".into()),
        };
    };
    let Ok(endpoint_id) = target_clean.parse::<EndpointId>() else {
        return PingResult {
            node_id: target_clean.to_string(),
            ok: false,
            rtt_ms: None,
            path: "unknown".into(),
            error: Some("节点 ID 格式无效".into()),
        };
    };

    let started = Instant::now();
    let connect_res = tokio::time::timeout(
        Duration::from_secs(12),
        endpoint.connect(endpoint_id, MESH_ALPN),
    )
    .await;
    let conn = match connect_res {
        Ok(Ok(c)) => c,
        Ok(Err(e)) => {
            return PingResult {
                node_id: target_clean.to_string(),
                ok: false,
                rtt_ms: None,
                path: "unknown".into(),
                error: Some(format!("连接失败：{e}")),
            };
        }
        Err(_) => {
            return PingResult {
                node_id: target_clean.to_string(),
                ok: false,
                rtt_ms: None,
                path: "unknown".into(),
                error: Some("连接超时，对方可能离线".into()),
            };
        }
    };

    let req = MeshRequest {
        id: uuid::Uuid::new_v4().to_string(),
        op: "node.ping".into(),
        payload: json!({}),
    };
    let rpc_res = tokio::time::timeout(Duration::from_secs(8), async {
        let (mut send, mut recv) = conn
            .open_bi()
            .await
            .map_err(|e| format!("打开流失败：{e}"))?;
        write_frame(&mut send, &req).await?;
        let _ = send.finish();
        read_frame::<MeshResponse>(&mut recv).await
    })
    .await;

    let rtt_ms = started.elapsed().as_millis() as u64;
    let path = "direct".to_string();
    conn.close(0u32.into(), b"ping-done");

    match rpc_res {
        Ok(Ok(resp)) if resp.ok => {
            let _ = record_node_ping(db.as_ref(), target_clean, rtt_ms, &path);
            PingResult {
                node_id: target_clean.to_string(),
                ok: true,
                rtt_ms: Some(rtt_ms),
                path,
                error: None,
            }
        }
        Ok(Ok(resp)) => PingResult {
            node_id: target_clean.to_string(),
            ok: false,
            rtt_ms: None,
            path: "unknown".into(),
            error: resp.error,
        },
        Ok(Err(e)) => PingResult {
            node_id: target_clean.to_string(),
            ok: false,
            rtt_ms: None,
            path: "unknown".into(),
            error: Some(e),
        },
        Err(_) => PingResult {
            node_id: target_clean.to_string(),
            ok: false,
            rtt_ms: None,
            path: "unknown".into(),
            error: Some("Ping 超时".into()),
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
