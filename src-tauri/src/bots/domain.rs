//! 全局工作台核心域契约与多机联合扩展基座。
//!
//! 将五大核心实体（Bot / Lead Bot、群组、工作区、底层引擎、记忆）与机器节点身份解耦，
//! 为从单机工作台平滑演进到多台电脑联合工作台（Federated Workbench）提供稳定抽象：
//! - `LocalNodeIdentity`：每台机器持久化的唯一节点身份（`node-<uuid>` + 主机名 + 平台/架构）。
//! - `WorkspaceRef`：跨机可移植的工作区指纹（Git 仓取脱敏后的 origin remote，绝不泄露凭据或父仓）。
//! - `EngineCatalogEntry`：底层引擎与当前生效模型的单一事实目录（SSOT），前后端统一消费。
//! - `normalize_bot_for_save`：服务端强制不变量（模型严格跟随引擎、Lead 永不取消置顶）。

use std::fs::OpenOptions;
use std::io::Write;
use std::path::Path;
use std::process::Command;
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};

use crate::app_config::AppType;
pub use crate::bots::model::LEAD_BOT_ID;
use crate::config::get_app_config_dir;
use crate::error::AppError;
use crate::super_agent::model::{RouterAgent, RouterSettings};
use crate::Database;

static NODE_IDENTITY_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

const NODE_IDENTITY_FILE: &str = "node-identity.json";
pub const FEDERATION_PROTOCOL_VERSION: u32 = 1;

/// 官方支持的 5 个底层引擎（顺序即界面默认展示顺序）。
pub const CANONICAL_ENGINES: &[(&str, &str)] = &[
    ("claude", "Claude Code"),
    ("codex", "Codex"),
    ("gemini", "Gemini CLI"),
    ("antigravity", "Antigravity CLI"),
    ("opencode", "OpenCode"),
];

/// 单台机器（工作台节点）的持久化身份，供多机互联、远程派发与执行溯源使用。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalNodeIdentity {
    pub node_id: String,
    pub display_name: String,
    pub platform: String,
    pub arch: String,
    pub protocol_version: u32,
}

/// 工作区的跨机可移植引用。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRef {
    pub node_id: String,
    pub root: String,
    /// 跨机稳定标识：独立 Git 仓为 `git:<host>/<path>`（已剥离凭据），普通目录为 `local:<slug>`。
    pub portable_key: String,
}

/// 单个底层引擎在当前节点上的实时配置状态（引擎 → 生效模型 SSOT）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineCatalogEntry {
    pub id: String,
    pub label: String,
    pub active_model: Option<String>,
    pub available_models: Vec<String>,
    pub configured: bool,
    pub node_id: String,
    #[serde(default)]
    pub is_routed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route_label: Option<String>,
}

fn default_host_display_name() -> String {
    for key in ["PHI_NODE_NAME", "HOSTNAME", "COMPUTERNAME"] {
        if let Ok(v) = std::env::var(key) {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    if let Ok(out) = Command::new("hostname").output() {
        if out.status.success() {
            let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !name.is_empty() {
                return name;
            }
        }
    }
    format!("phi-{}", std::env::consts::OS)
}

/// 原子写入文本文件：先写同目录临时文件再 rename，防止崩溃或并发同步产生半截文件。
pub fn write_text_atomic(path: &Path, content: &str) -> Result<(), AppError> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent).map_err(|e| AppError::IoContext {
            context: format!("创建目录 {}", parent.display()),
            source: e,
        })?;
    }
    let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp_name = format!(
        ".{file_name}.tmp-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    );
    let tmp_path = path.with_file_name(tmp_name);
    if let Err(e) = std::fs::write(&tmp_path, content) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(AppError::IoContext {
            context: format!("写入临时文件 {}", tmp_path.display()),
            source: e,
        });
    }
    if let Err(err) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(AppError::IoContext {
            context: format!("原子替换文件 {}", path.display()),
            source: err,
        });
    }
    Ok(())
}

fn parse_valid_node_identity(raw: &str) -> Option<LocalNodeIdentity> {
    let mut parsed = serde_json::from_str::<LocalNodeIdentity>(raw).ok()?;
    if !parsed.node_id.starts_with("node-") || parsed.node_id.len() <= 8 {
        return None;
    }
    if parsed.display_name.trim().is_empty() {
        parsed.display_name = default_host_display_name();
    }
    parsed.protocol_version = FEDERATION_PROTOCOL_VERSION;
    Some(parsed)
}

