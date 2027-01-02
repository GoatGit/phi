use crate::identity::encode_hex;
use crate::protocol::{
    is_allowed_broker_origin, NodePermissions, PairCreateResult, PairPollResult,
    PushTokenRegistration, TrustedNode, WakeEvent, WakeEventKind, DEFAULT_NET_BROKER_ORIGIN,
};
use iroh::SecretKey;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::time::Duration;

pub const HEADER_NODE_ID: &str = "X-PHI-Node-Id";
pub const HEADER_TIMESTAMP: &str = "X-PHI-Timestamp";
pub const HEADER_NONCE: &str = "X-PHI-Nonce";
pub const HEADER_SIGNATURE: &str = "X-PHI-Signature";

/// 构造 Worker 与客户端一致的 Ed25519 规范化待签名字符串。
pub fn canonical_request_string(
    method: &str,
    path_and_query: &str,
    timestamp_ms: i64,
    nonce: &str,
    body: &[u8],
) -> String {
    let body_hash = encode_hex(&Sha256::digest(body));
    format!(
        "{}\n{}\n{}\n{}\n{}",
        method.to_ascii_uppercase(),
        path_and_query,
        timestamp_ms,
        nonce,
        body_hash
    )
}

/// 使用节点 Ed25519 私钥生成 `/push/*` 控制面请求签名头。
pub fn sign_request_headers(
    signing_key: &SecretKey,
    method: &str,
    path_and_query: &str,
    body: &[u8],
    timestamp_ms: i64,
    nonce: &str,
) -> [(String, String); 4] {
    let canonical = canonical_request_string(method, path_and_query, timestamp_ms, nonce, body);
    let sig = signing_key.sign(canonical.as_bytes());
    [
        (HEADER_NODE_ID.to_string(), signing_key.public().to_string()),
        (HEADER_TIMESTAMP.to_string(), timestamp_ms.to_string()),
        (HEADER_NONCE.to_string(), nonce.to_string()),
        (HEADER_SIGNATURE.to_string(), encode_hex(&sig.to_bytes())),
    ]
}

fn apply_signature_headers(
    mut req: reqwest::RequestBuilder,
    signing_key: Option<&SecretKey>,
    method: &str,
    path_and_query: &str,
    body: &[u8],
) -> reqwest::RequestBuilder {
    if let Some(key) = signing_key {
        let ts = chrono::Utc::now().timestamp_millis();
        let nonce = uuid::Uuid::new_v4().simple().to_string();
        for (name, value) in sign_request_headers(key, method, path_and_query, body, ts, &nonce) {
            req = req.header(name, value);
        }
    }
    req
}

fn build_url_with_query(
    base: &str,
    path: &str,
    params: &[(&str, &str)],
) -> Result<(reqwest::Url, String), String> {
    let mut url = reqwest::Url::parse(&format!("{base}{path}"))
        .map_err(|e| format!("构造控制面地址失败：{e}"))?;
    if !params.is_empty() {
        let mut pairs = url.query_pairs_mut();
        for (k, v) in params {
            pairs.append_pair(k, v);
        }
    }
    let path_and_query = match url.query() {
        Some(q) if !q.is_empty() => format!("{}?{q}", url.path()),
        _ => url.path().to_string(),
    };
    Ok((url, path_and_query))
}

fn normalize_origin(origin: Option<&str>) -> String {
    origin
        .map(str::trim)
        .filter(|s| is_allowed_broker_origin(s))
        .map(|s| s.trim_end_matches('/').to_string())
        .unwrap_or_else(|| DEFAULT_NET_BROKER_ORIGIN.to_string())
}

pub const MAX_BROKER_RESPONSE_BYTES: usize = 64 * 1024;

/// 构造禁用自动重定向的 Broker HTTP 客户端，防止绕过源校验与跨源泄露签名请求头。
pub fn build_http_client(timeout: Duration) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("创建网络客户端失败：{e}"))
}

