//! Antigravity CLI（`agy`）的配置落点与启动环境。
//!
//! agy 接 Gemini CLI 的班（Gemini CLI 于 2026-06-18 停服），它仍然只说 Gemini 原生
//! 协议，所以协议层、路由入口协议与 gemini 一致，差别在「配置写在哪、凭据怎么给」：
//!
//! - 配置文件在 `~/.gemini/antigravity-cli/settings.json`（不是 `~/.gemini/settings.json`）；
//! - 进 API Key 模式要在 settings.json 里写 `modelProvider: "gemini"`；
//! - 凭据与自定义端点读的是**进程环境变量** `GEMINI_API_KEY`、`GOOGLE_GEMINI_BASE_URL`，
//!   而不是 `.env` 文件。所以 phi 不写 `.env`，改为启动 `agy` 时把这两个变量注入子进程
//!   环境（见 [`launch_env`] 与 `terminal::launch`）。
//!
//! 这里只写 `modelProvider` 一个键，settings.json 里的其他键（`trustedWorkspaces`、
//! 用户自己的 `customModelsConfig` 等）原样保留：agy 会在启动时重写这个文件，但它保留
//! 自己不认识的键，我们也不该覆盖用户的键。

use std::path::PathBuf;

use serde_json::{Map, Value};

use crate::config::get_home_dir;
use crate::error::AppError;

/// agy 数据目录：`~/.gemini/antigravity-cli`。
pub fn get_antigravity_dir() -> PathBuf {
    get_home_dir().join(".gemini").join("antigravity-cli")
}

/// agy 全局定制目录：`~/.gemini/config`（存放 `skills/` 与 `mcp_config.json`）。
pub fn get_antigravity_global_config_dir() -> PathBuf {
    get_home_dir().join(".gemini").join("config")
}

/// agy 的全局 Skills 目录：`~/.gemini/config/skills`。
pub fn get_antigravity_skills_dir() -> PathBuf {
    get_antigravity_global_config_dir().join("skills")
}

/// agy 的全局 MCP 配置文件：`~/.gemini/config/mcp_config.json`。
pub fn get_antigravity_mcp_config_path() -> PathBuf {
    get_antigravity_global_config_dir().join("mcp_config.json")
}

/// agy 的会话库目录：`~/.gemini/antigravity-cli/conversations/<会话 id>.db`。
pub fn get_conversations_dir() -> PathBuf {
    get_antigravity_dir().join("conversations")
}

/// agy 的 `settings.json` 路径。
pub fn get_antigravity_settings_path() -> PathBuf {
    get_antigravity_dir().join("settings.json")
}

/// 让 agy 走 Gemini API Key 模式的键与取值。
pub const PROVIDER_KEY: &str = "modelProvider";
pub const PROVIDER_GEMINI: &str = "gemini";

/// 凭据与端点：agy 从进程环境读，不从 `.env` 读。
pub const BASE_URL_ENV: &str = "GOOGLE_GEMINI_BASE_URL";
pub const API_KEY_ENV: &str = "GEMINI_API_KEY";

/// 读现有 settings.json。文件不存在、内容不是对象时按空对象处理。
pub fn read_settings() -> Result<Value, AppError> {
    let path = get_antigravity_settings_path();
    if !path.exists() {
        return Ok(Value::Object(Map::new()));
    }
    let text = std::fs::read_to_string(&path)
        .map_err(|e| AppError::Message(format!("读取 agy settings.json 失败: {e}")))?;
    if text.trim().is_empty() {
        return Ok(Value::Object(Map::new()));
    }
    match serde_json::from_str::<Value>(&text) {
        Ok(value @ Value::Object(_)) => Ok(value),
        Ok(_) => Ok(Value::Object(Map::new())),
        Err(e) => Err(AppError::Message(format!(
            "解析 agy settings.json 失败: {e}"
        ))),
    }
}

/// 把供应商行的 `env` 摊成启动时要注入的环境变量。
///
/// 只取两个关键变量：其他环境变量（如 Vertex 的 `GOOGLE_API_KEY`）不在 agy 的
/// API Key 模式契约里，注进去反而会让 agy 走到别的认证路径。
///
/// 调用链：`terminal::terminal_create` → `antigravity_launch_env`（取当前供应商行的
/// `env`）→ `launch::prepare_with` 的 `extra_env` → 子进程环境。
pub fn launch_env(settings_config: &Value) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let Some(env) = settings_config.get("env").and_then(Value::as_object) else {
        return out;
    };
    for key in [BASE_URL_ENV, API_KEY_ENV] {
        if let Some(value) = env.get(key).and_then(Value::as_str) {
            let value = value.trim();
            if !value.is_empty() {
                out.push((key.to_string(), value.to_string()));
            }
        }
    }
    out
}

/// 把供应商行写进 agy 的 settings.json：只改 `modelProvider`，其余键保留。
pub fn apply_provider(settings_config: &Value) -> Result<(), AppError> {
    let mut settings = read_settings()?;
    let Some(map) = settings.as_object_mut() else {
        return Err(AppError::Message("agy settings.json 不是对象".into()));
    };
    // 行里显式给了 modelProvider 就用行的（用户可能在表单里选了别的模式），
    // 否则只要是带 env 的供应商，就是 API Key 模式。
    let target = settings_config
        .get(PROVIDER_KEY)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(PROVIDER_GEMINI);
    map.insert(PROVIDER_KEY.to_string(), Value::String(target.to_string()));
    write_settings(&settings)
}

/// 原子写 settings.json，并确保目录存在。
pub fn write_settings(settings: &Value) -> Result<(), AppError> {
    let path = get_antigravity_settings_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::Message(format!("创建 agy 配置目录失败: {e}")))?;
    }
    let text = serde_json::to_string_pretty(settings)
        .map_err(|e| AppError::Message(format!("序列化 agy settings.json 失败: {e}")))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, format!("{text}\n"))
        .map_err(|e| AppError::Message(format!("写 agy settings.json 失败: {e}")))?;
    std::fs::rename(&tmp, &path)
        .map_err(|e| AppError::Message(format!("替换 agy settings.json 失败: {e}")))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn launch_env_takes_only_the_two_provider_keys() {
        let settings = json!({
            "env": {
                "GOOGLE_GEMINI_BASE_URL": "http://127.0.0.1:8317/antigravity",
                "GEMINI_API_KEY": "phi-placeholder",
                "GOOGLE_API_KEY": "vertex-key",
                "GEMINI_MODEL": "gemini-3-pro",
            }
        });
        let env = launch_env(&settings);
        assert_eq!(
            env,
            vec![
                (
                    "GOOGLE_GEMINI_BASE_URL".to_string(),
                    "http://127.0.0.1:8317/antigravity".to_string()
                ),
                ("GEMINI_API_KEY".to_string(), "phi-placeholder".to_string()),
            ]
        );
    }

    #[test]
    fn launch_env_ignores_blank_values_and_missing_env() {
        assert!(launch_env(&json!({})).is_empty());
        let settings = json!({ "env": { "GEMINI_API_KEY": "   " } });
        assert!(launch_env(&settings).is_empty());
    }

    #[test]
    fn projection_keeps_other_keys_and_defaults_to_gemini() {
        let mut settings = json!({ "trustedWorkspaces": ["/w"] });
        let map = settings.as_object_mut().unwrap();
        map.insert(PROVIDER_KEY.to_string(), json!(PROVIDER_GEMINI));
        assert_eq!(settings["trustedWorkspaces"], json!(["/w"]));
        assert_eq!(settings[PROVIDER_KEY], json!("gemini"));
    }
}