/// 加载或首次生成本机节点的持久化身份（全局配置目录 `~/.phi/node-identity.json`）。
pub fn local_node_identity() -> Result<LocalNodeIdentity, AppError> {
    load_or_create_node_identity_in(&get_app_config_dir())
}

pub fn load_or_create_node_identity_in(config_root: &Path) -> Result<LocalNodeIdentity, AppError> {
    let _guard = NODE_IDENTITY_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let path = config_root.join(NODE_IDENTITY_FILE);
    let mut corrupt = false;
    match std::fs::read_to_string(&path) {
        Ok(raw) => {
            if let Some(parsed) = parse_valid_node_identity(&raw) {
                return Ok(parsed);
            }
            log::warn!("节点身份文件 {} 损坏或格式无效，将重新生成", path.display());
            corrupt = true;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(AppError::IoContext {
                context: format!("读取节点身份文件 {}", path.display()),
                source: e,
            })
        }
    }

    let identity = LocalNodeIdentity {
        node_id: format!("node-{}", uuid::Uuid::new_v4().simple()),
        display_name: default_host_display_name(),
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        protocol_version: FEDERATION_PROTOCOL_VERSION,
    };
    let json = serde_json::to_string_pretty(&identity)
        .map_err(|e| AppError::Config(format!("序列化节点身份失败: {e}")))?;
    let payload = format!("{json}\n");
    if !corrupt {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent).map_err(|e| AppError::IoContext {
                context: format!("创建目录 {}", parent.display()),
                source: e,
            })?;
        }
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut f) => {
                if let Err(e) = f.write_all(payload.as_bytes()).and_then(|_| f.sync_all()) {
                    let _ = std::fs::remove_file(&path);
                    return Err(AppError::IoContext {
                        context: format!("写入节点身份文件 {}", path.display()),
                        source: e,
                    });
                }
                return Ok(identity);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if let Some(existing) = std::fs::read_to_string(&path)
                    .ok()
                    .and_then(|r| parse_valid_node_identity(&r))
                {
                    return Ok(existing);
                }
            }
            Err(e) => {
                return Err(AppError::IoContext {
                    context: format!("创建节点身份文件 {}", path.display()),
                    source: e,
                })
            }
        }
    }
    write_text_atomic(&path, &payload)?;
    Ok(identity)
}

fn run_git_clean(root: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .current_dir(root)
        .args(args)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!text.is_empty()).then_some(text)
}

fn is_own_git_root(path: &Path) -> bool {
    path.canonicalize()
        .ok()
        .zip(
            run_git_clean(path, &["rev-parse", "--show-toplevel"])
                .and_then(|top| Path::new(&top).canonicalize().ok()),
        )
        .map(|(cur, top)| cur == top)
        .unwrap_or(false)
}

/// 剥离 Git remote URL 中的用户名/令牌/查询参数/片段并规范化为跨机稳定键 `git:<host>/<path>`。
fn sanitize_git_remote_key(raw: &str) -> Option<String> {
    let without_qf = raw.trim().split(&['?', '#'][..]).next()?.trim();
    if without_qf.is_empty() {
        return None;
    }
    let (host_raw, path_raw) = if let Some((scheme, rest)) = without_qf.split_once("://") {
        let default_port = match scheme.trim().to_ascii_lowercase().as_str() {
            "https" => Some(":443"),
            "http" => Some(":80"),
            "ssh" => Some(":22"),
            "git" => Some(":9418"),
            _ => return None, // 显式拒绝 file:// 等本地路径协议
        };
        let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
        let host_port = authority
            .rsplit_once('@')
            .map(|(_, h)| h)
            .unwrap_or(authority)
            .trim();
        (
            default_port
                .and_then(|p| host_port.strip_suffix(p))
                .unwrap_or(host_port),
            path,
        )
    } else if let Some((lhs, path)) = without_qf.split_once(':') {
        let host = lhs.rsplit_once('@').map(|(_, h)| h).unwrap_or(lhs).trim();
        if host.len() <= 1 || host.contains('/') || host.contains('\\') {
            return None;
        }
        (host, path)
    } else {
        return None;
    };

    let host = host_raw.to_ascii_lowercase();
    if host.is_empty() || host.contains('@') || host.chars().any(char::is_whitespace) {
        return None;
    }
    let path_lower = path_raw
        .trim_start_matches('/')
        .trim_end_matches('/')
        .to_ascii_lowercase();
    let path = path_lower
        .strip_suffix(".git")
        .unwrap_or(&path_lower)
        .trim_end_matches('/');
    (!path.is_empty()).then(|| format!("git:{host}/{path}"))
}