fn http_client() -> Result<reqwest::Client, String> {
    build_http_client(Duration::from_secs(15))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrokerNode {
    node_id: String,
    display_name: String,
    platform: String,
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
struct BrokerPairAcceptResp {
    ok: bool,
    peer: Option<BrokerNode>,
    error: Option<String>,
}

#[derive(Deserialize)]
struct BrokerPairPollResp {
    ok: bool,
    status: Option<String>,
    peer: Option<BrokerNode>,
    error: Option<String>,
}

#[derive(Deserialize)]
struct BrokerWakeResp {
    #[serde(rename = "eventId", default)]
    event_id: Option<String>,
    ok: bool,
    #[serde(default)]
    delivered: bool,
    #[serde(default)]
    reason: Option<String>,
    error: Option<String>,
}

#[derive(Deserialize)]
struct BrokerInboxResp {
    ok: bool,
    #[serde(default)]
    events: Vec<WakeEvent>,
    error: Option<String>,
}

/// 统一校验 Broker HTTP 状态、限制响应体大小并反序列化 JSON，避免 3xx/4xx/5xx 与超大响应引发 SSRF/OOM。
pub async fn read_broker_json<T: serde::de::DeserializeOwned>(
    mut resp: reqwest::Response,
    action: &str,
) -> Result<T, String> {
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("{action}失败（HTTP {status}）"));
    }
    if resp
        .content_length()
        .is_some_and(|len| len > MAX_BROKER_RESPONSE_BYTES as u64)
    {
        return Err(format!("{action}响应过大"));
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("读取{action}响应失败：{e}"))?
    {
        if buf.len().saturating_add(chunk.len()) > MAX_BROKER_RESPONSE_BYTES {
            return Err(format!("{action}响应过大"));
        }
        buf.extend_from_slice(&chunk);
    }
    serde_json::from_slice::<T>(&buf).map_err(|e| format!("解析{action}响应失败：{e}"))
}

fn translate_broker_error(code: Option<&str>, fallback: &str) -> String {
    match code {
        Some("code_expired_or_not_found") => "配对码不存在或已过期".into(),
        Some("code_already_used") => "配对码已被使用".into(),
        Some("cannot_pair_with_self") => "不能与当前设备配对".into(),
        Some("rate_limited") => "请求过于频繁，请稍后再试".into(),
        Some("signature_required") => "控制面要求设备签名认证，请升级客户端".into(),
        Some("invalid_signature") | Some("invalid_node_key") => "设备签名校验失败".into(),
        Some("timestamp_out_of_range") => "设备时钟偏差过大，请校准系统时间后重试".into(),
        Some("replayed_nonce") => "请求已重放，请重试".into(),
        Some("node_id_mismatch") => "签名身份与目标节点不匹配".into(),
        Some(other) if !other.trim().is_empty() => other.to_string(),
        _ => fallback.to_string(),
    }
}

pub async fn pair_create(
    origin: Option<&str>,
    node_id: &str,
    display_name: &str,
    platform: &str,
) -> Result<PairCreateResult, String> {
    let base = normalize_origin(origin);
    let resp = http_client()?
        .post(format!("{base}/pair/create"))
        .json(&json!({
            "nodeId": node_id,
            "displayName": display_name,
            "platform": platform,
        }))
        .send()
        .await
        .map_err(|e| format!("连接配对服务失败：{e}"))?;
    let data: BrokerPairCreateResp = read_broker_json(resp, "配对").await?;
    if !data.ok {
        return Err(translate_broker_error(
            data.error.as_deref(),
            "生成配对码失败",
        ));
    }
    Ok(PairCreateResult {
        code: data
            .code
            .ok_or_else(|| "配对服务未返回配对码".to_string())?,
        expires_at: data.expires_at.unwrap_or(0),
        expires_in: data.expires_in.unwrap_or(60),
    })
}

pub async fn pair_accept(
    origin: Option<&str>,
    code: &str,
    node_id: &str,
    display_name: &str,
    platform: &str,
) -> Result<TrustedNode, String> {
    let clean_code = code.trim();
    if clean_code.len() != 6 || !clean_code.chars().all(|c| c.is_ascii_digit()) {
        return Err("请输入 6 位数字配对码".into());
    }
    let base = normalize_origin(origin);
    let resp = http_client()?
        .post(format!("{base}/pair/accept"))
        .json(&json!({
            "code": clean_code,
            "nodeId": node_id,
            "displayName": display_name,
            "platform": platform,
        }))
        .send()
        .await
        .map_err(|e| format!("连接配对服务失败：{e}"))?;
    let data: BrokerPairAcceptResp = read_broker_json(resp, "配对").await?;
    if !data.ok {
        return Err(translate_broker_error(data.error.as_deref(), "配对失败"));
    }
    let peer = data
        .peer
        .ok_or_else(|| "配对响应缺少对端信息".to_string())?;
    Ok(TrustedNode {
        node_id: peer.node_id,
        display_name: peer.display_name,
        platform: peer.platform,
        paired_at_ms: chrono::Utc::now().timestamp_millis(),
        permissions: NodePermissions::default(),
        last_seen_ms: Some(chrono::Utc::now().timestamp_millis()),
        last_rtt_ms: None,
        last_path: None,
    })
}

