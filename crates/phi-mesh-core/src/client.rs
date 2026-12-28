use crate::framing::{read_frame, write_frame};
use crate::identity::load_or_create_secret_key_in;
use crate::protocol::{MeshRequest, MeshResponse, PingResult, MESH_ALPN};
use crate::store::TrustStore;
use iroh::endpoint::{presets, Connection};
use iroh::{Endpoint, EndpointId};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

/// 探测 iroh QUIC 连接当前选中的路径是直连 UDP（direct）还是 Relay 中继（relay）。
pub fn detect_connection_path(conn: &Connection) -> String {
    let paths = conn.paths();
    if let Some(selected) = paths.iter().find(|p| p.is_selected()) {
        if selected.is_ip() {
            return "direct".to_string();
        }
        if selected.is_relay() {
            return "relay".to_string();
        }
    }
    "unknown".to_string()
}

/// 面向移动端的纯 `iroh` P2P 客户端：
/// 管理单一 `Endpoint`、连接池、前后台自动重连与 `phi-mesh/1` RPC 调用。
pub struct MeshClient {
    endpoint: Mutex<Option<Endpoint>>,
    node_id: Mutex<Option<String>>,
    last_error: Mutex<Option<String>>,
    pool: Mutex<HashMap<String, Connection>>,
    startup_lock: Mutex<()>,
}

