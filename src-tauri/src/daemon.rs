//! 独立无头守护进程核心（`phi daemon start|stop|status`）：
//! 管理原子 0600 PID/锁文件、启动时间防 PID 复用、僵尸状态自愈与 `127.0.0.1` 回环 `/health`。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime};

use axum::{http::header::CONNECTION, routing::get, Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use sysinfo::{Pid, ProcessesToUpdate, System};

use crate::database::Database;
use crate::proxy::ingress;
use crate::proxy::server::ProxyServer;
use crate::proxy::types::ProxyServerInfo;

pub const DEFAULT_DAEMON_PORT: u16 = 39481;
pub const DAEMON_STATE_FILENAME: &str = "daemon.json";
pub const DAEMON_LOCK_FILENAME: &str = "daemon.lock";
const GRACEFUL_STOP_TIMEOUT_MS: u64 = 6_000;
const STOP_WAIT_TIMEOUT_MS: u64 = 3_000;
const STOP_POLL_INTERVAL_MS: u64 = 50;
const HEALTH_SHUTDOWN_TIMEOUT_MS: u64 = 1_500;
const LOCK_WATCH_INTERVAL_MS: u64 = 250;
const LOCK_INIT_GRACE_SECS: u64 = 2;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonRecord {
    pub pid: u32,
    pub port: u16,
    pub started_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os_start_time: Option<u64>,
    pub version: String,
    pub headless: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_url: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatus {
    pub running: bool,
    pub stale_cleaned: bool,
    pub pid: Option<u32>,
    pub port: Option<u16>,
    pub started_at: Option<i64>,
    pub version: Option<String>,
    pub health_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_url: Option<String>,
}

/// 单实例守护进程锁；Drop 时仅清理归属自身 PID 的状态与锁文件。
pub struct DaemonLock {
    state_dir: PathBuf,
    record: DaemonRecord,
}

impl DaemonLock {
    pub fn record(&self) -> &DaemonRecord {
        &self.record
    }
}

impl Drop for DaemonLock {
    fn drop(&mut self) {
        if read_record(&self.state_dir.join(DAEMON_STATE_FILENAME))
            .ok()
            .flatten()
            .is_some_and(|rec| rec.pid == self.record.pid)
        {
            clean_files(&self.state_dir);
        }
    }
}

pub fn default_state_dir() -> PathBuf {
    if let Ok(raw) = std::env::var("PHI_DAEMON_DIR") {
        if !raw.trim().is_empty() {
            return PathBuf::from(raw.trim());
        }
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".phi")
        .join("daemon")
}

fn process_start_time(pid: u32) -> Option<u64> {
    if pid == 0 {
        return None;
    }
    let mut system = System::new();
    let target = Pid::from_u32(pid);
    system.refresh_processes(ProcessesToUpdate::Some(&[target]), true);
    system.process(target).map(|p| p.start_time())
}

pub fn is_pid_alive(pid: u32) -> bool {
    process_start_time(pid).is_some()
}

fn parse_lock_meta(lock_path: &Path) -> Option<(u32, Option<u64>)> {
    let raw = fs::read_to_string(lock_path).ok()?;
    let line = raw.lines().next()?.trim();
    match line.split_once(':') {
        Some((p, s)) => Some((p.parse::<u32>().ok()?, s.parse::<u64>().ok())),
        None => Some((line.parse::<u32>().ok()?, None)),
    }
}

fn is_lock_live(lock_path: &Path) -> bool {
    if !lock_path.exists() {
        return false;
    }
    if let Some((pid, expected_start)) = parse_lock_meta(lock_path) {
        return process_start_time(pid)
            .is_some_and(|actual| expected_start.is_some_and(|exp| exp == actual));
    }
    fs::metadata(lock_path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|mtime| SystemTime::now().duration_since(mtime).ok())
        .is_some_and(|age| age < Duration::from_secs(LOCK_INIT_GRACE_SECS))
}

fn matches_live_daemon(state_dir: &Path, pid: u32, record_start: Option<u64>) -> bool {
    let Some(actual) = process_start_time(pid) else {
        return false;
    };
    let expected = record_start.or_else(|| {
        parse_lock_meta(&state_dir.join(DAEMON_LOCK_FILENAME))
            .and_then(|(lp, exp)| (lp == pid).then_some(exp).flatten())
    });
    if let Some(exp) = expected {
        if exp != actual {
            log::warn!("daemon pid={pid} start_time mismatch ({exp} != {actual}), reused pid");
            return false;
        }
    }
    true
}

fn read_record(path: &Path) -> Result<Option<DaemonRecord>, String> {
    if !path.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(path).map_err(|e| format!("daemon-state-read:{e}"))?;
    serde_json::from_str(&raw)
        .map(Some)
        .map_err(|e| format!("daemon-state-parse:{e}"))
}

#[cfg(unix)]
fn open_private_new(path: &Path) -> std::io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}

#[cfg(not(unix))]
fn open_private_new(path: &Path) -> std::io::Result<fs::File> {
    OpenOptions::new().write(true).create_new(true).open(path)
}

#[cfg(unix)]
fn restrict_dir_permissions(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
        .map_err(|e| format!("daemon-chmod:{e}"))
}

#[cfg(not(unix))]
fn restrict_dir_permissions(_path: &Path) -> Result<(), String> {
    Ok(())
}

fn write_state_atomic(state_dir: &Path, record: &DaemonRecord) -> Result<(), String> {
    let payload =
        serde_json::to_string_pretty(record).map_err(|e| format!("daemon-state-serialize:{e}"))?;
    let tmp_path = state_dir.join(format!("{DAEMON_STATE_FILENAME}.tmp.{}", record.pid));
    let _ = fs::remove_file(&tmp_path);
    let mut tmp = open_private_new(&tmp_path).map_err(|e| format!("daemon-state-tmp:{e}"))?;
    if let Err(err) = tmp
        .write_all(payload.as_bytes())
        .and_then(|_| tmp.sync_all())
    {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("daemon-state-write:{err}"));
    }
    drop(tmp);
    fs::rename(&tmp_path, state_dir.join(DAEMON_STATE_FILENAME)).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("daemon-state-rename:{e}")
    })
}

