use serde::Deserialize;
use serde_json::Value;
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
    sync::Mutex,
    time::timeout,
};

struct Browser {
    id: String,
    child: Child,
    output: BufReader<tokio::process::ChildStdout>,
}

static SESSION: Mutex<Option<Browser>> = Mutex::const_new(None);

#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct BrowserRequest {
    op: String,
    address: Option<String>,
    width: Option<u16>,
    x: Option<u16>,
    y: Option<u16>,
}

impl Browser {
    fn open(app: &tauri::AppHandle, id: String) -> Result<Self, String> {
        let node = crate::connectors::resolve_phi_node_binary(app).ok_or("no-runtime")?;
        let path = crate::connectors::resolve_embedded_sidecar_script(app)
            .ok_or("no-runtime")?
            .with_file_name("design-browser.mjs");
        let mut cmd = Command::new(node);
        cmd.arg(path)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .env_remove("DEBUG")
            .env_remove("PWDEBUG")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        let mut child = cmd.spawn().map_err(|_| "no-runtime")?;
        let output = BufReader::new(child.stdout.take().ok_or("no-runtime")?);
        Ok(Self { id, child, output })
    }

    async fn exchange(&mut self, request: &BrowserRequest) -> Result<Value, String> {
        let mut line = serde_json::to_vec(request).map_err(|_| "invalid")?;
        line.push(b'\n');
        self.child
            .stdin
            .as_mut()
            .ok_or("closed")?
            .write_all(&line)
            .await
            .map_err(|_| "closed")?;
        let mut raw = Vec::new();
        (&mut self.output)
            .take(4 * 1024 * 1024)
            .read_until(b'\n', &mut raw)
            .await
            .map_err(|_| "closed")?;
        if raw.last() != Some(&b'\n') {
            return Err("closed".into());
        }
        let result: Value = serde_json::from_slice(&raw).map_err(|_| "invalid-frame")?;
        if result.get("error").is_some() && result["error"] != "no-element" {
            return Err("preview-failed".into());
        }
        Ok(result)
    }

    async fn shutdown(mut self) {
        // Close stdin first so design-browser.mjs runs its finally block and closes Chromium cleanly.
        drop(self.child.stdin.take());
        if timeout(Duration::from_secs(2), self.child.wait())
            .await
            .is_err()
        {
            let _ = self.child.kill().await;
            let _ = self.child.wait().await;
        }
    }
}

#[tauri::command]
pub async fn visual_browser(
    app: tauri::AppHandle,
    session: String,
    mut request: BrowserRequest,
) -> Result<Value, String> {
    if uuid::Uuid::parse_str(&session).is_err() {
        return Err("invalid-session".into());
    }
    let mut slot = SESSION.lock().await;
    if request.op == "close" {
        if slot.as_ref().is_some_and(|s| s.id == session) {
            if let Some(old) = slot.take() {
                old.shutdown().await;
            }
        }
        return Ok(Value::Null);
    }
    super::design_preview::ensure_enabled()?;
    if request.op == "start" {
        if slot.as_ref().is_some_and(|s| s.id != session) {
            return Err("busy".into());
        }
        let url =
            super::design_preview::local_url(request.address.as_deref().ok_or("invalid-url")?)?;
        if !matches!(request.width, Some(390 | 768 | 1280)) {
            return Err("invalid-width".into());
        }
        request.address = Some(url.to_string());
        if let Some(old) = slot.take() {
            old.shutdown().await;
        }
        *slot = Some(Browser::open(&app, session.clone())?);
    }
    let browser = slot.as_mut().filter(|s| s.id == session).ok_or("closed")?;
    let result = timeout(Duration::from_secs(22), browser.exchange(&request))
        .await
        .unwrap_or_else(|_| Err("timeout".into()));
    if result.is_err() {
        if let Some(old) = slot.take() {
            old.shutdown().await;
        }
    }
    result
}