/// 校验自定义 iroh-relay URL：仅允许 `https://` 或 loopback `http://`，且禁止内嵌凭证与控制字符。
pub fn validate_relay_url(raw: &str) -> Result<String, String> {
    if raw.chars().any(|c| c.is_control()) {
        return Err("Relay URL 包含非法控制字符".into());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Relay URL 不能为空".into());
    }
    let parsed = trimmed
        .parse::<iroh::RelayUrl>()
        .map_err(|e| format!("iroh Relay URL 无效：{e}"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Relay URL 不允许包含用户名或密码".into());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "Relay URL 缺少主机名".to_string())?;
    let host_unbracketed = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    let is_loopback = host_unbracketed.eq_ignore_ascii_case("localhost")
        || host_unbracketed
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    match parsed.scheme() {
        "https" => {}
        "http" if is_loopback => {}
        other => {
            return Err(format!(
                "Relay URL 仅支持 https:// 或本地回环 http://（当前：{other}）"
            ));
        }
    }
    Ok(trimmed.to_string())
}

/// 根据可选的自定义 URL 构造 `iroh::RelayMode`。
pub fn relay_mode_for_url(raw: Option<&str>) -> Result<iroh::RelayMode, String> {
    match raw {
        None => Ok(iroh::RelayMode::Default),
        Some(url) => {
            let valid = validate_relay_url(url)?;
            let relay_url = valid
                .parse::<iroh::RelayUrl>()
                .map_err(|e| format!("iroh Relay URL 无效：{e}"))?;
            Ok(iroh::RelayMode::Custom(iroh::RelayMap::from(relay_url)))
        }
    }
}

fn relay_mode_from_env() -> iroh::RelayMode {
    match std::env::var("PHI_MESH_RELAY_URL") {
        Ok(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return iroh::RelayMode::Default;
            }
            match relay_mode_for_url(Some(trimmed)) {
                Ok(mode) => mode,
                Err(err) => {
                    log::warn!("[phi-mesh-core] 忽略无效的 PHI_MESH_RELAY_URL：{err}");
                    iroh::RelayMode::Default
                }
            }
        }
        Err(_) => iroh::RelayMode::Default,
    }
}

impl Default for MeshClient {
    fn default() -> Self {
        Self::new()
    }
}

impl MeshClient {
    pub fn new() -> Self {
        Self {
            endpoint: Mutex::new(None),
            node_id: Mutex::new(None),
            last_error: Mutex::new(None),
            pool: Mutex::new(HashMap::new()),
            startup_lock: Mutex::new(()),
        }
    }

    pub async fn runtime_snapshot(&self) -> (bool, Option<String>, Option<String>) {
        let ep = self.endpoint.lock().await;
        let node_id = self.node_id.lock().await;
        let last_error = self.last_error.lock().await;
        (
            ep.as_ref().is_some_and(|e| !e.is_closed()),
            node_id.clone(),
            last_error.clone(),
        )
    }

    pub async fn ensure_started(&self, config_root: &Path) -> Result<String, String> {
        let _guard = self.startup_lock.lock().await;
        if let Some(id) = self.node_id.lock().await.clone() {
            let mut ep_guard = self.endpoint.lock().await;
            if let Some(ep) = ep_guard.as_ref() {
                if !ep.is_closed() {
                    return Ok(id);
                }
                *ep_guard = None;
                self.pool.lock().await.clear();
            }
        }
        let secret = load_or_create_secret_key_in(config_root)?;
        let relay_mode = relay_mode_from_env();
        let endpoint = match Endpoint::builder(presets::N0)
            .relay_mode(relay_mode)
            .secret_key(secret)
            .alpns(vec![MESH_ALPN.to_vec()])
            .bind()
            .await
        {
            Ok(ep) => ep,
            Err(e) => {
                let msg = format!("启动直连节点失败：{e}");
                *self.last_error.lock().await = Some(msg.clone());
                return Err(msg);
            }
        };
        let node_id = endpoint.id().to_string();
        *self.endpoint.lock().await = Some(endpoint);
        *self.node_id.lock().await = Some(node_id.clone());
        *self.last_error.lock().await = None;
        Ok(node_id)
    }

    /// App 从后台切回前台时清空可能已被系统挂起的旧连接。
    pub async fn reset_connections(&self) {
        let mut pool = self.pool.lock().await;
        for (_, conn) in pool.drain() {
            conn.close(0u32.into(), b"foreground-reconnect");
        }
    }

    pub async fn evict_peer(&self, target_node_id: &str) {
        let mut pool = self.pool.lock().await;
        if let Some(conn) = pool.remove(target_node_id.trim()) {
            conn.close(0u32.into(), b"revoked");
        }
    }

    async fn evict_if_same(&self, target_node_id: &str, stale: &Connection) {
        let mut pool = self.pool.lock().await;
        let key = target_node_id.trim();
        let matches = pool
            .get(key)
            .is_some_and(|cur| cur.stable_id() == stale.stable_id());
        if matches {
            if let Some(conn) = pool.remove(key) {
                conn.close(0u32.into(), b"stale-evict");
            }
        }
    }

    async fn get_connection(&self, target_node_id: &str) -> Result<(Connection, bool), String> {
        let target_clean = target_node_id.trim().to_string();
        if let Some(existing) = self.pool.lock().await.get(&target_clean).cloned() {
            if existing.close_reason().is_none() {
                return Ok((existing, true));
            }
            self.pool.lock().await.remove(&target_clean);
        }
        let endpoint = self
            .endpoint
            .lock()
            .await
            .clone()
            .ok_or_else(|| "直连节点尚未启动".to_string())?;
        let remote_id: EndpointId = target_clean
            .parse()
            .map_err(|_| "目标设备 ID 格式无效".to_string())?;
        let conn = tokio::time::timeout(
            Duration::from_secs(15),
            endpoint.connect(remote_id, MESH_ALPN),
        )
        .await
        .map_err(|_| "连接超时（请确认对方 PHI 已开启）".to_string())?
        .map_err(|e| format!("连接对方失败：{e}"))?;
        let mut pool = self.pool.lock().await;
        if let Some(existing) = pool.get(&target_clean).cloned() {
            if existing.close_reason().is_none() && existing.stable_id() != conn.stable_id() {
                conn.close(0u32.into(), b"duplicate");
                return Ok((existing, true));
            }
        }
        pool.insert(target_clean, conn.clone());
        Ok((conn, false))
    }

    async fn send_rpc_on_conn(
        conn: &Connection,
        req: &MeshRequest,
        timeout: Duration,
    ) -> Result<MeshResponse, (bool, String)> {
        let (mut send, mut recv) = tokio::time::timeout(timeout, conn.open_bi())
            .await
            .map_err(|_| (false, "打开远程流超时".to_string()))?
            .map_err(|e| (false, format!("打开远程流失败：{e}")))?;
        tokio::time::timeout(timeout, write_frame(&mut send, req))
            .await
            .map_err(|_| (true, "发送远程请求超时".to_string()))?
            .map_err(|e| (true, e))?;
        let _ = send.finish();
        let resp: MeshResponse = tokio::time::timeout(timeout, read_frame(&mut recv))
            .await
            .map_err(|_| (true, "等待远程响应超时".to_string()))?
            .map_err(|e| (true, e))?;
        Ok(resp)
    }

    pub async fn call_peer(
        &self,
        config_root: &Path,
        trust: &Arc<dyn TrustStore>,
        target_node_id: &str,
        op: &str,
        payload: Value,
        timeout: Duration,
    ) -> Result<MeshResponse, String> {
        let clean = target_node_id.trim();
        if !trust.is_trusted(clean) {
            return Err("目标设备不在已配对列表中".into());
        }
        self.ensure_started(config_root).await?;
        let req = MeshRequest {
            id: uuid::Uuid::new_v4().to_string(),
            op: op.to_string(),
            payload,
        };
        let (conn, reused_cached) = self.get_connection(clean).await?;
        match Self::send_rpc_on_conn(&conn, &req, timeout).await {
            Ok(resp) => Ok(resp),
            Err((request_sent, err_msg)) => {
                // 连接失效或超时时立即丢弃旧连接，避免桌面端重启后一直复用死连接
                self.evict_if_same(clean, &conn).await;
                if reused_cached && !request_sent {
                    let (fresh_conn, _) = self.get_connection(clean).await?;
                    match Self::send_rpc_on_conn(&fresh_conn, &req, timeout).await {
                        Ok(resp) => Ok(resp),
                        Err((_, retry_err)) => {
                            self.evict_if_same(clean, &fresh_conn).await;
                            Err(retry_err)
                        }
                    }
                } else {
                    Err(err_msg)
                }
            }
        }
    }

    pub async fn ping_peer(
        &self,
        config_root: &Path,
        trust: &Arc<dyn TrustStore>,
        target_node_id: &str,
    ) -> PingResult {
        let clean = target_node_id.trim();
        if !trust.is_trusted(clean) {
            return PingResult {
                node_id: target_node_id.to_string(),
                ok: false,
                rtt_ms: None,
                path: "unknown".into(),
                error: Some("目标设备不在已配对列表中".into()),
            };
        }
        if let Err(err) = self.ensure_started(config_root).await {
            return PingResult {
                node_id: target_node_id.to_string(),
                ok: false,
                rtt_ms: None,
                path: "unknown".into(),
                error: Some(err),
            };
        }
        let (conn, reused_cached) = match self.get_connection(clean).await {
            Ok(pair) => pair,
            Err(err) => {
                return PingResult {
                    node_id: target_node_id.to_string(),
                    ok: false,
                    rtt_ms: None,
                    path: "unknown".into(),
                    error: Some(err),
                };
            }
        };
        let req = MeshRequest {
            id: uuid::Uuid::new_v4().to_string(),
            op: crate::protocol::ops::NODE_PING.to_string(),
            payload: json!({}),
        };
        let started = Instant::now();
        let (final_conn, outcome) =
            match Self::send_rpc_on_conn(&conn, &req, Duration::from_secs(12)).await {
                Ok(resp) => (conn, Ok(resp)),
                Err((request_sent, err)) => {
                    self.evict_if_same(clean, &conn).await;
                    if reused_cached && !request_sent {
                        match self.get_connection(clean).await {
                            Ok((fresh_conn, _)) => {
                                let retry = Self::send_rpc_on_conn(
                                    &fresh_conn,
                                    &req,
                                    Duration::from_secs(12),
                                )
                                .await;
                                if retry.is_err() {
                                    self.evict_if_same(clean, &fresh_conn).await;
                                }
                                (fresh_conn, retry.map_err(|(_, e)| e))
                            }
                            Err(e) => (conn, Err(e)),
                        }
                    } else {
                        (conn, Err(err))
                    }
                }
            };
        match outcome {
            Ok(resp) if resp.ok => {
                let rtt = started.elapsed().as_millis() as u64;
                let path = detect_connection_path(&final_conn);
                let _ = trust.record_ping(target_node_id, rtt, &path);
                PingResult {
                    node_id: target_node_id.to_string(),
                    ok: true,
                    rtt_ms: Some(rtt),
                    path,
                    error: None,
                }
            }
            Ok(resp) => PingResult {
                node_id: target_node_id.to_string(),
                ok: false,
                rtt_ms: None,
                path: "unknown".into(),
                error: resp.error.or_else(|| Some("对端拒绝 ping".into())),
            },
            Err(err) => PingResult {
                node_id: target_node_id.to_string(),
                ok: false,
                rtt_ms: None,
                path: "unknown".into(),
                error: Some(err),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_relay_url_rejects_insecure_and_credentials() {
        assert!(validate_relay_url("https://relay.example.com").is_ok());
        assert!(validate_relay_url("http://127.0.0.1:3340").is_ok());
        assert!(validate_relay_url("http://[::1]:3340").is_ok());
        assert!(validate_relay_url("http://localhost:3340").is_ok());
        assert!(validate_relay_url("http://relay.example.com").is_err());
        assert!(validate_relay_url("https://user:pass@relay.example.com").is_err());
        assert!(validate_relay_url("https://relay.example.com/\n").is_err());
        assert!(validate_relay_url("ftp://relay.example.com").is_err());
        assert!(validate_relay_url("   ").is_err());
    }

    #[test]
    fn relay_mode_for_url_handles_none_and_custom() {
        assert!(matches!(
            relay_mode_for_url(None).unwrap(),
            iroh::RelayMode::Default
        ));
        assert!(matches!(
            relay_mode_for_url(Some("https://relay.example.com")).unwrap(),
            iroh::RelayMode::Custom(_)
        ));
        assert!(relay_mode_for_url(Some("http://relay.example.com")).is_err());
    }
}