/// 构造工作区的跨机可移植引用（独立 Git 仓按脱敏 origin 生成键，非 Git 子目录绝不继承父仓）。
pub fn resolve_workspace_ref(node_id: &str, root: &Path) -> WorkspaceRef {
    let portable_key = if root.is_dir() && is_own_git_root(root) {
        run_git_clean(root, &["remote", "get-url", "origin"])
            .and_then(|url| sanitize_git_remote_key(&url))
    } else {
        None
    }
    .unwrap_or_else(|| {
        let base = root
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("workspace");
        let slug: String = base
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c.to_ascii_lowercase()
                } else {
                    '-'
                }
            })
            .collect();
        let slug = slug.trim_matches('-');
        let label = if slug.is_empty() { "workspace" } else { slug };
        format!("local:{label}")
    });

    WorkspaceRef {
        node_id: node_id.to_string(),
        root: root.to_string_lossy().into_owned(),
        portable_key,
    }
}

/// 规范化 Bot 保存入参：校验底层引擎白名单、清空独立 `model` 覆盖、锁定 Lead Bot 置顶不变量。
pub fn normalize_bot_for_save(bot: &mut RouterAgent) {
    bot.name = bot.name.trim().to_string();
    bot.description = bot.description.trim().to_string();
    bot.prompt = bot.prompt.trim().to_string();
    bot.boundary = bot.boundary.trim().to_string();
    // 模型严格跟随底层引擎配置，服务端统一清空独立 model 覆盖防止陈旧配置串扰
    bot.model.clear();

    let requested = bot.app_id.trim().to_ascii_lowercase();
    bot.app_id = if CANONICAL_ENGINES.iter().any(|(id, _)| *id == requested) {
        requested
    } else {
        "claude".to_string()
    };

    if bot.id.trim() == LEAD_BOT_ID {
        bot.id = LEAD_BOT_ID.to_string();
        bot.pinned = true;
    }

    bot.default_workspace = bot.default_workspace.take().and_then(|raw| {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            None
        } else {
            Some(trimmed.to_string())
        }
    });

    bot.chat_model = bot.chat_model.take().and_then(|raw| {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            None
        } else {
            Some(trimmed.to_string())
        }
    });
}

/// 统一保护 `RouterSettings` 中所有 Bot 领域不变量（供 `bots_save` 与 `router_save_settings` 共同调用）：
/// 1. 内置 Lead Bot 始终存在、位于首位且保持 `pinned = true`；
/// 2. 所有 Bot 经 `normalize_bot_for_save` 校验引擎白名单并清空陈旧独立 `model` 覆盖。
pub fn normalize_router_settings_for_bots(settings: &mut RouterSettings) {
    for agent in &mut settings.agents {
        normalize_bot_for_save(agent);
    }
    if let Some(pos) = settings.agents.iter().position(|a| a.id == LEAD_BOT_ID) {
        settings.agents[pos].pinned = true;
        if pos != 0 {
            let lead = settings.agents.remove(pos);
            settings.agents.insert(0, lead);
        }
    } else {
        settings
            .agents
            .insert(0, crate::bots::commands::default_lead_bot());
        if !settings.worker_apps.iter().any(|w| w == LEAD_BOT_ID) {
            settings.worker_apps.insert(0, LEAD_BOT_ID.to_string());
        }
    }
}