fn clean_files(state_dir: &Path) {
    let _ = fs::remove_file(state_dir.join(DAEMON_STATE_FILENAME));
    let _ = fs::remove_file(state_dir.join(DAEMON_LOCK_FILENAME));
}

/// 获取单实例守护进程锁：双启或并发初始化直接拒绝；仅对已死僵尸/损坏状态自愈接管。
pub fn acquire_lock(state_dir: &Path, port: u16) -> Result<DaemonLock, String> {
    acquire_lock_with_gateway(state_dir, port, None)
}

/// 获取单实例守护进程锁（可附带独立本地网关地址）。
pub fn acquire_lock_with_gateway(
    state_dir: &Path,
    port: u16,
    gateway_port: Option<u16>,
) -> Result<DaemonLock, String> {
    fs::create_dir_all(state_dir).map_err(|e| format!("daemon-dir-create:{e}"))?;
    restrict_dir_permissions(state_dir)?;

    let state_path = state_dir.join(DAEMON_STATE_FILENAME);
    let lock_path = state_dir.join(DAEMON_LOCK_FILENAME);

    match read_record(&state_path) {
        Ok(Some(existing)) => {
            if matches_live_daemon(state_dir, existing.pid, existing.os_start_time) {
                return Err(format!(
                    "daemon-already-running:pid={}:port={}",
                    existing.pid, existing.port
                ));
            }
            log::warn!(
                "daemon stale pid={} detected, self-healing lock",
                existing.pid
            );
            clean_files(state_dir);
        }
        Err(err) => {
            if is_lock_live(&lock_path) {
                return Err("daemon-lock-busy".into());
            }
            log::warn!("daemon corrupt state detected ({err}), self-healing");
            clean_files(state_dir);
        }
        Ok(None) => {
            if is_lock_live(&lock_path) {
                return Err("daemon-lock-busy".into());
            }
            if lock_path.exists() {
                let _ = fs::remove_file(&lock_path);
            }
        }
    }

    let pid = std::process::id();
    let os_start_time = process_start_time(pid);
    let mut lock_file =
        open_private_new(&lock_path).map_err(|e| format!("daemon-lock-busy:{e}"))?;
    let lock_line = match os_start_time {
        Some(start) => format!("{pid}:{start}\n"),
        None => format!("{pid}\n"),
    };
    if let Err(err) = lock_file
        .write_all(lock_line.as_bytes())
        .and_then(|_| lock_file.sync_all())
    {
        let _ = fs::remove_file(&lock_path);
        return Err(format!("daemon-lock-write:{err}"));
    }

    let record = DaemonRecord {
        pid,
        port,
        started_at: crate::super_agent::store::now_ms(),
        os_start_time,
        version: env!("CARGO_PKG_VERSION").to_string(),
        headless: true,
        gateway_port,
        gateway_url: gateway_port.map(|p| format!("http://127.0.0.1:{p}")),
    };
    if let Err(err) = write_state_atomic(state_dir, &record) {
        clean_files(state_dir);
        return Err(err);
    }
    Ok(DaemonLock {
        state_dir: state_dir.to_path_buf(),
        record,
    })
}

