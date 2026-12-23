use crate::protocol::{
    is_allowed_broker_origin, NodePermissions, PairCreateResult, PairPollResult,
    PushTokenRegistration, TrustedNode, WakeEvent, WakeEventKind, DEFAULT_NET_BROKER_ORIGIN,
};
use serde::Deserialize;
use serde_json::json;
use std::time::Duration;

fn normalize_origin(origin: Option<&str>) -> String {
    origin
        .map(str::trim)
        .filter(|s| is_allowed_broker_origin(s))
        .map(|s| s.trim_end_matches('/').to_string())
        .unwrap_or_else(|| DEFAULT_NET_BROKER_ORIGIN.to_string())
}

fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("创建网络客户端失败：{e}"))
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

/// 统一校验 Broker HTTP 状态并反序列化 JSON，避免 4xx/5xx HTML/文本触发晦涩解析报错。
async fn read_broker_json<T: serde::de::DeserializeOwned>(
    resp: reqwest::Response,
    action: &str,
) -> Result<T, String> {
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("{action}失败（HTTP {status}）"));
    }
    resp.json::<T>()
        .await
        .map_err(|e| format!("解析{action}响应失败：{e}"))
}

fn translate_broker_error(code: Option<&str>, fallback: &str) -> String {
    match code {
        Some("code_expired_or_not_found") => "配对码不存在或已过期".into(),
        Some("code_already_used") => "配对码已被使用".into(),
        Some("cannot_pair_with_self") => "不能与当前设备配对".into(),
        Some("rate_limited") => "请求过于频繁，请稍后再试".into(),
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
        return Err(translate_broker_error(data.error.as_deref(), "生成配对码失败"));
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
    let peer = data.peer.ok_or_else(|| "配对响应缺少对端信息".to_string())?;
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
        return Err(translate_broker_error(data.error.as_deref(), "轮询配对失败"));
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
) -> Result<(), String> {
    let base = normalize_origin(origin);
    let resp = http_client()?
        .post(format!("{base}/push/register"))
        .json(reg)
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
pub async fn unregister_push_token(origin: Option<&str>, node_id: &str) -> Result<(), String> {
    let base = normalize_origin(origin);
    let resp = http_client()?
        .delete(format!("{base}/push/register"))
        .query(&[("nodeId", node_id.trim())])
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
) -> Result<(bool, Option<String>), String> {
    let base = normalize_origin(origin);
    let resp = http_client()?
        .post(format!("{base}/push/wake"))
        .json(&json!({
            "fromNodeId": from_node_id,
            "targetNodeId": target_node_id,
            "kind": kind,
        }))
        .send()
        .await
        .map_err(|e| format!("发送唤醒信号失败：{e}"))?;
    let data: BrokerWakeResp = read_broker_json(resp, "唤醒").await?;
    if !data.ok {
        return Err(translate_broker_error(data.error.as_deref(), "发送唤醒信号失败"));
    }
    Ok((data.delivered, data.reason))
}

/// 拉取并消费目标设备的待处理无正文唤醒事件（回前台/无 APNs 环境降级兜底）。
pub async fn poll_wake_inbox(
    origin: Option<&str>,
    node_id: &str,
) -> Result<Vec<WakeEvent>, String> {
    let base = normalize_origin(origin);
    let resp = http_client()?
        .get(format!("{base}/push/inbox"))
        .query(&[("nodeId", node_id.trim())])
        .send()
        .await
        .map_err(|e| format!("拉取唤醒队列失败：{e}"))?;
    let data: BrokerInboxResp = read_broker_json(resp, "唤醒队列").await?;
    if !data.ok {
        return Err(translate_broker_error(data.error.as_deref(), "拉取唤醒队列失败"));
    }
    Ok(data.events)
}