fn non_empty_json_str(value: Option<&serde_json::Value>) -> Option<String> {
    value
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// 从当前启用供应商的原生 `settings_config` 中提取该引擎真实配置的模型列表。
///
/// 仅反映该引擎自身配置，绝不借用全局 `router_settings.episode_model` 冒充未配置引擎。
pub fn extract_provider_models(app: &AppType, provider: &crate::provider::Provider) -> Vec<String> {
    let cfg = &provider.settings_config;
    let mut out = Vec::new();
    let mut push_unique = |candidate: Option<String>| {
        if let Some(model) = candidate {
            if !out.iter().any(|existing| existing == &model) {
                out.push(model);
            }
        }
    };

    match app {
        AppType::Antigravity => {
            let api_key_mode = cfg
                .get(crate::antigravity_config::PROVIDER_KEY)
                .and_then(|v| v.as_str())
                == Some(crate::antigravity_config::PROVIDER_GEMINI);
            if api_key_mode {
                push_unique(non_empty_json_str(cfg.pointer("/env/GEMINI_MODEL")));
                push_unique(non_empty_json_str(cfg.get("model")));
            } else {
                push_unique(non_empty_json_str(cfg.get("model")));
                push_unique(non_empty_json_str(cfg.pointer("/env/GEMINI_MODEL")));
            }
        }
        AppType::Gemini => {
            push_unique(non_empty_json_str(cfg.pointer("/env/GEMINI_MODEL")));
            push_unique(non_empty_json_str(cfg.pointer("/config/model")));
            push_unique(non_empty_json_str(cfg.get("model")));
        }
        AppType::OpenCode => {
            push_unique(non_empty_json_str(cfg.get("model")));
            if let Some(map) = cfg.get("models").and_then(|v| v.as_object()) {
                for key in map.keys() {
                    let trimmed = key.trim();
                    if !trimmed.is_empty() {
                        push_unique(Some(trimmed.to_string()));
                    }
                }
            }
        }
        AppType::Claude => {
            push_unique(non_empty_json_str(cfg.get("model")));
            push_unique(non_empty_json_str(cfg.pointer("/env/ANTHROPIC_MODEL")));
        }
        AppType::Codex => {
            push_unique(non_empty_json_str(cfg.get("model")));
        }
        _ => {
            push_unique(non_empty_json_str(cfg.get("model")));
        }
    }

    out
}

/// 只读查找某引擎当前启用的供应商行（绝不产生修改本地 settings.json 的副作用）。
fn current_provider_readonly(db: &Database, app: &AppType) -> Option<crate::provider::Provider> {
    crate::mode::current::provider_in_use(db, app)
        .ok()
        .flatten()
}

/// 采集单个底层引擎在当前数据库中的真实已配置模型（SSOT）：
/// 1. 优先读取 `worker_models`（覆盖 Claude / Codex 网关栈与直连发布模型）；
/// 2. 补充读取该引擎当前启用供应商的原生配置模型（覆盖 Antigravity / Gemini CLI / OpenCode 等）；
/// 3. 若均为空，返回空列表（由前端显示「未配置」，绝不用全局路由默认模型冒充）。
pub fn engine_models_in_db(db: &Database, app: &AppType) -> Vec<String> {
    let mut models = crate::mode::stack::worker_models(db, app)
        .unwrap_or_default()
        .into_iter()
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .collect::<Vec<_>>();

    if let Some(provider) = current_provider_readonly(db, app) {
        for model in extract_provider_models(app, &provider) {
            if !models.iter().any(|existing| existing == &model) {
                models.push(model);
            }
        }
    }

    models
}

/// 解析 `agy models` 输出，提取展示名（如 `Gemini Neon (High)`、`Claude Opus 5.5 (Medium)`）。
/// 兼容 spinner `\r` 刷新前缀，按 `<slug><2+空格><Display Name>` 提取并去重。
pub fn parse_agy_models_output(output: &str) -> Vec<String> {
    let mut out = Vec::new();
    for raw_line in output.lines() {
        let segment = raw_line.rsplit('\r').next().unwrap_or(raw_line).trim();
        if segment.is_empty() || segment.starts_with("Fetching") || segment.starts_with("Error") {
            continue;
        }
        // `agy models` 行格式：`<slug>   <Display Name>`
        let mut parts = segment.splitn(2, |c: char| c.is_whitespace());
        let Some(_slug) = parts.next() else { continue };
        let Some(display) = parts.next().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        if !out.iter().any(|existing: &String| existing == display) {
            out.push(display.to_string());
        }
    }
    out
}

/// 探测本机 `agy models` 的实时可用模型列表（带 5 分钟内存缓存，避免每次打开下拉都起子进程）。
#[cfg(not(test))]
fn discover_agy_models() -> Vec<String> {
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};

    type AgyModelCache = OnceLock<Mutex<Option<(Instant, Vec<String>)>>>;
    static CACHE: AgyModelCache = OnceLock::new();
    const TTL: Duration = Duration::from_secs(300);

    let cache = CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((ts, ref list)) = *guard {
            if ts.elapsed() < TTL {
                return list.clone();
            }
        }
    }

    let Some(agy_bin) = crate::bots::engine::find_agy_binary() else {
        return Vec::new();
    };
    let mut cmd = std::process::Command::new(agy_bin);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let output = match cmd.arg("models").output() {
        Ok(out) if out.status.success() => String::from_utf8_lossy(&out.stdout).to_string(),
        _ => return Vec::new(),
    };
    let parsed = parse_agy_models_output(&output);
    if !parsed.is_empty() {
        if let Ok(mut guard) = cache.lock() {
            *guard = Some((Instant::now(), parsed.clone()));
        }
    }
    parsed
}