fn stopped_status(stale_cleaned: bool) -> DaemonStatus {
    DaemonStatus {
        running: false,
        stale_cleaned,
        pid: None,
        port: None,
        started_at: None,
        version: None,
        health_url: None,
        gateway_port: None,
        gateway_url: None,
    }
}

/// 查询守护进程状态；若发现僵尸 PID 或损坏状态（无活跃锁）自动清理并置 `stale_cleaned = true`。
pub fn inspect_status(state_dir: &Path) -> Result<DaemonStatus, String> {
    let lock_path = state_dir.join(DAEMON_LOCK_FILENAME);
    let record = match read_record(&state_dir.join(DAEMON_STATE_FILENAME)) {
        Ok(Some(rec)) => rec,
        Ok(None) => return Ok(stopped_status(false)),
        Err(err) => {
            if is_lock_live(&lock_path) {
                return Err(err);
            }
            log::warn!("daemon status detected corrupt state ({err}), cleaning");
            clean_files(state_dir);
            return Ok(stopped_status(true));
        }
    };
    if !matches_live_daemon(state_dir, record.pid, record.os_start_time) {
        log::warn!("daemon status detected stale pid={}, cleaning", record.pid);
        clean_files(state_dir);
        return Ok(stopped_status(true));
    }
    Ok(DaemonStatus {
        running: true,
        stale_cleaned: false,
        pid: Some(record.pid),
        port: Some(record.port),
        started_at: Some(record.started_at),
        version: Some(record.version),
        health_url: Some(format!("http://127.0.0.1:{}/health", record.port)),
        gateway_port: record.gateway_port,
        gateway_url: record.gateway_url,
    })
}