pub async fn pair_poll(
    origin: Option<&str>,
    code: &str,
    node_id: &str,
) -> Result<PairPollResult, String> {
    let base = normalize_origin(origin);
    let resp = http_client()?
        .get(format!("{base}/pair/poll"))
        .query(&[("code", code.trim()), ("nodeId", node_id.trim())])
        .send()
        .await
        .map_err(|e| format!("轮询配对状态失败：{e}"))?;
    let data: BrokerPairPollResp = read_broker_json(resp, "轮询配对").await?;
    if !data.ok {
        return Err(translate_broker_error(
            data.error.as_deref(),
            "轮询配对失败",
        ));
    }
    let status = data.status.unwrap_or_else(|| "expired".into());
    let peer = data.peer.map(|p| TrustedNode {
        node_id: p.node_id,
        display_name: p.display_name,
        platform: p.platform,
        paired_at_ms: chrono::Utc::now().timestamp_millis(),
        permissions: NodePermissions::default(),
        last_seen_ms: Some(chrono::Utc::now().timestamp_millis()),
        last_rtt_ms: None,
        last_path: None,
    });
    Ok(PairPollResult { status, peer })
}

/// 注册移动端推送令牌（仅保存无正文唤醒投递所需的 device token）。
pub async fn register_push_token(
    origin: Option<&str>,
    reg: &PushTokenRegistration,
    signing_key: Option<&SecretKey>,
) -> Result<(), String> {
    let base = normalize_origin(origin);
    let path = "/push/register";
    let body = serde_json::to_vec(reg).map_err(|e| format!("序列化推送注册失败：{e}"))?;
    let req = http_client()?
        .post(format!("{base}{path}"))
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body.clone());
    let resp = apply_signature_headers(req, signing_key, "POST", path, &body)
        .send()
        .await
        .map_err(|e| format!("注册推送令牌失败：{e}"))?;
    let val: serde_json::Value = read_broker_json(resp, "推送注册").await?;
    if val.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return Err(translate_broker_error(
            val.get("error").and_then(|v| v.as_str()),
            "注册推送令牌失败",
        ));
    }
    Ok(())
}

/// 注销移动端推送令牌（用户关闭零正文唤醒通知时清理控制面绑定）。
pub async fn unregister_push_token(
    origin: Option<&str>,
    node_id: &str,
    signing_key: Option<&SecretKey>,
) -> Result<(), String> {
    let base = normalize_origin(origin);
    let (url, path_and_query) =
        build_url_with_query(&base, "/push/register", &[("nodeId", node_id.trim())])?;
    let req = http_client()?.delete(url);
    let resp = apply_signature_headers(req, signing_key, "DELETE", &path_and_query, b"")
        .send()
        .await
        .map_err(|e| format!("注销推送令牌失败：{e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("注销推送令牌失败（HTTP {status}）"));
    }
    let val: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("解析推送注销响应失败：{e}"))?;
    if val.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return Err(val
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("注销推送令牌失败")
            .to_string());
    }
    Ok(())
}

/// 向已配对手机发送零正文唤醒信号（严禁携带任何消息正文、代码或密钥）。
pub async fn send_wake_signal(
    origin: Option<&str>,
    from_node_id: &str,
    target_node_id: &str,
    kind: WakeEventKind,
    signing_key: Option<&SecretKey>,
) -> Result<(bool, Option<String>), String> {
    send_wake_with_id(origin, from_node_id, target_node_id, kind, signing_key)
        .await
        .map(|(ok, reason, _)| (ok, reason))
}

pub async fn send_wake_with_id(
    origin: Option<&str>,
    from_node_id: &str,
    target_node_id: &str,
    kind: WakeEventKind,
    signing_key: Option<&SecretKey>,
) -> Result<(bool, Option<String>, Option<String>), String> {
    let base = normalize_origin(origin);
    let path = "/push/wake";
    let body = serde_json::to_vec(&json!({
        "fromNodeId": from_node_id,
        "targetNodeId": target_node_id,
        "kind": kind,
    }))
    .map_err(|e| format!("序列化唤醒信号失败：{e}"))?;
    let req = http_client()?
        .post(format!("{base}{path}"))
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body.clone());
    let resp = apply_signature_headers(req, signing_key, "POST", path, &body)
        .send()
        .await
        .map_err(|e| format!("发送唤醒信号失败：{e}"))?;
    let data: BrokerWakeResp = read_broker_json(resp, "唤醒").await?;
    if !data.ok {
        return Err(translate_broker_error(
            data.error.as_deref(),
            "发送唤醒信号失败",
        ));
    }
    Ok((data.delivered, data.reason, data.event_id))
}

