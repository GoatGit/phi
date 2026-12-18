//! 独立无头守护进程核心（`phi daemon start|stop|status`）：
//! 管理 0600 PID/锁文件、僵尸 PID 自愈、双启互斥与 `127.0.0.1` 回环 `/health` 接口。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use axum::{http::header::CONNECTION, routing::get, Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sysinfo::{Pid, ProcessesToUpdate, System};

pub const DEFAULT_DAEMON_PORT: u16 = 39481;
pub const DAEMON_STATE_FILENAME: &str = "daemon.json";
pub const DAEMON_LOCK_FILENAME: &str = "daemon.lock";
const STOP_WAIT_TIMEOUT_MS: u64 = 3_000;
const STOP_POLL_INTERVAL_MS: u64 = 50;
const HEALTH_SHUTDOWN_TIMEOUT_MS: u64 = 1_500;
const LOCK_WATCH_INTERVAL_MS: u64 = 250;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonRecord {
    pub pid: u32,
    pub port: u16,
    pub started_at: i64,
    pub version: String,
    pub headless: bool,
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
}

/// 单实例守护进程锁；Drop 时仅清理归属自身 PID 的状态与锁文件。
pub struct DaemonLock {
    state_dir: PathBuf,
    record: DaemonRecord,
}

impl DaemonLock {
    pub fn record(&self) -> &DaemonRecord { &self.record }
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
    dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")).join(".phi").join("daemon")
}

pub fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let mut system = System::new();
    let target = Pid::from_u32(pid);
    system.refresh_processes(ProcessesToUpdate::Some(&[target]), true);
    system.process(target).is_some()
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
fn restrict_permissions(path: &Path, mode: u32) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
        .map_err(|e| format!("daemon-chmod:{e}"))
}

#[cfg(not(unix))]
fn restrict_permissions(_path: &Path, _mode: u32) -> Result<(), String> {
    Ok(())
}

fn clean_files(state_dir: &Path) {
    let _ = fs::remove_file(state_dir.join(DAEMON_STATE_FILENAME));
    let _ = fs::remove_file(state_dir.join(DAEMON_LOCK_FILENAME));
}

/// 获取单实例守护进程锁：双启直接拒绝；遇到僵尸 PID 自动自愈接管。
pub fn acquire_lock(state_dir: &Path, port: u16) -> Result<DaemonLock, String> {
    fs::create_dir_all(state_dir).map_err(|e| format!("daemon-dir-create:{e}"))?;
    restrict_permissions(state_dir, 0o700)?;

    let state_path = state_dir.join(DAEMON_STATE_FILENAME);
    let lock_path = state_dir.join(DAEMON_LOCK_FILENAME);

    if let Some(existing) = read_record(&state_path)? {
        if is_pid_alive(existing.pid) {
            return Err(format!(
                "daemon-already-running:pid={}:port={}",
                existing.pid, existing.port
            ));
        }
        log::warn!("daemon stale pid={} detected, self-healing lock", existing.pid);
        clean_files(state_dir);
    } else if lock_path.exists() {
        let _ = fs::remove_file(&lock_path);
    }

    let pid = std::process::id();
    let mut lock_file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&lock_path)
        .map_err(|e| format!("daemon-lock-busy:{e}"))?;
    restrict_permissions(&lock_path, 0o600)?;
    writeln!(lock_file, "{pid}").map_err(|e| format!("daemon-lock-write:{e}"))?;

    let record = DaemonRecord {
        pid,
        port,
        started_at: crate::super_agent::store::now_ms(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        headless: true,
    };
    let payload =
        serde_json::to_string_pretty(&record).map_err(|e| format!("daemon-state-serialize:{e}"))?;
    if let Err(err) = fs::write(&state_path, payload).and_then(|_| {
        restrict_permissions(&state_path, 0o600).map_err(std::io::Error::other)
    }) {
        clean_files(state_dir);
        return Err(format!("daemon-state-write:{err}"));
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
    }
}

/// 查询守护进程状态；若发现僵尸 PID 会自动清理并置 `stale_cleaned = true`。
pub fn inspect_status(state_dir: &Path) -> Result<DaemonStatus, String> {
    let Some(record) = read_record(&state_dir.join(DAEMON_STATE_FILENAME))? else {
        return Ok(stopped_status(false));
    };
    if !is_pid_alive(record.pid) {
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
    })
}

/// 停止正在运行的守护进程（幂等）。
pub fn stop_daemon(state_dir: &Path) -> Result<DaemonStatus, String> {
    let status = inspect_status(state_dir)?;
    let Some(pid) = status.pid else {
        return Ok(status);
    };
    if pid == std::process::id() {
        return Err("daemon-refuse-self-kill".into());
    }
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

async fn health_handler() -> ([(axum::http::header::HeaderName, &'static str); 1], Json<Value>) {
    (
        [(CONNECTION, "close")],
        Json(json!({
            "ok": true,
            "headless": true,
            "pid": std::process::id(),
            "version": env!("CARGO_PKG_VERSION"),
        })),
    )
}

pub async fn spawn_health_server(port: u16) -> Result<HealthServerHandle, String> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|e| format!("daemon-bind-failed:{e}"))?;
    let addr = listener.local_addr().map_err(|e| format!("daemon-addr-failed:{e}"))?;
    let app = Router::new().route("/health", get(health_handler));
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move { let _ = shutdown_rx.await; })
            .await;
    });
    Ok(HealthServerHandle { addr, shutdown_tx, task })
}

pub fn run_foreground(state_dir: &Path, port: u16) -> Result<(), String> {
    let _lock = acquire_lock(state_dir, port)?;
    let lock_path = state_dir.join(DAEMON_LOCK_FILENAME);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("daemon-runtime:{e}"))?;
    rt.block_on(async {
        let handle = spawn_health_server(port).await?;
        log::info!("phi headless daemon listening on http://{}/health", handle.addr);
        let mut ticker = tokio::time::interval(Duration::from_millis(LOCK_WATCH_INTERVAL_MS));
        while lock_path.exists() {
            ticker.tick().await;
        }
        handle.shutdown().await;
        Ok(())
    })
}

pub fn start_detached(state_dir: &Path, port: u16) -> Result<DaemonStatus, String> {
    let current = inspect_status(state_dir)?;
    if current.running {
        return Err(format!(
            "daemon-already-running:pid={}:port={}",
            current.pid.unwrap_or(0),
            current.port.unwrap_or(port)
        ));
    }
    let exe = std::env::current_exe().map_err(|e| format!("daemon-exe:{e}"))?;
    Command::new(exe)
        .args(["daemon", "start", "--port", &port.to_string(), "--foreground"])
        .env("PHI_DAEMON_DIR", state_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("daemon-spawn:{e}"))?;
    let deadline = Instant::now() + Duration::from_millis(STOP_WAIT_TIMEOUT_MS);
    while Instant::now() < deadline {
        let st = inspect_status(state_dir)?;
        if st.running {
            return Ok(st);
        }
        std::thread::sleep(Duration::from_millis(STOP_POLL_INTERVAL_MS));
    }
    Err("daemon-start-timeout".into())
}