/// 停止正在运行的守护进程：先校验启动时间防 PID 复用，优先通过删锁优雅退出，超时再兜底强杀。
pub fn stop_daemon(state_dir: &Path) -> Result<DaemonStatus, String> {
    let lock_meta = parse_lock_meta(&state_dir.join(DAEMON_LOCK_FILENAME));
    let status = inspect_status(state_dir)?;
    let Some(pid) = status.pid else {
        return Ok(status);
    };
    let record_start = read_record(&state_dir.join(DAEMON_STATE_FILENAME))
        .ok()
        .flatten()
        .filter(|rec| rec.pid == pid)
        .and_then(|rec| rec.os_start_time);
    let expected_start = record_start
        .or_else(|| lock_meta.and_then(|(lp, start)| (lp == pid).then_some(start).flatten()));
    if pid == std::process::id() {
        return Err("daemon-refuse-self-kill".into());
    }
    let _ = fs::remove_file(state_dir.join(DAEMON_LOCK_FILENAME));
    let graceful_deadline = Instant::now() + Duration::from_millis(GRACEFUL_STOP_TIMEOUT_MS);
    while Instant::now() < graceful_deadline && is_pid_alive(pid) {
        std::thread::sleep(Duration::from_millis(STOP_POLL_INTERVAL_MS));
    }
    if let Some(actual_start) = process_start_time(pid) {
        if expected_start.is_some_and(|exp| exp == actual_start) {
            let mut system = System::new();
            let target = Pid::from_u32(pid);
            system.refresh_processes(ProcessesToUpdate::Some(&[target]), true);
            if let Some(process) = system.process(target) {
                if !process.kill() {
                    return Err(format!("daemon-stop-failed:pid={pid}"));
                }
            }
            let deadline = Instant::now() + Duration::from_millis(STOP_WAIT_TIMEOUT_MS);
            while Instant::now() < deadline && is_pid_alive(pid) {
                std::thread::sleep(Duration::from_millis(STOP_POLL_INTERVAL_MS));
            }
            if is_pid_alive(pid) {
                return Err(format!("daemon-stop-timeout:pid={pid}"));
            }
        } else {
            return Err(format!("daemon-stop-unverified:pid={pid}"));
        }
    }
    clean_files(state_dir);
    inspect_status(state_dir)
}

pub struct HealthServerHandle {
    pub addr: SocketAddr,
    shutdown_tx: tokio::sync::oneshot::Sender<()>,
    task: tokio::task::JoinHandle<()>,
}

impl HealthServerHandle {
    pub async fn shutdown(self) {
        let _ = self.shutdown_tx.send(());
        let abort_handle = self.task.abort_handle();
        if tokio::time::timeout(Duration::from_millis(HEALTH_SHUTDOWN_TIMEOUT_MS), self.task)
            .await
            .is_err()
        {
            log::warn!("daemon health server graceful shutdown timed out, aborting");
            abort_handle.abort();
        }
    }
}

async fn health_handler(
    gateway_url: Option<String>,
) -> (
    [(axum::http::header::HeaderName, &'static str); 1],
    Json<Value>,
) {
    (
        [(CONNECTION, "close")],
        Json(json!({
            "ok": true,
            "headless": true,
            "capabilities": {
                "schemaVersion": 1,
                "gateway": gateway_url.is_some(),
                "agentRuntime": false,
                "taskScheduler": false,
            },
            "pid": std::process::id(),
            "version": env!("CARGO_PKG_VERSION"),
            "gatewayUrl": gateway_url,
        })),
    )
}

pub async fn spawn_health_server(port: u16) -> Result<HealthServerHandle, String> {
    spawn_health_server_with_gateway(port, None).await
}

pub async fn spawn_health_server_with_gateway(
    port: u16,
    gateway_url: Option<String>,
) -> Result<HealthServerHandle, String> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|e| format!("daemon-bind-failed:{e}"))?;
    let addr = listener
        .local_addr()
        .map_err(|e| format!("daemon-addr-failed:{e}"))?;
    let app = Router::new().route("/health", get(move || health_handler(gateway_url.clone())));
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.await;
            })
            .await;
    });
    Ok(HealthServerHandle {
        addr,
        shutdown_tx,
        task,
    })
}

