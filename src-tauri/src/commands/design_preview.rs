//! 用户主动读取本机开发服务器的 HTML。只返回有界的文本，不共享浏览器状态。
use std::time::Duration;

const MAX_BYTES: usize = 1024 * 1024;
static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

pub(super) fn local_url(input: &str) -> Result<reqwest::Url, String> {
    if input.len() > 2048 {
        return Err("invalid-url".into());
    }
    let mut url = reqwest::Url::parse(input).map_err(|_| "invalid-url")?;
    if url.scheme() != "http"
        || !matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
        || !matches!(url.port(), Some(1024..=65535))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("invalid-url".into());
    }
    url.set_host(Some("127.0.0.1")).map_err(|_| "invalid-url")?;
    Ok(url)
}

async fn read_page(address: &str) -> Result<String, String> {
    let url = local_url(address)?;
    let _slot = SLOTS.try_acquire().map_err(|_| "busy")?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|_| "unavailable")?;
    let mut response = client
        .get(url)
        .header("Accept", "text/html")
        .send()
        .await
        .map_err(|_| "unavailable")?;
    let mime = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .unwrap_or_default()
        .trim();
    if response.status() != reqwest::StatusCode::OK || !mime.eq_ignore_ascii_case("text/html") {
        return Err("not-html".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "unavailable")? {
        if chunk.len() > MAX_BYTES - bytes.len() {
            return Err("too-large".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() {
        return Err("not-html".into());
    }
    String::from_utf8(bytes).map_err(|_| "not-html".into())
}

#[tauri::command]
pub async fn visual_read_local_page(address: String) -> Result<String, String> {
    ensure_enabled()?;
    read_page(&address).await
}

pub(super) fn ensure_enabled() -> Result<(), String> {
    if !crate::plugin::PluginRuntime::from_config_dir()
        .summary()
        .plugins
        .iter()
        .any(|item| item.builtin && item.enabled && item.id == "visual-studio")
    {
        return Err("disabled".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn preview_rejects_non_local_or_credentialed_urls() {
        for address in [
            "https://localhost:3000",
            "http://localhost:80",
            "http://localhost.evil:3000",
            "http://a@localhost:3000",
            "http://127.0.0.1:3000/?secret=x",
            "file:///tmp/test",
            "http://[::1]:8000/",
        ] {
            assert!(local_url(address).is_err(), "{address}");
        }
        assert_eq!(
            local_url("http://localhost:5173/demo").unwrap().as_str(),
            "http://127.0.0.1:5173/demo"
        );
    }

    async fn serve(
        status: &'static str,
        mime: &'static str,
        body: String,
    ) -> Result<String, String> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}/demo", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut req = [0; 2048];
            let n = socket.read(&mut req).await.unwrap();
            let req = String::from_utf8_lossy(&req[..n]).to_lowercase();
            assert!(req.starts_with("get /demo "));
            assert!(!req.contains("cookie:") && !req.contains("authorization:"));
            let headers = format!("HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nLocation: /other\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",body.len());
            socket.write_all(headers.as_bytes()).await.unwrap();
            let _ = socket.write_all(body.as_bytes()).await;
        });
        let result = read_page(&address).await;
        server.await.unwrap();
        result
    }

    #[tokio::test]
    async fn preview_handles_live_pages_redirects_and_size_limits() {
        assert_eq!(
            serve("200 OK", "text/html; charset=UTF-8", "<p>本地</p>".into())
                .await
                .unwrap(),
            "<p>本地</p>"
        );
        assert_eq!(
            serve("302 Found", "text/html", "redirect".into())
                .await
                .unwrap_err(),
            "not-html"
        );
        assert_eq!(
            serve("200 OK", "application/json", "{}".into())
                .await
                .unwrap_err(),
            "not-html"
        );
        assert_eq!(
            serve("200 OK", "text/html", "x".repeat(MAX_BYTES + 1))
                .await
                .unwrap_err(),
            "too-large"
        );
    }
}