#[cfg(test)]
fn discover_agy_models() -> Vec<String> {
    Vec::new()
}

/// 采集本机全部 5 个底层引擎的实时模型与就绪状态目录（SSOT）。
pub fn list_engine_catalog(db: &Database) -> Result<Vec<EngineCatalogEntry>, AppError> {
    list_engine_catalog_in(&get_app_config_dir(), db)
}

pub fn list_engine_catalog_in(
    config_root: &Path,
    db: &Database,
) -> Result<Vec<EngineCatalogEntry>, AppError> {
    let node = load_or_create_node_identity_in(config_root)?;

    let mut entries = Vec::with_capacity(CANONICAL_ENGINES.len());
    let gateway_catalog = db.gateway_catalog().ok();
    for (id, label) in CANONICAL_ENGINES {
        let routed_group = gateway_catalog
            .as_ref()
            .and_then(|cat| crate::gateway::routing::app_routed_group(cat, id));
        let is_routed = routed_group.is_some();
        let route_label = routed_group.map(|g| g.name.clone());
        let routed_models = gateway_catalog
            .as_ref()
            .filter(|_| is_routed)
            .map(|cat| crate::gateway::routing::app_routed_models(cat, id))
            .filter(|list| !list.is_empty());

        let models = if let Some(routed) = routed_models {
            // 已在「路由」里接入启用组/订阅的引擎，统一以路由组模型为准，
            // 不再把本机 CLI 原生模型（如 agy models）混到前面冒充已路由模型。
            routed
        } else {
            let mut db_models = id
                .parse::<AppType>()
                .ok()
                .map(|app| engine_models_in_db(db, &app))
                .unwrap_or_default();
            if *id == "antigravity" {
                let live = discover_agy_models();
                if !live.is_empty() {
                    // `agy models` 是官方实时清单；去重合并（兼容 `Gemini 4 Neon` 与 `Gemini Neon`）
                    let mut merged = live;
                    for m in db_models {
                        let norm = m
                            .strip_prefix("Gemini 4 ")
                            .map(|r| format!("Gemini {r}"))
                            .unwrap_or_else(|| m.clone());
                        if !merged.iter().any(|e| e == &m || e == &norm) {
                            merged.push(m);
                        }
                    }
                    db_models = merged;
                }
            }
            db_models
        };

        // 与执行链路 resolve_bot_model_for_db 保持单一来源（SSOT），但绝不拿全局 episode_model
        // 把未配置任何模型的引擎伪造成「已配置」。
        let active_model = if models.is_empty() {
            None
        } else {
            let probe_bot = crate::super_agent::model::RouterAgent {
                app_id: (*id).to_string(),
                ..Default::default()
            };
            crate::bots::engine::resolve_bot_model_for_db(db, &probe_bot)
                .ok()
                .or_else(|| models.first().cloned())
        };
        let configured = !models.is_empty();

        entries.push(EngineCatalogEntry {
            id: (*id).to_string(),
            label: (*label).to_string(),
            active_model,
            available_models: models,
            configured,
            node_id: node.node_id.clone(),
            is_routed,
            route_label,
        });
    }
    Ok(entries)
}

#[cfg(test)]
mod agy_models_tests {
    use super::parse_agy_models_output;

    #[test]
    fn parses_agy_models_with_spinner_prefix_and_dedups() {
        let raw = "\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-neon-high            Gemini Neon (High)\ngemini-4-carbon-high          Gemini Carbon (High)\nclaude-opus-5-5-medium        Claude Opus 5.5 (Medium)\ngemini-4-neon-high            Gemini Neon (High)\n";
        assert_eq!(
            parse_agy_models_output(raw),
            vec![
                "Gemini Neon (High)".to_string(),
                "Gemini Carbon (High)".to_string(),
                "Claude Opus 5.5 (Medium)".to_string(),
            ]
        );
    }
}