/// 生成任意外部 CLI / IDE / SDK 可直接接入 PHI 本地网关的环境变量导出片段。
pub fn format_gateway_env(origin: &str, app_filter: Option<&str>) -> Result<String, String> {
    let origin = origin.trim_end_matches('/');
    let scope = app_filter.unwrap_or("all").trim().to_ascii_lowercase();
    let mut lines = Vec::new();
    match scope.as_str() {
        "all" => {
            lines.push(format!("export ANTHROPIC_BASE_URL='{origin}'"));
            lines.push(format!(
                "export ANTHROPIC_AUTH_TOKEN='{}'",
                ingress::token("claude")
            ));
            lines.push(format!("export OPENAI_BASE_URL='{origin}/v1'"));
            lines.push(format!(
                "export OPENAI_API_KEY='{}'",
                ingress::token("codex")
            ));
            lines.push(format!("export GOOGLE_GEMINI_BASE_URL='{origin}'"));
            lines.push(format!(
                "export GEMINI_API_KEY='{}'",
                ingress::token("gemini")
            ));
        }
        "claude" => {
            lines.push(format!("export ANTHROPIC_BASE_URL='{origin}'"));
            lines.push(format!(
                "export ANTHROPIC_AUTH_TOKEN='{}'",
                ingress::token("claude")
            ));
        }
        "codex" | "openai" => {
            lines.push(format!("export OPENAI_BASE_URL='{origin}/v1'"));
            lines.push(format!(
                "export OPENAI_API_KEY='{}'",
                ingress::token("codex")
            ));
        }
        "gemini" => {
            lines.push(format!("export GOOGLE_GEMINI_BASE_URL='{origin}'"));
            lines.push(format!(
                "export GEMINI_API_KEY='{}'",
                ingress::token("gemini")
            ));
        }
        other => return Err(format!("unknown-gateway-app:{other}")),
    }
    Ok(lines.join("\n"))
}

/// 构造无头网关 origin（仅接受回环地址）。
pub fn gateway_origin(host: &str, port: u16) -> Result<String, String> {
    let ip = ingress::listen_ip(host)?;
    Ok(match ip {
        std::net::IpAddr::V4(v4) => format!("http://{v4}:{port}"),
        std::net::IpAddr::V6(v6) => format!("http://[{v6}]:{port}"),
    })
}

/// 读取持久化配置中的默认网关监听地址与端口。
pub fn read_configured_gateway_endpoint() -> Result<(String, u16), String> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("gateway-runtime:{e}"))?;
    rt.block_on(async {
        let db = Arc::new(Database::init().map_err(|e| format!("gateway-db:{e}"))?);
        let cfg = db
            .get_proxy_config()
            .await
            .map_err(|e| format!("gateway-config:{e}"))?;
        let host = if cfg.listen_address.trim().is_empty() {
            "127.0.0.1".to_string()
        } else {
            cfg.listen_address
        };
        Ok((host, cfg.listen_port))
    })
}

/// 启动与桌面端同一套 `ProxyServer`（零 GUI / 无 `AppHandle`）。
pub async fn start_headless_gateway(
    host_override: Option<&str>,
    port_override: Option<u16>,
) -> Result<(ProxyServer, ProxyServerInfo), String> {
    let db = Arc::new(Database::init().map_err(|e| format!("gateway-db:{e}"))?);
    let mut cfg = db
        .get_proxy_config()
        .await
        .map_err(|e| format!("gateway-config:{e}"))?;
    if let Some(host) = host_override {
        ingress::listen_ip(host)?;
        cfg.listen_address = host.to_string();
    } else if cfg.listen_address.trim().is_empty() {
        cfg.listen_address = "127.0.0.1".to_string();
    } else {
        ingress::listen_ip(&cfg.listen_address)?;
    }
    if let Some(port) = port_override {
        cfg.listen_port = port;
    }
    let server = ProxyServer::new(cfg, db, None);
    let _ = ingress::token("codex");
    let info = server
        .start()
        .await
        .map_err(|e| format!("gateway-start-failed:{e}"))?;
    Ok((server, info))
}

