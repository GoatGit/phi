//! Antigravity CLI（`agy`）的 MCP 同步：用户级 `~/.gemini/config/mcp_config.json`。
//!
//! 契约以 `agy mcp add` 实测与内置 `agy-customizations/docs/mcp_servers.md` 为准：
//! - 顶层结构为 `{"mcpServers": { "<id>": { ... } }}`；刚初始化时的 0 字节文件按空对象处理
//! - 仅支持 `stdio`（`command` / `args` / `env`）与 Streamable HTTP（`serverUrl` / `headers`，
//!   读入时同样兼容 `url`），不支持旧版 SSE（直接报校验错误拒绝）
//! - 禁用标志为 `disabled: true/false`：取消勾选只标 `disabled: true` 保留条目与自定义字段，
//!   删除服务器时才移除条目。

use crate::app_config::{McpApps, McpServer};
use crate::config::atomic_write_private;
use crate::error::AppError;
use crate::store::AppState;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

static WRITE_LOCK: Mutex<()> = Mutex::new(());
const TRANSPORT_FIELDS: [&str; 8] = [
    "command",
    "args",
    "env",
    "cwd",
    "url",
    "serverUrl",
    "headers",
    "type",
];

#[derive(Clone, Copy)]
pub(crate) enum AntigravityChange<'a> {
    /// 写入连接字段并启用（`disabled: false`）
    Enable(&'a Value),
    /// 取消勾选：标 `disabled: true`，保留条目与自定义字段
    Disable,
    /// 从 PHI 删除服务器：移除条目
    Remove,
}

impl<'a> AntigravityChange<'a> {
    pub(crate) fn from_enabled(spec: Option<&'a Value>) -> Self {
        spec.map_or(Self::Disable, Self::Enable)
    }
}

pub(crate) fn config_path() -> PathBuf {
    crate::antigravity_config::get_antigravity_mcp_config_path()
}

fn read(path: &Path) -> Result<Value, AppError> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(json!({"mcpServers": {}})),
        Err(e) => return Err(AppError::io(path, e)),
    };
    if text.trim().is_empty() {
        return Ok(json!({"mcpServers": {}}));
    }
    let value: Value = serde_json::from_str(&text)
        .map_err(|_| AppError::Config("Invalid Antigravity MCP JSON".into()))?;
    if !value.is_object() || value.get("mcpServers").is_some_and(|v| !v.is_object()) {
        return Err(AppError::Config(
            "Invalid Antigravity mcpServers object".into(),
        ));
    }
    Ok(value)
}

