//! Independent gateway control plane. Public DTOs never contain credentials.
//! Suppliers form one unified pool and own their API keys (stored separately
//! in gateway_supplier_secrets). Legacy per-app `credential` references are
//! kept only as import provenance; routing never reads application configs.
pub mod analytics;
pub mod apps;
pub mod attach;
pub mod intent;
pub mod local_apps;
pub mod routing;
pub mod subscriptions;
pub mod typesafe;
use crate::proxy::providers::{get_adapter, AuthInfo, AuthStrategy};
use crate::{
    app_config::AppType,
    database::{lock_conn, Database},
    error::AppError,
    provider::{Provider, ProviderMeta, UniversalProvider},
};
use rusqlite::{params, params_from_iter, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CredentialRef {
    pub app_id: String,
    pub provider_id: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Endpoint {
    pub protocol: String,
    pub base_url: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Supplier {
    pub id: String,
    pub name: String,
    /// 迁移来源，仅供展示与导入去重；运行时不再回读应用配置。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential: Option<CredentialRef>,
    pub endpoint: Endpoint,
    pub models: Vec<String>,
}
/// 新建/编辑资源池供应商的输入。api_key/auth_field 只写入密钥表，绝不进入目录 DTO。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SupplierUpsert {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub endpoint: Option<Endpoint>,
    #[serde(default)]
    pub models: Option<Vec<String>>,
    #[serde(default)]
    pub revision: Option<u64>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub auth_field: Option<String>,
}
/// 资源池自持的密钥，随供应商删除。
#[derive(Debug, Clone)]
pub struct SupplierSecret {
    pub api_key: String,
    pub auth_field: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RouteCandidate {
    pub supplier_id: String,
    pub model: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoutePolicy {
    pub id: String,
    pub name: String,
    pub app_id: String,
    pub enabled: bool,
    /// Empty matches every model; otherwise an exact client model alias.
    pub match_model: String,
    /// 客户端这次请求的模型名。组连接用它把匹配的成员排到候选最前，
    /// 但不参与策略别名匹配，也不会写回目录。
    #[serde(default, skip_serializing)]
    pub request_model: String,
    pub priority: u32,
    pub failover: bool,
    pub candidates: Vec<RouteCandidate>,
    #[serde(default)]
    pub group_id: Option<String>,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Catalog {
    pub revision: u64,
    pub suppliers: Vec<Supplier>,
    pub policies: Vec<RoutePolicy>,
    #[serde(default)]
    pub groups: Vec<routing::RouteGroup>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImportPreview {
    pub source: CredentialRef,
    pub fingerprint: String,
    pub supplier: Supplier,
    pub already_imported: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceEvent {
    #[serde(default)]
    pub supplier_name: String,
    pub supplier_id: String,
    pub model: String,
    pub outcome: String,
    #[serde(default)]
    pub group_path: Vec<String>,
    #[serde(default)]
    pub started_at: i64,
    #[serde(default)]
    pub latency_ms: u64,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestTrace {
    pub id: String,
    pub created_at: i64,
    pub app_id: String,
    /// 三方应用的内部身份（`tool = external` 时才有）：它的请求按入口协议借用
    /// 某个应用的协议链路（Chat → opencode），轨迹的 `app_id` 仍必须是被借用的
    /// 那个应用，不能冒充成三方应用本身。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binding_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binding_name: Option<String>,
    #[serde(default)]
    pub request_model: String,
    pub catalog_revision: u64,
    pub policy: RoutePolicy,
    pub events: Vec<TraceEvent>,
    pub outcome: String,
    pub latency_ms: u64,
    pub input_tokens: Option<u32>,
    pub output_tokens: Option<u32>,
    pub estimated_cost: Option<String>,
    #[serde(default)]
    pub decision: Option<routing::RouteDecision>,
    #[serde(default = "default_persist")]
    pub persist: bool,
}
fn default_persist() -> bool {
    true
}
#[derive(Clone)]
pub struct ResolvedRoute {
    pub revision: u64,
    pub policy: RoutePolicy,
    pub providers: Vec<Provider>,
    pub models: HashMap<String, String>,
    pub supplier_ids: HashMap<String, String>,
    pub decision: routing::RouteDecision,
    /// 由组驱动的路由携带该组的超时策略；策略直连（无组）时为 None，
    /// 沿用应用级代理配置。
    pub timeouts: Option<RouteTimeouts>,
}
/// 路由组自己的故障转移超时策略（秒）。
#[derive(Debug, Clone, Copy)]
pub struct RouteTimeouts {
    pub streaming_first_byte: u32,
    pub streaming_idle: u32,
    pub non_streaming: u32,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutePreview {
    pub revision: u64,
    pub policy: Option<RoutePolicy>,
    pub reason: String,
    pub decision: Option<routing::RouteDecision>,
}
fn invalid(message: &str) -> AppError {
    AppError::Config(message.into())
}
fn db_error(e: impl std::fmt::Display) -> AppError {
    AppError::Database(e.to_string())
}

/// 网关入口发布给 Codex 的模型目录行：当前路由的模型在最前，后面按供应商名单顺序，去掉
/// 重复（模型名大小写不敏感，同一家的写法可能不同）。
fn model_catalog_rows(entry_model: &str, models: Vec<String>) -> Vec<serde_json::Value> {
    let mut rows: Vec<serde_json::Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for model in std::iter::once(entry_model.to_string()).chain(models) {
        let model = model.trim().to_string();
        if model.is_empty() || seen.iter().any(|name| name.eq_ignore_ascii_case(&model)) {
            continue;
        }
        seen.push(model.clone());
        rows.push(serde_json::json!({ "model": model }));
    }
    rows
}
/// 可路由应用清单：托管应用（有代理模式或供应商行）+ 路由专用应用。
fn routing_app_ids() -> impl Iterator<Item = &'static str> {
    apps::ROUTING_APPS
        .iter()
        .map(|spec| spec.id)
        .chain(local_apps::LOCAL_APPS.iter().map(|spec| spec.id))
        .chain(std::iter::once(typesafe::APP_ID))
}

/// 某个应用（按 id）接受哪些上游协议。
fn accept_protocol_for(app_id: &str, protocol: &str) -> bool {
    if let Some(spec) = apps::spec_by_id(app_id) {
        return apps::accepts_protocol(&spec.app, protocol);
    }
    if typesafe::is_app(app_id) {
        return typesafe::accepts_protocol(protocol);
    }
    local_apps::spec(app_id).is_some_and(|_| local_apps::accepts_protocol(protocol))
}

fn app(id: &str) -> Result<AppType, AppError> {
    apps::spec_by_id(id)
        .map(|spec| spec.app.clone())
        .ok_or_else(|| invalid("gateway.invalidApp"))
}

/// 可路由应用（托管应用或路由专用应用）。目录里的应用清单只用这个校验。
fn ensure_routing_app(id: &str) -> Result<(), AppError> {
    if apps::spec_by_id(id).is_some() || local_apps::spec(id).is_some() || typesafe::is_app(id) {
        Ok(())
    } else {
        Err(invalid("gateway.invalidApp"))
    }
}

/// 组的应用清单由成员端点协议推导，不是用户表单（前端 `inferGroupApps` 同一规则）。
/// 新增可接的应用或协议后，旧目录里的 `app_ids` 会缺项，表现为「组已就绪，但应用里
/// 选不到这个组」。读和写都按成员重新算一遍；嵌套组迭代到稳定。
fn normalize_group_apps(catalog: &mut Catalog) {
    for _ in 0..8 {
        let known: Vec<(String, Vec<String>)> = catalog
            .groups
            .iter()
            .map(|group| (group.id.clone(), group.app_ids.clone()))
            .collect();
        let mut changed = false;
        for index in 0..catalog.groups.len() {
            // 内部订阅直连组（phi-subdirect.<app>.<supplier>）只服务创建它的单个应用，
            // 不能按协议推导扩成全部应用，否则两个应用直连同一订阅时会触发同名冲突。
            if catalog.groups[index]
                .id
                .starts_with(routing::SUB_DIRECT_GROUP_PREFIX)
            {
                continue;
            }
            let members = catalog.groups[index].members.clone();
            let suppliers = &catalog.suppliers;
            let inferred = routing_app_ids()
                .filter(|id| {
                    members
                        .iter()
                        .all(|member| match (&member.group_id, &member.supplier_id) {
                            (Some(nested), _) => known
                                .iter()
                                .find(|(known_id, _)| known_id == nested)
                                .is_some_and(|(_, app_ids)| {
                                    app_ids.iter().any(|known| known == id)
                                }),
                            (None, Some(supplier)) => suppliers
                                .iter()
                                .find(|candidate| &candidate.id == supplier)
                                .is_some_and(|candidate| {
                                    compatible_supplier(id, &candidate.endpoint)
                                }),
                            _ => false,
                        })
                })
                .map(str::to_string)
                .collect::<Vec<_>>();
            if catalog.groups[index].app_ids != inferred {
                catalog.groups[index].app_ids = inferred;
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
}

/// 每个应用可直接消费的本地协议。转换类协议（如 chat/anthropic 进 codex）
/// 只能走本地路由，直连一律拒绝；前端路由页按同一规则禁用对应选项。
pub(crate) fn direct_protocol_for(app: &AppType) -> Option<&'static str> {
    apps::spec(app).and_then(|spec| spec.direct_protocol)
}

/// TOML 基本字符串（含转义），对应前端 `generateThirdPartyConfig` 的 tomlString。
fn toml_text(value: &str) -> String {
    toml_edit::value(value.to_string()).to_string()
}

/// 资源池供应商落成 codex/grokbuild 直连行时生成的 config TOML，
/// 与供应商预设 `generateThirdPartyConfig` / `grokPresetConfig` 同构。
/// 供应商未声明模型时省略 `model` 行，交给 CLI 自带默认模型。
fn supplier_codex_config(name: &str, base_url: &str, model: &str) -> String {
    let model_line = if model.is_empty() {
        String::new()
    } else {
        format!("\nmodel = {}", toml_text(model))
    };
    format!(
        "model_provider = \"custom\"{model_line}\nmodel_reasoning_effort = \"high\"\ndisable_response_storage = true\n\n[model_providers.custom]\nname = {}\nbase_url = {}\nwire_api = \"responses\"\nrequires_openai_auth = true",
        toml_text(name),
        toml_text(base_url),
    )
}

/// 按应用把资源池供应商合成为直连供应商的 settingsConfig，形状与各应用
/// 第三方预设保持一致（前端表单、apply 管线都直接复用）。
fn supplier_direct_settings(
    app: &AppType,
    supplier: &Supplier,
    secret: &SupplierSecret,
) -> Result<serde_json::Value, AppError> {
    if direct_protocol_for(app) != Some(supplier.endpoint.protocol.as_str()) {
        return Err(invalid("gateway.directIncompatible"));
    }
    let base_url = &supplier.endpoint.base_url;
    Ok(match app {
        AppType::Claude => {
            // auth_field 由密钥表给出（ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY）。
            let mut env = serde_json::Map::new();
            env.insert(
                "ANTHROPIC_BASE_URL".into(),
                serde_json::Value::String(base_url.clone()),
            );
            env.insert(
                secret.auth_field.clone(),
                serde_json::Value::String(secret.api_key.clone()),
            );
            serde_json::json!({ "env": serde_json::Value::Object(env) })
        }
        AppType::Gemini | AppType::Antigravity => {
            let mut env = serde_json::Map::new();
            env.insert(
                "GOOGLE_GEMINI_BASE_URL".into(),
                serde_json::Value::String(base_url.clone()),
            );
            env.insert(
                "GEMINI_API_KEY".into(),
                serde_json::Value::String(secret.api_key.clone()),
            );
            if let Some(model) = supplier.models.first() {
                env.insert(
                    "GEMINI_MODEL".into(),
                    serde_json::Value::String(model.clone()),
                );
            }
            if *app == AppType::Antigravity {
                serde_json::json!({
                    "env": serde_json::Value::Object(env),
                    "modelProvider": crate::antigravity_config::PROVIDER_GEMINI,
                })
            } else {
                serde_json::json!({ "env": serde_json::Value::Object(env) })
            }
        }
        AppType::Codex | AppType::GrokBuild => {
            let mut settings = serde_json::json!({
                "auth": { "OPENAI_API_KEY": secret.api_key },
                "config": supplier_codex_config(
                    &supplier.name,
                    base_url,
                    supplier.models.first().map(String::as_str).unwrap_or(""),
                ),
            });
            // Codex 只认模型目录里的条目：直连行要把供应商声明的整个名单发布出去，选择器
            // 里才有别的模型可选，也不需要退回上游 `/models`（聚合网关往往不支持，返回 401）。
            if *app == AppType::Codex {
                settings["modelCatalog"] = serde_json::json!({
                    "models": supplier
                        .models
                        .iter()
                        .map(|model| serde_json::json!({ "model": model }))
                        .collect::<Vec<_>>()
                });
            }
            settings
        }
        // Claude Desktop 直连只接受原生 Anthropic 入口，写法和 Claude Code 一样。
        // 但客户端的直连配置只读 ANTHROPIC_AUTH_TOKEN（Bearer）：x-api-key 的
        // 供应商必须走路由，否则写进去的密钥会以错误的头发送出去。
        AppType::ClaudeDesktop => {
            if secret.auth_field != "ANTHROPIC_AUTH_TOKEN" {
                return Err(invalid("gateway.directIncompatible"));
            }
            serde_json::json!({
                "env": {
                    "ANTHROPIC_BASE_URL": base_url,
                    "ANTHROPIC_AUTH_TOKEN": secret.api_key,
                }
            })
        }
        // 其余应用把供应商声明成指向上游的普通供应商行，模型名单一并发布。
        AppType::OpenCode | AppType::OpenClaw | AppType::Hermes | AppType::Pi | AppType::Mcode => {
            if supplier.models.is_empty() {
                return Err(invalid("gateway.invalidSupplier"));
            }
            apps::provider_settings(app, base_url, &secret.api_key, &supplier.models)
                .ok_or_else(|| invalid("gateway.directIncompatible"))?
        }
        _ => return Err(invalid("gateway.directIncompatible")),
    })
}
fn identifier(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 200
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_.:/@".contains(c))
}
fn label(s: &str) -> bool {
    !s.trim().is_empty() && s.len() <= 200 && !s.chars().any(char::is_control)
}
fn valid_endpoint(endpoint: &Endpoint) -> bool {
    let Ok(url) = url::Url::parse(&endpoint.base_url) else {
        return false;
    };
    matches!(
        endpoint.protocol.as_str(),
        "anthropic" | "openai_chat" | "openai_responses" | "gemini_native" | "systemone"
    ) && matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}
fn compatible(app_id: &str, protocol: &str) -> bool {
    accept_protocol_for(app_id, protocol)
}
/// 订阅引擎自身支持 OpenAI Chat / Responses / Anthropic / Gemini 原生四协议，
/// 因此除决策协议（typesafe）外，任何文本应用都可把订阅供应商放进路由组。
fn compatible_supplier(app_id: &str, endpoint: &Endpoint) -> bool {
    if subscriptions::subscription_id(&endpoint.base_url).is_some() && !typesafe::is_app(app_id) {
        return true;
    }
    compatible(app_id, &endpoint.protocol)
}
fn group_has_compatible_leaf(
    catalog: &Catalog,
    group_id: &str,
    app_id: &str,
    depth: usize,
) -> bool {
    if depth > 8 {
        return false;
    }
    let Some(group) = catalog
        .groups
        .iter()
        .find(|g| g.id == group_id && g.enabled)
    else {
        return false;
    };
    group.members.iter().filter(|m| m.enabled).any(|m| {
        if let Some(sup_id) = m.supplier_id.as_deref() {
            catalog
                .suppliers
                .iter()
                .find(|s| s.id == sup_id)
                .is_some_and(|s| compatible_supplier(app_id, &s.endpoint))
        } else if let Some(child_id) = m.group_id.as_deref() {
            group_has_compatible_leaf(catalog, child_id, app_id, depth + 1)
        } else {
            false
        }
    })
}
fn secret_text(s: &str) -> bool {
    !s.is_empty() && s.len() <= 4096 && !s.chars().any(char::is_control)
}
/// 协议决定可用的鉴权字段：anthropic 上游通常接受 x-api-key 或 Bearer 二选一。
fn auth_field_allowed(protocol: &str, auth_field: &str) -> bool {
    match protocol {
        "anthropic" => matches!(auth_field, "ANTHROPIC_API_KEY" | "ANTHROPIC_AUTH_TOKEN"),
        "openai_chat" | "openai_responses" => auth_field == "OPENAI_API_KEY",
        "gemini_native" => auth_field == "GEMINI_API_KEY",
        "systemone" => auth_field == "TYPESAFE_API_KEY",
        _ => false,
    }
}
fn validate_secret(api_key: &str, auth_field: &str, protocol: &str) -> Result<(), AppError> {
    if !secret_text(api_key) || !auth_field_allowed(protocol, auth_field) {
        return Err(invalid("gateway.invalidSecret"));
    }
    Ok(())
}
/// 迁移/导入时按协议与来源策略推导初始鉴权字段。
fn auth_field_for(protocol: &str, strategy: &AuthStrategy) -> &'static str {
    match protocol {
        "anthropic" => {
            if *strategy == AuthStrategy::Anthropic {
                "ANTHROPIC_API_KEY"
            } else {
                "ANTHROPIC_AUTH_TOKEN"
            }
        }
        "gemini_native" => "GEMINI_API_KEY",
        "systemone" => "TYPESAFE_API_KEY",
        _ => "OPENAI_API_KEY",
    }
}

/// Extract a template without writing an application provider or native config.
fn supplier_from_provider(app_id: &str, provider: &Provider) -> Result<Supplier, AppError> {
    let app_type = app(app_id)?;
    // 累加式应用把地址和密钥放在自己的原生字段里（options.baseURL、baseUrl、
    // base_url 等），适配器只认 Codex 的形状，所以先按应用读一次。
    let base_url = apps::provider_credentials(&app_type, &provider.settings_config)
        .map(|(base_url, _)| base_url)
        .or_else(|| {
            get_adapter(&app_type).and_then(|adapter| adapter.extract_base_url(provider).ok())
        })
        .ok_or_else(|| invalid("gateway.invalidSupplier"))?;
    let protocol = match app_id {
        "claude" | "claude-desktop" => {
            match crate::proxy::providers::get_claude_api_format(provider) {
                "openai_chat" => "openai_chat",
                "openai_responses" => "openai_responses",
                "gemini_native" => "gemini_native",
                _ => "anthropic",
            }
        }
        "gemini" | "antigravity" => "gemini_native",
        "opencode" | "openclaw" | "hermes" | "pi" | "mcode" => "openai_chat",
        _ => {
            if crate::proxy::providers::should_convert_codex_responses_to_anthropic(
                provider,
                "/v1/responses",
            ) {
                "anthropic"
            } else if crate::proxy::providers::should_convert_codex_responses_to_chat(
                provider,
                "/v1/responses",
            ) {
                "openai_chat"
            } else {
                "openai_responses"
            }
        }
    }
    .to_string();
    let models = provider_models(provider);
    let supplier = Supplier {
        id: uuid::Uuid::new_v4().to_string(),
        name: provider.name.clone(),
        credential: None,
        endpoint: Endpoint { protocol, base_url },
        models,
    };
    if !valid_endpoint(&supplier.endpoint) {
        return Err(invalid("gateway.invalidSupplier"));
    }
    Ok(supplier)
}

/// 向上游拉取 `/models` 风格的模型清单。URL、鉴权头按协议推导；重定向一律
/// 不跟随，密钥只用于本次请求。供「拉取模型」和「引入供应商时自动补全模型
/// 清单」两个入口共用。
async fn fetch_upstream_model_ids(
    base_url: &str,
    protocol: &str,
    auth_field: &str,
    api_key: &str,
    timeout: std::time::Duration,
) -> Result<Vec<String>, AppError> {
    // System One 没有公开的 /models 列表；模型名由用户手动填写。
    if protocol == "systemone" {
        return Ok(Vec::new());
    }
    // 拉模型列表用的是用户填的 base_url。把 base_url 指向本机模型服务时，请求不能
    // 被系统代理接管（代理对 loopback 的处置不一，常见是回 502），所以本机地址单独
    // 用直连客户端；两者都禁止重定向，避免被 30x 带去别处。
    static FETCH_CLIENT: std::sync::LazyLock<reqwest::Client> = std::sync::LazyLock::new(|| {
        crate::proxy::http_client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("failed to build the model fetch client")
    });
    static FETCH_DIRECT_CLIENT: std::sync::LazyLock<reqwest::Client> =
        std::sync::LazyLock::new(|| {
            crate::proxy::http_client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("failed to build the direct model fetch client")
        });
    let base = base_url.trim_end_matches('/');
    let url = match protocol {
        "gemini_native" if !base.ends_with("/v1beta") && !base.ends_with("/v1") => {
            format!("{base}/v1beta/models")
        }
        _ if url::Url::parse(base).is_ok_and(|u| u.path() == "/" || u.path().is_empty()) => {
            format!("{base}/v1/models")
        }
        _ => format!("{base}/models"),
    };
    let fetch_client = if crate::proxy::http_client::is_loopback_url(&url) {
        &*FETCH_DIRECT_CLIENT
    } else {
        &*FETCH_CLIENT
    };
    let mut request = fetch_client.get(url).timeout(timeout);
    request = match auth_field {
        "ANTHROPIC_API_KEY" => request.header("x-api-key", api_key),
        "GEMINI_API_KEY" => request.header("x-goog-api-key", api_key),
        _ => request.bearer_auth(api_key),
    };
    if protocol == "anthropic" {
        request = request.header("anthropic-version", "2023-06-01");
    }
    let response = request
        .send()
        .await
        .map_err(|_| invalid("gateway.modelFetchFailed"))?;
    if !response.status().is_success() {
        return Err(invalid("gateway.modelFetchFailed"));
    }
    let mut response = response;
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| invalid("gateway.modelFetchFailed"))?
    {
        if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
            return Err(invalid("gateway.limitExceeded"));
        }
        bytes.extend_from_slice(&chunk);
    }
    let body: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|_| invalid("gateway.modelFetchFailed"))?;
    let entries = body
        .get("data")
        .or_else(|| body.get("models"))
        .and_then(|v| v.as_array())
        .ok_or_else(|| invalid("gateway.modelFetchFailed"))?;
    let mut models: Vec<String> = entries
        .iter()
        .filter_map(|entry| {
            ["id", "slug", "name"]
                .iter()
                .find_map(|key| entry.get(key)?.as_str())
        })
        .map(|id| id.strip_prefix("models/").unwrap_or(id))
        .filter(|id| identifier(id))
        .map(str::to_string)
        .collect();
    models.sort();
    models.dedup();
    if models.len() > 200 {
        return Err(invalid("gateway.limitExceeded"));
    }
    Ok(models)
}

pub(crate) fn provider_models(provider: &Provider) -> Vec<String> {
    let mut models = Vec::new();
    for path in [
        "/env/ANTHROPIC_MODEL",
        "/env/ANTHROPIC_DEFAULT_SONNET_MODEL",
        "/env/ANTHROPIC_DEFAULT_OPUS_MODEL",
        "/env/ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "/env/ANTHROPIC_DEFAULT_FABLE_MODEL",
        "/env/ANTHROPIC_SMALL_FAST_MODEL",
        "/env/CLAUDE_CODE_SUBAGENT_MODEL",
        "/env/GEMINI_MODEL",
        "/model",
    ] {
        if let Some(m) = provider
            .settings_config
            .pointer(path)
            .and_then(|v| v.as_str())
        {
            if identifier(m) && !models.iter().any(|v| v == m) {
                models.push(m.to_string());
            }
        }
    }
    if let Some(m) = crate::proxy::providers::codex_provider_upstream_model(provider) {
        if identifier(&m) && !models.contains(&m) {
            models.push(m);
        }
    }
    if let Some(catalog) = provider
        .settings_config
        .pointer("/modelCatalog/models")
        .and_then(|v| v.as_array())
    {
        for model in catalog {
            if let Some(id) = model.get("model").and_then(|v| v.as_str()) {
                if identifier(id) && !models.iter().any(|m| m == id) {
                    models.push(id.to_string());
                }
            }
        }
    }
    // Codex 表单把模型目录写进 config TOML 的 [model_catalog]；引入时一并带上
    if let Some(catalog) = provider
        .settings_config
        .get("config")
        .and_then(|v| v.as_str())
        .and_then(|config| config.parse::<toml::Value>().ok())
    {
        if let Some(entries) = catalog
            .get("model_catalog")
            .and_then(|catalog| catalog.get("models"))
            .and_then(|models| models.as_array())
        {
            for model in entries {
                let id = model
                    .get("model")
                    .and_then(|v| v.as_str())
                    .or_else(|| model.as_str())
                    .map(str::trim)
                    .filter(|id| !id.is_empty());
                if let Some(id) = id {
                    if identifier(id) && !models.iter().any(|m| m == id) {
                        models.push(id.to_string());
                    }
                }
            }
        }
    }
    if let Some(models_value) = provider.settings_config.get("models") {
        // 累加式应用把模型声明在自己的 `models` 字段里：OpenCode/MCode 是对象
        // （键即模型 id），OpenClaw/Hermes/Pi 是 `[{id,name}]` 数组。导入到资源池
        // 时如果不读这里，供应商会变成没有模型的空壳。
        let ids: Vec<&str> = match models_value {
            serde_json::Value::Object(map) => map.keys().map(String::as_str).collect(),
            serde_json::Value::Array(rows) => rows
                .iter()
                .filter_map(|row| {
                    ["id", "model", "name"]
                        .iter()
                        .find_map(|key| row.get(*key)?.as_str())
                })
                .collect(),
            _ => Vec::new(),
        };
        for id in ids {
            if identifier(id) && !models.iter().any(|model| model == id) {
                models.push(id.to_string());
            }
        }
    }
    if let Some(stack_models) = provider
        .meta
        .as_ref()
        .and_then(|meta| meta.stack_models.as_ref())
    {
        for model in stack_models {
            if identifier(&model.model) && !models.contains(&model.model) {
                models.push(model.model.clone());
            }
        }
    }
    models
}

fn reusable_provider_auth(app_id: &str, provider: &Provider) -> Result<AuthInfo, AppError> {
    // Managed accounts carry protocol/account-specific identities. Never turn
    // an inbound account token into a reusable cross-agent credential.
    if provider.uses_managed_account_auth()
        || crate::proxy::providers::is_codex_official_provider(provider)
    {
        return Err(invalid("gateway.managedCredential"));
    }
    let app_type = app(app_id)?;
    let adapter = get_adapter(&app_type).ok_or_else(|| invalid("gateway.invalidApp"))?;
    // 累加式应用的密钥在各自的 `options.apiKey` / `apiKey` / `api_key` 里，
    // 适配器读不到时按 Bearer 兜底。
    let auth = adapter.extract_auth(provider).or_else(|| {
        apps::provider_credentials(&app_type, &provider.settings_config)
            .map(|(_, key)| AuthInfo::new(key, AuthStrategy::Bearer))
    });
    let auth = auth.ok_or_else(|| invalid("gateway.missingCredential"))?;
    if auth.api_key.is_empty()
        || !matches!(
            auth.strategy,
            AuthStrategy::Anthropic
                | AuthStrategy::ClaudeAuth
                | AuthStrategy::Bearer
                | AuthStrategy::Google
        )
    {
        return Err(invalid("gateway.managedCredential"));
    }
    Ok(auth)
}

pub(crate) fn create_tables(conn: &rusqlite::Connection) -> Result<(), AppError> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS gateway_catalog (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS gateway_supplier_secrets (supplier_id TEXT PRIMARY KEY, api_key TEXT NOT NULL, auth_field TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS gateway_traces (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, payload TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS gateway_traces_created ON gateway_traces(created_at);") .map_err(db_error)
}
impl Database {
    /// Read the stored catalog without credential migration or self-healing.
    pub(crate) fn gateway_catalog_snapshot(&self) -> Result<Catalog, AppError> {
        let conn = lock_conn!(self.conn);
        read_catalog(&conn)
    }
    pub fn preview_gateway_route(
        &self,
        app_id: &str,
        model: &str,
    ) -> Result<RoutePreview, AppError> {
        ensure_routing_app(app_id)?;
        let catalog = self.gateway_catalog()?;
        let policy = routing::matched_policy(&catalog, app_id, model)?;
        let decision = policy
            .as_ref()
            .map(|p| self.gateway_runtime.plan(&catalog, p, None, vec![], false))
            .transpose()?;
        let reason = decision
            .as_ref()
            .map(|d| d.reason.clone())
            .unwrap_or_else(|| "no_match".into());
        Ok(RoutePreview {
            revision: catalog.revision,
            policy,
            reason,
            decision,
        })
    }

    /// A virtual client configuration, never an application-owned credential copy.
    pub fn gateway_entry_provider(&self, app_id: &str) -> Result<Option<Provider>, AppError> {
        app(app_id)?;
        let catalog = self.gateway_catalog()?;
        let mut policies: Vec<_> = catalog
            .policies
            .iter()
            .filter(|p| p.enabled && p.app_id == app_id)
            .collect();
        policies.sort_by_key(|p| (p.priority, &p.id));
        let model = if let Some(connection) = routing::app_connection(&catalog, app_id) {
            let Some(group) = catalog.groups.iter().find(|g| {
                Some(&g.id) == connection.group_id.as_ref()
                    && connection.enabled
                    && g.enabled
                    && g.app_ids.iter().any(|a| a == app_id)
            }) else {
                return Ok(None);
            };
            routing::group_alias(group)
        } else if let Some(policy) = policies.first() {
            if !policy.match_model.is_empty() {
                policy.match_model.clone()
            } else if let Some(id) = &policy.group_id {
                match catalog.groups.iter().find(|g| &g.id == id) {
                    Some(group) => routing::group_alias(group),
                    None => format!("group/{id}"),
                }
            } else {
                policy
                    .candidates
                    .first()
                    .ok_or_else(|| invalid("gateway.invalidPolicy"))?
                    .model
                    .clone()
            }
        } else if let Some(group) = catalog
            .groups
            .iter()
            .filter(|g| g.enabled && g.app_ids.iter().any(|a| a == app_id))
            .min_by_key(|g| &g.id)
        {
            routing::group_alias(group)
        } else {
            return Ok(None);
        };
        let Some(route) = self.resolve_gateway_route(app_id, &model)? else {
            return Ok(None);
        };
        let Some(mut provider) = route.providers.first().cloned() else {
            return Ok(None);
        };
        // 组连接下客户端能用的模型是组内全部成员的模型，而不只是当前路由那一家。
        // Codex 只认目录里的条目：只投影首成员会让其他成员（例如组里的 Claude）
        // 在选择器里消失，用户也无法通过模型名点名该成员。
        let in_group = model.strip_prefix("group/").is_some();
        let group_models = if in_group {
            routing::published_models(&catalog, app_id)
        } else {
            Vec::new()
        };
        // 组连接场景：路由按「应用连接」决定组、不依赖模型名，投影可以写首成员的
        // 真实模型（如 GLM-5.3）——CLI 界面会把配置里的模型名原样显示给用户，
        // group/<id> 标记对他们毫无意义。策略直连（match_model 别名）场景必须保留
        // 别名：客户端发送的模型名要能命中策略。
        let in_group = model.strip_prefix("group/").is_some();
        let entry_model = if in_group {
            route
                .models
                .get(&provider.id)
                .cloned()
                .unwrap_or_else(|| model.clone())
        } else {
            model.clone()
        };
        provider.id = format!("gateway-entry:{app_id}");
        provider.name = "PHI".into();
        // This virtual row only projects the client configuration. Runtime
        // forwarding resolves real credentials separately; legacy editor APIs
        // must never expose a pool secret through this provider lookup.
        for pointer in [
            "/env/ANTHROPIC_API_KEY",
            "/env/ANTHROPIC_AUTH_TOKEN",
            "/env/GEMINI_API_KEY",
            "/auth/OPENAI_API_KEY",
        ] {
            if let Some(value) = provider.settings_config.pointer_mut(pointer) {
                *value = serde_json::json!("PHI_VIRTUAL");
            }
        }
        match app_id {
            "claude" => {
                provider.settings_config["env"]["ANTHROPIC_MODEL"] = serde_json::json!(entry_model);
                provider.settings_config["env"]["CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY"] =
                    serde_json::json!("1");
            }
            "gemini" | "antigravity" => {
                provider.settings_config["env"]["GEMINI_MODEL"] = serde_json::json!(entry_model);
            }
            "grokbuild" => {
                provider.settings_config["config"] = serde_json::json!(format!("[models]\ndefault = \"phi\"\n[model.phi]\nname = \"PHI\"\nmodel = {}\nbase_url = {}\napi_key = \"PHI_VIRTUAL\"\napi_backend = \"responses\"\ncontext_window = 500000\n", serde_json::to_string(&entry_model).map_err(db_error)?, serde_json::to_string(provider.settings_config["base_url"].as_str().unwrap_or_default()).map_err(db_error)?));
            }
            "codex" => {
                provider.settings_config["modelCatalog"] =
                    serde_json::json!({ "models": model_catalog_rows(&entry_model, group_models) });
                provider.settings_config["config"] = serde_json::json!(format!("model = {}\nmodel_provider = \"custom\"\n[model_providers.custom]\nname = \"PHI\"\nbase_url = {}\nwire_api = \"responses\"\n", serde_json::to_string(&entry_model).map_err(db_error)?, serde_json::to_string(provider.settings_config["base_url"].as_str().unwrap_or_default()).map_err(db_error)?));
            }
            _ => {
                provider.settings_config["config"] = serde_json::json!(format!("model = {}\nmodel_provider = \"custom\"\n[model_providers.custom]\nname = \"PHI\"\nbase_url = {}\nwire_api = \"responses\"\n", serde_json::to_string(&entry_model).map_err(db_error)?, serde_json::to_string(provider.settings_config["base_url"].as_str().unwrap_or_default()).map_err(db_error)?));
            }
        }
        Ok(Some(provider))
    }

    /// Store the group's catch-all connection, keeping old rules for compatibility
    /// and historical snapshots. The reserved connection takes precedence over them.
    pub(crate) fn select_gateway_group(
        &self,
        app_id: &str,
        group_id: &str,
        revision: Option<u64>,
    ) -> Result<Option<RoutePolicy>, AppError> {
        ensure_routing_app(app_id)?;
        let mut catalog = self.gateway_catalog()?;
        if revision.is_some_and(|r| r != catalog.revision) {
            return Err(invalid("gateway.staleRevision"));
        }
        let mut connection = routing::group_policy(&catalog, app_id, group_id, "")?;
        let previous = routing::app_connection(&catalog, app_id).cloned();
        connection.id = routing::connection_id(app_id);
        connection.match_model.clear();
        catalog.policies.retain(|p| p.id != connection.id);
        catalog.policies.push(connection);
        self.save_gateway_catalog(catalog)?;
        Ok(previous)
    }

    /// 退出路由时移除应用的组连接。没有连接时是 no-op。
    pub(crate) fn clear_gateway_group_connection(&self, app_id: &str) -> Result<(), AppError> {
        ensure_routing_app(app_id)?;
        let mut catalog = self.gateway_catalog()?;
        let id = routing::connection_id(app_id);
        if !catalog.policies.iter().any(|policy| policy.id == id) {
            return Ok(());
        }
        catalog.policies.retain(|policy| policy.id != id);
        self.save_gateway_catalog(catalog)?;
        Ok(())
    }

    /// Compensate a failed client attachment without overwriting unrelated edits.
    pub(crate) fn restore_gateway_group_connection(
        &self,
        app_id: &str,
        selected_group: &str,
        previous: Option<RoutePolicy>,
    ) -> Result<(), AppError> {
        let mut catalog = self.gateway_catalog()?;
        if !routing::app_connection(&catalog, app_id)
            .is_some_and(|p| p.group_id.as_deref() == Some(selected_group) && p.enabled)
        {
            return Ok(());
        }
        catalog
            .policies
            .retain(|p| p.id != routing::connection_id(app_id));
        catalog.policies.extend(previous);
        self.save_gateway_catalog(catalog)?;
        Ok(())
    }

    pub async fn fetch_gateway_models(&self, supplier_id: &str) -> Result<Vec<String>, AppError> {
        let catalog = self.gateway_catalog()?;
        let supplier = catalog
            .suppliers
            .iter()
            .find(|s| s.id == supplier_id)
            .ok_or_else(|| invalid("gateway.missingSupplier"))?;
        let secret = self
            .secret(supplier_id)?
            .ok_or_else(|| invalid("gateway.missingSecret"))?;
        // Use the saved endpoint and credential together. Never return the key or
        // upstream error body to the renderer, nor forward credentials on redirects.
        let (base, secret) = subscriptions::resolve(&supplier.endpoint.base_url, secret)?;
        fetch_upstream_model_ids(
            &base,
            &supplier.endpoint.protocol,
            &secret.auth_field,
            &secret.api_key,
            std::time::Duration::from_secs(15),
        )
        .await
    }
    pub fn gateway_catalog(&self) -> Result<Catalog, AppError> {
        // Legacy catalogs reference per-app credentials; self-heal them before use.
        self.ensure_supplier_secrets()?;
        let conn = lock_conn!(self.conn);
        let mut catalog = read_catalog(&conn)?;
        // 旧目录里的应用清单可能缺项（后来才支持的应用/协议），读的时候按当前规则重算。
        normalize_group_apps(&mut catalog);
        Ok(catalog)
    }
    /// 一次性把旧目录里按应用引用的密钥复制进资源池；来源已失效或属于
    /// OAuth 托管账号（永远不能安全复用）的旧条目被直接移除。
    fn ensure_supplier_secrets(&self) -> Result<(), AppError> {
        let pending: Vec<(String, String, Option<CredentialRef>)> = {
            let conn = lock_conn!(self.conn);
            let catalog = read_catalog(&conn)?;
            if catalog.suppliers.is_empty() {
                return Ok(());
            }
            let owned: HashSet<String> = {
                let mut stmt = conn
                    .prepare("SELECT supplier_id FROM gateway_supplier_secrets")
                    .map_err(db_error)?;
                let rows = stmt
                    .query_map([], |r| r.get::<_, String>(0))
                    .map_err(db_error)?;
                rows.collect::<Result<HashSet<_>, _>>().map_err(db_error)?
            };
            catalog
                .suppliers
                .iter()
                .filter(|s| !owned.contains(&s.id))
                .map(|s| {
                    (
                        s.id.clone(),
                        s.endpoint.protocol.clone(),
                        s.credential.clone(),
                    )
                })
                .collect()
        };
        if pending.is_empty() {
            return Ok(());
        }
        let mut rows = Vec::new();
        let mut dropped: HashSet<String> = HashSet::new();
        for (id, protocol, reference) in pending {
            match reference.map(|r| self.credential_secret(&r, &protocol)) {
                Some(Ok((api_key, auth_field))) => rows.push((id, api_key, auth_field)),
                _ => {
                    dropped.insert(id);
                }
            }
        }
        if rows.is_empty() && dropped.is_empty() {
            return Ok(());
        }
        let mut conn = lock_conn!(self.conn);
        let tx = conn.transaction().map_err(db_error)?;
        for (id, api_key, auth_field) in &rows {
            upsert_secret(&tx, id, api_key, auth_field)?;
        }
        if !dropped.is_empty() {
            let mut catalog = read_catalog(&tx)?;
            catalog.suppliers.retain(|s| !dropped.contains(&s.id));
            for g in &mut catalog.groups {
                g.members.retain(|m| {
                    !m.supplier_id
                        .as_deref()
                        .is_some_and(|sid| dropped.contains(sid))
                });
                if let Some(manual_id) = g.manual_member_id.as_deref() {
                    if !g.members.iter().any(|m| m.id == manual_id) {
                        g.manual_member_id = None;
                    }
                }
                g.rules
                    .retain(|r| g.members.iter().any(|m| m.id == r.member_id));
                if g.classifier
                    .as_ref()
                    .is_some_and(|c| dropped.contains(&c.supplier_id))
                {
                    g.classifier = None;
                    for r in &mut g.rules {
                        r.enabled = false;
                    }
                }
                if g.members.is_empty() || !g.members.iter().any(|m| m.enabled) {
                    g.enabled = false;
                }
            }
            for p in &mut catalog.policies {
                p.candidates.retain(|c| !dropped.contains(&c.supplier_id));
            }
            catalog
                .policies
                .retain(|p| p.group_id.is_some() || !p.candidates.is_empty());
            catalog.revision += 1;
            let payload = serde_json::to_string(&catalog).map_err(db_error)?;
            tx.execute("INSERT INTO gateway_catalog(id,payload) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload", [payload]).map_err(db_error)?;
        }
        tx.commit().map_err(db_error)?;
        Ok(())
    }
    fn secret(&self, supplier_id: &str) -> Result<Option<SupplierSecret>, AppError> {
        let conn = lock_conn!(self.conn);
        conn.query_row(
            "SELECT api_key, auth_field FROM gateway_supplier_secrets WHERE supplier_id=?1",
            [supplier_id],
            |r| {
                Ok(SupplierSecret {
                    api_key: r.get(0)?,
                    auth_field: r.get(1)?,
                })
            },
        )
        .optional()
        .map_err(db_error)
    }
    /// 把资源池供应商落成指定应用的直连供应商行（幂等）：路由页「供应商·直连」
    /// 下拉选中即调用，随后走常规 switch 流程。密钥在落行时从池子复制；池内
    /// 后续改密钥以再次选中时刷新为准。返回固定 provider id，前端用它把
    /// 当前连接映射回 `supplier/{id}` 选项。
    pub fn materialize_supplier_provider(
        &self,
        app_id: &str,
        supplier_id: &str,
    ) -> Result<String, AppError> {
        let app_type = app(app_id)?;
        let catalog = self.gateway_catalog()?;
        let supplier = catalog
            .suppliers
            .iter()
            .find(|s| s.id == supplier_id)
            .ok_or_else(|| invalid("gateway.invalidSupplier"))?;
        let secret = self
            .secret(supplier_id)?
            .ok_or_else(|| invalid("gateway.missingSecret"))?;
        if subscriptions::subscription_id(&supplier.endpoint.base_url).is_some() {
            return Err(invalid("gateway.subscriptionNeedsRouting"));
        }
        let settings = supplier_direct_settings(&app_type, supplier, &secret)?;
        // 累加式应用的供应商标识只允许字母、数字、`-`/`_`（MCode 最严格），
        // 走 `/` 之外的分隔形式；旧四个应用保持原 id 以兼容界面映射。
        let id = if matches!(
            app_type,
            AppType::OpenCode | AppType::OpenClaw | AppType::Hermes | AppType::Pi | AppType::Mcode
        ) {
            format!("gateway-supplier-{supplier_id}")
        } else {
            format!("gateway-supplier:{supplier_id}")
        };
        let provider = Provider::with_id(id.clone(), supplier.name.clone(), settings, None);
        self.save_provider(app_id, &provider)?;
        Ok(id)
    }
    /// 校验后的目录落盘；同事务内维护密钥表：写入/替换指定密钥，并清理
    /// 已不在目录中的供应商密钥，保证“目录即真相”。
    fn persist_catalog(
        &self,
        catalog: Catalog,
        secret: Option<(&str, &str, &str)>,
    ) -> Result<Catalog, AppError> {
        self.persist_catalog_with_secrets(catalog, &secret.into_iter().collect::<Vec<_>>())
    }
    fn persist_catalog_with_secrets(
        &self,
        mut catalog: Catalog,
        secrets: &[(&str, &str, &str)],
    ) -> Result<Catalog, AppError> {
        let mut conn = lock_conn!(self.conn);
        let tx = conn.transaction().map_err(db_error)?;
        let old = read_catalog(&tx)?;
        if old.revision != catalog.revision {
            return Err(invalid("gateway.staleRevision"));
        }
        catalog.revision += 1;
        normalize_group_apps(&mut catalog);
        let payload = serde_json::to_string(&catalog).map_err(db_error)?;
        tx.execute("INSERT INTO gateway_catalog(id,payload) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload", [payload]).map_err(db_error)?;
        for (id, api_key, auth_field) in secrets {
            upsert_secret(&tx, id, api_key, auth_field)?;
        }
        let ids: Vec<String> = catalog.suppliers.iter().map(|s| s.id.clone()).collect();
        if ids.is_empty() {
            tx.execute("DELETE FROM gateway_supplier_secrets", [])
                .map_err(db_error)?;
        } else {
            let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
            let sql = format!(
                "DELETE FROM gateway_supplier_secrets WHERE supplier_id NOT IN ({placeholders})"
            );
            tx.execute(&sql, params_from_iter(ids.iter()))
                .map_err(db_error)?;
        }
        tx.commit().map_err(db_error)?;
        Ok(catalog)
    }
    pub fn save_gateway_catalog(&self, catalog: Catalog) -> Result<Catalog, AppError> {
        self.validate_gateway_catalog(&catalog)?;
        for supplier in &catalog.suppliers {
            let secret = self
                .secret(&supplier.id)?
                .ok_or_else(|| invalid("gateway.missingSecret"))?;
            validate_secret(
                &secret.api_key,
                &secret.auth_field,
                &supplier.endpoint.protocol,
            )?;
        }
        self.persist_catalog(catalog, None)
    }
    pub fn create_gateway_supplier(&self, input: SupplierUpsert) -> Result<Catalog, AppError> {
        let mut catalog = self.gateway_catalog()?;
        if input
            .revision
            .is_some_and(|revision| revision != catalog.revision)
        {
            return Err(invalid("gateway.staleRevision"));
        }
        let Some(name) = input.name else {
            return Err(invalid("gateway.invalidSupplier"));
        };
        let Some(endpoint) = input.endpoint else {
            return Err(invalid("gateway.invalidSupplier"));
        };
        let Some(models) = input.models else {
            return Err(invalid("gateway.invalidSupplier"));
        };
        let Some(api_key) = input.api_key.filter(|k| !k.is_empty()) else {
            return Err(invalid("gateway.invalidSecret"));
        };
        let Some(auth_field) = input.auth_field else {
            return Err(invalid("gateway.invalidSecret"));
        };
        validate_secret(&api_key, &auth_field, &endpoint.protocol)?;
        let supplier = Supplier {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            credential: None,
            endpoint,
            models,
        };
        catalog.suppliers.push(supplier.clone());
        self.validate_gateway_catalog(&catalog)?;
        self.persist_catalog(catalog, Some((&supplier.id, &api_key, &auth_field)))
    }
    pub async fn create_gateway_supplier_from_template(
        &self,
        app_id: &str,
        provider: &Provider,
        revision: u64,
    ) -> Result<Catalog, AppError> {
        self.create_gateway_template_suppliers(&[(app_id, provider.clone())], revision)
            .await
    }

    pub async fn create_gateway_suppliers_from_universal(
        &self,
        provider: &UniversalProvider,
        revision: u64,
    ) -> Result<Catalog, AppError> {
        let providers: Vec<_> = [
            ("claude", provider.to_claude_provider()),
            ("codex", provider.to_codex_provider()),
            ("gemini", provider.to_gemini_provider()),
        ]
        .into_iter()
        .filter_map(|(app, provider)| provider.map(|p| (app, p)))
        .collect();
        self.create_gateway_template_suppliers(&providers, revision)
            .await
    }

    /// A universal template may have several protocols. Validate all of them
    /// before a single transaction, so retries never leave a partial import.
    async fn create_gateway_template_suppliers(
        &self,
        providers: &[(&str, Provider)],
        revision: u64,
    ) -> Result<Catalog, AppError> {
        if providers.is_empty() {
            return Err(invalid("gateway.invalidSupplier"));
        }
        let mut catalog = self.gateway_catalog()?;
        if catalog.revision != revision {
            return Err(invalid("gateway.staleRevision"));
        }
        let mut secrets = Vec::new();
        for (app_id, provider) in providers {
            let auth = reusable_provider_auth(app_id, provider)?;
            let mut supplier = supplier_from_provider(app_id, provider)?;
            let field = auth_field_for(&supplier.endpoint.protocol, &auth.strategy);
            validate_secret(&auth.api_key, field, &supplier.endpoint.protocol)?;
            // 引入即补全模型清单：静态提取（env / 模型目录）之外，向上游 /models
            // 拉取一份并合并。拉取失败不阻断创建——清单之后仍可手工编辑或重试。
            if let Ok(mut fetched) = fetch_upstream_model_ids(
                &supplier.endpoint.base_url,
                &supplier.endpoint.protocol,
                field,
                &auth.api_key,
                std::time::Duration::from_secs(3),
            )
            .await
            {
                fetched.retain(|id| !supplier.models.contains(id));
                supplier.models.extend(fetched);
                supplier.models.truncate(200);
            }
            secrets.push((supplier.id.clone(), auth.api_key, field));
            catalog.suppliers.push(supplier);
        }
        self.validate_gateway_catalog(&catalog)?;
        let writes: Vec<_> = secrets
            .iter()
            .map(|(id, key, field)| (id.as_str(), key.as_str(), *field))
            .collect();
        self.persist_catalog_with_secrets(catalog, &writes)
    }
    pub fn update_gateway_supplier(
        &self,
        supplier_id: &str,
        input: SupplierUpsert,
    ) -> Result<Catalog, AppError> {
        let mut catalog = self.gateway_catalog()?;
        if input
            .revision
            .is_some_and(|revision| revision != catalog.revision)
        {
            return Err(invalid("gateway.staleRevision"));
        }
        let supplier = catalog
            .suppliers
            .iter_mut()
            .find(|s| s.id == supplier_id)
            .ok_or_else(|| invalid("gateway.missingSupplier"))?;
        if let Some(name) = input.name {
            supplier.name = name;
        }
        if let Some(endpoint) = input.endpoint {
            supplier.endpoint = endpoint;
        }
        if let Some(models) = input.models {
            supplier.models = models;
        }
        // 密钥是补丁语义：只改传入的字段，其余保持原值。
        let replacement = match (input.api_key.filter(|k| !k.is_empty()), input.auth_field) {
            (Some(api_key), Some(auth_field)) => Some((api_key, auth_field)),
            (Some(api_key), None) => {
                let existing = self
                    .secret(supplier_id)?
                    .ok_or_else(|| invalid("gateway.invalidSecret"))?;
                Some((api_key, existing.auth_field))
            }
            (None, Some(auth_field)) => {
                let existing = self
                    .secret(supplier_id)?
                    .ok_or_else(|| invalid("gateway.invalidSecret"))?;
                Some((existing.api_key, auth_field))
            }
            (None, None) => None,
        };
        if let Some((api_key, auth_field)) = &replacement {
            validate_secret(api_key, auth_field, &supplier.endpoint.protocol)?;
        } else {
            let existing = self
                .secret(supplier_id)?
                .ok_or_else(|| invalid("gateway.missingSecret"))?;
            validate_secret(
                &existing.api_key,
                &existing.auth_field,
                &supplier.endpoint.protocol,
            )?;
        }
        self.validate_gateway_catalog(&catalog)?;
        match replacement {
            Some((api_key, auth_field)) => {
                self.persist_catalog(catalog, Some((supplier_id, &api_key, &auth_field)))
            }
            None => self.persist_catalog(catalog, None),
        }
    }
    fn credential_provider(&self, reference: &CredentialRef) -> Result<Provider, AppError> {
        app(&reference.app_id)?;
        let provider = self
            .get_provider_by_id(&reference.provider_id, &reference.app_id)?
            .ok_or_else(|| invalid("gateway.missingCredential"))?;
        reusable_provider_auth(&reference.app_id, &provider)?;
        Ok(provider)
    }
    /// 从应用配置里提取一次密钥（仅用于导入/迁移），返回 (api_key, auth_field)。
    fn credential_secret(
        &self,
        reference: &CredentialRef,
        protocol: &str,
    ) -> Result<(String, String), AppError> {
        let provider = self.credential_provider(reference)?;
        let app_type = app(&reference.app_id)?;
        let adapter = get_adapter(&app_type).ok_or_else(|| invalid("gateway.invalidApp"))?;
        let auth = adapter.extract_auth(&provider).or_else(|| {
            apps::provider_credentials(&app_type, &provider.settings_config)
                .map(|(_, key)| AuthInfo::new(key, AuthStrategy::Bearer))
        });
        let auth = auth.ok_or_else(|| invalid("gateway.missingCredential"))?;
        Ok((
            auth.api_key,
            auth_field_for(protocol, &auth.strategy).to_string(),
        ))
    }
    fn validate_gateway_catalog(&self, catalog: &Catalog) -> Result<(), AppError> {
        routing::validate(catalog)?;
        routing::validate_aliases(catalog)?;
        if catalog.suppliers.len() > 500 || catalog.policies.len() > 500 {
            return Err(invalid("gateway.limitExceeded"));
        }
        let mut ids = HashSet::new();
        for s in &catalog.suppliers {
            if !identifier(&s.id)
                || !label(&s.name)
                || !ids.insert(&s.id)
                || !valid_endpoint(&s.endpoint)
                || s.models.len() > 200
                || s.models.iter().any(|m| !identifier(m))
                || s.models.iter().collect::<HashSet<_>>().len() != s.models.len()
            {
                return Err(invalid("gateway.invalidSupplier"));
            }
        }
        let mut policies = HashSet::new();
        let mut matches = HashSet::new();
        for p in &catalog.policies {
            ensure_routing_app(&p.app_id)?;
            if !identifier(&p.id)
                || !label(&p.name)
                || !policies.insert(&p.id)
                || (!p.match_model.is_empty() && !identifier(&p.match_model))
                || (p.enabled && p.candidates.is_empty() && p.group_id.is_none())
                || p.candidates.len() > 11
                || (!p.failover && p.candidates.len() > 1)
                || (p.id.starts_with("connection/")
                    && (p.id != routing::connection_id(&p.app_id)
                        || !p.match_model.is_empty()
                        || !p.candidates.is_empty()))
                || (p.enabled
                    && p.id != routing::connection_id(&p.app_id)
                    && !matches.insert((&p.app_id, &p.match_model, p.priority)))
            {
                return Err(invalid("gateway.invalidPolicy"));
            }
            let mut candidates = HashSet::new();
            for c in &p.candidates {
                let s = catalog
                    .suppliers
                    .iter()
                    .find(|s| s.id == c.supplier_id)
                    .ok_or_else(|| invalid("gateway.missingSupplier"))?;
                if !s.models.contains(&c.model)
                    || !compatible_supplier(&p.app_id, &s.endpoint)
                    || !candidates.insert(&c.supplier_id)
                {
                    return Err(invalid("gateway.invalidCandidate"));
                }
            }
        }
        Ok(())
    }
    pub fn preview_gateway_import(&self, source: CredentialRef) -> Result<ImportPreview, AppError> {
        let provider = self.credential_provider(&source)?;
        let mut supplier = supplier_from_provider(&source.app_id, &provider)?;
        supplier.credential = Some(source.clone());
        let fingerprint = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&provider).map_err(db_error)?)
        );
        let already_imported = self
            .gateway_catalog()?
            .suppliers
            .iter()
            .any(|s| s.credential.as_ref() == Some(&source));
        Ok(ImportPreview {
            source,
            fingerprint,
            supplier,
            already_imported,
        })
    }
    pub fn apply_gateway_import(
        &self,
        preview: ImportPreview,
        revision: u64,
    ) -> Result<Catalog, AppError> {
        let fresh = self.preview_gateway_import(preview.source.clone())?;
        if fresh.fingerprint != preview.fingerprint {
            return Err(invalid("gateway.staleImport"));
        }
        if fresh.already_imported {
            return Err(invalid("gateway.alreadyImported"));
        }
        // 复制一次密钥进资源池；之后目录与来源应用配置彻底解耦。
        let (api_key, auth_field) =
            self.credential_secret(&preview.source, &fresh.supplier.endpoint.protocol)?;
        let mut catalog = self.gateway_catalog()?;
        if catalog.revision != revision {
            return Err(invalid("gateway.staleRevision"));
        }
        // Use freshly derived metadata, never caller-supplied source settings.
        let supplier = fresh.supplier;
        catalog.suppliers.push(supplier.clone());
        self.validate_gateway_catalog(&catalog)?;
        self.persist_catalog(catalog, Some((&supplier.id, &api_key, &auth_field)))
    }
    pub fn resolve_gateway_route(
        &self,
        app_id: &str,
        model: &str,
    ) -> Result<Option<ResolvedRoute>, AppError> {
        let catalog = self.gateway_catalog()?;
        let Some(policy) = routing::matched_policy(&catalog, app_id, model)? else {
            return Ok(None);
        };
        let decision = self
            .gateway_runtime
            .plan(&catalog, &policy, None, vec![], false)?;
        self.materialize_gateway_route(&catalog, app_id, policy, decision)
            .map(Some)
    }

    /// System One 没有连接策略，也没有客户端可写的原生配置；按模型名从
    /// `app_ids` 含 `typesafe` 的组里选一个，再复用普通的组决策与故障转移。
    pub fn resolve_typesafe_route(&self, model: &str) -> Result<Option<ResolvedRoute>, AppError> {
        let catalog = self.gateway_catalog()?;
        let Some(group_id) =
            typesafe::group_for_model(&catalog, model).map(|group| group.id.clone())
        else {
            return Ok(None);
        };
        let mut policy = routing::group_policy(&catalog, typesafe::APP_ID, &group_id, model)?;
        // 请求里的模型名点名组内成员：组里可以同时放 jev-latest 与其它决策模型，
        // 不能让策略把请求改写成另一个成员。组别名本身不参与点名。
        policy.request_model = match routing::resolve_group_alias(&catalog, typesafe::APP_ID, model)
        {
            Some((_, pinned)) => pinned,
            None => model.to_string(),
        };
        let decision = self
            .gateway_runtime
            .plan(&catalog, &policy, None, vec![], true)?;
        self.materialize_gateway_route(&catalog, typesafe::APP_ID, policy, decision)
            .map(Some)
    }

    pub async fn plan_gateway_request(
        &self,
        app_id: &str,
        model: &str,
        session: Option<&str>,
        body: &serde_json::Value,
        persist: bool,
    ) -> Result<Option<(ResolvedRoute, crate::proxy::gateway_observer::Trace)>, AppError> {
        // 三方应用（`tool = external`）的请求以入口协议的协议身份参与选组，但轨迹要
        // 同时记下它自己的身份：`app_id` 始终是真正被借用的应用身份。
        let uses_external_key = crate::proxy::ledger_observer::has_access_binding();
        let mut app_type = uses_external_key.then(|| app_id.to_string());
        let catalog = self.gateway_catalog()?;
        let policy = if uses_external_key {
            routing::matched_unbound_policy(&catalog, app_id, model)?
        } else if app_id == "pi" {
            let bot_app = crate::proxy::ledger_observer::bot_id()
                .and_then(|id| {
                    self.router_settings()
                        .ok()?
                        .agents
                        .into_iter()
                        .find(|a| a.id == id)
                        .map(|a| {
                            a.app_id
                                .trim()
                                .parse::<AppType>()
                                .map(|t| t.as_str().to_string())
                                .unwrap_or_else(|_| a.app_id.trim().to_string())
                        })
                })
                .filter(|id| !id.is_empty() && id != "pi");
            if let Some(bot_app_id) = bot_app {
                if let Some(group) = routing::app_routed_group(&catalog, &bot_app_id) {
                    if !group_has_compatible_leaf(&catalog, &group.id, "pi", 0) {
                        return Err(invalid("gateway.invalidCandidate"));
                    }
                    let mut policy = routing::group_policy(&catalog, &bot_app_id, &group.id, "")?;
                    if let Some(conn) = routing::app_connection(&catalog, &bot_app_id) {
                        policy.id = conn.id.clone();
                    }
                    policy.request_model =
                        match routing::resolve_group_alias(&catalog, &bot_app_id, model) {
                            Some((_, pinned)) => pinned,
                            None => model.to_string(),
                        };
                    app_type = Some(bot_app_id);
                    Some(policy)
                } else {
                    routing::matched_policy(&catalog, app_id, model)?
                }
            } else {
                routing::matched_policy(&catalog, app_id, model)?
            }
        } else {
            routing::matched_policy(&catalog, app_id, model)?
        };
        crate::proxy::ledger_observer::authorize_group(
            policy.as_ref().and_then(|p| p.group_id.as_deref()),
        )?;
        let Some(policy) = policy else {
            return Ok(None);
        };
        let session = session.map(|s| {
            routing::session_hash(
                app_id,
                &format!(
                    "{}:{s}",
                    crate::proxy::ledger_observer::session_namespace().unwrap_or_default()
                ),
            )
        });
        let initial =
            self.gateway_runtime
                .plan(&catalog, &policy, session.clone(), vec![], false)?;
        let binding = crate::proxy::ledger_observer::external_binding();
        let trace = std::sync::Arc::new(std::sync::Mutex::new(RequestTrace {
            id: crate::proxy::ledger_observer::request_id()
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            created_at: chrono::Utc::now().timestamp_millis(),
            app_id: app_id.into(),
            app_type,
            binding_id: binding.as_ref().map(|binding| binding.id.clone()),
            binding_name: binding.map(|binding| binding.name),
            request_model: model.into(),
            catalog_revision: catalog.revision,
            policy: policy.clone(),
            events: vec![],
            outcome: "pending".into(),
            latency_ms: 0,
            input_tokens: None,
            output_tokens: None,
            estimated_cost: None,
            decision: Some(initial.clone()),
            persist,
        }));
        // Register before any network call: cancellation while classifying must
        // leave an interrupted request, not an untracked classifier charge.
        crate::proxy::gateway_observer::register(&trace);
        self.write_gateway_trace(&*trace.lock().map_err(|_| invalid("gateway.traceLock"))?)?;
        let mut intents = vec![];
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(6);
        for group in &initial.groups {
            if group.enabled
                && group.strategy != routing::Strategy::Manual
                && group.rules.iter().any(|r| {
                    r.enabled
                        && group
                            .members
                            .iter()
                            .any(|m| m.enabled && m.id == r.member_id)
                })
            {
                {
                    let mut snapshot = trace.lock().map_err(|_| invalid("gateway.traceLock"))?;
                    if let Some(decision) = &mut snapshot.decision {
                        decision.intents.push(routing::IntentDecision {
                            group_id: group.id.clone(),
                            outcome: "pending".into(),
                            supplier_id: group
                                .classifier
                                .as_ref()
                                .map(|c| c.supplier_id.clone())
                                .unwrap_or_default(),
                            model: group
                                .classifier
                                .as_ref()
                                .map(|c| c.model.clone())
                                .unwrap_or_default(),
                            ..Default::default()
                        });
                    }
                    self.write_gateway_trace(&snapshot)?;
                }
                intents.push(
                    intent::classify(
                        self,
                        &catalog,
                        group,
                        app_id,
                        session.as_deref(),
                        body,
                        deadline,
                    )
                    .await,
                );
                let mut snapshot = trace.lock().map_err(|_| invalid("gateway.traceLock"))?;
                if let Some(decision) = &mut snapshot.decision {
                    decision.intents = intents.clone();
                }
                self.write_gateway_trace(&snapshot)?;
            }
        }
        let decision = self
            .gateway_runtime
            .plan(&catalog, &policy, session, intents, true)?;
        let route = self.materialize_gateway_route(&catalog, app_id, policy, decision)?;
        {
            let mut snapshot = trace.lock().map_err(|_| invalid("gateway.traceLock"))?;
            snapshot.decision = Some(route.decision.clone());
            snapshot.policy = route.policy.clone();
            if route.providers.is_empty() {
                snapshot.outcome = if route.decision.candidates.is_empty() {
                    "configuration"
                } else {
                    "circuit_open"
                }
                .into();
            }
            self.write_gateway_trace(&snapshot)?;
        }
        Ok(Some((route, trace)))
    }
    fn materialize_gateway_route(
        &self,
        catalog: &Catalog,
        app_id: &str,
        mut policy: RoutePolicy,
        decision: routing::RouteDecision,
    ) -> Result<ResolvedRoute, AppError> {
        let mut providers = Vec::new();
        let mut models = HashMap::new();
        let mut supplier_ids = HashMap::new();
        let mut first_error: Option<AppError> = None;
        if let Some(group) = decision.groups.first() {
            policy.failover = group.failover;
        }
        let max = decision
            .groups
            .first()
            .map(|g| {
                if g.failover {
                    g.max_attempts as usize
                } else {
                    1
                }
            })
            .unwrap_or(if policy.failover { 11 } else { 1 });
        // 取材料的失败（密钥被删、订阅引擎不可用）不应占用尝试名额：先试
        // 所有真正可用的候选，再拿被尝试上限挡住的候选做后备，否则一个坏
        // 供应商会让整组失去故障转移。
        let ordered = decision.candidates.iter().filter(|c| c.available).chain(
            decision
                .candidates
                .iter()
                .filter(|c| !c.available && c.reason == "attempt_limit"),
        );
        for c in ordered {
            if providers.len() >= max {
                break;
            }
            let supplier = catalog
                .suppliers
                .iter()
                .find(|s| s.id == c.supplier_id)
                .ok_or_else(|| invalid("gateway.missingSupplier"))?;
            let secret = match self.secret(&supplier.id)? {
                Some(secret) => secret,
                None => {
                    first_error.get_or_insert_with(|| invalid("gateway.missingSecret"));
                    continue;
                }
            };
            let mut provider = Provider::with_id(
                if policy.group_id.is_some() {
                    format!(
                        "gateway:{}:{:x}",
                        supplier.id,
                        Sha256::digest(c.model.as_bytes())
                    )
                } else {
                    format!("gateway:{}", supplier.id)
                },
                supplier.name.clone(),
                serde_json::json!({}),
                None,
            );
            let is_subscription =
                subscriptions::subscription_id(&supplier.endpoint.base_url).is_some();
            let (resolved_base, secret) =
                match subscriptions::resolve_for_app(&supplier.endpoint.base_url, secret, app_id) {
                    Ok(value) => value,
                    Err(error) => {
                        log::warn!(
                            "[GATEWAY] 供应商 {} 无法解析，尝试下一个候选: {error}",
                            supplier.name
                        );
                        first_error.get_or_insert(error);
                        continue;
                    }
                };
            let base = &resolved_base;
            let protocol = if is_subscription && matches!(app_id, "gemini" | "antigravity") {
                "gemini_native"
            } else {
                supplier.endpoint.protocol.as_str()
            };
            let api_key_field: String = match (app_id, secret.auth_field.as_str()) {
                ("claude" | "claude-desktop" | "codex" | "grokbuild", "ANTHROPIC_API_KEY") => {
                    "ANTHROPIC_API_KEY".to_string()
                }
                ("claude" | "claude-desktop", _) => "ANTHROPIC_AUTH_TOKEN".to_string(),
                ("gemini" | "antigravity", _) => "GEMINI_API_KEY".to_string(),
                ("typesafe", _) => "TYPESAFE_API_KEY".to_string(),
                // Chat 入口（OpenCode / Pi …）接 Anthropic 上游时同样要考虑鉴权方式：
                // x-api-key 的供应商用 Bearer 会 401。
                _ if protocol == "anthropic" && secret.auth_field == "ANTHROPIC_API_KEY" => {
                    "ANTHROPIC_API_KEY".to_string()
                }
                _ => "OPENAI_API_KEY".to_string(),
            };
            provider.meta = Some(ProviderMeta {
                api_format: Some(protocol.to_string()),
                api_key_field: Some(api_key_field.clone()),
                ..Default::default()
            });
            provider.settings_config = match app_id {
                "claude" | "claude-desktop" => {
                    let mut env = serde_json::Map::new();
                    env.insert(
                        "ANTHROPIC_BASE_URL".to_string(),
                        serde_json::Value::String(base.clone()),
                    );
                    env.insert(api_key_field, serde_json::Value::String(secret.api_key));
                    serde_json::json!({"env": env})
                }
                "gemini" | "antigravity" => {
                    serde_json::json!({"env": {"GOOGLE_GEMINI_BASE_URL": base, "GEMINI_API_KEY": secret.api_key}})
                }
                "typesafe" => {
                    serde_json::json!({"base_url": base, "auth": {"TYPESAFE_API_KEY": secret.api_key}, "config": ""})
                }
                // 其余路由入口都由 Codex 系适配器转发，地址与 Bearer 凭据放在
                // 它认识的字段里；`config` 留空，不写客户端文件。
                _ => {
                    serde_json::json!({"base_url": base, "auth": {"OPENAI_API_KEY": secret.api_key}, "config": ""})
                }
            };
            supplier_ids.insert(provider.id.clone(), supplier.id.clone());
            models.insert(provider.id.clone(), c.model.clone());
            providers.push(provider);
        }
        // 一个候选都没做成：把第一个具体原因返回（缺密钥 / 订阅引擎不可用）。
        // 全部处于冷却时保持空列表，调用方会带上各自原因报「无可用出口」。
        if providers.is_empty() {
            if let Some(error) = first_error {
                return Err(error);
            }
        }
        Ok(ResolvedRoute {
            revision: catalog.revision,
            timeouts: decision.groups.first().map(|g| RouteTimeouts {
                streaming_first_byte: g.streaming_first_byte_timeout,
                streaming_idle: g.streaming_idle_timeout,
                non_streaming: g.non_streaming_timeout,
            }),
            policy,
            providers,
            models,
            supplier_ids,
            decision,
        })
    }
    pub fn write_gateway_trace(&self, trace: &RequestTrace) -> Result<(), AppError> {
        self.ledger_route(trace).inspect_err(|_error| {
            self.ledger_available
                .store(false, std::sync::atomic::Ordering::Release);
        })?;
        self.gateway_runtime.observe(trace);
        if !trace.persist {
            return Ok(());
        }
        let conn = lock_conn!(self.conn);
        conn.execute("INSERT INTO gateway_traces(id,created_at,payload) VALUES(?1,?2,?3) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload", params![trace.id, trace.created_at, serde_json::to_string(trace).map_err(db_error)?]).map_err(db_error)?;
        conn.execute("DELETE FROM gateway_traces WHERE id IN (SELECT id FROM gateway_traces ORDER BY created_at DESC LIMIT -1 OFFSET 1000)", []).map_err(db_error)?;
        Ok(())
    }
    pub fn gateway_traces(&self) -> Result<Vec<RequestTrace>, AppError> {
        let conn = lock_conn!(self.conn);
        let mut stmt = conn
            .prepare("SELECT payload FROM gateway_traces ORDER BY created_at DESC LIMIT 100")
            .map_err(db_error)?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(db_error)?;
        rows.map(|row| serde_json::from_str(&row.map_err(db_error)?).map_err(db_error))
            .collect()
    }
}
fn upsert_secret(
    tx: &rusqlite::Transaction<'_>,
    supplier_id: &str,
    api_key: &str,
    auth_field: &str,
) -> Result<(), AppError> {
    tx.execute("INSERT INTO gateway_supplier_secrets(supplier_id,api_key,auth_field) VALUES(?1,?2,?3) ON CONFLICT(supplier_id) DO UPDATE SET api_key=excluded.api_key, auth_field=excluded.auth_field",
        params![supplier_id, api_key, auth_field]).map_err(db_error)?;
    Ok(())
}
fn read_catalog(conn: &rusqlite::Connection) -> Result<Catalog, AppError> {
    let payload: Option<String> = conn
        .query_row("SELECT payload FROM gateway_catalog WHERE id=1", [], |r| {
            r.get(0)
        })
        .optional()
        .map_err(db_error)?;
    payload
        .map(|p| serde_json::from_str(&p).map_err(db_error))
        .unwrap_or_else(|| Ok(Catalog::default()))
}

/// Only fixed error categories enter the trace, never upstream bodies/URLs/keys.
pub fn error_category(error: &crate::proxy::ProxyError) -> &'static str {
    use crate::proxy::ProxyError::*;
    match error {
        UpstreamError {
            status: 401 | 403, ..
        }
        | AuthError(_) => "authentication",
        UpstreamError { status: 408, .. } | Timeout(_) | StreamIdleTimeout(_) => "timeout",
        UpstreamError { status: 499, .. } => "client_closed",
        UpstreamError { status: 429, .. } => "rate_limit",
        UpstreamError {
            status: 500..=599, ..
        } => "upstream_unavailable",
        UpstreamError { .. } | InvalidRequest(_) => "request_rejected",
        AllProvidersCircuitOpen => "circuit_open",
        ConfigError(_) | NoAvailableProvider | NoProvidersConfigured => "configuration",
        _ => "transport",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::Database;

    fn memory_db() -> Database {
        Database::memory().expect("memory db")
    }

    fn test_provider(id: &str, key_var: &str) -> crate::provider::Provider {
        crate::provider::Provider::with_id(
            id.into(),
            format!("test-{id}"),
            serde_json::json!({"env": {
                "ANTHROPIC_BASE_URL": "http://127.0.0.1:9",
                (key_var): "sk-test-key",
                "ANTHROPIC_MODEL": "claude-sonnet-4-5",
            }}),
            None,
        )
    }

    fn test_supplier(id: &str) -> Supplier {
        Supplier {
            id: id.into(),
            name: format!("supplier-{id}"),
            credential: None,
            endpoint: Endpoint {
                protocol: "anthropic".into(),
                base_url: "https://relay.example.com".into(),
            },
            models: vec!["claude-sonnet-4-5".into(), "routed-model".into()],
        }
    }

    #[tokio::test]
    async fn templates_create_pool_credentials_without_application_rows() {
        let db = memory_db();
        let mut claude = test_provider("draft", "ANTHROPIC_API_KEY");
        claude.settings_config["env"]["ANTHROPIC_DEFAULT_SONNET_MODEL"] =
            serde_json::json!("second-model");
        let mut converted = claude.clone();
        converted.meta = Some(ProviderMeta {
            api_format: Some("openai_chat".into()),
            ..Default::default()
        });
        let codex = Provider::with_id(
            "draft".into(),
            "Codex template".into(),
            serde_json::json!({
                "auth": {"OPENAI_API_KEY": "template-key"},
                "modelCatalog": {"models": [{"model": "custom-model"}, {"model": "catalog-model"}]},
                "config": "model = \"custom-model\"\nmodel_provider = \"custom\"\n[model_providers.custom]\nbase_url = \"http://127.0.0.1:9/v1\"\nwire_api = \"responses\"\n"
            }),
            None,
        );
        let gemini = Provider::with_id(
            "draft".into(),
            "Gemini template".into(),
            serde_json::json!({"env": {
                "GEMINI_API_KEY": "template-key", "GOOGLE_GEMINI_BASE_URL": "https://example.com", "GEMINI_MODEL": "gemini-model"
            }}),
            None,
        );
        let grok = Provider::with_id(
            "draft".into(),
            "Grok template".into(),
            serde_json::json!({
                "config": "[models]\ndefault = \"custom\"\n[model.custom]\nname = \"Custom\"\nmodel = \"grok-model\"\nbase_url = \"http://127.0.0.1:9/v1\"\napi_key = \"template-key\"\napi_backend = \"responses\"\ncontext_window = 500000\n"
            }),
            None,
        );
        for (index, (app, provider, protocol, field, model)) in [
            (
                "claude",
                claude,
                "anthropic",
                "ANTHROPIC_API_KEY",
                "second-model",
            ),
            (
                "claude",
                converted,
                "openai_chat",
                "OPENAI_API_KEY",
                "second-model",
            ),
            (
                "codex",
                codex,
                "openai_responses",
                "OPENAI_API_KEY",
                "catalog-model",
            ),
            (
                "gemini",
                gemini,
                "gemini_native",
                "GEMINI_API_KEY",
                "gemini-model",
            ),
            (
                "grokbuild",
                grok,
                "openai_responses",
                "OPENAI_API_KEY",
                "grok-model",
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let saved = db
                .create_gateway_supplier_from_template(app, &provider, index as u64)
                .await
                .unwrap();
            let supplier = saved.suppliers.last().unwrap();
            assert_eq!(supplier.endpoint.protocol, protocol);
            assert!(supplier.models.contains(&model.to_string()));
            assert!(supplier.credential.is_none());
            assert_eq!(db.secret(&supplier.id).unwrap().unwrap().auth_field, field);
            assert!(db.get_provider_by_id("draft", app).unwrap().is_none());
            assert!(!serde_json::to_string(&saved)
                .unwrap()
                .contains("template-key"));
            assert!(!serde_json::to_string(&saved)
                .unwrap()
                .contains("sk-test-key"));
        }
        let provider = test_provider("stale", "ANTHROPIC_API_KEY");
        assert!(db
            .create_gateway_supplier_from_template("claude", &provider, 0)
            .await
            .unwrap_err()
            .to_string()
            .contains("staleRevision"));
        let mut managed = provider.clone();
        managed.meta = Some(ProviderMeta {
            provider_type: Some("codex_oauth".into()),
            ..Default::default()
        });
        assert!(db
            .create_gateway_supplier_from_template("codex", &managed, 5)
            .await
            .is_err());
        assert_eq!(db.gateway_catalog().unwrap().suppliers.len(), 5);
        assert_eq!(secret_count(&db), 5);
    }

    #[tokio::test]
    async fn templates_import_upstream_models_and_merge_with_static_ones() {
        let upstream = axum::Router::new().route(
            "/v1/models",
            axum::routing::get(|| async {
                axum::Json(serde_json::json!({
                    "data": [
                        {"id": "fetched-b"},
                        {"id": "fetched-a"},
                        {"id": "claude-sonnet-4-5"}
                    ]
                }))
            }),
        );
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, upstream).await.unwrap();
        });

        let db = memory_db();
        let mut provider = test_provider("draft", "ANTHROPIC_API_KEY");
        provider.settings_config["env"]["ANTHROPIC_BASE_URL"] =
            serde_json::json!(format!("http://{address}"));
        let saved = db
            .create_gateway_supplier_from_template("claude", &provider, 0)
            .await
            .unwrap();
        let supplier = saved.suppliers.last().unwrap();
        for model in ["claude-sonnet-4-5", "fetched-a", "fetched-b"] {
            assert!(
                supplier.models.contains(&model.to_string()),
                "missing {model}: {:?}",
                supplier.models
            );
        }
    }

    #[test]
    fn provider_models_reads_the_codex_config_toml_catalog() {
        let provider = crate::provider::Provider::with_id(
            "draft".into(),
            "Codex template".into(),
            serde_json::json!({
                "auth": {},
                "config": "[model_catalog]\nmodels = [{model = \"gpt-5-codex\"}, {model = \"gpt-5-mini\"}]\n",
            }),
            None,
        );
        let models = provider_models(&provider);
        assert!(models.contains(&"gpt-5-codex".to_string()), "{models:?}");
        assert!(models.contains(&"gpt-5-mini".to_string()), "{models:?}");
    }

    #[tokio::test]
    async fn universal_templates_save_all_protocols_atomically() {
        let db = memory_db();
        let mut provider = UniversalProvider::new(
            "draft".into(),
            "NewAPI".into(),
            "newapi".into(),
            "http://127.0.0.1:9".into(),
            "template-key".into(),
        );
        provider.apps = crate::provider::UniversalProviderApps {
            claude: true,
            codex: true,
            gemini: true,
        };
        let saved = db
            .create_gateway_suppliers_from_universal(&provider, 0)
            .await
            .unwrap();
        assert_eq!(saved.revision, 1);
        assert_eq!(
            saved
                .suppliers
                .iter()
                .map(|s| s.endpoint.protocol.as_str())
                .collect::<Vec<_>>(),
            ["anthropic", "openai_responses", "gemini_native"]
        );
        assert_eq!(secret_count(&db), 3);
        for app in ["claude", "codex", "gemini"] {
            assert!(db
                .get_provider_by_id(&format!("universal-{app}-draft"), app)
                .unwrap()
                .is_none());
        }
        let mut invalid = provider.clone();
        // An invalid key fails without persisting any of the protocol entries.
        invalid.api_key = "bad\nkey".into();
        assert!(db
            .create_gateway_suppliers_from_universal(&invalid, 1)
            .await
            .is_err());
        assert_eq!(db.gateway_catalog().unwrap().suppliers.len(), 3);
        assert_eq!(secret_count(&db), 3);
        let valid = provider.to_claude_provider().unwrap();
        let mut missing_key = provider.to_gemini_provider().unwrap();
        missing_key.settings_config["env"]["GEMINI_API_KEY"] = serde_json::json!("");
        assert!(db
            .create_gateway_template_suppliers(&[("claude", valid), ("gemini", missing_key)], 1)
            .await
            .is_err());
        assert_eq!(db.gateway_catalog().unwrap().suppliers.len(), 3);
        assert_eq!(secret_count(&db), 3);
        let mut none = provider;
        none.apps.claude = false;
        none.apps.codex = false;
        none.apps.gemini = false;
        assert!(db
            .create_gateway_suppliers_from_universal(&none, 1)
            .await
            .is_err());
    }

    fn test_policy(
        id: &str,
        app_id: &str,
        match_model: &str,
        priority: u32,
        failover: bool,
        suppliers: &[&str],
    ) -> RoutePolicy {
        RoutePolicy {
            group_id: None,
            id: id.into(),
            name: format!("policy-{id}"),
            app_id: app_id.into(),
            enabled: true,
            match_model: match_model.into(),
            request_model: String::new(),
            priority,
            failover,
            candidates: suppliers
                .iter()
                .map(|s| RouteCandidate {
                    supplier_id: (*s).into(),
                    model: "claude-sonnet-4-5".into(),
                })
                .collect(),
        }
    }

    fn catalog_with(suppliers: Vec<Supplier>, policies: Vec<RoutePolicy>) -> Catalog {
        Catalog {
            groups: vec![],
            revision: 0,
            suppliers,
            policies,
        }
    }

    fn seed_legacy_catalog(db: &Database, catalog: &Catalog) {
        let conn = db.conn.lock().expect("lock conn");
        conn.execute("INSERT INTO gateway_catalog(id,payload) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
            [serde_json::to_string(catalog).expect("payload")]).expect("seed catalog");
    }

    fn seed_secret(db: &Database, supplier_id: &str, api_key: &str, auth_field: &str) {
        let conn = db.conn.lock().expect("lock conn");
        conn.execute("INSERT INTO gateway_supplier_secrets(supplier_id,api_key,auth_field) VALUES(?1,?2,?3) ON CONFLICT(supplier_id) DO UPDATE SET api_key=excluded.api_key, auth_field=excluded.auth_field",
            params![supplier_id, api_key, auth_field]).expect("seed secret");
    }

    fn delete_secret(db: &Database, supplier_id: &str) {
        let conn = db.conn.lock().expect("lock conn");
        conn.execute(
            "DELETE FROM gateway_supplier_secrets WHERE supplier_id=?1",
            [supplier_id],
        )
        .expect("delete secret");
    }

    fn secret_count(db: &Database) -> usize {
        let conn = db.conn.lock().expect("lock conn");
        conn.query_row("SELECT COUNT(*) FROM gateway_supplier_secrets", [], |r| {
            r.get::<_, i64>(0)
        })
        .expect("count") as usize
    }

    fn delete_provider_row(db: &Database, id: &str) {
        let conn = db.conn.lock().expect("lock conn");
        conn.execute("DELETE FROM providers WHERE id=?1", [id])
            .expect("delete provider row");
    }

    #[test]
    fn catalog_defaults_empty_and_revision_bumps() {
        let db = memory_db();
        assert!(db.gateway_catalog().expect("catalog").suppliers.is_empty());

        let catalog = catalog_with(vec![test_supplier("sup-a")], vec![]);
        seed_secret(&db, "sup-a", "sk-a", "ANTHROPIC_AUTH_TOKEN");
        let saved = db.save_gateway_catalog(catalog).expect("save");
        assert_eq!(saved.revision, 1);

        // Stale revision (still based on revision 0) must be rejected.
        let stale = catalog_with(vec![test_supplier("sup-a")], vec![]);
        let err = db.save_gateway_catalog(stale).unwrap_err();
        assert!(
            err.to_string().contains("staleRevision"),
            "unexpected: {err}"
        );

        // Saving based on the fresh revision succeeds and bumps again.
        let next = db.save_gateway_catalog(saved).expect("save again");
        assert_eq!(next.revision, 2);
    }

    #[test]
    fn managed_or_missing_credentials_rejected() {
        let db = memory_db();
        let mut oauth = test_provider("codex-oauth", "ANTHROPIC_AUTH_TOKEN");
        oauth.meta = Some(crate::provider::ProviderMeta {
            provider_type: Some("codex_oauth".into()),
            ..Default::default()
        });
        db.save_provider("claude", &oauth)
            .expect("save oauth provider");
        let err = db
            .preview_gateway_import(CredentialRef {
                app_id: "claude".into(),
                provider_id: "codex-oauth".into(),
            })
            .unwrap_err();
        assert!(
            err.to_string().contains("managedCredential"),
            "unexpected: {err}"
        );

        let keyless = crate::provider::Provider::with_id(
            "keyless".into(),
            "keyless".into(),
            serde_json::json!({}),
            None,
        );
        db.save_provider("claude", &keyless)
            .expect("save keyless provider");
        let err = db
            .preview_gateway_import(CredentialRef {
                app_id: "claude".into(),
                provider_id: "keyless".into(),
            })
            .unwrap_err();
        assert!(
            err.to_string().contains("managedCredential")
                || err.to_string().contains("missingCredential"),
            "unexpected: {err}"
        );

        let err = db
            .preview_gateway_import(CredentialRef {
                app_id: "claude".into(),
                provider_id: "ghost".into(),
            })
            .unwrap_err();
        assert!(
            err.to_string().contains("missingCredential"),
            "unexpected: {err}"
        );
    }

    #[test]
    fn import_copies_key_into_pool_and_stays_independent() {
        let db = memory_db();
        db.save_provider("claude", &test_provider("prov-a", "ANTHROPIC_AUTH_TOKEN"))
            .expect("save provider");
        let source = CredentialRef {
            app_id: "claude".into(),
            provider_id: "prov-a".into(),
        };

        let preview = db.preview_gateway_import(source.clone()).expect("preview");
        assert_eq!(preview.supplier.endpoint.protocol, "anthropic");
        assert_eq!(preview.supplier.endpoint.base_url, "http://127.0.0.1:9");
        assert!(preview
            .supplier
            .models
            .iter()
            .any(|m| m == "claude-sonnet-4-5"));
        assert!(!preview.already_imported);

        let catalog = db.apply_gateway_import(preview, 0).expect("apply");
        assert_eq!(catalog.suppliers.len(), 1);
        assert_eq!(catalog.suppliers[0].credential.as_ref(), Some(&source));

        // Re-importing the same credential must be rejected.
        let second = db.preview_gateway_import(source).expect("second preview");
        assert!(second.already_imported);
        let err = db
            .apply_gateway_import(second, catalog.revision)
            .unwrap_err();
        assert!(
            err.to_string().contains("alreadyImported"),
            "unexpected: {err}"
        );

        // The serialized catalog DTO never carries the key, but the pool owns a copy.
        let serialized =
            serde_json::to_string(&db.gateway_catalog().expect("catalog")).expect("serialize");
        assert!(
            !serialized.contains("sk-test-key"),
            "catalog leaked the key"
        );
        assert_eq!(secret_count(&db), 1);

        // Resolve reads the pool secret, not the app config.
        let mut catalog = db.gateway_catalog().expect("catalog");
        let supplier_id = catalog.suppliers[0].id.clone();
        catalog.policies.push(test_policy(
            "p1",
            "claude",
            "",
            1,
            false,
            std::slice::from_ref(&supplier_id.as_str()),
        ));
        db.save_gateway_catalog(catalog).expect("save policy");

        let resolved = db
            .resolve_gateway_route("claude", "claude-sonnet-4-5")
            .expect("resolve")
            .expect("matched");
        let env = resolved.providers[0].settings_config["env"]
            .as_object()
            .expect("env");
        assert_eq!(
            env.get("ANTHROPIC_AUTH_TOKEN").and_then(|v| v.as_str()),
            Some("sk-test-key")
        );
        assert_eq!(
            env.get("ANTHROPIC_BASE_URL").and_then(|v| v.as_str()),
            Some("http://127.0.0.1:9")
        );

        // Deleting the source app config must not break the routed pool entry.
        delete_provider_row(&db, "prov-a");
        assert!(db
            .resolve_gateway_route("claude", "claude-sonnet-4-5")
            .expect("resolve")
            .is_some());

        // A stale preview (provider changed after preview) must be rejected.
        db.save_provider("claude", &test_provider("prov-a", "ANTHROPIC_API_KEY"))
            .expect("mutate provider");
        let stale = ImportPreview {
            source: CredentialRef {
                app_id: "codex".into(),
                provider_id: "other".into(),
            },
            fingerprint: "deadbeef".into(),
            supplier: test_supplier("sup-x"),
            already_imported: false,
        };
        let err = db.apply_gateway_import(stale, 99).unwrap_err();
        assert!(
            err.to_string().contains("staleImport")
                || err.to_string().contains("missingCredential"),
            "unexpected: {err}"
        );
    }

    #[test]
    fn create_update_supplier_flow_with_secret_lifecycle() {
        let db = memory_db();
        let upsert =
            |name: &str, models: Vec<&str>, api_key: &str, auth_field: &str| SupplierUpsert {
                name: Some(name.into()),
                endpoint: Some(Endpoint {
                    protocol: "anthropic".into(),
                    base_url: "https://relay.example.com".into(),
                }),
                models: Some(models.iter().map(|m| (*m).into()).collect()),
                revision: None,
                api_key: Some(api_key.into()),
                auth_field: Some(auth_field.into()),
            };
        let catalog = db
            .create_gateway_supplier(upsert(
                "pool-relay",
                vec!["claude-sonnet-4-5"],
                "sk-pool",
                "ANTHROPIC_AUTH_TOKEN",
            ))
            .expect("create");
        assert_eq!(catalog.suppliers.len(), 1);
        assert!(
            catalog.suppliers[0].credential.is_none(),
            "fresh suppliers carry no provenance"
        );
        assert_eq!(secret_count(&db), 1);
        let id = catalog.suppliers[0].id.clone();

        // Missing key is rejected.
        let err = db
            .create_gateway_supplier(SupplierUpsert {
                name: Some("x".into()),
                endpoint: Some(Endpoint {
                    protocol: "anthropic".into(),
                    base_url: "https://x.example.com".into(),
                }),
                models: Some(vec!["m".into()]),
                revision: None,
                api_key: Some("".into()),
                auth_field: Some("ANTHROPIC_AUTH_TOKEN".into()),
            })
            .unwrap_err();
        assert!(
            err.to_string().contains("invalidSecret"),
            "unexpected: {err}"
        );

        // Auth field must match the protocol.
        let err = db
            .update_gateway_supplier(
                &id,
                SupplierUpsert {
                    auth_field: Some("OPENAI_API_KEY".into()),
                    ..Default::default()
                },
            )
            .unwrap_err();
        assert!(
            err.to_string().contains("invalidSecret"),
            "unexpected: {err}"
        );

        // Partial update keeps the stored key and only swaps given fields.
        let catalog = db
            .update_gateway_supplier(
                &id,
                SupplierUpsert {
                    name: Some("renamed".into()),
                    models: Some(vec!["claude-sonnet-4-5".into(), "alt-model".into()]),
                    ..Default::default()
                },
            )
            .expect("update");
        assert_eq!(catalog.suppliers[0].name, "renamed");
        assert_eq!(secret_count(&db), 1);

        // Rotating only the key keeps the auth field.
        db.update_gateway_supplier(
            &id,
            SupplierUpsert {
                api_key: Some("sk-rotated".into()),
                ..Default::default()
            },
        )
        .expect("rotate");
        assert_eq!(secret_count(&db), 1);

        let mut catalog = db.gateway_catalog().expect("catalog");
        catalog
            .policies
            .push(test_policy("p1", "claude", "", 1, false, &[id.as_str()]));
        db.save_gateway_catalog(catalog).expect("save policy");
        let resolved = db
            .resolve_gateway_route("claude", "claude-sonnet-4-5")
            .expect("resolve")
            .expect("matched");
        let env = resolved.providers[0].settings_config["env"]
            .as_object()
            .expect("env");
        assert_eq!(
            env.get("ANTHROPIC_AUTH_TOKEN").and_then(|v| v.as_str()),
            Some("sk-rotated")
        );

        // Unknown supplier id.
        let err = db
            .update_gateway_supplier(
                "ghost",
                SupplierUpsert {
                    name: Some("n".into()),
                    ..Default::default()
                },
            )
            .unwrap_err();
        assert!(
            err.to_string().contains("missingSupplier"),
            "unexpected: {err}"
        );

        // Raw catalog save dropping the supplier must clean the orphan key.
        let mut stripped = db.gateway_catalog().expect("catalog");
        stripped.suppliers.clear();
        stripped.policies.clear();
        db.save_gateway_catalog(stripped).expect("strip");
        assert_eq!(secret_count(&db), 0);
        assert!(db
            .resolve_gateway_route("claude", "claude-sonnet-4-5")
            .expect("resolve")
            .is_none());
    }

    #[test]
    fn system_one_supplier_saves_without_becoming_a_chat_route() {
        let db = memory_db();
        let catalog = db
            .create_gateway_supplier(SupplierUpsert {
                name: Some("typesafe".into()),
                endpoint: Some(Endpoint {
                    protocol: "systemone".into(),
                    base_url: "https://api.typesafe.ai".into(),
                }),
                models: Some(vec!["jev-latest".into()]),
                revision: None,
                api_key: Some("sk-typesafe".into()),
                auth_field: Some("TYPESAFE_API_KEY".into()),
            })
            .expect("create systemone supplier");
        assert_eq!(catalog.suppliers.len(), 1);
        let supplier = &catalog.suppliers[0];
        assert_eq!(supplier.endpoint.protocol, "systemone");
        assert_eq!(
            db.secret(&supplier.id).unwrap().unwrap().auth_field,
            "TYPESAFE_API_KEY"
        );

        // System One 是决策协议：可以留在资源池，但不能直连任何聊天应用。
        for app in ["claude", "codex", "gemini"] {
            assert!(!accept_protocol_for(app, "systemone"), "{app}");
            let err = db
                .materialize_supplier_provider(app, &supplier.id)
                .unwrap_err();
            assert!(
                err.to_string().contains("directIncompatible"),
                "{app}: {err}"
            );
        }

        // 上游没有 /models 目录，模型清单由用户手填并原样保留。
        assert_eq!(supplier.models, vec!["jev-latest".to_string()]);
    }

    /// 组里可以同时放多个 System One 模型：请求里的模型名必须点名对应成员，
    /// 不能被路由策略换成组内第一个成员。
    #[test]
    fn system_one_route_pins_the_requested_model() {
        let db = memory_db();
        let mut first = test_supplier("sup-first");
        first.endpoint = Endpoint {
            protocol: "systemone".into(),
            base_url: "https://first.invalid".into(),
        };
        first.models = vec!["jev-1.14.0".into()];
        let mut second = test_supplier("sup-second");
        second.endpoint = Endpoint {
            protocol: "systemone".into(),
            base_url: "https://second.invalid".into(),
        };
        second.models = vec!["jev-latest".into()];
        let mut catalog = catalog_with(vec![first, second], vec![]);
        catalog.groups.push(
            serde_json::from_value(serde_json::json!({
                "id": "system-one",
                "name": "System One",
                "appIds": ["typesafe"],
                "members": [
                    {"id": "m1", "supplierId": "sup-first", "model": "jev-1.14.0"},
                    {"id": "m2", "supplierId": "sup-second", "model": "jev-latest"}
                ]
            }))
            .expect("system one group"),
        );
        seed_legacy_catalog(&db, &catalog);
        seed_secret(&db, "sup-first", "sk-first", "TYPESAFE_API_KEY");
        seed_secret(&db, "sup-second", "sk-second", "TYPESAFE_API_KEY");

        // 目录里只推导出 System One 身份，不会混进聊天应用。
        let loaded = db.gateway_catalog().unwrap();
        assert_eq!(loaded.groups[0].app_ids, vec!["typesafe".to_string()]);

        let route = db
            .resolve_typesafe_route("jev-latest")
            .unwrap()
            .expect("resolved");
        let primary = &route.providers[0];
        assert_eq!(
            route.models.get(&primary.id).map(String::as_str),
            Some("jev-latest")
        );
        assert_eq!(
            primary.settings_config["auth"]["TYPESAFE_API_KEY"].as_str(),
            Some("sk-second")
        );

        // 组别名只选组，不点名成员：仍按策略顺序取第一个成员。
        let aliased = db
            .resolve_typesafe_route("group/system-one")
            .unwrap()
            .expect("resolved alias");
        let primary = &aliased.providers[0];
        assert_eq!(
            aliased.models.get(&primary.id).map(String::as_str),
            Some("jev-1.14.0")
        );

        assert!(db.resolve_typesafe_route("missing").unwrap().is_none());
    }

    #[tokio::test]
    async fn system_one_skips_model_discovery() {
        let ids = fetch_upstream_model_ids(
            "https://api.typesafe.ai",
            "systemone",
            "TYPESAFE_API_KEY",
            "sk-typesafe",
            std::time::Duration::from_millis(1),
        )
        .await
        .expect("systemone discovery");
        assert!(ids.is_empty());
    }

    #[test]
    fn legacy_entries_gain_secrets_or_are_dropped() {
        let db = memory_db();
        db.save_provider("claude", &test_provider("prov-a", "ANTHROPIC_AUTH_TOKEN"))
            .expect("save provider");
        let mut oauth = test_provider("oauth", "ANTHROPIC_AUTH_TOKEN");
        oauth.meta = Some(crate::provider::ProviderMeta {
            provider_type: Some("codex_oauth".into()),
            ..Default::default()
        });
        db.save_provider("claude", &oauth).expect("save oauth");

        let mut good_entry = test_supplier("sup-good");
        good_entry.credential = Some(CredentialRef {
            app_id: "claude".into(),
            provider_id: "prov-a".into(),
        });
        let mut ghost_entry = test_supplier("sup-ghost");
        ghost_entry.credential = Some(CredentialRef {
            app_id: "claude".into(),
            provider_id: "ghost".into(),
        });
        let mut managed_entry = test_supplier("sup-managed");
        managed_entry.credential = Some(CredentialRef {
            app_id: "claude".into(),
            provider_id: "oauth".into(),
        });
        let plain_entry = test_supplier("sup-plain"); // no provenance at all
        let policies = vec![
            test_policy("p1", "claude", "", 1, false, &["sup-good"]),
            test_policy("p2", "claude", "", 2, false, &["sup-managed"]),
        ];
        seed_legacy_catalog(
            &db,
            &catalog_with(
                vec![good_entry, ghost_entry, managed_entry, plain_entry],
                policies,
            ),
        );

        // First catalog read self-heals: resolvable key copied, rest dropped.
        let catalog = db.gateway_catalog().expect("catalog");
        let ids: Vec<&str> = catalog.suppliers.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["sup-good"]);
        assert!(
            catalog.policies.iter().all(|p| p.id == "p1"),
            "empty policies must be pruned"
        );
        assert_eq!(secret_count(&db), 1);

        // Routing uses the copied key even after the app config disappears.
        delete_provider_row(&db, "prov-a");
        let resolved = db
            .resolve_gateway_route("claude", "claude-sonnet-4-5")
            .expect("resolve")
            .expect("matched");
        let env = resolved.providers[0].settings_config["env"]
            .as_object()
            .expect("env");
        assert_eq!(
            env.get("ANTHROPIC_AUTH_TOKEN").and_then(|v| v.as_str()),
            Some("sk-test-key")
        );
    }

    #[test]
    fn legacy_group_apps_gain_newly_bridged_protocols_on_read_and_save() {
        let db = memory_db();
        let mut supplier = test_supplier("sup-r");
        supplier.endpoint.protocol = "openai_responses".into();
        let mut catalog = catalog_with(vec![supplier], vec![]);
        catalog.groups.push(
            serde_json::from_value(serde_json::json!({
                "id": "legacy",
                "name": "Legacy",
                "appIds": ["claude", "codex", "grokbuild"],
                "members": [{"id": "only", "supplierId": "sup-r", "model": "routed-model"}]
            }))
            .expect("legacy group"),
        );
        seed_legacy_catalog(&db, &catalog);
        seed_secret(&db, "sup-r", "sk-test", "OPENAI_API_KEY");

        // 读：旧目录的应用清单按当前协议规则补齐（新增的 Chat 入口应用能选到该组）。
        let loaded = db.gateway_catalog().unwrap();
        let apps = &loaded.groups[0].app_ids;
        for app in [
            "claude", "codex", "opencode", "openclaw", "hermes", "pi", "mcode",
        ] {
            assert!(apps.iter().any(|id| id == app), "{app}: {apps:?}");
        }
        assert!(!apps.iter().any(|id| id == "gemini"), "{apps:?}");

        // 写：保存后的目录也是推导过的，不靠前端再算一次。
        db.save_gateway_catalog(loaded).unwrap();
        let saved = db.gateway_catalog().unwrap();
        assert!(saved.groups[0].app_ids.iter().any(|id| id == "pi"));
    }

    #[test]
    fn antigravity_and_gemini_accept_subscription_suppliers_but_reject_plain_chat() {
        let sub_endpoint = Endpoint {
            protocol: "openai_chat".into(),
            base_url: format!("{}antigravity", subscriptions::BASE),
        };
        let plain_chat = Endpoint {
            protocol: "openai_chat".into(),
            base_url: "https://api.deepseek.com/v1".into(),
        };
        assert!(compatible_supplier("antigravity", &sub_endpoint));
        assert!(compatible_supplier("gemini", &sub_endpoint));
        assert!(!compatible_supplier("typesafe", &sub_endpoint));
        assert!(!compatible_supplier("antigravity", &plain_chat));
        assert!(!compatible_supplier("gemini", &plain_chat));

        let db = memory_db();
        let mut sub_supplier = test_supplier("sub-agy");
        sub_supplier.endpoint = sub_endpoint;
        seed_secret(&db, "sub-agy", "managed-subscription", "OPENAI_API_KEY");
        let mut catalog = catalog_with(vec![sub_supplier], vec![]);
        catalog.groups.push(routing::RouteGroup {
            id: "phi-subdirect.antigravity.sub-agy".into(),
            name: "Antigravity".into(),
            enabled: true,
            app_ids: vec!["antigravity".into()],
            strategy: routing::Strategy::Ordered,
            members: vec![routing::GroupMember {
                id: "phi-subdirect.antigravity.sub-agy.m1".into(),
                supplier_id: Some("sub-agy".into()),
                group_id: None,
                model: "routed-model".into(),
                enabled: true,
                weight: 100,
            }],
            manual_member_id: None,
            session_affinity: false,
            affinity_ttl_seconds: 600,
            failover: false,
            max_attempts: 1,
            streaming_first_byte_timeout: 60,
            streaming_idle_timeout: 120,
            non_streaming_timeout: 120,
            classifier: None,
            rules: vec![],
        });
        db.save_gateway_catalog(catalog)
            .expect("subscription supplier should be allowed for antigravity");

        let saved = db.gateway_catalog().unwrap();
        let mut normalized = saved;
        normalized.groups[0].id = "grp-sub-only".into();
        normalized.groups[0].members[0].id = "grp-sub-only.m1".into();
        normalize_group_apps(&mut normalized);
        assert!(normalized.groups[0]
            .app_ids
            .iter()
            .any(|id| id == "antigravity"));
        assert!(normalized.groups[0].app_ids.iter().any(|id| id == "gemini"));
        assert!(!normalized.groups[0]
            .app_ids
            .iter()
            .any(|id| id == "typesafe"));
    }

    #[test]
    fn catalog_validation_rejects_inconsistent_policies() {
        let db = memory_db();
        let supplier = test_supplier("sup-a");

        // Candidate references a supplier that is not in the catalog.
        let policy = test_policy("p1", "claude", "", 1, false, &["missing"]);
        let err = db
            .save_gateway_catalog(catalog_with(vec![supplier.clone()], vec![policy]))
            .unwrap_err();
        assert!(
            err.to_string().contains("missingSupplier"),
            "unexpected: {err}"
        );

        // failover=false requires exactly one candidate.
        let policy = test_policy("p1", "claude", "", 1, false, &["sup-a", "sup-a"]);
        let err = db
            .save_gateway_catalog(catalog_with(vec![supplier.clone()], vec![policy]))
            .unwrap_err();
        assert!(
            err.to_string().contains("invalidPolicy"),
            "unexpected: {err}"
        );

        // Same supplier twice in one queue is pointless, reject it.
        let policy = test_policy("p1", "claude", "", 1, true, &["sup-a", "sup-a"]);
        let err = db
            .save_gateway_catalog(catalog_with(vec![supplier.clone()], vec![policy]))
            .unwrap_err();
        assert!(
            err.to_string().contains("invalidCandidate"),
            "unexpected: {err}"
        );

        // Protocol incompatible with the app (gemini_native supplier used by codex).
        let mut gemini_supplier = supplier.clone();
        gemini_supplier.id = "sup-g".into();
        gemini_supplier.endpoint.protocol = "gemini_native".into();
        let policy = test_policy("p1", "codex", "", 1, false, &["sup-g"]);
        let err = db
            .save_gateway_catalog(catalog_with(vec![gemini_supplier], vec![policy]))
            .unwrap_err();
        assert!(
            err.to_string().contains("invalidCandidate"),
            "unexpected: {err}"
        );

        // Duplicate enabled (app, match, priority) collide.
        let p1 = test_policy("p1", "claude", "", 1, false, &["sup-a"]);
        let p2 = test_policy("p2", "claude", "", 1, false, &["sup-a"]);
        let err = db
            .save_gateway_catalog(catalog_with(vec![supplier], vec![p1, p2]))
            .unwrap_err();
        assert!(
            err.to_string().contains("invalidPolicy"),
            "unexpected: {err}"
        );
    }

    #[test]
    fn resolve_route_prefers_priority_and_maps_models() {
        let db = memory_db();
        let suppliers = vec![test_supplier("sup-a"), test_supplier("sup-b")];
        // Catch-all has higher priority number (lower precedence); specific model wins.
        let catch_all = test_policy("catch-all", "claude", "", 10, true, &["sup-a", "sup-b"]);
        let specific = {
            let mut p = test_policy(
                "specific",
                "claude",
                "claude-sonnet-4-5",
                1,
                false,
                &["sup-b"],
            );
            p.candidates[0].model = "routed-model".into();
            p
        };
        seed_secret(&db, "sup-a", "sk-a", "ANTHROPIC_AUTH_TOKEN");
        seed_secret(&db, "sup-b", "sk-b", "ANTHROPIC_API_KEY");
        db.save_gateway_catalog(catalog_with(suppliers, vec![catch_all, specific]))
            .expect("save catalog");

        let resolved = db
            .resolve_gateway_route("claude", "claude-sonnet-4-5")
            .expect("resolve")
            .expect("matched");
        assert_eq!(resolved.policy.id, "specific");
        assert_eq!(resolved.providers.len(), 1);
        assert_eq!(
            resolved.models.get("gateway:sup-b").map(String::as_str),
            Some("routed-model")
        );
        let provider = &resolved.providers[0];
        assert_eq!(provider.id, "gateway:sup-b");
        // Per-supplier auth fields flow into the resolved settings untouched.
        let env = provider.settings_config["env"].as_object().expect("env");
        assert_eq!(
            env.get("ANTHROPIC_API_KEY").and_then(|v| v.as_str()),
            Some("sk-b")
        );

        // No specific match: enabled catch-all with candidates in queue order.
        let resolved = db
            .resolve_gateway_route("claude", "claude-haiku-4-5")
            .expect("resolve")
            .expect("matched");
        assert_eq!(resolved.policy.id, "catch-all");
        assert_eq!(resolved.providers.len(), 2);
        assert_eq!(resolved.providers[0].id, "gateway:sup-a");

        // Disabled policy must not match: disable catch-all, then unknown model resolves nothing.
        let mut catalog = db.gateway_catalog().expect("catalog");
        for p in &mut catalog.policies {
            if p.match_model.is_empty() {
                p.enabled = false;
            }
        }
        db.save_gateway_catalog(catalog).expect("save");
        assert!(db
            .resolve_gateway_route("claude", "claude-haiku-4-5")
            .expect("resolve")
            .is_none());

        // A different app never inherits claude policies.
        assert!(db
            .resolve_gateway_route("codex", "claude-sonnet-4-5")
            .expect("resolve")
            .is_none());
    }

    #[test]
    fn traces_round_trip_and_cap_at_1000() {
        let db = memory_db();
        let trace = |i: i64| RequestTrace {
            decision: None,
            persist: true,
            id: format!("trace-{i}"),
            created_at: i,
            app_id: "claude".into(),
            app_type: None,
            binding_id: Some("client-key".into()),
            binding_name: Some("Cursor".into()),
            request_model: "m".into(),
            catalog_revision: 1,
            policy: test_policy("p", "claude", "", 1, false, &["s"]),
            events: vec![TraceEvent {
                group_path: vec![],
                started_at: 0,
                latency_ms: 0,
                supplier_name: "Snapshot supplier".into(),
                supplier_id: "s".into(),
                model: "m".into(),
                outcome: "upstream_accepted".into(),
            }],
            outcome: "upstream_accepted".into(),
            latency_ms: 12,
            input_tokens: Some(10),
            output_tokens: Some(20),
            estimated_cost: None,
        };
        for i in 0..1005 {
            db.write_gateway_trace(&trace(i)).expect("write trace");
        }
        let traces = db.gateway_traces().expect("read traces");
        // The read path serves the latest 100; the table itself is capped at 1000.
        assert_eq!(traces.len(), 100);
        // Newest first.
        assert_eq!(traces[0].id, "trace-1004");
        assert!(traces[0].policy.id == "p");
        assert_eq!(traces[0].binding_id.as_deref(), Some("client-key"));
        assert_eq!(traces[0].binding_name.as_deref(), Some("Cursor"));
        let mut legacy = serde_json::to_value(&traces[0]).unwrap();
        legacy.as_object_mut().unwrap().remove("bindingId");
        legacy.as_object_mut().unwrap().remove("bindingName");
        let legacy: RequestTrace = serde_json::from_value(legacy).unwrap();
        assert!(legacy.binding_id.is_none());
        assert!(legacy.binding_name.is_none());
    }

    #[test]
    fn supplier_removal_can_disable_an_empty_policy_but_cannot_enable_it() {
        let db = memory_db();
        let mut policy = test_policy("p", "claude", "", 1, false, &[]);
        policy.enabled = false;
        let saved = db
            .save_gateway_catalog(catalog_with(vec![], vec![policy]))
            .unwrap();
        let mut enabled = saved.clone();
        enabled.policies[0].enabled = true;
        assert!(db
            .save_gateway_catalog(enabled)
            .unwrap_err()
            .to_string()
            .contains("invalidPolicy"));
        assert!(db.resolve_gateway_route("claude", "m").unwrap().is_none());
    }

    #[test]
    fn cross_agent_auth_and_virtual_entries_preserve_protocol_and_alias() {
        for app_id in ["claude", "codex", "grokbuild", "gemini"] {
            let db = memory_db();
            let mut supplier = test_supplier("s");
            let auth = if app_id == "gemini" {
                supplier.endpoint.protocol = "gemini_native".into();
                "GEMINI_API_KEY"
            } else {
                "ANTHROPIC_API_KEY"
            };
            seed_secret(&db, "s", "upstream-only-key", auth);
            let policy = test_policy("p", app_id, "client-alias", 1, false, &["s"]);
            db.save_gateway_catalog(catalog_with(vec![supplier], vec![policy]))
                .unwrap();
            let route = db
                .resolve_gateway_route(app_id, "client-alias")
                .unwrap()
                .unwrap();
            assert_eq!(
                route.providers[0]
                    .meta
                    .as_ref()
                    .unwrap()
                    .api_key_field
                    .as_deref(),
                Some(auth)
            );
            let adapter = get_adapter(&app(app_id).unwrap()).unwrap();
            let auth_info = adapter.extract_auth(&route.providers[0]).unwrap();
            assert_eq!(auth_info.api_key, "upstream-only-key");
            if app_id != "gemini" {
                assert_eq!(auth_info.strategy, AuthStrategy::Anthropic);
            }
            let entry = db
                .get_provider_by_id(&format!("gateway-entry:{app_id}"), app_id)
                .unwrap()
                .unwrap();
            assert!(!entry
                .settings_config
                .to_string()
                .contains("upstream-only-key"));
            assert!(db.get_all_providers(app_id).unwrap().is_empty());
            if app_id == "grokbuild" {
                let projection =
                    crate::live::project::grok::GrokProjection::of(&entry.settings_config, false)
                        .unwrap();
                assert_eq!(
                    projection.table.unwrap().1["model"].as_str(),
                    Some("client-alias")
                );
            }
            let preview = db.preview_gateway_route(app_id, "client-alias").unwrap();
            assert_eq!(preview.reason, "model_match");
            assert_eq!(preview.policy.unwrap().id, route.policy.id);
            assert!(db
                .preview_gateway_route(app_id, "other")
                .unwrap()
                .policy
                .is_none());
        }
    }

    #[test]
    fn edits_reject_stale_revisions_and_incompatible_stored_auth() {
        let db = memory_db();
        let catalog = db
            .create_gateway_supplier(SupplierUpsert {
                name: Some("Supplier".into()),
                endpoint: Some(Endpoint {
                    protocol: "anthropic".into(),
                    base_url: "http://127.0.0.1:9".into(),
                }),
                models: Some(vec!["m".into()]),
                api_key: Some("key".into()),
                auth_field: Some("ANTHROPIC_API_KEY".into()),
                ..Default::default()
            })
            .unwrap();
        let id = &catalog.suppliers[0].id;
        assert!(db
            .update_gateway_supplier(
                id,
                SupplierUpsert {
                    revision: Some(0),
                    name: Some("Old edit".into()),
                    ..Default::default()
                }
            )
            .unwrap_err()
            .to_string()
            .contains("staleRevision"));
        assert!(db
            .update_gateway_supplier(
                id,
                SupplierUpsert {
                    endpoint: Some(Endpoint {
                        protocol: "gemini_native".into(),
                        base_url: "https://example.com".into()
                    }),
                    ..Default::default()
                }
            )
            .unwrap_err()
            .to_string()
            .contains("invalidSecret"));
        assert_eq!(db.gateway_catalog().unwrap().revision, catalog.revision);
    }

    #[tokio::test]
    async fn discovery_uses_saved_auth_and_keeps_the_catalog_unchanged() {
        let upstream = axum::Router::new().route("/v1/models", axum::routing::get(|headers: axum::http::HeaderMap| async move {
            assert_eq!(headers["x-api-key"], "upstream-only-key");
            assert!(!headers.contains_key("authorization"));
            axum::Json(serde_json::json!({"data": [{"id": "second"}, {"id": "first"}, {"id": "second"}]}))
        }));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, upstream).await.unwrap();
        });
        let db = memory_db();
        let catalog = db
            .create_gateway_supplier(SupplierUpsert {
                name: Some("Supplier".into()),
                endpoint: Some(Endpoint {
                    protocol: "anthropic".into(),
                    base_url: format!("http://{address}"),
                }),
                models: Some(vec![]),
                api_key: Some("upstream-only-key".into()),
                auth_field: Some("ANTHROPIC_API_KEY".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            db.fetch_gateway_models(&catalog.suppliers[0].id)
                .await
                .unwrap(),
            vec!["first", "second"]
        );
        let after = db.gateway_catalog().unwrap();
        assert_eq!(after.revision, catalog.revision);
        assert!(after.suppliers[0].models.is_empty());
        assert!(!serde_json::to_string(&after)
            .unwrap()
            .contains("upstream-only-key"));
        server.abort();
    }

    #[test]
    fn materialize_supplier_provider_builds_app_specific_direct_rows() {
        let db = memory_db();

        // claude：anthropic 供应商 + API_KEY 鉴权 → env 直连行
        let mut claude_supplier = test_supplier("sup-a");
        claude_supplier.endpoint.protocol = "anthropic".into();
        seed_legacy_catalog(&db, &catalog_with(vec![claude_supplier], vec![]));
        seed_secret(&db, "sup-a", "sk-a", "ANTHROPIC_API_KEY");
        let id = db
            .materialize_supplier_provider("claude", "sup-a")
            .expect("materialize claude");
        assert_eq!(id, "gateway-supplier:sup-a");
        let provider = db
            .get_provider_by_id(&id, "claude")
            .expect("fetch claude provider")
            .expect("provider exists");
        assert_eq!(provider.name, "supplier-sup-a");
        assert_eq!(
            provider.settings_config["env"]["ANTHROPIC_BASE_URL"],
            "https://relay.example.com"
        );
        assert_eq!(provider.settings_config["env"]["ANTHROPIC_API_KEY"], "sk-a");

        // 密钥刷新后再落行 → 同 id 覆盖更新
        seed_secret(&db, "sup-a", "sk-a-2", "ANTHROPIC_API_KEY");
        let id_again = db
            .materialize_supplier_provider("claude", "sup-a")
            .expect("materialize again");
        assert_eq!(id_again, id);
        let refreshed = db
            .get_provider_by_id(&id, "claude")
            .expect("fetch refreshed")
            .expect("provider exists");
        assert_eq!(
            refreshed.settings_config["env"]["ANTHROPIC_API_KEY"],
            "sk-a-2"
        );

        // codex：openai_responses 供应商 → auth + config TOML
        let mut responses_supplier = test_supplier("sup-r");
        responses_supplier.endpoint.protocol = "openai_responses".into();
        responses_supplier.endpoint.base_url = "https://open.bigmodel.cn/coding/paas/v5".into();
        responses_supplier.models = vec!["glm-4.8".into(), "glm-4.8-flash".into()];
        seed_legacy_catalog(&db, &catalog_with(vec![responses_supplier.clone()], vec![]));
        seed_secret(&db, "sup-r", "sk-r", "OPENAI_API_KEY");
        let codex_id = db
            .materialize_supplier_provider("codex", "sup-r")
            .expect("materialize codex");
        let codex_provider = db
            .get_provider_by_id(&codex_id, "codex")
            .expect("fetch codex provider")
            .expect("provider exists");
        assert_eq!(
            codex_provider.settings_config["auth"]["OPENAI_API_KEY"],
            "sk-r"
        );
        let config = codex_provider.settings_config["config"].as_str().unwrap();
        assert!(config.contains("model = \"glm-4.8\""), "config: {config}");
        assert!(config.contains("base_url = \"https://open.bigmodel.cn/coding/paas/v5\""));
        assert!(config.contains("wire_api = \"responses\""));
        assert!(!config.contains("gateway-supplier"));
        // 直连行发布供应商的整个名单：Codex 只认目录里的模型，只写一个会让其余模型消失。
        let catalog_models: Vec<&str> = codex_provider.settings_config["modelCatalog"]["models"]
            .as_array()
            .expect("modelCatalog.models")
            .iter()
            .filter_map(|row| row["model"].as_str())
            .collect();
        assert_eq!(catalog_models, vec!["glm-4.8", "glm-4.8-flash"]);

        // gemini：gemini_native 供应商 → env GOOGLE_GEMINI_BASE_URL
        let mut gemini_supplier = test_supplier("sup-g");
        gemini_supplier.endpoint.protocol = "gemini_native".into();
        gemini_supplier.models = vec!["gemini-3.6-flash".into()];
        seed_legacy_catalog(&db, &catalog_with(vec![gemini_supplier.clone()], vec![]));
        seed_secret(&db, "sup-g", "sk-g", "GEMINI_API_KEY");
        db.materialize_supplier_provider("gemini", "sup-g")
            .expect("materialize gemini");
        let gemini_provider = db
            .get_provider_by_id("gateway-supplier:sup-g", "gemini")
            .expect("fetch gemini provider")
            .expect("provider exists");
        assert_eq!(
            gemini_provider.settings_config["env"]["GOOGLE_GEMINI_BASE_URL"],
            "https://relay.example.com"
        );
        assert_eq!(
            gemini_provider.settings_config["env"]["GEMINI_MODEL"],
            "gemini-3.6-flash"
        );
    }

    #[test]
    fn materialization_skips_missing_secrets_and_uses_the_next_member() {
        let db = memory_db();
        let mut a = test_supplier("sup-a");
        a.endpoint.protocol = "anthropic".into();
        let mut b = test_supplier("sup-b");
        b.endpoint.protocol = "anthropic".into();
        b.endpoint.base_url = "https://b.example.com".into();
        seed_secret(&db, "sup-a", "sk-a", "ANTHROPIC_API_KEY");
        seed_secret(&db, "sup-b", "sk-b", "ANTHROPIC_API_KEY");
        let mut catalog = catalog_with(vec![a, b], vec![]);
        catalog.groups.push(
            serde_json::from_value(serde_json::json!({
                "id":"root","name":"Root","appIds":["claude"],"maxAttempts":1,"members":[
                    {"id":"a","supplierId":"sup-a","model":"claude-sonnet-4-5"},
                    {"id":"b","supplierId":"sup-b","model":"claude-sonnet-4-5"}
                ]
            }))
            .unwrap(),
        );
        let mut policy = crate::gateway::routing::group_policy(&catalog, "claude", "root", "")
            .expect("group policy");
        policy.id = crate::gateway::routing::connection_id("claude");
        let decision = db
            .gateway_runtime
            .plan(&catalog, &policy, None, vec![], false)
            .expect("plan");
        // 候选展开只允许 1 次尝试，第二家是后备；删掉第一家密钥后仍应用第二家。
        delete_secret(&db, "sup-a");
        let route = db
            .materialize_gateway_route(&catalog, "claude", policy, decision)
            .expect("materialize");
        assert_eq!(route.providers.len(), 1);
        assert_eq!(
            route
                .supplier_ids
                .get(&route.providers[0].id)
                .map(String::as_str),
            Some("sup-b")
        );
    }

    #[test]
    fn claude_desktop_direct_rejects_api_key_auth_and_accepts_bearer() {
        let db = memory_db();
        let mut supplier = test_supplier("sup-d");
        supplier.endpoint.protocol = "anthropic".into();
        seed_legacy_catalog(&db, &catalog_with(vec![supplier], vec![]));
        // x-api-key 的供应商只能走路由：Claude Desktop 的直连配置只写 Bearer token。
        seed_secret(&db, "sup-d", "sk-d", "ANTHROPIC_API_KEY");
        assert!(db
            .materialize_supplier_provider("claude-desktop", "sup-d")
            .is_err());
        // Bearer 供应商可以直接落行。
        seed_secret(&db, "sup-d", "sk-d", "ANTHROPIC_AUTH_TOKEN");
        let id = db
            .materialize_supplier_provider("claude-desktop", "sup-d")
            .expect("materialize claude desktop");
        let provider = db
            .get_provider_by_id(&id, "claude-desktop")
            .expect("fetch desktop provider")
            .expect("provider exists");
        assert_eq!(
            provider.settings_config["env"]["ANTHROPIC_AUTH_TOKEN"],
            "sk-d"
        );
    }

    #[test]
    fn desktop_route_keeps_the_anthropic_auth_field() {
        let db = memory_db();
        seed_legacy_catalog(&db, &catalog_with(vec![test_supplier("sup-a")], vec![]));
        seed_secret(&db, "sup-a", "sk-a", "ANTHROPIC_AUTH_TOKEN");
        let mut catalog = db.gateway_catalog().unwrap();
        catalog.policies.push(test_policy(
            "p1",
            "claude-desktop",
            "",
            1,
            false,
            &["sup-a"],
        ));
        db.save_gateway_catalog(catalog).unwrap();

        let resolved = db
            .resolve_gateway_route("claude-desktop", "claude-sonnet-4-5")
            .expect("resolve")
            .expect("matched");
        let provider = &resolved.providers[0];
        assert_eq!(
            provider.settings_config["env"]["ANTHROPIC_AUTH_TOKEN"],
            "sk-a"
        );
        assert_eq!(
            provider
                .meta
                .as_ref()
                .and_then(|meta| meta.api_key_field.as_deref()),
            Some("ANTHROPIC_AUTH_TOKEN")
        );

        // x-api-key 的供应商必须继续写 ANTHROPIC_API_KEY，而不是 OpenAI 字段。
        seed_secret(&db, "sup-a", "sk-a", "ANTHROPIC_API_KEY");
        let resolved = db
            .resolve_gateway_route("claude-desktop", "claude-sonnet-4-5")
            .expect("resolve")
            .expect("matched");
        let provider = &resolved.providers[0];
        assert_eq!(provider.settings_config["env"]["ANTHROPIC_API_KEY"], "sk-a");
        assert_eq!(
            provider
                .meta
                .as_ref()
                .and_then(|meta| meta.api_key_field.as_deref()),
            Some("ANTHROPIC_API_KEY")
        );
    }

    #[test]
    fn materialize_supplier_provider_builds_additive_app_rows() {
        use std::str::FromStr;
        let db = memory_db();
        let mut supplier = test_supplier("sup-c");
        supplier.endpoint.protocol = "openai_chat".into();
        supplier.models = vec!["glm-5".into(), "kimi-k3".into()];
        seed_legacy_catalog(&db, &catalog_with(vec![supplier], vec![]));
        seed_secret(&db, "sup-c", "sk-c", "OPENAI_API_KEY");
        for app in ["opencode", "openclaw", "hermes", "pi", "mcode"] {
            let id = db
                .materialize_supplier_provider(app, "sup-c")
                .expect("materialize additive app");
            assert_eq!(id, "gateway-supplier-sup-c");
            let provider = db
                .get_provider_by_id(&id, app)
                .expect("fetch provider")
                .expect("provider exists");
            let app_type = AppType::from_str(app).unwrap();
            let credentials = apps::provider_credentials(&app_type, &provider.settings_config)
                .expect("native credentials");
            assert_eq!(credentials.0, "https://relay.example.com", "{app}");
            assert_eq!(credentials.1, "sk-c", "{app}");
            let published = match app {
                "opencode" | "mcode" => provider.settings_config["models"]["glm-5"].is_object(),
                _ => provider.settings_config["models"]
                    .as_array()
                    .is_some_and(|models| models.iter().any(|row| row["id"] == "glm-5")),
            };
            assert!(published, "{app} publishes the supplier models");
        }
    }

    #[test]
    fn supplier_from_provider_reads_native_additive_shapes() {
        for (app, settings) in [
            (
                "opencode",
                serde_json::json!({"npm":"@ai-sdk/openai-compatible","options":{"baseURL":"https://relay.example.com/v1","apiKey":"sk"},"models":{"m":{}}}),
            ),
            (
                "mcode",
                serde_json::json!({"api":"openai-completions","options":{"baseURL":"https://relay.example.com/v1","apiKey":"sk"},"models":{"m":{}}}),
            ),
            (
                "pi",
                serde_json::json!({"baseUrl":"https://relay.example.com/v1","apiKey":"sk","models":[{"id":"m"}]}),
            ),
        ] {
            let provider =
                crate::provider::Provider::with_id("p".into(), "P".into(), settings, None);
            let supplier = supplier_from_provider(app, &provider).expect("supplier");
            assert_eq!(supplier.endpoint.protocol, "openai_chat", "{app}");
            assert_eq!(supplier.endpoint.base_url, "https://relay.example.com/v1");
            assert_eq!(supplier.models, vec!["m".to_string()], "{app}");
        }
    }

    #[test]
    fn provider_models_reads_additive_shapes() {
        for (settings, expected) in [
            (
                serde_json::json!({"models": {"open-a": {"name": "A"}, "open-b": {}}}),
                vec!["open-a", "open-b"],
            ),
            (
                serde_json::json!({"models": [{"id": "array-a"}, {"name": "array-b"}, {"model": "array-c"}]}),
                vec!["array-a", "array-b", "array-c"],
            ),
            (
                serde_json::json!({"models": [{"id": "dup"}, {"id": "dup"}]}),
                vec!["dup"],
            ),
        ] {
            let provider =
                crate::provider::Provider::with_id("p".into(), "P".into(), settings, None);
            let models = provider_models(&provider);
            let expected: Vec<String> = expected.into_iter().map(str::to_string).collect();
            assert_eq!(models, expected);
        }
    }

    #[test]
    fn materialize_supplier_provider_rejects_incompatible_or_missing() {
        let db = memory_db();
        // codex + anthropic 供应商：协议不兼容直连（目录自愈会移除无密钥
        // 供应商，missingSecret 分支仅作后端防御，无法从内存库构造）
        seed_legacy_catalog(&db, &catalog_with(vec![test_supplier("sup-a")], vec![]));
        seed_secret(&db, "sup-a", "sk-a", "ANTHROPIC_API_KEY");
        let err = db
            .materialize_supplier_provider("codex", "sup-a")
            .unwrap_err();
        assert!(
            err.to_string().contains("directIncompatible"),
            "unexpected: {err}"
        );
        assert!(db
            .get_provider_by_id("gateway-supplier:sup-a", "codex")
            .expect("fetch")
            .is_none());

        // 不存在的供应商
        let err = db
            .materialize_supplier_provider("claude", "sup-none")
            .unwrap_err();
        assert!(
            err.to_string().contains("invalidSupplier"),
            "unexpected: {err}"
        );
    }

    #[test]
    fn error_category_separates_408_timeout_and_499_client_closed() {
        use crate::proxy::ProxyError::UpstreamError;
        assert_eq!(
            error_category(&UpstreamError {
                status: 408,
                body: None
            }),
            "timeout"
        );
        let c499 = error_category(&UpstreamError {
            status: 499,
            body: None,
        });
        assert_eq!(c499, "client_closed");
        assert_ne!(c499, "request_rejected");
        // 普通 400 仍保持 request_rejected
        assert_eq!(
            error_category(&UpstreamError {
                status: 400,
                body: None
            }),
            "request_rejected"
        );
    }

    #[test]
    fn dropping_legacy_supplier_preserves_group_policies_and_prunes_dangling_refs() {
        let db = memory_db();
        let good = test_supplier("sup-good");
        let mut bad = test_supplier("sup-bad");
        bad.credential = Some(CredentialRef {
            app_id: "claude".into(),
            provider_id: "missing-provider".into(),
        });

        let mut grp = routing::RouteGroup {
            id: "grp-main".into(),
            name: "Main Group".into(),
            enabled: true,
            app_ids: vec!["claude".into()],
            strategy: routing::Strategy::Ordered,
            members: vec![
                routing::GroupMember {
                    id: "m-good".into(),
                    supplier_id: Some("sup-good".into()),
                    model: "claude-sonnet-4-5".into(),
                    group_id: None,
                    enabled: true,
                    weight: 1,
                },
                routing::GroupMember {
                    id: "m-bad".into(),
                    supplier_id: Some("sup-bad".into()),
                    model: "claude-sonnet-4-5".into(),
                    group_id: None,
                    enabled: true,
                    weight: 1,
                },
            ],
            manual_member_id: Some("m-bad".into()),
            session_affinity: false,
            affinity_ttl_seconds: 1800,
            failover: true,
            max_attempts: 2,
            streaming_first_byte_timeout: 30,
            streaming_idle_timeout: 60,
            non_streaming_timeout: 120,
            classifier: Some(routing::Classifier {
                supplier_id: "sup-bad".into(),
                model: "claude-sonnet-4-5".into(),
            }),
            rules: vec![
                routing::IntentRule {
                    id: "r-good".into(),
                    name: "Good".into(),
                    description: "route to good".into(),
                    member_id: "m-good".into(),
                    enabled: true,
                },
                routing::IntentRule {
                    id: "r-bad".into(),
                    name: "Bad".into(),
                    description: "route to bad".into(),
                    member_id: "m-bad".into(),
                    enabled: true,
                },
            ],
        };
        let conn_policy = RoutePolicy {
            id: "connection/claude".into(),
            name: "Claude Connection".into(),
            app_id: "claude".into(),
            match_model: String::new(),
            request_model: String::new(),
            priority: 1,
            enabled: true,
            failover: false,
            group_id: Some("grp-main".into()),
            candidates: Vec::new(),
        };
        let bad_direct_policy = test_policy("p-bad", "claude", "", 2, false, &["sup-bad"]);
        let mut catalog = catalog_with(vec![good, bad], vec![conn_policy, bad_direct_policy]);
        grp.id = "grp-main".into();
        catalog.groups.push(grp);

        seed_legacy_catalog(&db, &catalog);
        seed_secret(&db, "sup-good", "sk-good", "ANTHROPIC_AUTH_TOKEN");

        let healed = db.gateway_catalog().expect("healed catalog");
        // Healthy supplier stays; unmigratable legacy supplier dropped.
        assert_eq!(
            healed
                .suppliers
                .iter()
                .map(|s| s.id.as_str())
                .collect::<Vec<_>>(),
            vec!["sup-good"]
        );
        // Group policy (connection/claude) MUST survive even though candidates is empty.
        assert!(
            healed.policies.iter().any(|p| p.id == "connection/claude" && p.group_id.as_deref() == Some("grp-main")),
            "group policy connection/claude must be preserved when another legacy supplier is dropped"
        );
        assert!(
            !healed.policies.iter().any(|p| p.id == "p-bad"),
            "empty non-group policy must still be pruned"
        );
        // Dangling supplier references in group must be cleaned.
        let g = healed
            .groups
            .iter()
            .find(|g| g.id == "grp-main")
            .expect("grp-main");
        assert_eq!(
            g.members.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["m-good"]
        );
        assert!(g.manual_member_id.is_none());
        assert!(g.classifier.is_none());
        assert_eq!(
            g.rules.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["r-good"]
        );
        assert!(
            !g.rules[0].enabled,
            "rule must be disabled when classifier is dropped"
        );
    }
}