/// 独立前台运行 `phi gateway`：复用生产级 `ProxyServer`，Ctrl+C 优雅退出。
pub fn run_gateway_foreground(
    host_override: Option<&str>,
    port_override: Option<u16>,
    print_env: bool,
) -> Result<(), String> {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("gateway-runtime:{e}"))?;
    rt.block_on(async {
        let (server, info) = start_headless_gateway(host_override, port_override).await?;
        let origin = gateway_origin(&info.address, info.port)?;
        eprintln!("PHI gateway listening at {origin}");
        eprintln!("  Health:    {origin}/health");
        eprintln!("  Status:    {origin}/status");
        eprintln!("  Anthropic: {origin}/v1/messages");
        eprintln!("  OpenAI:    {origin}/v1/chat/completions  |  {origin}/v1/responses");
        eprintln!("  Models:    {origin}/v1/models");
        if print_env {
            println!(
                "{}",
                format_gateway_env(&origin, None).map_err(|e| format!("gateway-env:{e}"))?
            );
        } else {
            eprintln!(
                "Run `eval \"$(phi gateway env --port {})\"` to point any CLI/IDE at this gateway.",
                info.port
            );
        }
        eprintln!("Press Ctrl+C to stop.");
        let _ = tokio::signal::ctrl_c().await;
        eprintln!("Stopping PHI gateway...");
        if let Err(err) = server.stop().await {
            log::warn!("gateway stop warning: {err}");
        }
        Ok(())
    })
}

/// 前台运行独立守护进程：先绑定回环端口（可选挂载真实本地网关）就绪，再落盘 `daemon.json` 宣告运行。
pub fn run_foreground(
    state_dir: &Path,
    port: u16,
    with_gateway: bool,
    gateway_port: Option<u16>,
) -> Result<(), String> {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("daemon-runtime:{e}"))?;
    rt.block_on(async {
        let mut _lock = acquire_lock_with_gateway(state_dir, port, gateway_port)?;
        let (gateway, gw_port, gw_url) = if with_gateway {
            let (server, info) = start_headless_gateway(None, gateway_port).await?;
            let origin = gateway_origin(&info.address, info.port)?;
            (Some(server), Some(info.port), Some(origin))
        } else {
            (None, None, None)
        };
        let handle = match spawn_health_server_with_gateway(port, gw_url.clone()).await {
            Ok(h) => h,
            Err(err) => {
                if let Some(gw) = gateway {
                    let _ = gw.stop().await;
                }
                return Err(err);
            }
        };
        if _lock.record.port != handle.addr.port() || _lock.record.gateway_port != gw_port {
            _lock.record.port = handle.addr.port();
            _lock.record.gateway_port = gw_port;
            _lock.record.gateway_url = gw_url.clone();
            if let Err(err) = write_state_atomic(state_dir, &_lock.record) {
                handle.shutdown().await;
                if let Some(gw) = gateway {
                    let _ = gw.stop().await;
                }
                return Err(err);
            }
        }
        let lock_path = state_dir.join(DAEMON_LOCK_FILENAME);
        log::info!(
            "phi headless daemon listening on http://{}/health (gateway={})",
            handle.addr,
            gw_url.as_deref().unwrap_or("disabled")
        );
        let mut ticker = tokio::time::interval(Duration::from_millis(LOCK_WATCH_INTERVAL_MS));
        let ctrl_c = tokio::signal::ctrl_c();
        tokio::pin!(ctrl_c);
        while lock_path.exists() {
            tokio::select! {
                _ = ticker.tick() => {}
                _ = &mut ctrl_c => break,
            }
        }
        handle.shutdown().await;
        if let Some(gw) = gateway {
            let _ = gw.stop().await;
        }
        Ok(())
    })
}