/// 拉取并消费目标设备的待处理无正文唤醒事件（回前台/无 APNs 环境降级兜底）。
pub async fn poll_wake_inbox(
    origin: Option<&str>,
    node_id: &str,
    signing_key: Option<&SecretKey>,
) -> Result<Vec<WakeEvent>, String> {
    let base = normalize_origin(origin);
    let (url, path_and_query) =
        build_url_with_query(&base, "/push/inbox", &[("nodeId", node_id.trim())])?;
    let req = http_client()?.get(url);
    let resp = apply_signature_headers(req, signing_key, "GET", &path_and_query, b"")
        .send()
        .await
        .map_err(|e| format!("拉取唤醒队列失败：{e}"))?;
    let data: BrokerInboxResp = read_broker_json(resp, "唤醒队列").await?;
    if !data.ok {
        return Err(translate_broker_error(
            data.error.as_deref(),
            "拉取唤醒队列失败",
        ));
    }
    Ok(data.events)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::decode_hex_32;

    #[test]
    fn sign_request_headers_verify_with_public_key() {
        let key = SecretKey::from_bytes(&[7u8; 32]);
        let body = br#"{"fromNodeId":"a","targetNodeId":"b","kind":"await_user"}"#;
        let headers = sign_request_headers(
            &key,
            "POST",
            "/push/wake",
            body,
            1_700_000_000_000,
            "nonce1234567890abcdef",
        );
        assert_eq!(headers[0].0, HEADER_NODE_ID);
        assert_eq!(headers[0].1.len(), 64);
        assert_eq!(
            decode_hex_32(&headers[0].1).unwrap(),
            *key.public().as_bytes()
        );
        assert_eq!(headers[3].0, HEADER_SIGNATURE);
        assert_eq!(headers[3].1.len(), 128);

        let canonical = canonical_request_string(
            "POST",
            "/push/wake",
            1_700_000_000_000,
            "nonce1234567890abcdef",
            body,
        );
        let mut sig_bytes = [0u8; 64];
        for i in 0..64 {
            sig_bytes[i] = u8::from_str_radix(&headers[3].1[i * 2..i * 2 + 2], 16).unwrap();
        }
        let sig = iroh::Signature::from_bytes(&sig_bytes);
        assert!(key.public().verify(canonical.as_bytes(), &sig).is_ok());
        assert!(key.public().verify(b"tampered", &sig).is_err());
    }

    #[test]
    fn build_url_with_query_keeps_signed_path_and_wire_url_in_sync() {
        let (url, path_and_query) = build_url_with_query(
            "https://broker.example",
            "/push/inbox",
            &[("nodeId", "abc 123")],
        )
        .unwrap();
        assert_eq!(url.path(), "/push/inbox");
        assert_eq!(path_and_query, "/push/inbox?nodeId=abc+123");
    }

    #[tokio::test]
    async fn http_client_rejects_redirect_without_following_second_host() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let target_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_addr = target_listener.local_addr().unwrap();
        let target_hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = target_hits.clone();
        let target_task = tokio::spawn(async move {
            if let Ok((mut stream, _)) = target_listener.accept().await {
                hits_clone.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf).await;
                let _ = stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}")
                    .await;
            }
        });

        let redirect_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redirect_addr = redirect_listener.local_addr().unwrap();
        let redirect_task = tokio::spawn(async move {
            if let Ok((mut stream, _)) = redirect_listener.accept().await {
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf).await;
                let resp = format!(
                    "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{target_addr}/secret\r\nContent-Length: 0\r\n\r\n"
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        });

        let resp = http_client()
            .unwrap()
            .get(format!("http://{redirect_addr}/pair/poll"))
            .send()
            .await
            .expect("send");
        let parsed: Result<serde_json::Value, String> = read_broker_json(resp, "配对").await;
        assert!(parsed.is_err(), "redirect response must be rejected");
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            target_hits.load(Ordering::SeqCst),
            0,
            "second host must receive zero requests on redirect"
        );
        redirect_task.abort();
        target_task.abort();
    }

    #[tokio::test]
    async fn read_broker_json_rejects_oversized_response_body() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let big_body = format!("{{\"ok\":true,\"pad\":\"{}\"}}", "a".repeat(70 * 1024));
        let server_task = tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf).await;
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
                    big_body.len()
                );
                let _ = stream.write_all(header.as_bytes()).await;
                let _ = stream.write_all(big_body.as_bytes()).await;
            }
        });

        let resp = http_client()
            .unwrap()
            .get(format!("http://{addr}/pair/poll"))
            .send()
            .await
            .expect("send");
        let parsed: Result<serde_json::Value, String> = read_broker_json(resp, "配对").await;
        let err = parsed.expect_err("oversized body must be rejected");
        assert!(err.contains("过大"), "unexpected error: {err}");
        server_task.abort();
    }
}