/// PHI 统一格式 → Antigravity 原生 `mcp_config.json` 连接字段。SSE 直接拒绝。
fn native_transport(spec: &Value) -> Result<Value, AppError> {
    super::validation::validate_server_spec(spec)?;
    let kind = spec.get("type").and_then(Value::as_str);
    if kind == Some("sse") {
        return Err(AppError::McpValidation(
            "Antigravity CLI 不支持 SSE 连接方式的 MCP 服务器，请改用 HTTP（Streamable HTTP）"
                .into(),
        ));
    }

    let obj = spec
        .as_object()
        .ok_or_else(|| AppError::McpValidation("MCP 服务器配置必须为对象".into()))?;
    let mut native = serde_json::Map::new();

    let is_http = kind == Some("http")
        || kind == Some("streamable-http")
        || (!obj.contains_key("command")
            && (obj.contains_key("url") || obj.contains_key("serverUrl")));
    if is_http {
        let url = obj
            .get("url")
            .or_else(|| obj.get("serverUrl"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| AppError::McpValidation("HTTP MCP 服务器缺少 url".into()))?;
        native.insert("serverUrl".into(), json!(url));
        if let Some(headers) = obj.get("headers") {
            native.insert("headers".into(), headers.clone());
        }
    } else {
        if let Some(command) = obj.get("command") {
            native.insert("command".into(), command.clone());
        }
        if let Some(args) = obj.get("args") {
            native.insert("args".into(), args.clone());
        }
        if let Some(env) = obj.get("env") {
            native.insert("env".into(), env.clone());
        }
        if let Some(cwd) = obj.get("cwd") {
            native.insert("cwd".into(), cwd.clone());
        }
    }
    Ok(Value::Object(native))
}

/// Antigravity 原生条目 → PHI 统一连接定义（`serverUrl` 归一成 `url`）。
fn unified_spec(native: &Value) -> Value {
    let Some(obj) = native.as_object() else {
        return native.clone();
    };
    let mut spec = obj.clone();
    spec.remove("disabled");

    let has_command = spec
        .get("command")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    if has_command {
        spec.entry("type".to_string())
            .or_insert_with(|| json!("stdio"));
    } else if let Some(server_url) = spec.remove("serverUrl") {
        spec.entry("url".to_string()).or_insert(server_url);
        spec.insert("type".to_string(), json!("http"));
    } else if spec.get("url").and_then(Value::as_str).is_some() {
        let is_sse = spec.get("type").and_then(Value::as_str) == Some("sse");
        if !is_sse {
            spec.insert("type".to_string(), json!("http"));
        }
    }
    Value::Object(spec)
}

fn transport_spec(spec: &Value) -> Value {
    let mut normalized = unified_spec(spec);
    if let Some(object) = normalized.as_object_mut() {
        object.retain(|key, _| TRANSPORT_FIELDS.contains(&key.as_str()));
    }
    normalized
}

pub fn sync(id: &str, spec: Option<&Value>) -> Result<(), AppError> {
    let _guard = WRITE_LOCK
        .lock()
        .map_err(|e| AppError::Message(e.to_string()))?;
    sync_file(&config_path(), id, AntigravityChange::from_enabled(spec))
}

/// 删除服务器时清掉 Antigravity 里由 PHI 写入、后来被取消勾选的条目：
/// 只删 `disabled: true` 且连接方式与数据库一致的同名条目，不误删用户自己的同名配置。
pub(crate) fn remove_disabled_if_managed(id: &str, spec: &Value) -> Result<(), AppError> {
    let _guard = WRITE_LOCK
        .lock()
        .map_err(|e| AppError::Message(e.to_string()))?;
    let path = config_path();
    if !path.exists() {
        return Ok(());
    }
    let managed = read(&path)?["mcpServers"].get(id).is_some_and(|entry| {
        entry.get("disabled") == Some(&json!(true)) && transport_spec(entry) == transport_spec(spec)
    });
    if managed {
        sync_file(&path, id, AntigravityChange::Remove)?;
    }
    Ok(())
}

/// 先写 `~/.gemini/config/mcp_config.json` 再提交数据库；数据库失败则把文件恢复原样。
pub(crate) fn sync_and_commit<T>(
    id: &str,
    change: AntigravityChange<'_>,
    commit: impl FnOnce() -> Result<T, AppError>,
) -> Result<T, AppError> {
    let _guard = WRITE_LOCK
        .lock()
        .map_err(|e| AppError::Message(e.to_string()))?;
    let path = config_path();
    crate::mcode_config::write_and_commit(&path, || sync_file(&path, id, change), commit)
}

fn sync_file(path: &Path, id: &str, change: AntigravityChange<'_>) -> Result<(), AppError> {
    let mut document = read(path)?;
    if !document.get("mcpServers").is_some_and(Value::is_object) {
        document["mcpServers"] = json!({});
    }
    let servers = document["mcpServers"]
        .as_object_mut()
        .ok_or_else(|| AppError::Config("Invalid mcpServers object".into()))?;
    match change {
        AntigravityChange::Enable(spec) => {
            let transport = native_transport(spec)?;
            let mut merged = servers.get(id).cloned().unwrap_or_else(|| json!({}));
            let object = merged
                .as_object_mut()
                .ok_or_else(|| AppError::Config("Invalid Antigravity MCP entry".into()))?;
            for field in TRANSPORT_FIELDS {
                object.remove(field);
            }
            object.extend(transport.as_object().unwrap().clone());
            object.insert("disabled".into(), json!(false));
            servers.insert(id.into(), merged);
        }
        AntigravityChange::Disable => match servers.get_mut(id) {
            Some(Value::Object(entry)) => {
                entry.insert("disabled".into(), json!(true));
            }
            _ => return Ok(()),
        },
        AntigravityChange::Remove => {
            if servers.remove(id).is_none() {
                return Ok(());
            }
        }
    }
    atomic_write_private(
        path,
        serde_json::to_string_pretty(&document)
            .map_err(|e| AppError::Config(e.to_string()))?
            .as_bytes(),
    )
}

/// 从 `~/.gemini/config/mcp_config.json` 导入服务器。
/// `disabled: true` 的条目导入后不勾选 Antigravity；同名但连接方式不同的条目跳过并报告。
pub fn import(state: &AppState) -> Result<usize, AppError> {
    let document = read(&config_path())?;
    let mut existing = state.db.get_all_mcp_servers()?;
    let mut count = 0;
    let mut skipped = Vec::new();
    for (id, native) in document["mcpServers"].as_object().into_iter().flatten() {
        let spec = unified_spec(native);
        if super::validation::validate_server_spec(&spec).is_err() {
            skipped.push(format!("'{id}': invalid transport configuration"));
            continue;
        }
        let enabled = !native
            .get("disabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let server = if let Some(mut server) = existing.shift_remove(id) {
            if transport_spec(&server.server) != transport_spec(&spec) {
                skipped.push(format!("'{id}': conflicts with an existing server"));
                continue;
            }
            server.apps.antigravity = enabled;
            server
        } else {
            count += 1;
            McpServer {
                id: id.clone(),
                name: id.clone(),
                server: spec,
                apps: McpApps {
                    antigravity: enabled,
                    ..Default::default()
                },
                description: None,
                homepage: None,
                docs: None,
                tags: vec![],
            }
        };
        state.db.save_mcp_server(&server)?;
    }
    if skipped.is_empty() {
        Ok(count)
    } else {
        Err(AppError::InvalidInput(format!(
            "Imported {count} Antigravity MCP servers; skipped {}. Native configurations were preserved.",
            skipped.join("; ")
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::Database;
    use serial_test::serial;
    use std::sync::Arc;
    use tempfile::TempDir;

    fn with_temp_home<T>(f: impl FnOnce(&TempDir) -> T) -> T {
        let dir = TempDir::new().expect("tempdir");
        let prev = std::env::var_os("PHI_TEST_HOME");
        std::env::set_var("PHI_TEST_HOME", dir.path());
        let result = f(&dir);
        match prev {
            Some(v) => std::env::set_var("PHI_TEST_HOME", v),
            None => std::env::remove_var("PHI_TEST_HOME"),
        }
        result
    }

    fn test_state() -> AppState {
        let db = Arc::new(Database::memory().expect("memory db"));
        AppState::new(db)
    }

    #[test]
    #[serial]
    fn empty_file_and_sync_writes_native_stdio_and_http_shapes() {
        with_temp_home(|_| {
            let path = config_path();
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            // agy 初始化时创建的 0 字节文件必须能正常读取
            fs::write(&path, "").unwrap();

            sync(
                "fs",
                Some(&json!({
                    "type": "stdio",
                    "command": "npx",
                    "args": ["-y", "server-fs"],
                    "env": { "ROOT": "/tmp" }
                })),
            )
            .expect("sync stdio");
            sync(
                "remote",
                Some(&json!({
                    "type": "http",
                    "url": "https://example.com/mcp",
                    "headers": { "Authorization": "Bearer tok" }
                })),
            )
            .expect("sync http");

            let saved = read(&path).unwrap();
            assert_eq!(saved["mcpServers"]["fs"]["command"], "npx");
            assert_eq!(saved["mcpServers"]["fs"]["disabled"], false);
            assert!(saved["mcpServers"]["fs"].get("type").is_none());

            assert_eq!(
                saved["mcpServers"]["remote"]["serverUrl"],
                "https://example.com/mcp"
            );
            assert_eq!(
                saved["mcpServers"]["remote"]["headers"]["Authorization"],
                "Bearer tok"
            );
            assert_eq!(saved["mcpServers"]["remote"]["disabled"], false);
            assert!(saved["mcpServers"]["remote"].get("url").is_none());
        });
    }

    #[test]
    #[serial]
    fn sse_is_rejected_without_touching_existing_entries() {
        with_temp_home(|_| {
            let err = sync(
                "legacy",
                Some(&json!({ "type": "sse", "url": "https://example.com/sse" })),
            )
            .expect_err("sse must fail");
            assert!(err.to_string().contains("SSE"), "unexpected: {err}");
            assert!(!config_path().exists());
        });
    }

    #[test]
    #[serial]
    fn disable_keeps_entry_and_remove_disabled_cleans_only_managed() {
        with_temp_home(|_| {
            let spec = json!({ "type": "stdio", "command": "npx", "args": ["demo"] });
            sync("demo", Some(&spec)).unwrap();
            sync("demo", None).unwrap();

            let doc = read(&config_path()).unwrap();
            assert_eq!(doc["mcpServers"]["demo"]["disabled"], true);
            assert_eq!(doc["mcpServers"]["demo"]["command"], "npx");

            // 若用户手动改了命令，删除 PHI 记录时不误删用户条目
            let different = json!({ "type": "stdio", "command": "other" });
            remove_disabled_if_managed("demo", &different).unwrap();
            assert!(read(&config_path()).unwrap()["mcpServers"]
                .get("demo")
                .is_some());

            remove_disabled_if_managed("demo", &spec).unwrap();
            assert!(read(&config_path()).unwrap()["mcpServers"]
                .get("demo")
                .is_none());
        });
    }

    #[test]
    #[serial]
    fn import_reads_server_url_and_respects_disabled_flag() {
        with_temp_home(|_| {
            let path = config_path();
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(
                &path,
                serde_json::to_string_pretty(&json!({
                    "mcpServers": {
                        "api": {
                            "serverUrl": "https://api.example.com/mcp",
                            "headers": { "X-Key": "1" },
                            "disabled": false
                        },
                        "off": {
                            "command": "echo",
                            "args": ["hi"],
                            "disabled": true
                        }
                    }
                }))
                .unwrap(),
            )
            .unwrap();

            let state = test_state();
            let count = import(&state).expect("import");
            assert_eq!(count, 2);

            let servers = state.db.get_all_mcp_servers().unwrap();
            assert_eq!(servers["api"].server["type"], "http");
            assert_eq!(servers["api"].server["url"], "https://api.example.com/mcp");
            assert!(servers["api"].apps.antigravity);

            assert_eq!(servers["off"].server["type"], "stdio");
            assert!(!servers["off"].apps.antigravity);
        });
    }
}