pub fn start_detached(
    state_dir: &Path,
    port: u16,
    with_gateway: bool,
    gateway_port: Option<u16>,
) -> Result<DaemonStatus, String> {
    let current = inspect_status(state_dir)?;
    if current.running {
        return Err(format!(
            "daemon-already-running:pid={}:port={}",
            current.pid.unwrap_or(0),
            current.port.unwrap_or(port)
        ));
    }
    let exe = std::env::current_exe().map_err(|e| format!("daemon-exe:{e}"))?;
    let port_str = port.to_string();
    let gw_port_str = gateway_port.map(|p| p.to_string());
    let mut cmd_args = vec![
        "daemon".to_string(),
        "start".to_string(),
        "--port".to_string(),
        port_str,
        "--foreground".to_string(),
    ];
    if with_gateway {
        cmd_args.push("--with-gateway".to_string());
        if let Some(gp) = gw_port_str {
            cmd_args.push("--gateway-port".to_string());
            cmd_args.push(gp);
        }
    }
    Command::new(exe)
        .args(&cmd_args)
        .env("PHI_DAEMON_DIR", state_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("daemon-spawn:{e}"))?;
    let deadline = Instant::now() + Duration::from_millis(STOP_WAIT_TIMEOUT_MS);
    while Instant::now() < deadline {
        if let Ok(st) = inspect_status(state_dir) {
            if st.running {
                return Ok(st);
            }
        }
        std::thread::sleep(Duration::from_millis(STOP_POLL_INTERVAL_MS));
    }
    Err("daemon-start-timeout".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn health_describes_available_services_over_loopback() {
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        for enabled in [false, true] {
            let handle = spawn_health_server_with_gateway(
                0,
                enabled.then(|| "http://127.0.0.1:15821".to_owned()),
            )
            .await
            .unwrap();
            assert!(handle.addr.ip().is_loopback());
            let data: Value = client
                .get(format!("http://{}/health", handle.addr))
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            handle.shutdown().await;
            assert_eq!(
                data["capabilities"],
                json!({
                    "schemaVersion":1,"gateway":enabled,"agentRuntime":false,"taskScheduler":false
                })
            );
        }
    }

    #[test]
    fn gateway_origin_enforces_loopback_only() {
        assert_eq!(
            gateway_origin("127.0.0.1", 15821).expect("ipv4 loopback"),
            "http://127.0.0.1:15821"
        );
        assert_eq!(
            gateway_origin("localhost", 15821).expect("localhost"),
            "http://127.0.0.1:15821"
        );
        assert_eq!(
            gateway_origin("::1", 15821).expect("ipv6 loopback"),
            "http://[::1]:15821"
        );
        assert!(gateway_origin("0.0.0.0", 15821).is_err());
        assert!(gateway_origin("192.168.1.10", 15821).is_err());
    }

    #[test]
    fn format_gateway_env_supports_scoped_exports_and_rejects_unknown_app() {
        let all = format_gateway_env("http://127.0.0.1:15821/", None).expect("all");
        assert!(all.contains("export ANTHROPIC_BASE_URL='http://127.0.0.1:15821'"));
        assert!(all.contains("export ANTHROPIC_AUTH_TOKEN='phi-local-v1:claude:"));
        assert!(all.contains("export OPENAI_BASE_URL='http://127.0.0.1:15821/v1'"));
        assert!(all.contains("export OPENAI_API_KEY='phi-local-v1:codex:"));
        assert!(all.contains("export GOOGLE_GEMINI_BASE_URL='http://127.0.0.1:15821'"));
        assert!(all.contains("export GEMINI_API_KEY='phi-local-v1:gemini:"));

        let claude = format_gateway_env("http://127.0.0.1:15821", Some("claude")).expect("claude");
        assert!(claude.contains("ANTHROPIC_BASE_URL"));
        assert!(!claude.contains("OPENAI_BASE_URL"));
        assert!(format_gateway_env("http://127.0.0.1:15821", Some("unknown")).is_err());
    }

    #[test]
    fn daemon_lock_persists_gateway_metadata() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let lock = acquire_lock_with_gateway(tmp.path(), 39481, Some(15821)).expect("lock");
        let status = inspect_status(tmp.path()).expect("status");
        assert!(status.running);
        assert_eq!(status.gateway_port, Some(15821));
        assert_eq!(
            status.gateway_url.as_deref(),
            Some("http://127.0.0.1:15821")
        );
        drop(lock);
        assert!(!inspect_status(tmp.path()).expect("after drop").running);
    }
}
