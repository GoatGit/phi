//! Persist admission before forwarding, settle every attempt, and finalize even
//! when a client drops the response body. Only usage envelopes stay in memory.
use super::{
    ingress::Identity,
    server::ProxyState,
    usage::{
        logger::{RequestLog, UsageLogger},
        parser::TokenUsage,
    },
    ProxyError,
};
use crate::proxy::usage::calculator::{CostCalculator, ModelPricing};
use crate::{
    ledger::{PriceSnapshot, RequestRecord, Usage},
    provider::Provider,
    Database,
};
use axum::{
    body::Body,
    extract::{Request, State},
    http::StatusCode,
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use futures::StreamExt;
use rust_decimal::Decimal;
use serde_json::Value;
use std::str::FromStr;
use std::sync::{atomic::Ordering, Arc, Mutex};

struct Active {
    db: Arc<Database>,
    id: String,
    app: String,
    app_handle: Option<tauri::AppHandle>,
    binding: Option<crate::access::Binding>,
    bot_id: Option<String>,
    attempt: Mutex<Option<u64>>,
    /// 记录已由 UsageReporter 标记为非 completed（incomplete/failed/interrupted）的 attempt，
    /// 防止外层响应体观察器在转换协议剥离 status 后把 usage_complete 覆写回 true。
    incomplete_attempts: Mutex<std::collections::HashSet<u64>>,
    /// 外部接入密钥的请求会额外写一条用量明细，供用量页按密钥统计。
    logging: bool,
    started: std::time::Instant,
}
tokio::task_local! { static ACTIVE: Arc<Active>; }

fn storage_error() -> ProxyError {
    ProxyError::DatabaseError("PHI ledger unavailable; upstream request refused".into())
}
pub fn is_local_refusal(error: &ProxyError) -> bool {
    match error {
        ProxyError::DatabaseError(_) => true,
        ProxyError::UpstreamError {
            status: 429,
            body: Some(body),
        } => serde_json::from_str::<Value>(body).ok().is_some_and(|v| {
            v.pointer("/error/type").and_then(Value::as_str) == Some("budget_error")
        }),
        _ => false,
    }
}
fn persist<T>(db: &Database, result: Result<T, crate::error::AppError>) -> Result<T, ProxyError> {
    result.map_err(|e| {
        db.ledger_available.store(false, Ordering::Release);
        log::error!("Ledger persistence failed: {e}");
        storage_error()
    })
}
fn try_recover_ledger(db: &Database) -> bool {
    if db.ledger_available.load(Ordering::Acquire) {
        return true;
    }
    let ok = {
        let Ok(conn) = db.conn.lock() else {
            return false;
        };
        conn.query_row("SELECT 1", [], |_| Ok(())).is_ok()
    };
    if ok {
        db.ledger_available.store(true, Ordering::Release);
        log::info!("Ledger availability probe succeeded; recovered");
    }
    ok
}
pub fn context(model: &str, session: &str) -> Result<(), ProxyError> {
    ACTIVE
        .try_with(|active| {
            use sha2::{Digest, Sha256};
            // Namespaced opaque session identifier; no client paths or message text.
            let namespace = active
                .binding
                .as_ref()
                .map(|b| b.session_namespace())
                .unwrap_or_else(|| active.app.clone());
            let session = format!("{:x}", Sha256::digest(format!("{namespace}:{session}")));
            persist(
                &active.db,
                active.db.ledger_context(&active.id, model, Some(session)),
            )
        })
        .unwrap_or(Ok(()))
}
pub fn begin(provider: &Provider, model: &str) -> Result<Option<u64>, ProxyError> {
    ACTIVE.try_with(|active|{
        if !active.db.ledger_available.load(Ordering::Acquire){return Err(storage_error());}
        let pricing=persist(&active.db,UsageLogger::new(&active.db).get_model_pricing(model))?;
        let multiplier=provider.meta.as_ref().and_then(|m|m.cost_multiplier.clone()).unwrap_or_else(||"1".into());
        let price=pricing.map(|p|PriceSnapshot{input:p.input_cost_per_million.to_string(),output:p.output_cost_per_million.to_string(),cache_read:p.cache_read_cost_per_million.to_string(),cache_creation:p.cache_creation_cost_per_million.to_string(),multiplier});
        let admitted=persist(&active.db,active.db.ledger_admit(&active.id,&format!("{}:{}",active.app,provider.id),provider.meta.as_ref().and_then(|m|m.auth_binding.as_ref()).and_then(|b|b.account_id.clone()),model,price))?;
        if let Some(handle)=&active.app_handle { crate::ledger::notifications::publish(active.db.clone(),handle.clone()); }
        if let Some(reason)=admitted.blocked{return Err(ProxyError::UpstreamError{status:429,body:Some(serde_json::json!({"error":{"type":"budget_error","code":reason,"message":"PHI budget refused this upstream attempt. Check settled usage, pricing and project binding."}}).to_string())});}
        let no=admitted.attempt.map(|a|a.attempt_no);
        *active.attempt.lock().map_err(|_|storage_error())?=no;
        Ok(no)
    }).unwrap_or(Ok(None))
}
/// Carries the admission context across response-body polling outside task-local scope.
pub struct UsageReporter {
    active: Arc<Active>,
    no: u64,
}
impl UsageReporter {
    pub fn report(&self, usage: TokenUsage, state: &str) -> Result<(), ProxyError> {
        self.report_as(&self.active.app, usage, state)
    }

    pub fn report_fresh(&self, usage: TokenUsage, state: &str) -> Result<(), ProxyError> {
        self.report_as("claude", usage, state)
    }

    fn report_as(&self, app: &str, usage: TokenUsage, state: &str) -> Result<(), ProxyError> {
        let usage_complete = state == "completed";
        if !usage_complete {
            if let Ok(mut set) = self.active.incomplete_attempts.lock() {
                set.insert(self.no);
            }
        }
        persist(
            &self.active.db,
            self.active.db.ledger_settle_observed(
                &self.active.id,
                self.no,
                state,
                None,
                Some(normalized(app, usage)),
                false, // The outer body observer records actual downstream commitment.
                usage_complete,
            ),
        )
    }
}
pub fn usage_reporter() -> Option<UsageReporter> {
    ACTIVE
        .try_with(|active| {
            active.attempt.lock().ok().and_then(|no| {
                no.map(|no| UsageReporter {
                    active: active.clone(),
                    no,
                })
            })
        })
        .ok()
        .flatten()
}
pub fn current_attempt() -> Option<u64> {
    ACTIVE
        .try_with(|active| active.attempt.lock().ok().and_then(|no| *no))
        .ok()
        .flatten()
}
pub fn request_id() -> Option<String> {
    ACTIVE.try_with(|active| active.id.clone()).ok()
}
pub(crate) fn bot_id() -> Option<String> {
    ACTIVE
        .try_with(|active| active.bot_id.clone())
        .ok()
        .flatten()
}
pub fn session_namespace() -> Option<String> {
    ACTIVE
        .try_with(|active| active.binding.as_ref().map(|b| b.session_namespace()))
        .ok()
        .flatten()
}
/// 第三方渠道的公开身份，用于流转图归属；不返回令牌。
pub fn external_binding() -> Option<crate::access::Binding> {
    ACTIVE
        .try_with(|active| {
            active
                .binding
                .as_ref()
                .filter(|binding| binding.tool == "external")
                .cloned()
        })
        .ok()
        .flatten()
}
pub fn has_access_binding() -> bool {
    ACTIVE
        .try_with(|active| active.binding.is_some())
        .unwrap_or(false)
}
pub fn authorize_group(group: Option<&str>) -> Result<(), crate::error::AppError> {
    ACTIVE
        .try_with(|active| {
            if let Some(binding) = &active.binding {
                if !binding.allowed_groups.is_empty()
                    && !group.is_some_and(|g| binding.allowed_groups.iter().any(|id| id == g))
                {
                    return Err(crate::error::AppError::Config(
                        "ACCESS_SCOPE_DENIED: group is outside this binding".into(),
                    ));
                }
            }
            Ok(())
        })
        .unwrap_or(Ok(()))
}

pub struct AuxiliaryAttempt {
    active: Arc<Active>,
    no: u64,
    protocol: String,
    done: bool,
}
impl AuxiliaryAttempt {
    pub fn finish(&mut self, usage: Option<TokenUsage>, success: bool) -> Result<(), ProxyError> {
        if self.done {
            return Ok(());
        }
        self.done = true;
        let app = match self.protocol.as_str() {
            "anthropic" => "claude",
            "gemini_native" => "gemini",
            _ => "codex",
        };
        persist(
            &self.active.db,
            self.active.db.ledger_settle(
                &self.active.id,
                self.no,
                if success { "completed" } else { "interrupted" },
                Some("intent_classifier"),
                usage.map(|u| normalized(app, u)),
                false,
            ),
        )?;
        let mut active = self.active.attempt.lock().map_err(|_| storage_error())?;
        if *active == Some(self.no) {
            *active = None;
        }
        Ok(())
    }
}
impl Drop for AuxiliaryAttempt {
    fn drop(&mut self) {
        let _ = self.finish(None, false);
    }
}
pub fn auxiliary(
    provider_id: &str,
    model: &str,
    protocol: &str,
) -> Result<Option<AuxiliaryAttempt>, ProxyError> {
    let provider = Provider::with_id(
        format!("pool:{provider_id}"),
        "Classifier".into(),
        Value::Null,
        None,
    );
    let no = begin(&provider, model)?;
    Ok(no.and_then(|no| {
        ACTIVE
            .try_with(|active| AuxiliaryAttempt {
                active: active.clone(),
                no,
                protocol: protocol.into(),
                done: false,
            })
            .ok()
    }))
}
fn normalized(app: &str, u: TokenUsage) -> Usage {
    let fresh = if matches!(app, "claude" | "claude-desktop") {
        u.input_tokens
    } else {
        u.input_tokens
            .saturating_sub(u.cache_read_tokens)
            .saturating_sub(u.cache_creation_tokens)
    };
    Usage {
        input: u64::from(fresh),
        output: u64::from(u.output_tokens),
        cache_read: u64::from(u.cache_read_tokens),
        cache_creation: u64::from(u.cache_creation_tokens),
        cache_creation_1h: u64::from(u.cache_creation_1h_tokens),
    }
}
fn parse_json(app: &str, value: &Value) -> Option<TokenUsage> {
    match app {
        "claude" | "claude-desktop" => TokenUsage::from_claude_response(value),
        "gemini" | "antigravity" => TokenUsage::from_gemini_response(value),
        _ => TokenUsage::from_codex_response_auto(value),
    }
}
fn stream_usage(app: &str, events: &[Value]) -> Option<TokenUsage> {
    match app {
        "claude" | "claude-desktop" => TokenUsage::from_claude_stream_events(events),
        "gemini" | "antigravity" => TokenUsage::from_gemini_stream_chunks(events),
        _ => TokenUsage::from_codex_stream_events_auto(events),
    }
}
pub fn failed(no: Option<u64>, error: &ProxyError) -> Result<(), ProxyError> {
    let Some(no) = no else {
        return Ok(());
    };
    ACTIVE
        .try_with(|active| {
            let usage = match error {
                ProxyError::UpstreamError {
                    body: Some(body), ..
                } => serde_json::from_str(body)
                    .ok()
                    .and_then(|v| parse_json(&active.app, &v)),
                _ => None,
            };
            persist(
                &active.db,
                active.db.ledger_settle(
                    &active.id,
                    no,
                    "failed",
                    Some(crate::gateway::error_category(error)),
                    usage.map(|u| normalized(&active.app, u)),
                    false,
                ),
            )?;
            *active.attempt.lock().map_err(|_| storage_error())? = None;
            Ok(())
        })
        .unwrap_or(Ok(()))
}
struct Completion {
    active: Arc<Active>,
    done: bool,
    committed: bool,
    observed: Option<TokenUsage>,
    usage_complete: bool,
    /// 下游响应的状态码，尚未拿到响应时为空（客户端提前断开）。
    status: Option<u16>,
    streaming: bool,
}

/// 外部接入的密钥流量写进用量明细，用量页才能按密钥筛选。
///
/// 账本始终是计费口径；这里只复制展示所需的字段。
///
/// `app_type` 记成这次请求实际使用的入口应用身份（Chat → opencode、Messages →
/// claude…），与账本里凭证注入用的身份一致；它一定不会是三方应用自己的名字。
/// `binding_id` / `binding_name` 才是三方应用的身份，按应用看用量时据此归属（见
/// `services::usage_stats`），按三方应用筛选时只看这两列。
fn log_external_usage(
    active: &Active,
    no: u64,
    status: Option<u16>,
    streaming: bool,
) -> Result<(), crate::error::AppError> {
    let Some(binding) = active.binding.as_ref() else {
        return Ok(());
    };
    let Some(status) = status else {
        return Ok(());
    };
    if !active.logging || !crate::access::is_external(&binding.tool) {
        return Ok(());
    }
    let attempts = active.db.ledger_attempts(&active.id)?;
    let Some(attempt) = attempts.iter().find(|a| a.attempt_no == no) else {
        return Ok(());
    };
    let Some(usage) = attempt.usage.as_ref() else {
        return Ok(());
    };
    if usage.input + usage.output + usage.cache_read + usage.cache_creation == 0 {
        return Ok(());
    }
    let clamp = |value: u64| u32::try_from(value).unwrap_or(u32::MAX);
    let token_usage = TokenUsage {
        input_tokens: clamp(usage.input),
        output_tokens: clamp(usage.output),
        cache_read_tokens: clamp(usage.cache_read),
        cache_creation_tokens: clamp(usage.cache_creation),
        cache_creation_1h_tokens: clamp(usage.cache_creation_1h),
        model: Some(attempt.model.clone()),
        message_id: None,
    };
    let (pricing, multiplier, multiplier_text) = match &attempt.price {
        Some(price) => (
            ModelPricing::from_strings(
                &price.input,
                &price.output,
                &price.cache_read,
                &price.cache_creation,
            )
            .ok(),
            Decimal::from_str(&price.multiplier).unwrap_or(Decimal::ONE),
            price.multiplier.clone(),
        ),
        None => (
            UsageLogger::new(&active.db).get_model_pricing(&attempt.model)?,
            Decimal::ONE,
            "1".to_string(),
        ),
    };
    let cost = pricing
        .as_ref()
        .map(|pricing| CostCalculator::calculate(&token_usage, pricing, multiplier));
    let log = RequestLog {
        request_id: active.id.clone(),
        provider_id: attempt.provider_id.clone(),
        app_type: active.app.clone(),
        model: attempt.model.clone(),
        request_model: attempt.model.clone(),
        pricing_model: attempt.model.clone(),
        usage: token_usage,
        cost,
        latency_ms: active.started.elapsed().as_millis() as u64,
        first_token_ms: None,
        status_code: status,
        error_message: None,
        session_id: None,
        provider_type: None,
        is_streaming: streaming,
        cost_multiplier: multiplier_text,
        binding_id: binding.id.clone(),
        binding_name: binding.name.clone(),
        // `normalized()` 已在进入此路径前扣除缓存 token，显式声明 fresh 语义避免查询侧双重扣减。
        input_token_semantics: Some(crate::services::sql_helpers::INPUT_TOKEN_SEMANTICS_FRESH),
    };
    UsageLogger::new(&active.db).log_request(&log)
}

impl Completion {
    fn finish(&mut self, state: &str, usage: Option<TokenUsage>) -> Result<(), ProxyError> {
        if self.done {
            return Ok(());
        }
        self.done = true;
        if usage.is_some() {
            self.observed = usage;
        }
        let active = &self.active;
        let no = *active.attempt.lock().map_err(|_| storage_error())?;
        if let Some(no) = no {
            let reported_incomplete = active
                .incomplete_attempts
                .lock()
                .map_err(|_| storage_error())?
                .contains(&no);
            let usage_complete = self.usage_complete && !reported_incomplete;
            persist(
                &active.db,
                active.db.ledger_settle_observed(
                    &active.id,
                    no,
                    state,
                    None,
                    self.observed.take().map(|u| normalized(&active.app, u)),
                    self.committed,
                    usage_complete,
                ),
            )?;
            // 账本结算成功后再写展示用的用量行；失败不影响请求结果。
            if let Err(error) = log_external_usage(active, no, self.status, self.streaming) {
                log::warn!("External key usage log failed: {error}");
            }
        }
        persist(&active.db, active.db.ledger_finish(&active.id, state))?;
        if let Some(handle) = &active.app_handle {
            crate::ledger::notifications::publish(active.db.clone(), handle.clone());
        }
        Ok(())
    }
}
impl Drop for Completion {
    fn drop(&mut self) {
        let _ = self.finish("interrupted", None);
    }
}

fn is_local_models_list_route(path: &str) -> bool {
    matches!(
        path,
        "/v1/models"
            | "/claude-desktop/v1/models"
            | "/opencode/v1/models"
            | "/openclaw/v1/models"
            | "/hermes/v1/models"
            | "/pi/v1/models"
            | "/mcode/v1/models"
    ) || crate::gateway::local_apps::LOCAL_APPS
        .iter()
        .any(|app| path.strip_suffix("/v1/models") == Some(app.ingress))
}

pub async fn observe(State(state): State<ProxyState>, request: Request, next: Next) -> Response {
    let Some(identity) = request.extensions().get::<Identity>().cloned() else {
        return next.run(request).await;
    };
    let is_bound = identity.binding.is_some();
    if is_bound
        && !matches!(
            *request.method(),
            http::Method::POST | http::Method::GET | http::Method::HEAD
        )
    {
        return (
            StatusCode::METHOD_NOT_ALLOWED,
            [(http::header::ALLOW, "GET, HEAD, POST")],
        )
            .into_response();
    }
    let path = request.uri().path();
    let is_models_list = is_local_models_list_route(path);
    if request.method() != http::Method::POST && (!is_bound || is_models_list) {
        return next.run(request).await;
    }
    let bot_id = request
        .extensions()
        .get::<crate::proxy::ingress::BotIdentity>()
        .map(|bot| bot.0.clone());
    observe_turn_with_bot(state, identity, bot_id, || next.run(request)).await
}

pub(crate) async fn observe_turn<F, Fut>(state: ProxyState, identity: Identity, run: F) -> Response
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Response>,
{
    observe_turn_with_bot(state, identity, None, run).await
}

pub(crate) async fn observe_turn_with_bot<F, Fut>(
    state: ProxyState,
    identity: Identity,
    bot_id: Option<String>,
    run: F,
) -> Response
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Response>,
{
    if !try_recover_ledger(&state.db) {
        return storage_error().into_response();
    }
    let record = if let Some(binding) = &identity.binding {
        let mut record =
            RequestRecord::new(&binding.agent, &binding.id, binding.project_id.clone());
        // 外部接入一枚令牌跨协议使用：工具归属是「外部客户端」，不是本次请求落到的
        // 入口应用（Chat 入口会以 opencode 的身份参与路由）。
        record.tool = if crate::access::is_external(&binding.tool) {
            binding.tool.clone()
        } else {
            identity.app.into()
        };
        record
    } else {
        let key = bot_id
            .as_deref()
            .map(|id| format!("bot:{id}"))
            .unwrap_or_else(|| format!("local:{}", identity.app));
        RequestRecord::new(identity.app, &key, None)
    };
    if persist(&state.db, state.db.ledger_start(&record)).is_err() {
        return (StatusCode::SERVICE_UNAVAILABLE,Json(serde_json::json!({"error":{"type":"ledger_unavailable","message":"PHI could not persist request admission; no upstream call was made."}}))).into_response();
    }
    let logging = state.config.read().await.enable_logging;
    let active = Arc::new(Active {
        db: state.db,
        id: record.id,
        app: identity.app.into(),
        app_handle: state.app_handle,
        binding: identity.binding.clone(),
        bot_id,
        attempt: Mutex::new(None),
        incomplete_attempts: Mutex::new(std::collections::HashSet::new()),
        logging,
        started: std::time::Instant::now(),
    });
    let mut completion = Completion {
        active: active.clone(),
        done: false,
        committed: false,
        observed: None,
        usage_complete: false,
        status: None,
        streaming: false,
    };
    let response = ACTIVE.scope(active.clone(), run()).await;
    let streaming = response
        .headers()
        .get("content-type")
        .and_then(|h| h.to_str().ok())
        .is_some_and(|h| h.to_ascii_lowercase().contains("text/event-stream"));
    completion.status = Some(response.status().as_u16());
    completion.streaming = streaming;
    let success = response.status().is_success();
    let (mut parts, body) = response.into_parts();
    if let Ok(id) = active.id.parse() {
        parts.headers.insert("x-phi-request-id", id);
    }
    // 非流式响应带 content-length 时，客户端读满这个长度就可能不再轮询流，
    // 生成器收不到结尾的 `None`。按长度提前收尾，避免有 usage 的成功请求
    // 被记成 interrupted（那样也没有密钥用量明细）。
    let expected_len = parts
        .headers
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok());
    let mut stream = body.into_data_stream();
    let output = async_stream::stream! {
        let mut buffer=String::new();let mut remainder=vec![];let mut events: Vec<Value>=vec![];
        let mut terminal=false;let mut oversized=false;let mut failed=false;let mut delivered=0usize;
        while let Some(item)=stream.next().await{
            match item{
                Ok(bytes)=>{
                    completion.committed=true;
                    if !oversized{
                        if buffer.len()+bytes.len()>2*1024*1024{oversized=true;buffer.clear();}
                        else{
                            super::sse::append_utf8_safe(&mut buffer,&mut remainder,&bytes);
                            if streaming{while let Some(block)=super::sse::take_sse_block(&mut buffer){
                                let data=block.lines().filter_map(|l|l.strip_prefix("data:").map(str::trim)).collect::<Vec<_>>().join("\n");
                                if data=="[DONE]"{terminal=true;}
                                if let Ok(v)=serde_json::from_str::<Value>(&data){
                                    let kind=v.get("type").and_then(Value::as_str).unwrap_or_default();
                                    if matches!(kind,"message_stop"|"response.completed"|"image_generation.completed")||v.pointer("/candidates/0/finishReason").is_some(){terminal=true;}
                                    if matches!(kind,"error"|"response.failed"|"response.incomplete")||v.get("error").is_some_and(|e|!e.is_null()){failed=true;}
                                    if v.get("usage").is_some()||v.get("usageMetadata").is_some()||v.pointer("/message/usage").is_some()||v.pointer("/response/usage").is_some(){
                                        // 淘汰窗口时保留首个 `message_start`，防止长流式响应挤掉 Claude input/cache token。
                                        if events.len()==128{
                                            let evict = if events[0].get("type").and_then(Value::as_str)==Some("message_start"){1}else{0};
                                            events.remove(evict);
                                        }
                                        events.push(serde_json::json!({"type":v.get("type"),"usage":v.get("usage"),"usageMetadata":v.get("usageMetadata"),"message":{"usage":v.pointer("/message/usage"),"model":v.pointer("/message/model")},"response":{"usage":v.pointer("/response/usage"),"model":v.pointer("/response/model")}}));
                                    }
                                }
                            }}
                        }
                    }
                    if streaming {
                        if let Some(usage) = stream_usage(&active.app, &events) { completion.observed = Some(usage); }
                    }
                    delivered += bytes.len();
                    if !streaming
                        && !oversized
                        && expected_len.is_some_and(|expected| delivered >= expected)
                    {
                        let json = serde_json::from_str::<Value>(&buffer).ok();
                        let complete_error = json.as_ref().is_some_and(|value| {
                            value.get("error").is_some_and(|e| !e.is_null())
                                || matches!(
                                    value.get("status").and_then(Value::as_str),
                                    Some("failed" | "incomplete")
                                )
                        });
                        let usage = json.as_ref().and_then(|value| parse_json(&active.app, value));
                        completion.usage_complete = true;
                        if let Err(error) = completion.finish(
                            if !success || complete_error { "failed" } else { "completed" },
                            usage,
                        ) {
                            log::warn!("Ledger completion failed: {error}");
                        }
                        yield Ok::<_,std::io::Error>(bytes);
                        return;
                    }
                    yield Ok::<_,std::io::Error>(bytes);
                }
                Err(error)=>{let _=completion.finish("interrupted",None);yield Err(std::io::Error::other(error.to_string()));return;}
            }
        }
        let usage=if oversized{None}else if streaming{match active.app.as_str(){"claude"|"claude-desktop"=>TokenUsage::from_claude_stream_events(&events),"gemini"|"antigravity"=>TokenUsage::from_gemini_stream_chunks(&events),_=>TokenUsage::from_codex_stream_events_auto(&events)}}else{
            serde_json::from_str::<Value>(&buffer).ok().and_then(|v|{failed|=v.get("error").is_some_and(|e|!e.is_null());parse_json(&active.app,&v)})
        };
        let state=if !success||failed{"failed"}else if streaming&&!terminal{"interrupted"}else{"completed"};
        completion.usage_complete = !oversized && (!streaming || (terminal && !failed));
        if let Err(error)=completion.finish(state,usage){yield Err(std::io::Error::other(error.to_string()));}
    };
    Response::from_parts(parts, Body::from_stream(output))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{http::Request as HttpRequest, routing::post, Router};
    use tower::Service;

    #[tokio::test]
    async fn authenticated_binding_controls_attribution_and_scope_before_upstream() {
        let db = Arc::new(Database::memory().unwrap());
        let project = db.save_access_project("/work/owned".into()).unwrap();
        let issued = db
            .issue_access_binding(crate::access::Binding {
                id: "".into(),
                name: "Client".into(),
                agent: "cline".into(),
                tool: "codex".into(),
                project_id: Some(project.id.clone()),
                allowed_groups: vec![],
                enabled: true,
            })
            .unwrap();
        let state = ProxyState::for_test(db.clone());
        let mut router=Router::new().route("/v1/chat/completions",post(||async {
            context("m","untrusted-session").unwrap();
            begin(&Provider::with_id("p".into(),"Provider".into(),Value::Null,None),"m").unwrap();
            Json(serde_json::json!({"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}))
        })).layer(axum::middleware::from_fn_with_state(state.clone(),observe))
            .layer(axum::middleware::from_fn_with_state(state,super::super::ingress::authenticate_bound));
        let response = router
            .call(
                HttpRequest::builder()
                    .method("POST")
                    .uri("/v1/chat/completions")
                    .header("authorization", format!("Bearer {}", issued.token))
                    .header("x-project-id", "forged")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let page = db
            .ledger_page(crate::ledger::LedgerQuery::default())
            .unwrap();
        assert_eq!(page.records[0].agent, "cline");
        assert_eq!(page.records[0].project_id, Some(project.id));
        assert_eq!(page.totals.tokens, 15);
        assert_eq!(page.records[0].binding_id, issued.binding.id);
        assert_ne!(
            page.records[0].session_id.as_deref(),
            Some("untrusted-session")
        );
        db.set_access_binding_enabled(&issued.binding.id, false)
            .unwrap();
        let response = router
            .call(
                HttpRequest::builder()
                    .method("POST")
                    .uri("/v1/chat/completions")
                    .header("authorization", format!("Bearer {}", issued.token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            db.ledger_page(crate::ledger::LedgerQuery::default())
                .unwrap()
                .total,
            1
        );
    }

    #[tokio::test]
    async fn admission_storage_failure_does_not_read_body_or_call_handler() {
        let db = Arc::new(Database::memory().unwrap());
        db.conn
            .lock()
            .unwrap()
            .execute("DROP TABLE route_decisions", [])
            .unwrap();
        let state = ProxyState::for_test(db.clone());
        let mut router = Router::new()
            .route(
                "/v1/messages",
                post(|| async {
                    panic!("must not call upstream");
                    #[allow(unreachable_code)]
                    Json(Value::Null)
                }),
            )
            .layer(axum::middleware::from_fn_with_state(state.clone(), observe))
            .layer(axum::middleware::from_fn_with_state(
                state,
                super::super::ingress::authenticate_bound,
            ));
        let body = futures::stream::poll_fn(
            |_| -> std::task::Poll<Option<Result<bytes::Bytes, std::io::Error>>> {
                panic!("must not read body");
            },
        );
        let response = router
            .call(
                HttpRequest::builder()
                    .method("POST")
                    .uri("/v1/messages")
                    .header("x-api-key", super::super::ingress::token("claude"))
                    .body(Body::from_stream(body))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(!db.ledger_available.load(Ordering::Acquire));
    }

    #[tokio::test]
    async fn dropping_an_unpolled_stream_marks_its_attempt_interrupted() {
        let db = Arc::new(Database::memory().unwrap());
        let state = ProxyState::for_test(db.clone());
        let mut router = Router::new()
            .route(
                "/v1/messages",
                post(|| async {
                    begin(
                        &Provider::with_id("p".into(), "Provider".into(), Value::Null, None),
                        "m",
                    )
                    .unwrap();
                    Response::builder()
                        .header("content-type", "text/event-stream")
                        .body(Body::from_stream(futures::stream::pending::<
                            Result<bytes::Bytes, std::io::Error>,
                        >()))
                        .unwrap()
                }),
            )
            .layer(axum::middleware::from_fn_with_state(state.clone(), observe))
            .layer(axum::middleware::from_fn_with_state(
                state,
                super::super::ingress::authenticate_bound,
            ));
        let response = router
            .call(
                HttpRequest::builder()
                    .method("POST")
                    .uri("/v1/messages")
                    .header("x-api-key", super::super::ingress::token("claude"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        drop(response);
        let page = db
            .ledger_page(crate::ledger::LedgerQuery::default())
            .unwrap();
        assert_eq!(page.records[0].state, "interrupted");
        assert_eq!(page.totals.unknown_usage, 1);
    }
    #[tokio::test]
    async fn cancellation_preserves_reported_partial_usage_and_marks_the_gap() {
        let db = Arc::new(Database::memory().unwrap());
        let state = ProxyState::for_test(db.clone());
        let mut router = Router::new().route("/v1/messages", post(|| async {
            begin(&Provider::with_id("p".into(), "Provider".into(), Value::Null, None), "m").unwrap();
            let data = "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":12}}}\n\n";
            let stream = futures::stream::iter([Ok::<_, std::io::Error>(bytes::Bytes::from(data))]).chain(futures::stream::pending());
            Response::builder().header("content-type", "text/event-stream").body(Body::from_stream(stream)).unwrap()
        })).layer(axum::middleware::from_fn_with_state(state.clone(), observe)).layer(axum::middleware::from_fn_with_state(state, super::super::ingress::authenticate_bound));
        let response = router
            .call(
                HttpRequest::builder()
                    .method("POST")
                    .uri("/v1/messages")
                    .header("x-api-key", super::super::ingress::token("claude"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let mut stream = response.into_body().into_data_stream();
        assert!(stream.next().await.unwrap().is_ok());
        drop(stream);
        let page = db
            .ledger_page(crate::ledger::LedgerQuery::default())
            .unwrap();
        assert_eq!(page.records[0].state, "interrupted");
        assert_eq!(page.totals.tokens, 12);
        assert_eq!(page.totals.unknown_usage, 1);
        assert!(!db.ledger_attempts(&page.records[0].id).unwrap()[0].usage_complete);
    }
    #[tokio::test]
    async fn binding_scope_filters_discovery_and_refuses_unapproved_routes() {
        let db = Arc::new(Database::memory().unwrap());
        let catalog: crate::gateway::Catalog = serde_json::from_value(
            serde_json::json!({"revision":1,"suppliers":[],"policies":[],"groups":[
                {"id":"allowed","name":"Allowed","appIds":["codex"]},
                {"id":"private","name":"Private","appIds":["codex"]}
            ]}),
        )
        .unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT OR REPLACE INTO gateway_catalog(id,payload) VALUES(1,?1)",
                [serde_json::to_string(&catalog).unwrap()],
            )
            .unwrap();
        let issued = db
            .issue_access_binding(crate::access::Binding {
                id: "".into(),
                name: "Scoped".into(),
                agent: "cline".into(),
                tool: "codex".into(),
                project_id: None,
                allowed_groups: vec!["allowed".into()],
                enabled: true,
            })
            .unwrap();
        let state = ProxyState::for_test(db.clone());
        let mut router = Router::new()
            .route(
                "/v1/models",
                axum::routing::get(super::super::handlers::handle_models),
            )
            .route(
                "/v1/chat/completions",
                post(|Json(body): Json<Value>| async move {
                    if authorize_group(body["group"].as_str()).is_err() {
                        return StatusCode::FORBIDDEN;
                    }
                    begin(
                        &Provider::with_id("p".into(), "Provider".into(), Value::Null, None),
                        "m",
                    )
                    .unwrap();
                    StatusCode::OK
                }),
            )
            .with_state(state.clone())
            .layer(axum::middleware::from_fn_with_state(state.clone(), observe))
            .layer(axum::middleware::from_fn_with_state(
                state,
                super::super::ingress::authenticate_bound,
            ));
        let response = router
            .call(
                HttpRequest::builder()
                    .uri("/v1/models")
                    .header("authorization", format!("Bearer {}", issued.token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let value: Value = serde_json::from_slice(
            &axum::body::to_bytes(response.into_body(), 4096)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(value["data"].as_array().unwrap().len(), 1);
        // 别名用组名对外，不再暴露组 id。
        assert_eq!(value["data"][0]["id"], "group/Allowed");
        for group in [Some("private"), None] {
            let response = router
                .call(
                    HttpRequest::builder()
                        .method("POST")
                        .uri("/v1/chat/completions")
                        .header("authorization", format!("Bearer {}", issued.token))
                        .header("content-type", "application/json")
                        .body(Body::from(serde_json::json!({"group":group}).to_string()))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            axum::body::to_bytes(response.into_body(), 4096)
                .await
                .unwrap();
        }
        assert_eq!(
            db.ledger_page(crate::ledger::LedgerQuery::default())
                .unwrap()
                .totals
                .attempts,
            0
        );
    }

    #[tokio::test]
    async fn usage_reporter_marks_interrupted_and_failed_usage_incomplete() {
        let db = Arc::new(Database::memory().unwrap());
        let project = db.save_access_project("/work/partial".into()).unwrap();
        let issued = db
            .issue_access_binding(crate::access::Binding {
                id: "".into(),
                name: "Client".into(),
                agent: "cline".into(),
                tool: "external".into(),
                project_id: Some(project.id.clone()),
                allowed_groups: vec![],
                enabled: true,
            })
            .unwrap();
        let state = ProxyState::for_test(db.clone());
        let mut router = Router::new()
            .route(
                "/v1/chat/completions",
                post(|req: HttpRequest<Body>| async move {
                    let mode = req
                        .headers()
                        .get("x-test-state")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("interrupted");
                    let with_usage = req
                        .headers()
                        .get("x-test-body")
                        .and_then(|v| v.to_str().ok())
                        == Some("usage");
                    context("m", "s").unwrap();
                    begin(
                        &Provider::with_id("p".into(), "Provider".into(), Value::Null, None),
                        "m",
                    )
                    .unwrap();
                    let reporter = usage_reporter().expect("usage reporter");
                    reporter
                        .report_fresh(
                            TokenUsage {
                                input_tokens: 12,
                                output_tokens: 0,
                                ..Default::default()
                            },
                            mode,
                        )
                        .unwrap();
                    if with_usage {
                        Json(serde_json::json!({
                            "id": "chatcmpl-incomplete",
                            "object": "chat.completion",
                            "usage": {"prompt_tokens": 12, "completion_tokens": 0, "total_tokens": 12}
                        }))
                    } else {
                        Json(serde_json::json!({"ok": true}))
                    }
                }),
            )
            .layer(axum::middleware::from_fn_with_state(state.clone(), observe))
            .layer(axum::middleware::from_fn_with_state(
                state,
                super::super::ingress::authenticate_bound,
            ));

        for mode in ["interrupted", "failed", "completed"] {
            let response = router
                .call(
                    HttpRequest::builder()
                        .method("POST")
                        .uri("/v1/chat/completions")
                        .header("authorization", format!("Bearer {}", issued.token))
                        .header("content-type", "application/json")
                        .header("x-test-state", mode)
                        .body(Body::from(serde_json::json!({"model": "m"}).to_string()))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            axum::body::to_bytes(response.into_body(), 4096)
                .await
                .unwrap();
        }

        let page = db
            .ledger_page(crate::ledger::LedgerQuery::default())
            .unwrap();
        assert_eq!(page.totals.attempts, 3);
        let mut by_state = std::collections::HashMap::new();
        for item in page.records {
            for attempt in db.ledger_attempts(&item.id).unwrap() {
                by_state.insert(attempt.state.clone(), attempt.usage_complete);
            }
        }
        assert_eq!(by_state.get("interrupted"), Some(&false));
        assert_eq!(by_state.get("failed"), Some(&false));
        assert_eq!(by_state.get("completed"), Some(&true));
        assert_eq!(page.totals.unknown_usage, 2);

        // Regression (#252): when the outer observer parses usage from the translated
        // chat.completion body after UsageReporter already recorded interrupted/failed,
        // it must not flip usage_complete back to true.
        let mut by_state_usage = std::collections::HashMap::new();
        for mode in ["interrupted", "failed"] {
            let response = router
                .call(
                    HttpRequest::builder()
                        .method("POST")
                        .uri("/v1/chat/completions")
                        .header("authorization", format!("Bearer {}", issued.token))
                        .header("content-type", "application/json")
                        .header("x-test-state", mode)
                        .header("x-test-body", "usage")
                        .body(Body::from(serde_json::json!({"model": "m"}).to_string()))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            axum::body::to_bytes(response.into_body(), 4096)
                .await
                .unwrap();
        }
        let page2 = db
            .ledger_page(crate::ledger::LedgerQuery::default())
            .unwrap();
        assert_eq!(page2.totals.attempts, 5);
        for item in page2.records {
            for attempt in db.ledger_attempts(&item.id).unwrap() {
                if attempt.state != "completed" {
                    by_state_usage
                        .entry(attempt.state.clone())
                        .or_insert_with(Vec::new)
                        .push(attempt.usage_complete);
                }
            }
        }
        assert!(
            by_state_usage
                .get("interrupted")
                .is_some_and(|v| v.iter().all(|c| !c)),
            "interrupted attempts must stay incomplete: {by_state_usage:?}"
        );
        assert!(
            by_state_usage
                .get("failed")
                .is_some_and(|v| v.iter().all(|c| !c)),
            "failed attempts must stay incomplete: {by_state_usage:?}"
        );
        assert_eq!(page2.totals.unknown_usage, 4);
    }

    #[tokio::test]
    async fn bound_non_post_methods_are_rejected_or_scoped() {
        use axum::routing::{any, get};
        use std::sync::atomic::{AtomicUsize, Ordering};

        let db = Arc::new(Database::memory().unwrap());
        let project = db.save_access_project("/work/gemini-acl".into()).unwrap();
        let mut catalog = db
            .create_gateway_supplier(crate::gateway::SupplierUpsert {
                revision: Some(0),
                name: Some("Sup".into()),
                endpoint: Some(crate::gateway::Endpoint {
                    protocol: "openai_chat".into(),
                    base_url: "http://127.0.0.1:9".into(),
                }),
                models: Some(vec!["m".into()]),
                api_key: Some("k".into()),
                auth_field: Some("OPENAI_API_KEY".into()),
            })
            .unwrap();
        let sid = catalog.suppliers[0].id.clone();
        catalog.groups.push(
            serde_json::from_value(serde_json::json!({
                "id": "allowed-only",
                "name": "Allowed",
                "enabled": true,
                "appIds": ["codex"],
                "members": [{ "id": "m1", "supplierId": sid, "model": "m", "enabled": true }]
            }))
            .unwrap(),
        );
        db.save_gateway_catalog(catalog).unwrap();
        let mut catalog = db
            .create_gateway_supplier(crate::gateway::SupplierUpsert {
                revision: Some(db.gateway_catalog().unwrap().revision),
                name: Some("GeminiSup".into()),
                endpoint: Some(crate::gateway::Endpoint {
                    protocol: "gemini_native".into(),
                    base_url: "http://127.0.0.1:9".into(),
                }),
                models: Some(vec!["gemini-2.5-pro".into()]),
                api_key: Some("k2".into()),
                auth_field: Some("GEMINI_API_KEY".into()),
            })
            .unwrap();
        let gsid = catalog
            .suppliers
            .iter()
            .find(|s| s.name == "GeminiSup")
            .unwrap()
            .id
            .clone();
        catalog.groups.push(
            serde_json::from_value(serde_json::json!({
                "id": "gemini-allowed",
                "name": "GeminiAllowed",
                "enabled": true,
                "appIds": ["gemini", "antigravity"],
                "members": [{ "id": "gm1", "supplierId": gsid, "model": "gemini-2.5-pro", "enabled": true }]
            }))
            .unwrap(),
        );
        db.save_gateway_catalog(catalog).unwrap();
        let issued = db
            .issue_access_binding(crate::access::Binding {
                id: "".into(),
                name: "Client".into(),
                agent: "gemini".into(),
                tool: "external".into(),
                project_id: Some(project.id.clone()),
                allowed_groups: vec!["allowed-only".into()],
                enabled: true,
            })
            .unwrap();
        let state = ProxyState::for_test(db.clone());
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = hits.clone();
        let make_scoped_handler = || {
            let hits = hits_clone.clone();
            any(move || {
                let hits = hits.clone();
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    let bound = has_access_binding();
                    let denied = authorize_group(Some("forbidden-group")).is_err();
                    (
                        [
                            ("x-bound", if bound { "true" } else { "false" }),
                            ("x-denied", if denied { "true" } else { "false" }),
                        ],
                        Json(serde_json::json!({ "bound": bound, "denied": denied })),
                    )
                }
            })
        };
        let mut router = Router::new()
            .route("/v1beta/*path", make_scoped_handler())
            .route("/gemini/v1/*path", make_scoped_handler())
            .route("/antigravity/v1/*path", make_scoped_handler())
            .route(
                "/v1/models",
                get(|| async { Json(serde_json::json!({"data": []})) }),
            )
            .layer(axum::middleware::from_fn_with_state(state.clone(), observe))
            .layer(axum::middleware::from_fn_with_state(
                state,
                super::super::ingress::authenticate_bound,
            ));

        // PUT / PATCH / DELETE must be rejected with 405 before reaching the handler.
        for bad_method in ["PUT", "PATCH", "DELETE"] {
            let response = router
                .call(
                    HttpRequest::builder()
                        .method(bad_method)
                        .uri("/v1beta/models/private-model:generateContent")
                        .header("authorization", format!("Bearer {}", issued.token))
                        .body(Body::from("{}"))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                response.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "method {bad_method} must be rejected"
            );
            assert_eq!(
                response
                    .headers()
                    .get(http::header::ALLOW)
                    .and_then(|v| v.to_str().ok()),
                Some("GET, HEAD, POST")
            );
        }
        assert_eq!(hits.load(Ordering::SeqCst), 0);

        // GET on wildcard Gemini route must remain inside ACTIVE binding scope.
        let get_resp = router
            .call(
                HttpRequest::builder()
                    .method("GET")
                    .uri("/v1beta/models/private-model")
                    .header("authorization", format!("Bearer {}", issued.token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(get_resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(get_resp.into_body(), 4096)
            .await
            .unwrap();
        let val: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(val["bound"], true);
        assert_eq!(val["denied"], true);

        let gemini_issued = db
            .issue_access_binding(crate::access::Binding {
                id: "".into(),
                name: "GeminiClient".into(),
                agent: "gemini".into(),
                tool: "gemini".into(),
                project_id: Some(project.id.clone()),
                allowed_groups: vec!["gemini-allowed".into()],
                enabled: true,
            })
            .unwrap();
        let agy_issued = db
            .issue_access_binding(crate::access::Binding {
                id: "".into(),
                name: "AgyClient".into(),
                agent: "antigravity".into(),
                tool: "antigravity".into(),
                project_id: Some(project.id.clone()),
                allowed_groups: vec!["gemini-allowed".into()],
                enabled: true,
            })
            .unwrap();
        // GET / HEAD wildcard routes ending with `/v1/models` must stay inside ACTIVE binding scope.
        for (method, uri, token) in [
            ("GET", "/gemini/v1/models", gemini_issued.token.as_str()),
            ("HEAD", "/gemini/v1/models", gemini_issued.token.as_str()),
            ("GET", "/antigravity/v1/models", agy_issued.token.as_str()),
            (
                "GET",
                "/v1beta/models/private/v1/models",
                issued.token.as_str(),
            ),
        ] {
            let resp = router
                .call(
                    HttpRequest::builder()
                        .method(method)
                        .uri(uri)
                        .header("authorization", format!("Bearer {token}"))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK, "{method} {uri}");
            assert_eq!(
                resp.headers().get("x-bound").and_then(|v| v.to_str().ok()),
                Some("true"),
                "{method} {uri} must preserve ACTIVE binding scope"
            );
            assert_eq!(
                resp.headers().get("x-denied").and_then(|v| v.to_str().ok()),
                Some("true"),
                "{method} {uri} must deny forbidden group"
            );
        }

        // GET /v1/models discovery must not fail and must not add extra ledger entries.
        let records_before = db
            .ledger_page(crate::ledger::LedgerQuery::default())
            .unwrap()
            .totals
            .requests;
        let models_resp = router
            .call(
                HttpRequest::builder()
                    .method("GET")
                    .uri("/v1/models")
                    .header("authorization", format!("Bearer {}", issued.token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(models_resp.status(), StatusCode::OK);
        let records_after = db
            .ledger_page(crate::ledger::LedgerQuery::default())
            .unwrap()
            .totals
            .requests;
        assert_eq!(records_after, records_before);
    }
}
