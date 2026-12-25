use crate::deeplink::{
    import_mcp_from_deeplink, import_prompt_from_deeplink, import_provider_from_deeplink,
    import_skill_from_deeplink, parse_deeplink_url, DeepLinkImportRequest,
};
use crate::store::AppState;
use tauri::State;

/// Parse a deep link URL and return the parsed request for frontend confirmation
#[tauri::command]
pub fn parse_deeplink(url: String) -> Result<DeepLinkImportRequest, String> {
    log::info!("Parsing deep link URL: {}", crate::url_for_log(&url));
    parse_deeplink_url(&url).map_err(|e| e.to_string())
}

use base64::Engine as _;
use std::time::Duration;

const MAX_REMOTE_CONFIG_BYTES: usize = 1024 * 1024;
const REMOTE_CONFIG_TIMEOUT: Duration = Duration::from_secs(10);

async fn hydrate_remote_config_url(
    mut request: DeepLinkImportRequest,
) -> Result<DeepLinkImportRequest, String> {
    if request.config.is_some() {
        return Ok(request);
    }
    let Some(raw_url) = request
        .config_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(request);
    };
    let lower = raw_url.to_ascii_lowercase();
    let allowed = if lower.starts_with("https://") {
        true
    } else if lower.starts_with("http://") {
        crate::proxy::http_client::is_loopback_url(raw_url)
    } else {
        false
    };
    if !allowed {
        return Err("远程 config_url 仅支持 HTTPS 或本机 HTTP".to_string());
    }
    let parsed = reqwest::Url::parse(raw_url).map_err(|e| format!("无效的 config_url: {e}"))?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(REMOTE_CONFIG_TIMEOUT)
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;
    let mut resp = client
        .get(parsed)
        .send()
        .await
        .map_err(|e| format!("拉取远程配置失败: {e}"))?;
    if resp.status().is_redirection() {
        return Err("远程 config_url 不允许重定向".to_string());
    }
    if !resp.status().is_success() {
        return Err(format!("拉取远程配置失败（HTTP {}）", resp.status()));
    }
    if let Some(len) = resp.content_length() {
        if len as usize > MAX_REMOTE_CONFIG_BYTES {
            return Err("远程配置超过 1 MB 大小上限".to_string());
        }
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("读取远程配置失败: {e}"))?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_REMOTE_CONFIG_BYTES {
            return Err("远程配置超过 1 MB 大小上限".to_string());
        }
        bytes.extend_from_slice(&chunk);
    }
    let _ = std::str::from_utf8(&bytes).map_err(|e| format!("远程配置不是合法 UTF-8: {e}"))?;
    request.config = Some(base64::engine::general_purpose::STANDARD.encode(&bytes));
    Ok(request)
}

/// Merge configuration from Base64/URL into a deep link request
/// This is used by the frontend to show the complete configuration in the confirmation dialog
#[tauri::command]
pub async fn merge_deeplink_config(
    request: DeepLinkImportRequest,
) -> Result<DeepLinkImportRequest, String> {
    log::info!("Merging config for deep link request: {:?}", request.name);
    let hydrated = hydrate_remote_config_url(request).await?;
    crate::deeplink::parse_and_merge_config(&hydrated).map_err(|e| e.to_string())
}

/// Import a provider from a deep link request (legacy, kept for compatibility)
#[tauri::command]
pub fn import_from_deeplink(
    state: State<AppState>,
    request: DeepLinkImportRequest,
) -> Result<String, String> {
    log::info!(
        "Importing provider from deep link: {:?} for app {:?}",
        request.name,
        request.app
    );

    let provider_id = import_provider_from_deeplink(&state, request).map_err(|e| e.to_string())?;

    log::info!("Successfully imported provider with ID: {provider_id}");

    Ok(provider_id)
}

/// Import resource from a deep link request (unified handler)
#[tauri::command]
pub async fn import_from_deeplink_unified(
    state: State<'_, AppState>,
    request: DeepLinkImportRequest,
) -> Result<serde_json::Value, String> {
    log::info!("Importing {} resource from deep link", request.resource);

    match request.resource.as_str() {
        "provider" => {
            let hydrated = hydrate_remote_config_url(request).await?;
            let provider_id =
                import_provider_from_deeplink(&state, hydrated).map_err(|e| e.to_string())?;
            Ok(serde_json::json!({
                "type": "provider",
                "id": provider_id
            }))
        }
        "prompt" => {
            let prompt_id =
                import_prompt_from_deeplink(&state, request).map_err(|e| e.to_string())?;
            Ok(serde_json::json!({
                "type": "prompt",
                "id": prompt_id
            }))
        }
        "mcp" => {
            let result = import_mcp_from_deeplink(&state, request).map_err(|e| e.to_string())?;
            // Add type field to the result
            Ok(serde_json::json!({
                "type": "mcp",
                "importedCount": result.imported_count,
                "importedIds": result.imported_ids,
                "failed": result.failed
            }))
        }
        "skill" => {
            let skill_key =
                import_skill_from_deeplink(&state, request).map_err(|e| e.to_string())?;
            Ok(serde_json::json!({
                "type": "skill",
                "key": skill_key
            }))
        }
        _ => Err(format!("Unsupported resource type: {}", request.resource)),
    }
}
