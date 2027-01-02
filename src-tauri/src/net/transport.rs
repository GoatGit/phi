use super::identity::{current_platform, load_or_create_secret_key, local_display_name};
use super::protocol::{MeshRequest, MeshResponse, PingResult, MESH_ALPN};
use super::trust::{is_trusted, list_trusted_nodes, record_node_ping};
use crate::database::Database;
use iroh::endpoint::{presets, Connection};
use iroh::{Endpoint, EndpointId};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tokio::sync::Mutex;

use phi_mesh_core::client::detect_connection_path;
use phi_mesh_core::framing::{read_frame, write_frame};
use phi_mesh_core::protocol::ops;
const IDEMPOTENCY_TTL: Duration = Duration::from_secs(600);
const IDEMPOTENCY_MAX_ENTRIES: usize = 512;

#[derive(Default)]
struct MeshRuntimeState {
    endpoint: Option<Endpoint>,
    node_id: Option<String>,
    last_error: Option<String>,
    app_handle: Option<AppHandle>,
}

fn runtime_slot() -> &'static Mutex<MeshRuntimeState> {
    static SLOT: OnceLock<Mutex<MeshRuntimeState>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(MeshRuntimeState::default()))
}

fn startup_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn connection_pool() -> &'static Mutex<HashMap<String, Connection>> {
    static POOL: OnceLock<Mutex<HashMap<String, Connection>>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

struct DialBackoff {
    failures: u32,
    retry_after: Instant,
}

fn dial_locks() -> &'static Mutex<HashMap<String, Arc<Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn dial_backoffs() -> &'static Mutex<HashMap<String, DialBackoff>> {
    static BACKOFFS: OnceLock<Mutex<HashMap<String, DialBackoff>>> = OnceLock::new();
    BACKOFFS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn dial_backoff_duration(failures: u32) -> Duration {
    let exp = failures.saturating_sub(1).min(5);
    let secs = 15u64.saturating_mul(1u64 << exp).min(300);
    Duration::from_secs(secs)
}

async fn peer_dial_lock(target_clean: &str) -> Arc<Mutex<()>> {
    let mut map = dial_locks().lock().await;
    map.entry(target_clean.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

async fn check_dial_backoff(target_clean: &str) -> Result<(), String> {
    let map = dial_backoffs().lock().await;
    if let Some(entry) = map.get(target_clean) {
        let now = Instant::now();
        if now < entry.retry_after {
            let wait_secs = entry.retry_after.duration_since(now).as_secs().max(1);
            return Err(format!("节点离线冷却中（{wait_secs}s 后重试）"));
        }
    }
    Ok(())
}

async fn record_dial_success(target_clean: &str) {
    dial_backoffs().lock().await.remove(target_clean);
}

async fn record_dial_failure(target_clean: &str) {
    let mut map = dial_backoffs().lock().await;
    let failures = map
        .get(target_clean)
        .map_or(1, |entry| entry.failures.saturating_add(1));
    let delay = dial_backoff_duration(failures);
    map.insert(
        target_clean.to_string(),
        DialBackoff {
            failures,
            retry_after: Instant::now() + delay,
        },
    );
}

fn is_mobile_consumer_platform(platform: &str) -> bool {
    matches!(
        platform.trim().to_ascii_lowercase().as_str(),
        "ios" | "android"
    )
}

fn idempotency_cache() -> &'static Mutex<HashMap<String, (Instant, MeshResponse)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, MeshResponse)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn scoped_idempotency_key(remote_id: &str, op: &str, request_id: &str) -> String {
    format!("{remote_id}\0{op}\0{request_id}")
}

fn idempotency_inflight() -> &'static Mutex<HashMap<String, Instant>> {
    static INFLIGHT: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    INFLIGHT.get_or_init(|| Mutex::new(HashMap::new()))
}

fn next_pty_conn_id() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// 会话 id → (序号, 远端 PTY 请求通道)。
type ActivePtySessions = Mutex<HashMap<String, (u64, tokio::sync::mpsc::Sender<MeshRequest>)>>;

fn active_pty_sessions() -> &'static ActivePtySessions {
    static PTYS: OnceLock<ActivePtySessions> = OnceLock::new();
    PTYS.get_or_init(|| Mutex::new(HashMap::new()))
}

type PeerWatchMap = Mutex<HashMap<String, tokio::sync::watch::Sender<u64>>>;

type InboundConnMap = Mutex<HashMap<String, Vec<(u64, Connection)>>>;

fn inbound_connections() -> &'static InboundConnMap {
    static INBOUND: OnceLock<InboundConnMap> = OnceLock::new();
    INBOUND.get_or_init(|| Mutex::new(HashMap::new()))
}

fn peer_revoke_watches() -> &'static PeerWatchMap {
    static WATCHES: OnceLock<PeerWatchMap> = OnceLock::new();
    WATCHES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn peer_terminal_watches() -> &'static PeerWatchMap {
    static WATCHES: OnceLock<PeerWatchMap> = OnceLock::new();
    WATCHES.get_or_init(|| Mutex::new(HashMap::new()))
}

async fn subscribe_peer_watch(
    map: &PeerWatchMap,
    peer_id: &str,
) -> tokio::sync::watch::Receiver<u64> {
    let mut m = map.lock().await;
    m.entry(peer_id.to_string())
        .or_insert_with(|| tokio::sync::watch::channel(0u64).0)
        .subscribe()
}

async fn bump_peer_watch(map: &PeerWatchMap, peer_id: &str) {
    let m = map.lock().await;
    if let Some(tx) = m.get(peer_id) {
        let next = tx.borrow().wrapping_add(1);
        let _ = tx.send(next);
    }
}

pub async fn revoke_peer_terminal_sessions(target_clean: &str) {
    bump_peer_watch(peer_terminal_watches(), target_clean).await;
}

async fn register_inbound_conn(peer_id: &str, conn: &Connection) -> u64 {
    let id = next_pty_conn_id();
    let mut map = inbound_connections().lock().await;
    map.entry(peer_id.to_string())
        .or_default()
        .push((id, conn.clone()));
    id
}

async fn unregister_inbound_conn(peer_id: &str, id: u64) {
    let mut map = inbound_connections().lock().await;
    if let Some(list) = map.get_mut(peer_id) {
        list.retain(|(entry_id, _)| *entry_id != id);
        if list.is_empty() {
            map.remove(peer_id);
        }
    }
}

async fn run_git_stdout_bounded(
    ws_root: &std::path::Path,
    args: &[&str],
    cap: usize,
    timeout: Duration,
) -> Option<(Vec<u8>, bool)> {
    use tokio::io::AsyncReadExt;
    let mut cmd = tokio::process::Command::new("git");
    cmd.args(args)
        .current_dir(ws_root)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd.spawn().ok()?;
    let stdout = child.stdout.take()?;
    let read_fut = async move {
        let mut buf = Vec::with_capacity(cap.min(64 * 1024));
        let mut limited = stdout.take((cap as u64).saturating_add(1));
        limited.read_to_end(&mut buf).await.ok()?;
        let truncated = buf.len() > cap;
        if truncated {
            buf.truncate(cap);
        }
        Some((buf, truncated))
    };
    let result = tokio::time::timeout(timeout, read_fut).await;
    match result {
        Ok(Some((buf, true))) => {
            kill_child_group(&mut child).await;
            let _ = child.wait().await;
            Some((buf, true))
        }
        Ok(Some((buf, false))) => {
            let status = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            match status {
                Ok(Ok(s)) if s.success() => Some((buf, false)),
                _ => {
                    kill_child_group(&mut child).await;
                    let _ = child.wait().await;
                    None
                }
            }
        }
        _ => {
            kill_child_group(&mut child).await;
            let _ = child.wait().await;
            None
        }
    }
}

fn active_runs() -> &'static Mutex<HashMap<String, tokio::sync::oneshot::Sender<()>>> {
    static RUNS: OnceLock<Mutex<HashMap<String, tokio::sync::oneshot::Sender<()>>>> =
        OnceLock::new();
    RUNS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn pending_cancels() -> &'static Mutex<HashMap<String, Instant>> {
    static PENDING: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

async fn register_run_cancel(key: String) -> (tokio::sync::oneshot::Receiver<()>, bool) {
    let early_cancelled = {
        let mut pending = pending_cancels().lock().await;
        pending.retain(|_, ts| ts.elapsed() < Duration::from_secs(30));
        pending.remove(&key).is_some()
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    if early_cancelled {
        let _ = tx.send(());
        return (rx, true);
    }
    let mut runs = active_runs().lock().await;
    runs.insert(key, tx);
    (rx, false)
}

async fn clear_run_cancel(key: &str) {
    let mut runs = active_runs().lock().await;
    runs.remove(key);
}

async fn trigger_run_cancel(key: &str) -> bool {
    let tx = {
        let mut runs = active_runs().lock().await;
        runs.remove(key)
    };
    if let Some(tx) = tx {
        let _ = tx.send(());
        true
    } else {
        // 早到取消先记录短 TTL tombstone，防止注册前取消信号丢失（有界上限防 OOM）。
        const MAX_PENDING_CANCELS: usize = 1024;
        let mut pending = pending_cancels().lock().await;
        pending.retain(|_, ts| ts.elapsed() < Duration::from_secs(30));
        if pending.len() >= MAX_PENDING_CANCELS {
            if let Some(oldest_key) = pending
                .iter()
                .min_by_key(|(_, ts)| *ts)
                .map(|(k, _)| k.clone())
            {
                pending.remove(&oldest_key);
            }
        }
        pending.insert(key.to_string(), Instant::now());
        true
    }
}

/// 杀掉子进程及其进程组（Unix 上通过 `kill -9 -<pid>` 清理孙进程）。
async fn kill_child_group(child: &mut tokio::process::Child) {
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        if let Ok(pid_i32) = i32::try_from(pid) {
            if pid_i32 > 1 {
                // SAFETY: 仅在目标确实是独立进程组首进程且不同于当前进程组时发送 SIGKILL，
                // 避免进程退出/PID 复用或外部 `kill` 参数差异误杀调用方进程组。
                unsafe {
                    let self_pgid = libc::getpgrp();
                    let target_pgid = libc::getpgid(pid_i32);
                    if target_pgid == pid_i32 && target_pgid != self_pgid {
                        let _ = libc::kill(-target_pgid, libc::SIGKILL);
                    }
                }
            }
        }
    }
    let _ = child.kill().await;
}

/// 在 UTF-8 合法边界处按字节上限截断，避免从多字节字符中间劈开。
pub(crate) fn truncate_utf8_bytes(bytes: &[u8], cap: usize) -> (String, bool) {
    if bytes.len() <= cap {
        return (String::from_utf8_lossy(bytes).to_string(), false);
    }
    let slice = &bytes[..cap];
    let text = match std::str::from_utf8(slice) {
        Ok(s) => s.to_string(),
        Err(e) => {
            let valid = e.valid_up_to();
            if e.error_len().is_none() {
                String::from_utf8_lossy(&slice[..valid]).to_string()
            } else {
                String::from_utf8_lossy(slice).to_string()
            }
        }
    };
    (text, true)
}

/// 安全列举工作区目录：不跟随符号链接，先按「目录优先 + 名称」排序再截断到 300 项。
pub(crate) fn list_workspace_dir_safe(
    ws_root: &std::path::Path,
    rel: &str,
) -> Result<(Vec<Value>, bool), String> {
    let target = resolve_workspace_subpath(ws_root, rel)?;
    let canonical_root = ws_root
        .canonicalize()
        .map_err(|e| format!("无法访问工作区：{e}"))?;
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(&target).map_err(|e| format!("读取目录失败：{e}"))? {
        let Ok(entry) = entry else { continue };
        let name = entry.file_name().to_string_lossy().to_string();
        if name == ".git" || name == "node_modules" || name == "target" {
            continue;
        }
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        let is_dir = ft.is_dir();
        let size = if ft.is_file() {
            entry.metadata().map(|m| m.len()).unwrap_or(0)
        } else {
            0
        };
        let rel_path = entry
            .path()
            .strip_prefix(&canonical_root)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| name.clone());
        entries.push(json!({
            "name": name,
            "path": rel_path,
            "isDir": is_dir,
            "size": size,
        }));
    }
    entries.sort_by(|a, b| {
        let ad = a.get("isDir").and_then(Value::as_bool).unwrap_or(false);
        let bd = b.get("isDir").and_then(Value::as_bool).unwrap_or(false);
        bd.cmp(&ad).then_with(|| {
            let an = a.get("name").and_then(Value::as_str).unwrap_or("");
            let bn = b.get("name").and_then(Value::as_str).unwrap_or("");
            an.to_lowercase().cmp(&bn.to_lowercase())
        })
    });
    let truncated = entries.len() > 300;
    if truncated {
        entries.truncate(300);
    }
    Ok((entries, truncated))
}

/// 安全读取工作区文件：使用 `File::take(cap + 1)` 杜绝大文件 OOM，并检测二进制 NUL 字节。
pub(crate) fn read_workspace_file_safe(
    ws_root: &std::path::Path,
    rel: &str,
) -> Result<(String, u64, bool, bool), String> {
    use std::io::Read;
    let target = resolve_workspace_subpath(ws_root, rel)?;
    let meta = std::fs::metadata(&target).map_err(|e| format!("读取文件信息失败：{e}"))?;
    if !meta.is_file() {
        return Err("target-is-not-file".into());
    }
    let cap: usize = 256 * 1024;
    let file = std::fs::File::open(&target).map_err(|e| format!("打开文件失败：{e}"))?;
    let mut buf = Vec::with_capacity(cap.min(meta.len() as usize) + 1);
    file.take(cap as u64 + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取文件失败：{e}"))?;
    let truncated = buf.len() > cap;
    let is_binary = buf.iter().take(8192).any(|&b| b == 0);
    if is_binary {
        return Ok((String::new(), meta.len(), truncated, true));
    }
    let (content, _) = truncate_utf8_bytes(&buf, cap);
    Ok((content, meta.len(), truncated, false))
}

/// 解析并校验工作区内相对路径，严格禁止 `..`、盘符、根路径或符号链接逃逸出工作区根目录。
pub(crate) fn resolve_workspace_subpath(
    root: &std::path::Path,
    rel: &str,
) -> Result<std::path::PathBuf, String> {
    let canonical_root = root
        .canonicalize()
        .map_err(|e| format!("无法访问工作区目录：{e}"))?;
    let trimmed = rel.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Ok(canonical_root);
    }
    let clean = trimmed.trim_start_matches('/').trim_start_matches('\\');
    if clean.is_empty() || clean == "." {
        return Ok(canonical_root);
    }
    let rel_path = std::path::Path::new(clean);
    for comp in rel_path.components() {
        match comp {
            std::path::Component::Prefix(_)
            | std::path::Component::RootDir
            | std::path::Component::ParentDir => {
                return Err("path-outside-workspace".into());
            }
            std::path::Component::CurDir | std::path::Component::Normal(_) => {}
        }
    }
    let joined = canonical_root.join(rel_path);
    let canonical = joined
        .canonicalize()
        .map_err(|e| format!("路径不存在或不可访问：{e}"))?;
    if !canonical.starts_with(&canonical_root) {
        return Err("path-outside-workspace".into());
    }
    Ok(canonical)
}

/// 原子检查缓存或占位进行中请求：
/// - `Some(resp)` 表示命中已完成的幂等缓存；
/// - `None` 表示当前调用已获得执行权。
async fn check_or_reserve_idempotency(
    key: &str,
    req_id: &str,
) -> Result<Option<MeshResponse>, MeshResponse> {
    {
        let mut cache = idempotency_cache().lock().await;
        cache.retain(|_, (ts, _)| ts.elapsed() < IDEMPOTENCY_TTL);
        if let Some((_, cached)) = cache.get(key) {
            let mut out = cached.clone();
            out.id = req_id.to_string();
            return Ok(Some(out));
        }
    }
    let mut inflight = idempotency_inflight().lock().await;
    inflight.retain(|_, ts| ts.elapsed() < Duration::from_secs(300));
    if inflight.contains_key(key) {
        return Err(MeshResponse {
            id: req_id.to_string(),
            ok: false,
            payload: json!({}),
            error: Some("request-in-flight".into()),
        });
    }
    inflight.insert(key.to_string(), Instant::now());
    Ok(None)
}

async fn finish_idempotency(key: String, resp: MeshResponse) {
    {
        let mut cache = idempotency_cache().lock().await;
        cache.retain(|_, (ts, _)| ts.elapsed() < IDEMPOTENCY_TTL);
        if cache.len() >= IDEMPOTENCY_MAX_ENTRIES {
            if let Some(oldest_key) = cache
                .iter()
                .min_by_key(|(_, (ts, _))| *ts)
                .map(|(k, _)| k.clone())
            {
                cache.remove(&oldest_key);
            }
        }
        cache.insert(key.clone(), (Instant::now(), resp));
    }
    let mut inflight = idempotency_inflight().lock().await;
    inflight.remove(&key);
}

pub async fn attach_app_handle(app: AppHandle) {
    let mut guard = runtime_slot().lock().await;
    if guard.app_handle.is_none() {
        guard.app_handle = Some(app);
    }
}

pub async fn current_node_id() -> Result<String, String> {
    {
        let guard = runtime_slot().lock().await;
        if let Some(ref id) = guard.node_id {
            return Ok(id.clone());
        }
    }
    let key = load_or_create_secret_key()?;
    let id = key.public().to_string();
    let mut guard = runtime_slot().lock().await;
    guard.node_id = Some(id.clone());
    Ok(id)
}

pub async fn runtime_snapshot() -> (bool, Option<String>, Option<String>) {
    let guard = runtime_slot().lock().await;
    let running = guard.endpoint.as_ref().is_some_and(|ep| !ep.is_closed());
    (running, guard.node_id.clone(), guard.last_error.clone())
}

pub const MESH_RELAY_URL_KEY: &str = "mesh_relay_url";

pub use phi_mesh_core::client::{relay_mode_for_url, validate_relay_url};

/// 读取当前生效的自定义 relay URL（环境变量 `PHI_MESH_RELAY_URL` 优先于数据库设置）。
pub fn resolve_relay_url(db: &Database) -> Option<String> {
    if let Ok(env_val) = std::env::var("PHI_MESH_RELAY_URL") {
        let trimmed = env_val.trim();
        if !trimmed.is_empty() {
            match validate_relay_url(trimmed) {
                Ok(valid) => return Some(valid),
                Err(err) => {
                    log::warn!("[phi-net] 忽略无效的 PHI_MESH_RELAY_URL：{err}");
                }
            }
        }
    }
    if let Ok(Some(raw)) = db.get_setting(MESH_RELAY_URL_KEY) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            match validate_relay_url(trimmed) {
                Ok(valid) => return Some(valid),
                Err(err) => {
                    log::warn!("[phi-net] 忽略无效的 mesh_relay_url 设置：{err}");
                }
            }
        }
    }
    None
}

/// 修改 relay 配置后平滑重启已运行的 P2P 端点，并清空连接池与离线退避表。
pub async fn restart_endpoint_if_running(db: Arc<Database>) -> Result<(), String> {
    let old_endpoint = {
        let _start_guard = startup_lock().lock().await;
        let mut guard = runtime_slot().lock().await;
        let ep = guard.endpoint.take();
        if ep.is_some() {
            guard.node_id = None;
        }
        ep
    };
    let was_running = old_endpoint.is_some();
    if let Some(ep) = old_endpoint {
        ep.close().await;
    }
    {
        let mut pool = connection_pool().lock().await;
        for (_, conn) in pool.drain() {
            conn.close(0u32.into(), b"relay-reconfigured");
        }
    }
    dial_backoffs().lock().await.clear();
    if was_running {
        ensure_started(db).await?;
    }
    Ok(())
}

/// 幂等启动本机 iroh QUIC P2P 端点并拉起受信任节点监听循环。
pub async fn ensure_started(db: Arc<Database>) -> Result<String, String> {
    let _start_guard = startup_lock().lock().await;
    {
        let mut guard = runtime_slot().lock().await;
        if let (Some(ep), Some(ref id)) = (&guard.endpoint, &guard.node_id) {
            if !ep.is_closed() {
                return Ok(id.clone());
            }
            // 端点已关闭（网络切换/休眠异常等），清理后重新绑定
            guard.endpoint = None;
        }
    }

    let secret_key = load_or_create_secret_key()?;
    let node_id = secret_key.public().to_string();
    let custom_relay = resolve_relay_url(db.as_ref());
    let relay_mode = relay_mode_for_url(custom_relay.as_deref())?;
    if let Some(ref url) = custom_relay {
        log::info!("[phi-net] 使用自定义 iroh relay：{url}");
    }
    let endpoint = Endpoint::builder(presets::N0)
        .relay_mode(relay_mode)
        .secret_key(secret_key)
        .alpns(vec![MESH_ALPN.to_vec()])
        .bind()
        .await
        .map_err(|e| format!("启动 P2P 节点失败：{e}"))?;

    let accept_ep = endpoint.clone();
    let accept_db = db.clone();
    tokio::spawn(async move {
        while let Some(incoming) = accept_ep.accept().await {
            let db_inner = accept_db.clone();
            tokio::spawn(async move {
                if let Ok(conn) = incoming.await {
                    let remote_id = conn.remote_id().to_string();
                    if !is_trusted(db_inner.as_ref(), &remote_id) {
                        conn.close(403u32.into(), b"untrusted-node");
                        return;
                    }
                    let _ = handle_connection(conn, remote_id, db_inner).await;
                }
            });
        }
        // accept 循环结束说明端点已关闭：清理全局槽位，便于后续自动重连重新绑定
        let mut guard = runtime_slot().lock().await;
        if guard.endpoint.as_ref().is_some_and(|ep| ep.is_closed()) {
            guard.endpoint = None;
        }
    });

    let mut guard = runtime_slot().lock().await;
    guard.endpoint = Some(endpoint);
    guard.node_id = Some(node_id.clone());
    guard.last_error = None;
    Ok(node_id)
}

fn user_paused_flag() -> &'static std::sync::atomic::AtomicBool {
    static PAUSED: OnceLock<std::sync::atomic::AtomicBool> = OnceLock::new();
    PAUSED.get_or_init(|| std::sync::atomic::AtomicBool::new(false))
}

pub fn set_user_paused(paused: bool) {
    user_paused_flag().store(paused, std::sync::atomic::Ordering::SeqCst);
}

pub fn is_user_paused() -> bool {
    user_paused_flag().load(std::sync::atomic::Ordering::SeqCst)
}

/// 用户主动暂停 P2P 直连：关闭活跃端点、清理连接池与活跃 PTY 会话，并抑制后台自动重拉。
pub async fn stop_runtime() -> Result<String, String> {
    let _start_guard = startup_lock().lock().await;
    set_user_paused(true);
    let node_id = current_node_id().await?;
    let endpoint = {
        let mut guard = runtime_slot().lock().await;
        guard.last_error = None;
        guard.endpoint.take()
    };
    {
        let mut pool = connection_pool().lock().await;
        for (_, conn) in pool.drain() {
            conn.close(0u32.into(), b"user-paused");
        }
    }
    {
        let mut sessions = active_pty_sessions().lock().await;
        for (_, (_, tx)) in sessions.drain() {
            let _ = tx.try_send(MeshRequest {
                id: uuid::Uuid::new_v4().to_string(),
                op: "pty.close".into(),
                payload: json!({}),
            });
        }
    }
    if let Some(ep) = endpoint {
        ep.close().await;
    }
    Ok(node_id)
}

/// 后台自动启动与断线自愈守护任务：
/// - 启动即拉起 P2P 监听，失败时按指数退避重试
/// - 定期检测端点是否存活并自动重新绑定
/// - 对已配对设备做轻量保活探测，更新在线状态与延迟
pub fn start_background_supervisor(db: Arc<Database>) {
    static STARTED: OnceLock<()> = OnceLock::new();
    if STARTED.set(()).is_err() {
        return;
    }
    tokio::spawn(async move {
        let mut retry_delay_secs = 2u64;
        loop {
            if is_user_paused() {
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            }
            match ensure_started(db.clone()).await {
                Ok(_) => {
                    retry_delay_secs = 2;
                    let nodes: Vec<_> = list_trusted_nodes(db.as_ref())
                        .into_iter()
                        .filter(|n| !is_mobile_consumer_platform(&n.platform))
                        .collect();
                    if !nodes.is_empty() {
                        // 错峰探测桌面受信任节点，避免启动并发触发 relay 限流
                        tokio::time::sleep(Duration::from_millis(1500)).await;
                        for (idx, node) in nodes.into_iter().enumerate() {
                            if idx > 0 {
                                tokio::time::sleep(Duration::from_millis(900)).await;
                            }
                            let db_ping = db.clone();
                            let nid = node.node_id;
                            tokio::spawn(async move {
                                let _ = ping_peer_with_options(db_ping, &nid, false).await;
                            });
                        }
                    }
                    tokio::time::sleep(Duration::from_secs(45)).await;
                }
                Err(err) => {
                    {
                        let mut guard = runtime_slot().lock().await;
                        guard.last_error = Some(err.clone());
                    }
                    log::warn!(
                        "[phi-net] 自动启动/重连 P2P 节点失败，{retry_delay_secs}s 后重试: {err}"
                    );
                    tokio::time::sleep(Duration::from_secs(retry_delay_secs)).await;
                    retry_delay_secs = (retry_delay_secs * 2).min(60);
                }
            }
        }
    });
}

/// 解析远端对话请求的 `workspaceRoot`：仅允许已登记在 PC 上的工作区（防路径注入与未授权探测），
/// 同时支持未初始化 `backlog/` 的普通已登记工作区与符号链接路径。
fn enforce_remote_workspace_permission(
    db: &Database,
    remote_id: &str,
    effective_ws: Option<&str>,
) -> Result<(), String> {
    if effective_ws.is_some() && !peer_can_tasks(db, remote_id) {
        return Err("permission-denied:tasks".into());
    }
    Ok(())
}

fn resolve_requested_workspace(
    db: &Database,
    remote_id: &str,
    raw: Option<&str>,
    fallback: Option<String>,
) -> Result<Option<String>, String> {
    let Some(clean) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        enforce_remote_workspace_permission(db, remote_id, fallback.as_deref())?;
        return Ok(fallback);
    };
    if !peer_can_tasks(db, remote_id) {
        return Err("permission-denied:tasks".into());
    }
    let validated =
        crate::bots::bridge::validate_registered_workspace(db, clean).map_err(|e| e.to_string())?;
    Ok(Some(validated))
}

fn preflight_bot_invoke_workspace(
    db: &Database,
    remote_id: &str,
    bot_id: &str,
    is_real_bot: bool,
    incoming_thread_id: Option<&str>,
    explicit_bot_ws: bool,
    requested_bot_ws: Option<&str>,
) -> Result<(Option<String>, Option<String>), String> {
    if is_real_bot {
        if let Some(tid) = incoming_thread_id {
            if let Ok(Some(t)) = db.get_bot_thread(tid) {
                if t.target_kind == crate::bots::model::ThreadTargetKind::Bot
                    && t.target_id == bot_id
                {
                    if t.workspace_root.is_some() {
                        enforce_remote_workspace_permission(
                            db,
                            remote_id,
                            t.workspace_root.as_deref(),
                        )?;
                    }
                    let effective_ws = if explicit_bot_ws {
                        requested_bot_ws.map(str::to_string)
                    } else {
                        t.workspace_root
                            .or_else(|| requested_bot_ws.map(str::to_string))
                    };
                    enforce_remote_workspace_permission(db, remote_id, effective_ws.as_deref())?;
                    return Ok((Some(tid.to_string()), effective_ws));
                }
            }
        }
    }
    let effective_ws = requested_bot_ws.map(str::to_string);
    enforce_remote_workspace_permission(db, remote_id, effective_ws.as_deref())?;
    Ok((None, effective_ws))
}

fn ensure_thread_workspace_access(
    db: &Database,
    remote_id: &str,
    thread_id: &str,
) -> Result<(), String> {
    if peer_can_tasks(db, remote_id) {
        return Ok(());
    }
    match db.get_bot_thread(thread_id) {
        Ok(Some(t)) if t.workspace_root.is_some() => Err("permission-denied:tasks".into()),
        Ok(_) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

fn peer_can_chat(db: &Database, remote_id: &str) -> bool {
    list_trusted_nodes(db)
        .into_iter()
        .find(|n| n.node_id == remote_id)
        .is_some_and(|n| n.permissions.chat)
}

fn peer_can_tasks(db: &Database, remote_id: &str) -> bool {
    list_trusted_nodes(db)
        .into_iter()
        .find(|n| n.node_id == remote_id)
        .is_some_and(|n| n.permissions.tasks)
}

fn peer_can_terminal(db: &Database, remote_id: &str) -> bool {
    list_trusted_nodes(db)
        .into_iter()
        .find(|n| n.node_id == remote_id)
        .is_some_and(|n| n.permissions.terminal)
}

fn build_remote_invoke_bot(
    real_bot: Option<crate::super_agent::model::RouterAgent>,
    requested_app_id: Option<String>,
    requested_model: Option<String>,
    system: &str,
    allow_connectors: bool,
) -> (crate::super_agent::model::RouterAgent, String, String) {
    if let Some(mut b) = real_bot {
        crate::bots::engine::enforce_remote_connector_policy(&mut b, allow_connectors);
        let sys = if system.trim().is_empty() {
            b.prompt.clone()
        } else {
            system.to_string()
        };
        if let Some(aid) = requested_app_id {
            b.app_id = aid;
        }
        if let Some(m) = requested_model {
            b.chat_model = Some(m);
        }
        let aid = b.app_id.clone();
        (b, sys, aid)
    } else {
        let fallback_app_id = requested_app_id.unwrap_or_else(|| "antigravity".into());
        let fallback = crate::super_agent::model::RouterAgent {
            id: "remote-invoke".into(),
            name: "Remote Bot".into(),
            app_id: fallback_app_id.clone(),
            chat_model: requested_model,
            allowed_connector_ids: Some(Vec::new()),
            allowed_skill_ids: Some(Vec::new()),
            ..Default::default()
        };
        (fallback, system.to_string(), fallback_app_id)
    }
}

fn peer_can_connectors(db: &Database, remote_id: &str) -> bool {
    list_trusted_nodes(db)
        .into_iter()
        .find(|n| n.node_id == remote_id)
        .is_some_and(|n| n.permissions.connectors)
}

async fn handle_connection(
    conn: Connection,
    remote_id: String,
    db: Arc<Database>,
) -> Result<(), String> {
    let conn_id = register_inbound_conn(&remote_id, &conn).await;
    let mut revoke_rx = subscribe_peer_watch(peer_revoke_watches(), &remote_id).await;
    let stream_limit = Arc::new(tokio::sync::Semaphore::new(16));
    let result = loop {
        if !is_trusted(db.as_ref(), &remote_id) {
            conn.close(403u32.into(), b"untrusted-node");
            break Err("peer revoked".to_string());
        }
        let accepted = tokio::select! {
            res = conn.accept_bi() => res,
            _ = revoke_rx.changed() => {
                conn.close(403u32.into(), b"peer-revoked");
                break Err("peer revoked".to_string());
            }
        };
        let (mut send, mut recv) = match accepted {
            Ok(s) => s,
            Err(e) => break Err(format!("accept_bi 结束：{e}")),
        };
        let Ok(permit) = stream_limit.clone().try_acquire_owned() else {
            let _ = send.finish();
            continue;
        };
        let remote_owned = remote_id.clone();
        let db_inner = db.clone();
        // 每个流独立处理，防止慢请求（如 180s 群聊）队头阻塞 ping / 任务查询
        tokio::spawn(async move {
            let _permit = permit;
            let Ok(Ok(req)) = tokio::time::timeout(
                Duration::from_secs(10),
                read_frame::<MeshRequest>(&mut recv),
            )
            .await
            else {
                let _ = send.finish();
                return;
            };
            if req.op == ops::TERMINAL_STREAM {
                handle_terminal_stream(&remote_owned, req, db_inner.as_ref(), &mut send).await;
                let _ = send.finish();
                drain_recv_eof(&mut recv).await;
                return;
            }
            if req.op == ops::TERMINAL_PTY {
                handle_terminal_pty(&remote_owned, req, db_inner.as_ref(), &mut send, recv).await;
                let _ = send.finish();
                return;
            }
            let resp = dispatch_rpc(&remote_owned, req, db_inner.as_ref()).await;
            let _ = write_frame(&mut send, &resp).await;
            let _ = send.finish();
            drain_recv_eof(&mut recv).await;
        });
    };
    unregister_inbound_conn(&remote_id, conn_id).await;
    result
}

/// 流式执行远端命令，逐行推送 `stdout`/`stderr`/`exit` 帧并支持 `run.cancel` 实时中止。
async fn handle_terminal_stream(
    remote_id: &str,
    req: MeshRequest,
    db: &Database,
    send: &mut iroh::endpoint::SendStream,
) {
    let mut term_revoke_rx = subscribe_peer_watch(peer_terminal_watches(), remote_id).await;
    if !peer_can_terminal(db, remote_id) {
        let _ = write_frame(
            send,
            &MeshResponse {
                id: req.id,
                ok: false,
                payload: json!({ "stream": "exit", "exitCode": Value::Null }),
                error: Some("permission-denied:terminal".into()),
            },
        )
        .await;
        return;
    }
    let command = req
        .payload
        .get("command")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if command.is_empty() {
        let _ = write_frame(
            send,
            &MeshResponse {
                id: req.id,
                ok: false,
                payload: json!({ "stream": "exit", "exitCode": Value::Null }),
                error: Some("empty-command".into()),
            },
        )
        .await;
        return;
    }
    let cwd_raw = req
        .payload
        .get("cwd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let cwd_path = if let Some(cwd) = cwd_raw {
        match crate::tasks::commands::open_in(db, cwd) {
            Ok(ws) => ws.root,
            Err(e) => {
                let _ = write_frame(
                    send,
                    &MeshResponse {
                        id: req.id,
                        ok: false,
                        payload: json!({ "stream": "exit", "exitCode": Value::Null }),
                        error: Some(e),
                    },
                )
                .await;
                return;
            }
        }
    } else if let Some(home) = std::env::var_os("HOME") {
        std::path::PathBuf::from(home)
    } else {
        std::path::PathBuf::from(".")
    };

    let stream_key = req
        .payload
        .get("requestId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| scoped_idempotency_key(remote_id, "run", s));
    let (mut cancel_rx, early_cancelled) = if let Some(ref k) = stream_key {
        let (rx, early) = register_run_cancel(k.clone()).await;
        (Some(rx), early)
    } else {
        (None, false)
    };
    if early_cancelled {
        let _ = write_frame(
            send,
            &MeshResponse {
                id: req.id,
                ok: false,
                payload: json!({
                    "seq": 1,
                    "stream": "exit",
                    "exitCode": Value::Null,
                    "elapsedMs": 0,
                    "cancelled": true,
                }),
                error: Some("cancelled".into()),
            },
        )
        .await;
        return;
    }

    let shell = if cfg!(windows) { "cmd" } else { "sh" };
    let flag = if cfg!(windows) { "/C" } else { "-lc" };
    let started = Instant::now();
    let mut cmd = tokio::process::Command::new(shell);
    cmd.arg(flag)
        .arg(&command)
        .current_dir(&cwd_path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            if let Some(ref k) = stream_key {
                clear_run_cancel(k).await;
            }
            let _ = write_frame(
                send,
                &MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({ "stream": "exit", "exitCode": Value::Null }),
                    error: Some(format!("terminal-spawn-failed:{e}")),
                },
            )
            .await;
            return;
        }
    };

    // 使用固定字节缓冲分块读取（兼容非 UTF-8 输出，杜绝超长无换行 OOM）
    async fn pump_stream<R: tokio::io::AsyncRead + Unpin>(
        mut reader: R,
        kind: &'static str,
        tx: tokio::sync::mpsc::Sender<(&'static str, String)>,
    ) {
        use tokio::io::AsyncReadExt;
        const READ_BUF: usize = 8 * 1024;
        const MAX_LINE_BYTES: usize = 16 * 1024;
        let mut chunk = [0u8; READ_BUF];
        let mut line_buf: Vec<u8> = Vec::with_capacity(1024);
        loop {
            match reader.read(&mut chunk).await {
                Ok(0) => {
                    if !line_buf.is_empty() {
                        let s = String::from_utf8_lossy(&line_buf).to_string();
                        let _ = tx.send((kind, s)).await;
                    }
                    break;
                }
                Ok(n) => {
                    for &b in &chunk[..n] {
                        if b == b'\n' {
                            let s = String::from_utf8_lossy(&line_buf).to_string();
                            line_buf.clear();
                            if tx.send((kind, s)).await.is_err() {
                                return;
                            }
                        } else if line_buf.len() < MAX_LINE_BYTES {
                            line_buf.push(b);
                        } else {
                            let s = String::from_utf8_lossy(&line_buf).to_string();
                            line_buf.clear();
                            line_buf.push(b);
                            if tx.send((kind, s)).await.is_err() {
                                return;
                            }
                        }
                    }
                }
                Err(_) => break,
            }
        }
    }

    let (tx_line, mut rx_line) = tokio::sync::mpsc::channel::<(&'static str, String)>(128);
    if let Some(out) = child.stdout.take() {
        tokio::spawn(pump_stream(out, "stdout", tx_line.clone()));
    }
    if let Some(err) = child.stderr.take() {
        tokio::spawn(pump_stream(err, "stderr", tx_line.clone()));
    }
    drop(tx_line);

    let mut seq = 0u64;
    let mut emitted_bytes = 0usize;
    let mut output_truncated = false;
    const MAX_STREAM_BYTES: usize = 4 * 1024 * 1024;
    let mut cancelled = false;
    let mut revoked = false;
    let mut timed_out = false;
    let deadline = tokio::time::sleep(Duration::from_secs(120));
    tokio::pin!(deadline);

    loop {
        tokio::select! {
            maybe = rx_line.recv() => {
                match maybe {
                    Some((kind, line)) => {
                        seq += 1;
                        emitted_bytes = emitted_bytes.saturating_add(line.len());
                        if emitted_bytes > MAX_STREAM_BYTES {
                            output_truncated = true;
                            let _ = write_frame(
                                send,
                                &MeshResponse {
                                    id: req.id.clone(),
                                    ok: true,
                                    payload: json!({
                                        "seq": seq,
                                        "stream": "stderr",
                                        "data": "[输出超过 4MB 上限，已主动截断并终止进程]",
                                        "truncated": true,
                                    }),
                                    error: None,
                                },
                            )
                            .await;
                            kill_child_group(&mut child).await;
                            break;
                        }
                        if write_frame(
                            send,
                            &MeshResponse {
                                id: req.id.clone(),
                                ok: true,
                                payload: json!({
                                    "seq": seq,
                                    "stream": kind,
                                    "data": line,
                                }),
                                error: None,
                            },
                        )
                        .await
                        .is_err()
                        {
                            kill_child_group(&mut child).await;
                            break;
                        }
                    }
                    None => break,
                }
            }
            Ok(()) = async {
                if let Some(rx) = cancel_rx.as_mut() {
                    rx.await
                } else {
                    std::future::pending::<Result<(), tokio::sync::oneshot::error::RecvError>>().await
                }
            } => {
                cancelled = true;
                kill_child_group(&mut child).await;
                break;
            }
            _ = term_revoke_rx.changed() => {
                revoked = true;
                kill_child_group(&mut child).await;
                break;
            }
            _ = &mut deadline => {
                timed_out = true;
                kill_child_group(&mut child).await;
                break;
            }
        }
    }

    if let Some(ref k) = stream_key {
        clear_run_cancel(k).await;
    }
    let exit_code = child.wait().await.ok().and_then(|s| s.code());
    let elapsed_ms = started.elapsed().as_millis() as i64;
    let err_msg = if revoked {
        Some("permission-revoked".into())
    } else if output_truncated {
        Some("stream-output-truncated".into())
    } else if cancelled {
        Some("cancelled".to_string())
    } else if timed_out {
        Some("terminal-timeout".to_string())
    } else {
        None
    };
    let _ = write_frame(
        send,
        &MeshResponse {
            id: req.id,
            ok: err_msg.is_none(),
            payload: json!({
                "seq": seq + 1,
                "stream": "exit",
                "exitCode": exit_code,
                "elapsedMs": elapsed_ms,
                "cancelled": cancelled,
            }),
            error: err_msg,
        },
    )
    .await;
}

/// 全双工交互式远程 PTY 会话：同一条 iroh 双向流上同时收发 `stdin` 与 `stdout`/`stderr`。
async fn handle_terminal_pty(
    remote_id: &str,
    req: MeshRequest,
    db: &Database,
    send: &mut iroh::endpoint::SendStream,
    mut recv: iroh::endpoint::RecvStream,
) {
    let mut term_revoke_rx = subscribe_peer_watch(peer_terminal_watches(), remote_id).await;
    if !peer_can_terminal(db, remote_id) {
        let _ = write_frame(
            send,
            &MeshResponse {
                id: req.id,
                ok: false,
                payload: json!({ "stream": "exit", "exitCode": Value::Null }),
                error: Some("permission-denied:terminal".into()),
            },
        )
        .await;
        return;
    }
    let cwd_raw = req
        .payload
        .get("cwd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let cwd_path = if let Some(cwd) = cwd_raw {
        match crate::tasks::commands::open_in(db, cwd) {
            Ok(ws) => ws.root,
            Err(e) => {
                let _ = write_frame(
                    send,
                    &MeshResponse {
                        id: req.id,
                        ok: false,
                        payload: json!({ "stream": "exit", "exitCode": Value::Null }),
                        error: Some(e),
                    },
                )
                .await;
                return;
            }
        }
    } else if let Some(home) = std::env::var_os("HOME") {
        std::path::PathBuf::from(home)
    } else {
        std::path::PathBuf::from(".")
    };

    let started = Instant::now();
    let mut cmd = if cfg!(target_os = "macos") {
        let mut c = tokio::process::Command::new("script");
        c.args(["-q", "/dev/null", "/bin/sh", "-i"]);
        c
    } else if cfg!(unix) {
        let mut c = tokio::process::Command::new("script");
        c.args(["-qfc", "/bin/sh -i", "/dev/null"]);
        c
    } else {
        tokio::process::Command::new("cmd")
    };
    cmd.current_dir(&cwd_path)
        .env("TERM", "xterm-256color")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let _ = write_frame(
                send,
                &MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({ "stream": "exit", "exitCode": Value::Null }),
                    error: Some(format!("pty-spawn-failed:{e}")),
                },
            )
            .await;
            return;
        }
    };

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut child_stdin = child.stdin.take();
    let (tx_out, mut rx_out) = tokio::sync::mpsc::channel::<(&'static str, String)>(128);
    let spawn_pump = |reader_opt: Option<tokio::process::ChildStdout>,
                      kind: &'static str,
                      tx: tokio::sync::mpsc::Sender<(&'static str, String)>| {
        if let Some(mut reader) = reader_opt {
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                while let Ok(n) = reader.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let text = String::from_utf8_lossy(&buf[..n]).to_string();
                    if tx.send((kind, text)).await.is_err() {
                        break;
                    }
                }
            });
        }
    };
    spawn_pump(child.stdout.take(), "stdout", tx_out.clone());
    // Note: spawn separate reader for stderr because concrete pipe types differ
    if let Some(mut err_reader) = child.stderr.take() {
        let tx = tx_out.clone();
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            while let Ok(n) = err_reader.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let text = String::from_utf8_lossy(&buf[..n]).to_string();
                if tx.send(("stderr", text)).await.is_err() {
                    break;
                }
            }
        });
    }
    drop(tx_out);

    // 单独的 reader task 保证 read_frame 在 select! 中不会被半帧取消导致流错位
    let (tx_in, mut rx_in) = tokio::sync::mpsc::channel::<Result<MeshRequest, String>>(64);
    let reader_task = tokio::spawn(async move {
        loop {
            match read_frame::<MeshRequest>(&mut recv).await {
                Ok(msg) => {
                    if tx_in.send(Ok(msg)).await.is_err() {
                        break;
                    }
                }
                Err(e) => {
                    let _ = tx_in.send(Err(e)).await;
                    break;
                }
            }
        }
    });

    let mut seq = 0u64;
    let mut revoked = false;
    let deadline = tokio::time::sleep(Duration::from_secs(1800));
    tokio::pin!(deadline);

    loop {
        tokio::select! {
            maybe_out = rx_out.recv() => {
                match maybe_out {
                    Some((kind, data)) => {
                        seq += 1;
                        if write_frame(
                            send,
                            &MeshResponse {
                                id: req.id.clone(),
                                ok: true,
                                payload: json!({ "seq": seq, "stream": kind, "data": data }),
                                error: None,
                            },
                        ).await.is_err() {
                            kill_child_group(&mut child).await;
                            break;
                        }
                    }
                    None => break,
                }
            }
            maybe_in = rx_in.recv() => {
                match maybe_in {
                    Some(Ok(msg)) if msg.op == "pty.stdin" => {
                        if let Some(data) = msg.payload.get("data").and_then(Value::as_str) {
                            if let Some(ref mut stdin) = child_stdin {
                                if stdin.write_all(data.as_bytes()).await.is_err() {
                                    kill_child_group(&mut child).await;
                                    break;
                                }
                                let _ = stdin.flush().await;
                            }
                        }
                    }
                    Some(Ok(msg)) if msg.op == "pty.close" => {
                        kill_child_group(&mut child).await;
                        break;
                    }
                    Some(Ok(_)) => {}
                    Some(Err(_)) | None => {
                        kill_child_group(&mut child).await;
                        break;
                    }
                }
            }
            _ = term_revoke_rx.changed() => {
                revoked = true;
                kill_child_group(&mut child).await;
                break;
            }
            _ = &mut deadline => {
                kill_child_group(&mut child).await;
                break;
            }
        }
    }
    reader_task.abort();

    let exit_code = child.wait().await.ok().and_then(|s| s.code());
    let _ = write_frame(
        send,
        &MeshResponse {
            id: req.id,
            ok: !revoked,
            payload: json!({
                "seq": seq + 1,
                "stream": "exit",
                "exitCode": exit_code,
                "elapsedMs": started.elapsed().as_millis() as i64,
            }),
            error: if revoked {
                Some("permission-revoked".into())
            } else {
                None
            },
        },
    )
    .await;
}

async fn dispatch_rpc(remote_id: &str, req: MeshRequest, db: &Database) -> MeshResponse {
    match req.op.as_str() {
        ops::NODE_HELLO | ops::NODE_PING => {
            if !is_trusted(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("untrusted-node".into()),
                };
            }
            MeshResponse {
                id: req.id,
                ok: true,
                payload: json!({
                    "protocolVersion": 1,
                    "displayName": local_display_name(),
                    "platform": current_platform(),
                    "timestampMs": chrono::Utc::now().timestamp_millis(),
                }),
                error: None,
            }
        }
        ops::ENGINE_LIST => {
            if !peer_can_chat(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:chat".into()),
                };
            }
            match crate::bots::domain::list_engine_catalog(db) {
                Ok(engines) => MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({ "engines": engines }),
                    error: None,
                },
                Err(e) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(e.to_string()),
                },
            }
        }
        ops::BOT_LIST => {
            if !peer_can_chat(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:chat".into()),
                };
            }
            let node_id = current_node_id().await.unwrap_or_default();
            let node_name = local_display_name();
            let bots: Vec<Value> = crate::bots::commands::ensure_lead_bot(db)
                .map(|s| s.agents)
                .unwrap_or_default()
                .into_iter()
                .map(|b| {
                    json!({
                        "nodeId": node_id,
                        "nodeName": node_name,
                        "id": b.id,
                        "name": b.name,
                        "avatar": b.avatar,
                        "appId": b.app_id,
                        "description": b.description,
                    })
                })
                .collect();
            MeshResponse {
                id: req.id,
                ok: true,
                payload: json!({ "bots": bots }),
                error: None,
            }
        }
        ops::RUN_CANCEL => {
            if !is_trusted(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("untrusted-node".into()),
                };
            }
            let target_req_id = req
                .payload
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if target_req_id.is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("missing-request-id".into()),
                };
            }
            let run_key = scoped_idempotency_key(remote_id, "run", target_req_id);
            let cancelled = trigger_run_cancel(&run_key).await;
            MeshResponse {
                id: req.id,
                ok: true,
                payload: json!({ "cancelled": cancelled }),
                error: None,
            }
        }
        ops::THREAD_LIST => {
            if !peer_can_chat(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:chat".into()),
                };
            }
            let kind = match req
                .payload
                .get("targetKind")
                .and_then(Value::as_str)
                .unwrap_or("")
            {
                "bot" => crate::bots::model::ThreadTargetKind::Bot,
                "group" => crate::bots::model::ThreadTargetKind::Group,
                _ => {
                    return MeshResponse {
                        id: req.id,
                        ok: false,
                        payload: json!({}),
                        error: Some("invalid-target-kind".into()),
                    };
                }
            };
            let target_id = req
                .payload
                .get("targetId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if target_id.is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("missing-target-id".into()),
                };
            }
            match db.list_bot_threads(kind, target_id) {
                Ok(mut threads) => {
                    if !peer_can_tasks(db, remote_id) {
                        threads.retain(|t| t.workspace_root.is_none());
                    }
                    MeshResponse {
                        id: req.id,
                        ok: true,
                        payload: json!({ "threads": threads }),
                        error: None,
                    }
                }
                Err(e) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(e.to_string()),
                },
            }
        }
        ops::THREAD_MESSAGES => {
            if !peer_can_chat(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:chat".into()),
                };
            }
            let thread_id = req
                .payload
                .get("threadId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if thread_id.is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("missing-thread-id".into()),
                };
            }
            if let Err(e) = ensure_thread_workspace_access(db, remote_id, thread_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(e),
                };
            }
            match db.list_bot_messages(thread_id) {
                Ok(messages) => MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({ "messages": messages }),
                    error: None,
                },
                Err(e) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(e.to_string()),
                },
            }
        }
        ops::GROUP_LIST => {
            if !peer_can_chat(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:chat".into()),
                };
            }
            let node_id = current_node_id().await.unwrap_or_default();
            let node_name = local_display_name();
            let groups: Vec<Value> = db
                .list_bot_groups()
                .unwrap_or_default()
                .into_iter()
                .map(|g| {
                    json!({
                        "nodeId": node_id,
                        "nodeName": node_name,
                        "id": g.id,
                        "name": g.name,
                        "description": g.description,
                        "avatar": g.avatar,
                        "mode": g.mode.as_str(),
                        "memberBotIds": g.member_bot_ids,
                        "leadBotId": g.lead_bot_id,
                        "maxHops": g.clamped_max_hops(),
                    })
                })
                .collect();
            MeshResponse {
                id: req.id,
                ok: true,
                payload: json!({ "groups": groups }),
                error: None,
            }
        }
        ops::SKILL_LIST => {
            if !peer_can_chat(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:chat".into()),
                };
            }
            match db.get_all_installed_skills() {
                Ok(skills) => {
                    let items: Vec<Value> = skills
                        .into_values()
                        .map(|s| {
                            json!({
                                "id": s.id,
                                "name": s.name,
                                "description": s.description,
                                "directory": s.directory,
                            })
                        })
                        .collect();
                    MeshResponse {
                        id: req.id,
                        ok: true,
                        payload: json!({ "skills": items }),
                        error: None,
                    }
                }
                Err(e) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(e.to_string()),
                },
            }
        }
        ops::TASKSPEC_LIST => {
            if !peer_can_tasks(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:tasks".into()),
                };
            }
            let tk = req
                .payload
                .get("targetKind")
                .and_then(Value::as_str)
                .and_then(crate::bots::model::ThreadTargetKind::parse);
            let tid = req.payload.get("targetId").and_then(Value::as_str);
            match db.list_task_specs(tk, tid) {
                Ok(specs) => MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({ "specs": specs }),
                    error: None,
                },
                Err(e) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(e.to_string()),
                },
            }
        }
        ops::TASKSPEC_CREATE => {
            if let Err(err) = check_remote_taskspec_write_perms(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(err.into()),
                };
            }
            let mut input: crate::bots::task_specs::CreateTaskSpecInput =
                match serde_json::from_value(req.payload.clone()) {
                    Ok(v) => v,
                    Err(e) => {
                        return MeshResponse {
                            id: req.id,
                            ok: false,
                            payload: json!({}),
                            error: Some(format!("invalid-taskspec-input:{e}")),
                        };
                    }
                };
            if let Err(err) = validate_remote_taskspec_trigger(input.trigger_kind) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(err.into()),
                };
            }
            match input
                .workspace_root
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(ws) => match crate::bots::bridge::validate_registered_workspace(db, ws) {
                    Ok(valid) => input.workspace_root = Some(valid),
                    Err(e) => {
                        return MeshResponse {
                            id: req.id,
                            ok: false,
                            payload: json!({}),
                            error: Some(e.to_string()),
                        };
                    }
                },
                None => input.workspace_root = None,
            }
            match db.create_task_spec(input) {
                Ok(spec) => {
                    if let Some(app_handle) = runtime_slot().lock().await.app_handle.clone() {
                        use tauri::Emitter;
                        let _ = app_handle.emit("taskspec:updated", json!({ "specId": spec.id }));
                    }
                    MeshResponse {
                        id: req.id,
                        ok: true,
                        payload: json!({ "spec": spec }),
                        error: None,
                    }
                }
                Err(e) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(e.to_string()),
                },
            }
        }
        ops::TASKSPEC_TOGGLE => {
            if let Err(err) = check_remote_taskspec_write_perms(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(err.into()),
                };
            }
            let id = req.payload.get("id").and_then(Value::as_str).unwrap_or("");
            let enabled = req
                .payload
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            if enabled {
                if let Some(existing) = db.get_task_spec(id).ok().flatten() {
                    if let Err(err) = validate_remote_taskspec_trigger(existing.trigger_kind) {
                        return MeshResponse {
                            id: req.id,
                            ok: false,
                            payload: json!({}),
                            error: Some(err.into()),
                        };
                    }
                }
            }
            match db.toggle_task_spec(id, enabled) {
                Ok(spec) => {
                    if let Some(app_handle) = runtime_slot().lock().await.app_handle.clone() {
                        use tauri::Emitter;
                        let _ = app_handle.emit("taskspec:updated", json!({ "specId": spec.id }));
                    }
                    MeshResponse {
                        id: req.id,
                        ok: true,
                        payload: json!({ "spec": spec }),
                        error: None,
                    }
                }
                Err(e) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(e.to_string()),
                },
            }
        }
        ops::TASKSPEC_DELETE => {
            if !peer_can_tasks(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:tasks".into()),
                };
            }
            let id = req.payload.get("id").and_then(Value::as_str).unwrap_or("");
            match db.delete_task_spec(id) {
                Ok(deleted) => MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({ "deleted": deleted }),
                    error: None,
                },
                Err(e) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(e.to_string()),
                },
            }
        }
        ops::TASKSPEC_RUNS => {
            if !peer_can_tasks(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:tasks".into()),
                };
            }
            let spec_id = req
                .payload
                .get("specId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let limit = req
                .payload
                .get("limit")
                .and_then(Value::as_u64)
                .map(|v| v as usize)
                .unwrap_or(20);
            match db.list_task_spec_runs(spec_id, limit) {
                Ok(runs) => MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({ "runs": runs }),
                    error: None,
                },
                Err(e) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(e.to_string()),
                },
            }
        }
        ops::TASKSPEC_RESUME => {
            let allow_connectors = match check_remote_taskspec_write_perms(db, remote_id) {
                Ok(v) => v,
                Err(err) => {
                    return MeshResponse {
                        id: req.id,
                        ok: false,
                        payload: json!({}),
                        error: Some(err.into()),
                    };
                }
            };
            let Some(app_handle) = runtime_slot().lock().await.app_handle.clone() else {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("remote-app-not-ready".into()),
                };
            };
            let run_id = req
                .payload
                .get("runId")
                .and_then(Value::as_str)
                .unwrap_or("");
            match crate::bots::task_specs::resume_task_spec_run_with_connectors(
                &app_handle,
                db,
                run_id,
                allow_connectors,
            )
            .await
            {
                Ok(run) => MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({ "run": run }),
                    error: None,
                },
                Err(e) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(e),
                },
            }
        }
        ops::TASKSPEC_RUN => {
            let allow_connectors = match check_remote_taskspec_write_perms(db, remote_id) {
                Ok(v) => v,
                Err(err) => {
                    return MeshResponse {
                        id: req.id,
                        ok: false,
                        payload: json!({}),
                        error: Some(err.into()),
                    };
                }
            };
            let Some(app_handle) = runtime_slot().lock().await.app_handle.clone() else {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("remote-app-not-ready".into()),
                };
            };
            let id = req.payload.get("id").and_then(Value::as_str).unwrap_or("");
            let idem_key = req
                .payload
                .get("requestId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| scoped_idempotency_key(remote_id, "taskspec.run", s));
            let Some(spec) = db.get_task_spec(id).ok().flatten() else {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("task-spec-not-found".into()),
                };
            };
            match crate::bots::task_specs::execute_task_spec_with_options_and_connectors(
                &app_handle,
                db,
                &spec,
                "remote-manual",
                idem_key.as_deref(),
                allow_connectors,
            )
            .await
            {
                Ok(run) => MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({ "run": run }),
                    error: None,
                },
                Err(e) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(e),
                },
            }
        }
        ops::GROUP_SEND => {
            if !peer_can_chat(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:chat".into()),
                };
            }
            let request_id = req
                .payload
                .get("requestId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| scoped_idempotency_key(remote_id, "group.send", s));
            let Some(app_handle) = ({
                let guard = runtime_slot().lock().await;
                guard.app_handle.clone()
            }) else {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("remote-app-not-ready".into()),
                };
            };
            let group_id = req
                .payload
                .get("groupId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if group_id.is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("missing-group-id".into()),
                };
            }
            let Some(group) = db.get_bot_group(group_id).ok().flatten() else {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("group-not-found".into()),
                };
            };
            let continue_relay = req
                .payload
                .get("continueRelay")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let content = req
                .payload
                .get("content")
                .and_then(Value::as_str)
                .map(str::to_string);
            if !continue_relay && content.as_deref().unwrap_or("").trim().is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("empty-content".into()),
                };
            }
            let mode_override =
                req.payload
                    .get("mode")
                    .and_then(Value::as_str)
                    .and_then(|s| match s {
                        "mention" => Some(crate::bots::model::GroupMode::Mention),
                        "arena" => Some(crate::bots::model::GroupMode::Arena),
                        "relay" => Some(crate::bots::model::GroupMode::Relay),
                        _ => None,
                    });
            let max_hops_override = req
                .payload
                .get("maxHops")
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok());
            let incoming_thread_id = req
                .payload
                .get("threadId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let explicit_group_ws_raw = req
                .payload
                .get("workspaceRoot")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let requested_group_ws = if incoming_thread_id.is_none() {
                match resolve_requested_workspace(
                    db,
                    remote_id,
                    explicit_group_ws_raw,
                    group.default_workspace.clone(),
                ) {
                    Ok(v) => Some(v),
                    Err(e) => {
                        return MeshResponse {
                            id: req.id,
                            ok: false,
                            payload: json!({}),
                            error: Some(e),
                        };
                    }
                }
            } else if let Some(raw_ws) = explicit_group_ws_raw {
                match resolve_requested_workspace(db, remote_id, Some(raw_ws), None) {
                    Ok(v) => Some(v),
                    Err(e) => {
                        return MeshResponse {
                            id: req.id,
                            ok: false,
                            payload: json!({}),
                            error: Some(e),
                        };
                    }
                }
            } else {
                None
            };
            let thread_id = if let Some(tid) = incoming_thread_id {
                match db.get_bot_thread(tid) {
                    Ok(Some(t))
                        if t.target_kind == crate::bots::model::ThreadTargetKind::Group
                            && t.target_id == group.id =>
                    {
                        if let Some(Some(ref target_ws)) = requested_group_ws {
                            if t.workspace_root.as_deref() != Some(target_ws.as_str()) {
                                if let Err(e) =
                                    db.mount_bot_thread_workspace(tid, Some(target_ws.clone()))
                                {
                                    return MeshResponse {
                                        id: req.id,
                                        ok: false,
                                        payload: json!({}),
                                        error: Some(e.to_string()),
                                    };
                                }
                            }
                        }
                        tid.to_string()
                    }
                    Ok(Some(_)) => {
                        return MeshResponse {
                            id: req.id,
                            ok: false,
                            payload: json!({}),
                            error: Some("thread-target-mismatch".into()),
                        };
                    }
                    Ok(None) => {
                        return MeshResponse {
                            id: req.id,
                            ok: false,
                            payload: json!({}),
                            error: Some("thread-not-found".into()),
                        };
                    }
                    Err(e) => {
                        return MeshResponse {
                            id: req.id,
                            ok: false,
                            payload: json!({}),
                            error: Some(e.to_string()),
                        };
                    }
                }
            } else {
                let ws_root = requested_group_ws.unwrap_or_else(|| group.default_workspace.clone());
                match db.create_bot_thread(
                    crate::bots::model::ThreadTargetKind::Group,
                    &group.id,
                    None,
                    ws_root,
                ) {
                    Ok(t) => t.id,
                    Err(e) => {
                        return MeshResponse {
                            id: req.id,
                            ok: false,
                            payload: json!({}),
                            error: Some(e.to_string()),
                        };
                    }
                }
            };

            let effective_group_ws = db
                .get_bot_thread(&thread_id)
                .ok()
                .flatten()
                .and_then(|t| t.workspace_root);
            if let Err(e) =
                enforce_remote_workspace_permission(db, remote_id, effective_group_ws.as_deref())
            {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(e),
                };
            }
            if let Some(ref key) = request_id {
                match check_or_reserve_idempotency(key, &req.id).await {
                    Ok(Some(cached)) => return cached,
                    Ok(None) => {}
                    Err(in_flight) => return in_flight,
                }
            }

            let raw_req_id = req
                .payload
                .get("requestId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let run_key = raw_req_id
                .as_deref()
                .map(|s| scoped_idempotency_key(remote_id, "run", s));
            let (cancel_rx, early_cancelled) = if let Some(ref k) = run_key {
                let (rx, early) = register_run_cancel(k.clone()).await;
                (Some(rx), early)
            } else {
                (None, false)
            };
            let outcome = if early_cancelled {
                None
            } else {
                let send_fut = crate::bots::engine::send_message_for_remote(
                    &app_handle,
                    db,
                    &thread_id,
                    content,
                    continue_relay,
                    mode_override,
                    max_hops_override,
                    None,
                    peer_can_connectors(db, remote_id),
                    peer_can_tasks(db, remote_id),
                );
                if let Some(rx) = cancel_rx {
                    tokio::select! {
                        res = send_fut => Some(res),
                        Ok(()) = rx => None,
                    }
                } else {
                    Some(send_fut.await)
                }
            };
            if let Some(ref k) = run_key {
                clear_run_cancel(k).await;
            }
            let was_cancelled = outcome.is_none();
            let resp = match outcome {
                None => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("cancelled".into()),
                },
                Some(Ok(result)) => {
                    use tauri::Emitter;
                    let _ = app_handle.emit(
                        "bot:thread-updated",
                        json!({
                            "threadId": thread_id,
                            "targetKind": "group",
                            "targetId": group.id,
                        }),
                    );
                    let node_id = current_node_id().await.unwrap_or_default();
                    let replies: Vec<Value> = result
                        .replies
                        .into_iter()
                        .map(|m| {
                            json!({
                                "id": m.id,
                                "senderBotId": m.sender_bot_id,
                                "senderName": m.sender_name,
                                "content": m.content,
                                "attachments": m.attachments,
                                "status": m.status.as_str(),
                                "durationMs": m.duration_ms,
                                "hopIndex": m.hop_index,
                            })
                        })
                        .collect();
                    MeshResponse {
                        id: req.id,
                        ok: true,
                        payload: json!({
                            "nodeId": node_id,
                            "nodeName": local_display_name(),
                            "threadId": thread_id,
                            "replies": replies,
                            "awaitingUser": result.awaiting_user,
                        }),
                        error: None,
                    }
                }
                Some(Err(err)) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(err.to_string()),
                },
            };
            if let Some(key) = request_id {
                if was_cancelled {
                    let mut inflight = idempotency_inflight().lock().await;
                    inflight.remove(&key);
                } else {
                    finish_idempotency(key, resp.clone()).await;
                }
            }
            resp
        }
        ops::BOT_INVOKE => {
            if !peer_can_chat(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:chat".into()),
                };
            }
            let request_id = req
                .payload
                .get("requestId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| scoped_idempotency_key(remote_id, "bot.invoke", s));
            let Some(app_handle) = ({
                let guard = runtime_slot().lock().await;
                guard.app_handle.clone()
            }) else {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("remote-app-not-ready".into()),
                };
            };
            let requested_app_id = req
                .payload
                .get("appId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let bot_id = req
                .payload
                .get("botId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let system = req
                .payload
                .get("system")
                .and_then(Value::as_str)
                .unwrap_or("");
            let prompt = req
                .payload
                .get("prompt")
                .and_then(Value::as_str)
                .unwrap_or("");
            if prompt.trim().is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("empty-prompt".into()),
                };
            }
            // 优先使用远端真实的 Bot 配置（包含其真实人设、连接器权限）；允许显式传入引擎/模型覆盖
            let requested_model = req
                .payload
                .get("model")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let real_bot = bot_id.and_then(|bid| {
                db.router_settings()
                    .ok()
                    .and_then(|s| s.agents.into_iter().find(|a| a.id == bid))
            });
            let is_real_bot = real_bot.is_some();
            let allow_connectors = peer_can_connectors(db, remote_id);
            let (probe_bot, effective_system, effective_app_id) = build_remote_invoke_bot(
                real_bot,
                requested_app_id,
                requested_model,
                system,
                allow_connectors,
            );

            // 在幂等占位前校验 workspaceRoot，避免未授权探测或残留 inflight 占位
            let requested_bot_ws = if is_real_bot {
                match resolve_requested_workspace(
                    db,
                    remote_id,
                    req.payload.get("workspaceRoot").and_then(Value::as_str),
                    probe_bot.default_workspace.clone(),
                ) {
                    Ok(v) => v,
                    Err(e) => {
                        return MeshResponse {
                            id: req.id,
                            ok: false,
                            payload: json!({}),
                            error: Some(e),
                        };
                    }
                }
            } else {
                probe_bot.default_workspace.clone()
            };

            let explicit_bot_ws_raw = req
                .payload
                .get("workspaceRoot")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let incoming_thread_id = req
                .payload
                .get("threadId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let (matched_thread_id, effective_ws) = match preflight_bot_invoke_workspace(
                db,
                remote_id,
                &probe_bot.id,
                is_real_bot,
                incoming_thread_id,
                explicit_bot_ws_raw.is_some(),
                requested_bot_ws.as_deref(),
            ) {
                Ok(v) => v,
                Err(e) => {
                    return MeshResponse {
                        id: req.id,
                        ok: false,
                        payload: json!({}),
                        error: Some(e),
                    };
                }
            };

            if let Some(ref key) = request_id {
                match check_or_reserve_idempotency(key, &req.id).await {
                    Ok(Some(cached)) => return cached,
                    Ok(None) => {}
                    Err(in_flight) => return in_flight,
                }
            }

            let persisted_thread_id = if is_real_bot {
                if let Some(tid) = matched_thread_id {
                    if explicit_bot_ws_raw.is_some() {
                        let current_ws = db
                            .get_bot_thread(&tid)
                            .ok()
                            .flatten()
                            .and_then(|t| t.workspace_root);
                        if current_ws.as_deref() != requested_bot_ws.as_deref() {
                            let _ = db.mount_bot_thread_workspace(&tid, requested_bot_ws.clone());
                        }
                    }
                    Some(tid)
                } else {
                    let title: String = prompt.trim().chars().take(28).collect();
                    db.create_bot_thread(
                        crate::bots::model::ThreadTargetKind::Bot,
                        &probe_bot.id,
                        if title.is_empty() { None } else { Some(title) },
                        requested_bot_ws.clone(),
                    )
                    .ok()
                    .map(|t| t.id)
                }
            } else {
                None
            };

            if let Some(ref tid) = persisted_thread_id {
                use tauri::Emitter;
                let now_ms = chrono::Utc::now().timestamp_millis();
                let _ = db.insert_bot_message(crate::bots::model::BotMessage {
                    id: uuid::Uuid::new_v4().to_string(),
                    thread_id: tid.clone(),
                    sender_kind: crate::bots::model::MessageSenderKind::User,
                    sender_bot_id: None,
                    sender_name: "远程".into(),
                    content: prompt.to_string(),
                    attachments: Vec::new(),
                    status: crate::bots::model::MessageStatus::Done,
                    hop_index: 0,
                    duration_ms: None,
                    created_at: now_ms,
                });
                let _ = app_handle.emit(
                    "bot:thread-updated",
                    json!({
                        "threadId": tid,
                        "targetKind": "bot",
                        "targetId": probe_bot.id,
                    }),
                );
            }

            let raw_req_id = req
                .payload
                .get("requestId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let run_key = raw_req_id
                .as_deref()
                .map(|s| scoped_idempotency_key(remote_id, "run", s));
            let (cancel_rx, early_cancelled) = if let Some(ref k) = run_key {
                let (rx, early) = register_run_cancel(k.clone()).await;
                (Some(rx), early)
            } else {
                (None, false)
            };
            let outcome = if early_cancelled {
                None
            } else {
                let allow_writes = peer_can_tasks(db, remote_id);
                let invoke_fut = crate::bots::engine::invoke_bot_chat_for_remote(
                    &app_handle,
                    &probe_bot,
                    &effective_system,
                    prompt,
                    persisted_thread_id.as_deref(),
                    effective_ws.as_deref(),
                    allow_writes,
                );
                if let Some(rx) = cancel_rx {
                    tokio::select! {
                        res = invoke_fut => Some(res),
                        Ok(()) = rx => None,
                    }
                } else {
                    Some(invoke_fut.await)
                }
            };
            if let Some(ref k) = run_key {
                clear_run_cancel(k).await;
            }
            let was_cancelled = outcome.is_none();
            let resp = match outcome {
                None => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("cancelled".into()),
                },
                Some(Ok((text, elapsed_ms, model))) => {
                    if let Some(ref tid) = persisted_thread_id {
                        use tauri::Emitter;
                        let _ = db.insert_bot_message(crate::bots::model::BotMessage {
                            id: uuid::Uuid::new_v4().to_string(),
                            thread_id: tid.clone(),
                            sender_kind: crate::bots::model::MessageSenderKind::Bot,
                            sender_bot_id: Some(probe_bot.id.clone()),
                            sender_name: probe_bot.name.clone(),
                            content: text.clone(),
                            attachments: Vec::new(),
                            status: crate::bots::model::MessageStatus::Done,
                            hop_index: 0,
                            duration_ms: Some(elapsed_ms),
                            created_at: chrono::Utc::now().timestamp_millis(),
                        });
                        let _ = app_handle.emit(
                            "bot:thread-updated",
                            json!({
                                "threadId": tid,
                                "targetKind": "bot",
                                "targetId": probe_bot.id,
                            }),
                        );
                    }
                    let node_id = current_node_id().await.unwrap_or_default();
                    MeshResponse {
                        id: req.id,
                        ok: true,
                        payload: json!({
                            "nodeId": node_id,
                            "nodeName": local_display_name(),
                            "engineId": effective_app_id,
                            "model": model,
                            "text": text,
                            "elapsedMs": elapsed_ms,
                            "threadId": persisted_thread_id,
                        }),
                        error: None,
                    }
                }
                Some(Err(err)) => {
                    if let Some(ref tid) = persisted_thread_id {
                        use tauri::Emitter;
                        let _ = db.insert_bot_message(crate::bots::model::BotMessage {
                            id: uuid::Uuid::new_v4().to_string(),
                            thread_id: tid.clone(),
                            sender_kind: crate::bots::model::MessageSenderKind::Bot,
                            sender_bot_id: Some(probe_bot.id.clone()),
                            sender_name: probe_bot.name.clone(),
                            content: err.clone(),
                            attachments: Vec::new(),
                            status: crate::bots::model::MessageStatus::Error,
                            hop_index: 0,
                            duration_ms: None,
                            created_at: chrono::Utc::now().timestamp_millis(),
                        });
                        let _ = app_handle.emit(
                            "bot:thread-updated",
                            json!({
                                "threadId": tid,
                                "targetKind": "bot",
                                "targetId": probe_bot.id,
                            }),
                        );
                    }
                    MeshResponse {
                        id: req.id,
                        ok: false,
                        payload: json!({}),
                        error: Some(err),
                    }
                }
            };
            if let Some(key) = request_id {
                if was_cancelled {
                    let mut inflight = idempotency_inflight().lock().await;
                    inflight.remove(&key);
                } else {
                    finish_idempotency(key, resp.clone()).await;
                }
            }
            resp
        }
        ops::WORKSPACE_LIST => {
            if !peer_can_tasks(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:tasks".into()),
                };
            }
            let node_id = current_node_id().await.unwrap_or_default();
            let node_name = local_display_name();
            let roots = db.task_workspaces().unwrap_or_default();
            let focus = req
                .payload
                .get("wakeEventId")
                .and_then(Value::as_str)
                .and_then(|event| super::wake::task_for(remote_id, event, &roots))
                .map(|(root, task_id)| json!({"root":root,"taskId":task_id}));
            let mut items = Vec::new();
            for root in roots {
                let path = std::path::Path::new(&root);
                let name = path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&root)
                    .to_string();
                let portable_key =
                    crate::bots::domain::resolve_workspace_ref(&node_id, path).portable_key;
                let (open_tasks, done_tasks) = match crate::tasks::commands::open_in(db, &root)
                    .and_then(|ws| crate::tasks::repository::list(&ws))
                {
                    Ok(tasks) => {
                        let done = tasks
                            .iter()
                            .filter(|t| t.status.eq_ignore_ascii_case("done"))
                            .count();
                        (tasks.len().saturating_sub(done), done)
                    }
                    Err(_) => (0, 0),
                };
                items.push(json!({
                    "nodeId": node_id,
                    "nodeName": node_name,
                    "root": root,
                    "name": name,
                    "portableKey": portable_key,
                    "openTasks": open_tasks,
                    "doneTasks": done_tasks,
                }));
            }
            MeshResponse {
                id: req.id,
                ok: true,
                payload: json!({ "workspaces": items, "focus": focus }),
                error: None,
            }
        }
        ops::TASK_LIST => {
            if !peer_can_tasks(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:tasks".into()),
                };
            }
            let root = req
                .payload
                .get("root")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if root.is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("missing-workspace-root".into()),
                };
            }
            match crate::tasks::commands::open_in(db, root)
                .and_then(|ws| crate::tasks::repository::list(&ws))
            {
                Ok(tasks) => MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({ "tasks": tasks }),
                    error: None,
                },
                Err(err) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(err),
                },
            }
        }
        ops::TASK_CREATE => {
            if !peer_can_tasks(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:tasks".into()),
                };
            }
            let root = req
                .payload
                .get("root")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let title = req
                .payload
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if root.is_empty() || title.is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("missing-root-or-title".into()),
                };
            }
            let description = req
                .payload
                .get("description")
                .and_then(Value::as_str)
                .map(str::to_string);
            let assignees = req
                .payload
                .get("assignees")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                });
            let input = crate::tasks::model::NewTask {
                discussion_hold: false,
                discussion_question: None,
                title: title.to_string(),
                description,
                status: None,
                priority: None,
                assignees,
                labels: None,
                dependencies: None,
                acceptance: None,
                recurrence: None,
                schedule: None,
            };
            match crate::tasks::commands::open_in(db, root)
                .and_then(|ws| crate::tasks::repository::create(&ws, &input))
            {
                Ok(detail) => MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({ "task": detail.task }),
                    error: None,
                },
                Err(err) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(err),
                },
            }
        }
        ops::TASK_UPDATE_STATUS => {
            if !peer_can_tasks(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:tasks".into()),
                };
            }
            let root = req
                .payload
                .get("root")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let task_id = req
                .payload
                .get("taskId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let status = req
                .payload
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if root.is_empty() || task_id.is_empty() || status.is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("missing-root-task-or-status".into()),
                };
            }
            let expected_fp = req
                .payload
                .get("expectedFingerprint")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let res = crate::tasks::commands::open_in(db, root).and_then(|ws| {
                let fp = match expected_fp {
                    Some(f) => f,
                    None => {
                        crate::tasks::repository::read(&ws, task_id)?
                            .task
                            .fingerprint
                    }
                };
                crate::tasks::repository::set_status(&ws, task_id, status, &fp)
            });
            match res {
                Ok(detail) => MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({ "task": detail.task }),
                    error: None,
                },
                Err(err) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(err),
                },
            }
        }
        ops::TASK_READ => {
            if !peer_can_tasks(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:tasks".into()),
                };
            }
            let root = req
                .payload
                .get("root")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let task_id = req
                .payload
                .get("taskId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if root.is_empty() || task_id.is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("missing-root-or-task-id".into()),
                };
            }
            match crate::tasks::commands::open_in(db, root)
                .and_then(|ws| crate::tasks::repository::read(&ws, task_id))
            {
                Ok(detail) => MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({ "detail": detail }),
                    error: None,
                },
                Err(err) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(err),
                },
            }
        }
        ops::TASK_DELETE => {
            if !peer_can_tasks(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:tasks".into()),
                };
            }
            let root = req
                .payload
                .get("root")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let task_id = req
                .payload
                .get("taskId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if root.is_empty() || task_id.is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("missing-root-or-task-id".into()),
                };
            }
            let res = crate::tasks::commands::open_in(db, root)
                .and_then(|ws| crate::tasks::repository::find_file(&ws, task_id))
                .and_then(|path| {
                    std::fs::remove_file(&path).map_err(|e| format!("删除任务失败：{e}"))
                });
            match res {
                Ok(()) => MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({ "deleted": true, "taskId": task_id }),
                    error: None,
                },
                Err(err) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(err),
                },
            }
        }
        ops::FS_LIST => {
            if !peer_can_tasks(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:tasks".into()),
                };
            }
            let root = req
                .payload
                .get("root")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let rel = req
                .payload
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("");
            if root.is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("missing-workspace-root".into()),
                };
            }
            let ws_root = match crate::tasks::commands::open_in(db, root) {
                Ok(ws) => ws.root,
                Err(e) => {
                    return MeshResponse {
                        id: req.id,
                        ok: false,
                        payload: json!({}),
                        error: Some(e),
                    };
                }
            };
            let rel_owned = rel.to_string();
            let res =
                tokio::task::spawn_blocking(move || list_workspace_dir_safe(&ws_root, &rel_owned))
                    .await
                    .map_err(|e| format!("目录读取任务失败：{e}"))
                    .and_then(|r| r);
            match res {
                Ok((entries, truncated)) => MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({ "entries": entries, "truncated": truncated }),
                    error: None,
                },
                Err(err) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(err),
                },
            }
        }
        ops::FS_READ => {
            if !peer_can_tasks(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:tasks".into()),
                };
            }
            let root = req
                .payload
                .get("root")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let rel = req
                .payload
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if root.is_empty() || rel.is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("missing-root-or-path".into()),
                };
            }
            let ws_root = match crate::tasks::commands::open_in(db, root) {
                Ok(ws) => ws.root,
                Err(e) => {
                    return MeshResponse {
                        id: req.id,
                        ok: false,
                        payload: json!({}),
                        error: Some(e),
                    };
                }
            };
            let rel_owned = rel.to_string();
            let res =
                tokio::task::spawn_blocking(move || read_workspace_file_safe(&ws_root, &rel_owned))
                    .await
                    .map_err(|e| format!("文件读取任务失败：{e}"))
                    .and_then(|r| r);
            match res {
                Ok((content, size, truncated, is_binary)) => MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({
                        "path": rel,
                        "content": content,
                        "size": size,
                        "truncated": truncated,
                        "isBinary": is_binary,
                    }),
                    error: None,
                },
                Err(err) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(err),
                },
            }
        }
        ops::ATTACHMENT_SAVE => {
            if !peer_can_chat(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:chat".into()),
                };
            }
            let filename = req
                .payload
                .get("filename")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let base64_data = req
                .payload
                .get("base64Data")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if filename.is_empty() || base64_data.is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("missing-attachment".into()),
                };
            }
            // Mesh 单帧上限 4 MiB；base64 约膨胀 4/3，因此单张图片解码上限控制在 2.5 MiB。
            const MAX_MESH_ATTACHMENT_BYTES: usize = 2_500_000;
            let res = tokio::task::spawn_blocking(move || {
                crate::bots::commands::save_temp_attachment_sync(
                    &filename,
                    &base64_data,
                    MAX_MESH_ATTACHMENT_BYTES,
                )
            })
            .await
            .map_err(|e| format!("attachment-task-failed: {e}"))
            .and_then(|r| r);
            match res {
                Ok((path, name)) => MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({ "path": path, "name": name }),
                    error: None,
                },
                Err(err) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(err),
                },
            }
        }
        ops::GIT_DIFF => {
            if !peer_can_tasks(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:tasks".into()),
                };
            }
            let root = req
                .payload
                .get("root")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if root.is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("missing-workspace-root".into()),
                };
            }
            let ws_root = match crate::tasks::commands::open_in(db, root) {
                Ok(ws) => ws.root,
                Err(e) => {
                    return MeshResponse {
                        id: req.id,
                        ok: false,
                        payload: json!({}),
                        error: Some(e),
                    };
                }
            };
            let status_out = run_git_stdout_bounded(
                &ws_root,
                &[
                    "-c",
                    "core.quotePath=false",
                    "status",
                    "--short",
                    "--branch",
                ],
                64 * 1024,
                Duration::from_secs(15),
            )
            .await;
            let (is_repo, status_text) = match status_out {
                Some((buf, _)) => (true, String::from_utf8_lossy(&buf).to_string()),
                None => (false, String::new()),
            };
            if !is_repo {
                return MeshResponse {
                    id: req.id,
                    ok: true,
                    payload: json!({
                        "isRepo": false,
                        "status": "",
                        "diff": "",
                        "truncated": false,
                    }),
                    error: None,
                };
            }
            let diff_out = run_git_stdout_bounded(
                &ws_root,
                &["diff", "--no-color"],
                256 * 1024,
                Duration::from_secs(15),
            )
            .await;
            let (diff_text, truncated) = match diff_out {
                Some((buf, trunc)) => {
                    let (text, t2) = truncate_utf8_bytes(&buf, 256 * 1024);
                    (text, trunc || t2)
                }
                None => (String::new(), false),
            };
            MeshResponse {
                id: req.id,
                ok: true,
                payload: json!({
                    "isRepo": true,
                    "status": status_text,
                    "diff": diff_text,
                    "truncated": truncated,
                }),
                error: None,
            }
        }
        ops::CONNECTOR_LIST => {
            if !peer_can_connectors(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:connectors".into()),
                };
            }
            // 仅返回脱敏元信息，绝不跨机返回 Token / Headers / 凭据
            let list: Vec<Value> = db
                .get_all_mcp_servers()
                .unwrap_or_default()
                .into_values()
                .filter(|s| {
                    s.id.starts_with("connector-") || s.tags.iter().any(|t| t == "connector")
                })
                .map(|s| {
                    json!({
                        "id": s.id,
                        "name": s.name,
                        "tags": s.tags,
                        "homepage": s.homepage,
                    })
                })
                .collect();
            MeshResponse {
                id: req.id,
                ok: true,
                payload: json!({ "connectors": list }),
                error: None,
            }
        }
        ops::TERMINAL_EXEC => {
            let term_revoke_rx = subscribe_peer_watch(peer_terminal_watches(), remote_id).await;
            if !peer_can_terminal(db, remote_id) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:terminal".into()),
                };
            }
            let command = req
                .payload
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if command.is_empty() {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("empty-command".into()),
                };
            }
            let cwd_raw = req
                .payload
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let cwd_path = if let Some(cwd) = cwd_raw {
                match crate::tasks::commands::open_in(db, cwd) {
                    Ok(ws) => ws.root,
                    Err(e) => {
                        return MeshResponse {
                            id: req.id,
                            ok: false,
                            payload: json!({}),
                            error: Some(e),
                        };
                    }
                }
            } else if let Some(home) = std::env::var_os("HOME") {
                std::path::PathBuf::from(home)
            } else {
                std::path::PathBuf::from(".")
            };
            let started = Instant::now();
            let shell = if cfg!(windows) { "cmd" } else { "sh" };
            let flag = if cfg!(windows) { "/C" } else { "-lc" };
            let mut cmd = tokio::process::Command::new(shell);
            cmd.arg(flag)
                .arg(command)
                .current_dir(&cwd_path)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .kill_on_drop(true);
            #[cfg(unix)]
            cmd.process_group(0);
            if term_revoke_rx.has_changed().unwrap_or(false) {
                return MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some("permission-denied:terminal-revoked".into()),
                };
            }
            let mut child = match cmd.spawn() {
                Ok(c) => c,
                Err(e) => {
                    return MeshResponse {
                        id: req.id,
                        ok: false,
                        payload: json!({}),
                        error: Some(format!("terminal-spawn-failed:{e}")),
                    };
                }
            };
            const EXEC_CAP: usize = 64 * 1024;
            let stdout_pipe = child.stdout.take();
            let stderr_pipe = child.stderr.take();
            let stdout_task = tokio::spawn(async move {
                let Some(reader) = stdout_pipe else {
                    return (Vec::new(), false);
                };
                use tokio::io::AsyncReadExt;
                let mut buf = Vec::new();
                let _ = reader
                    .take((EXEC_CAP + 1) as u64)
                    .read_to_end(&mut buf)
                    .await;
                let truncated = buf.len() > EXEC_CAP;
                if truncated {
                    buf.truncate(EXEC_CAP);
                }
                (buf, truncated)
            });
            let stderr_task = tokio::spawn(async move {
                let Some(reader) = stderr_pipe else {
                    return (Vec::new(), false);
                };
                use tokio::io::AsyncReadExt;
                let mut buf = Vec::new();
                let _ = reader
                    .take((EXEC_CAP + 1) as u64)
                    .read_to_end(&mut buf)
                    .await;
                let truncated = buf.len() > EXEC_CAP;
                if truncated {
                    buf.truncate(EXEC_CAP);
                }
                (buf, truncated)
            });
            let wait_res = wait_terminal_exec_child(
                child,
                stdout_task,
                stderr_task,
                term_revoke_rx,
                Duration::from_secs(30),
            )
            .await;
            let elapsed_ms = started.elapsed().as_millis() as i64;
            match wait_res {
                Ok((status, out_bytes, out_trunc, err_bytes, err_trunc)) => {
                    let (stdout, _) = truncate_utf8_bytes(&out_bytes, EXEC_CAP);
                    let (stderr, _) = truncate_utf8_bytes(&err_bytes, EXEC_CAP);
                    MeshResponse {
                        id: req.id,
                        ok: true,
                        payload: json!({
                            "exitCode": status.code(),
                            "stdout": stdout,
                            "stderr": stderr,
                            "elapsedMs": elapsed_ms,
                            "truncated": out_trunc || err_trunc,
                        }),
                        error: None,
                    }
                }
                Err(err) => MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(err),
                },
            }
        }
        other => {
            if let Some(resp) = handle_extended_op(db, remote_id, other, &req).await {
                resp
            } else {
                MeshResponse {
                    id: req.id,
                    ok: false,
                    payload: json!({}),
                    error: Some(format!("unsupported-op:{other}")),
                }
            }
        }
    }
}

fn mesh_ok(id: String, payload: Value) -> MeshResponse {
    MeshResponse {
        id,
        ok: true,
        payload,
        error: None,
    }
}

fn mesh_err(id: String, err: impl Into<String>) -> MeshResponse {
    MeshResponse {
        id,
        ok: false,
        payload: json!({}),
        error: Some(err.into()),
    }
}

/// P0–P2 扩展 RPC 统一分发：严格复用本机权限校验、工作区白名单与路径沙盒。
async fn handle_extended_op(
    db: &Database,
    remote_id: &str,
    op: &str,
    req: &MeshRequest,
) -> Option<MeshResponse> {
    let id = req.id.clone();
    let p = &req.payload;
    let s = |k: &str| p.get(k).and_then(Value::as_str).unwrap_or("").trim();

    match op {
        // ── P0: 话题持久化与工作区挂载 ──────────────────────────────────
        "thread.create" => {
            let has_ws = p
                .get("workspaceRoot")
                .and_then(Value::as_str)
                .is_some_and(|x| !x.trim().is_empty());
            if has_ws && !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            if !peer_can_chat(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:chat"));
            }
            let kind = match s("targetKind") {
                "group" => crate::bots::model::ThreadTargetKind::Group,
                _ => crate::bots::model::ThreadTargetKind::Bot,
            };
            let target_id = s("targetId");
            if target_id.is_empty() {
                return Some(mesh_err(id, "missing-target-id"));
            }
            let title = p
                .get("title")
                .and_then(Value::as_str)
                .map(|x| x.trim().to_string())
                .filter(|x| !x.is_empty());
            let ws_raw = p
                .get("workspaceRoot")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|x| !x.is_empty());
            let ws_valid = match ws_raw {
                Some(raw) => match crate::bots::bridge::validate_registered_workspace(db, raw) {
                    Ok(v) => Some(v),
                    Err(e) => return Some(mesh_err(id, e.to_string())),
                },
                None => None,
            };
            Some(
                match db.create_bot_thread(kind, target_id, title, ws_valid) {
                    Ok(thread) => mesh_ok(id, json!({ "thread": thread })),
                    Err(e) => mesh_err(id, e.to_string()),
                },
            )
        }
        "thread.rename" => {
            if !peer_can_chat(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:chat"));
            }
            let thread_id = s("threadId");
            let title = s("title");
            if thread_id.is_empty() || title.is_empty() {
                return Some(mesh_err(id, "invalid-params"));
            }
            if let Err(e) = ensure_thread_workspace_access(db, remote_id, thread_id) {
                return Some(mesh_err(id, e));
            }
            Some(match db.rename_bot_thread(thread_id, title) {
                Ok(thread) => mesh_ok(id, json!({ "thread": thread })),
                Err(e) => mesh_err(id, e.to_string()),
            })
        }
        "thread.delete" => {
            if !peer_can_chat(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:chat"));
            }
            let thread_id = s("threadId");
            if thread_id.is_empty() {
                return Some(mesh_err(id, "missing-thread-id"));
            }
            if let Err(e) = ensure_thread_workspace_access(db, remote_id, thread_id) {
                return Some(mesh_err(id, e));
            }
            Some(match db.delete_bot_thread(thread_id) {
                Ok(()) => mesh_ok(id, json!({ "deleted": true })),
                Err(e) => mesh_err(id, e.to_string()),
            })
        }
        "thread.mount_workspace" => {
            let has_ws = p
                .get("workspaceRoot")
                .and_then(Value::as_str)
                .is_some_and(|x| !x.trim().is_empty());
            if has_ws && !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            if !peer_can_chat(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:chat"));
            }
            let thread_id = s("threadId");
            if thread_id.is_empty() {
                return Some(mesh_err(id, "missing-thread-id"));
            }
            if let Err(e) = ensure_thread_workspace_access(db, remote_id, thread_id) {
                return Some(mesh_err(id, e));
            }
            let ws_raw = p
                .get("workspaceRoot")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|x| !x.is_empty());
            let ws_valid = match ws_raw {
                Some(raw) => match crate::bots::bridge::validate_registered_workspace(db, raw) {
                    Ok(v) => Some(v),
                    Err(e) => return Some(mesh_err(id, e.to_string())),
                },
                None => None,
            };
            Some(match db.mount_bot_thread_workspace(thread_id, ws_valid) {
                Ok(thread) => mesh_ok(id, json!({ "thread": thread })),
                Err(e) => mesh_err(id, e.to_string()),
            })
        }
        "bot.threads_for_workspace" => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            if !peer_can_chat(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:chat"));
            }
            let root = match crate::bots::bridge::validate_registered_workspace(db, s("root")) {
                Ok(r) => r,
                Err(e) => return Some(mesh_err(id, e.to_string())),
            };
            Some(match db.list_bot_threads_for_workspace(&root) {
                Ok(threads) => mesh_ok(id, json!({ "threads": threads })),
                Err(e) => mesh_err(id, e.to_string()),
            })
        }
        "bot.workspace_status" => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let root = match crate::bots::bridge::validate_registered_workspace(db, s("root")) {
                Ok(r) => r,
                Err(e) => return Some(mesh_err(id, e.to_string())),
            };
            Some(mesh_ok(
                id,
                json!({ "status": crate::bots::workspace_ctx::inspect_workspace_status(&root) }),
            ))
        }
        ops::GITHUB_LIST => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let query = p
                .get("query")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|q| !q.is_empty());
            let limit = p.get("limit").and_then(Value::as_u64).map(|n| n as usize);
            Some(
                match crate::github_tracker::list_workspace_github_items(
                    db,
                    s("root"),
                    s("kind"),
                    query,
                    limit,
                )
                .await
                {
                    Ok(res) => mesh_ok(id, serde_json::to_value(res).unwrap_or_else(|_| json!({}))),
                    Err(e) => mesh_err(id, e),
                },
            )
        }
        ops::GITHUB_DETAIL => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let number = p.get("number").and_then(Value::as_u64).unwrap_or(0);
            Some(
                match crate::github_tracker::get_workspace_github_detail(
                    db,
                    s("root"),
                    s("kind"),
                    number,
                )
                .await
                {
                    Ok(detail) => mesh_ok(
                        id,
                        serde_json::to_value(detail).unwrap_or_else(|_| json!({})),
                    ),
                    Err(e) => mesh_err(id, e),
                },
            )
        }
        ops::GITHUB_CI_LIST => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let query = p
                .get("query")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|q| !q.is_empty());
            let limit = p.get("limit").and_then(Value::as_u64).map(|n| n as usize);
            Some(
                match crate::github_tracker::list_workspace_github_ci_runs(
                    db,
                    s("root"),
                    query,
                    limit,
                )
                .await
                {
                    Ok(res) => mesh_ok(id, serde_json::to_value(res).unwrap_or_else(|_| json!({}))),
                    Err(e) => mesh_err(id, e),
                },
            )
        }
        ops::GITHUB_CI_DETAIL => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let run_id = p.get("runId").and_then(Value::as_u64).unwrap_or(0);
            Some(
                match crate::github_tracker::get_workspace_github_ci_detail(db, s("root"), run_id)
                    .await
                {
                    Ok(detail) => mesh_ok(
                        id,
                        serde_json::to_value(detail).unwrap_or_else(|_| json!({})),
                    ),
                    Err(e) => mesh_err(id, e),
                },
            )
        }
        phi_mesh_core::protocol::ops::BOT_DISTILL_TASK => {
            if !peer_can_chat(db, remote_id) && !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:chat"));
            }
            let content = s("content");
            if content.is_empty() {
                return Some(mesh_err(id, "promote-content-empty"));
            }
            if content.chars().count() < 30 {
                return Some(mesh_ok(
                    id,
                    json!({ "draft": crate::bots::bridge::fallback_distill_draft(content) }),
                ));
            }
            let Some(app_handle) = runtime_slot().lock().await.app_handle.clone() else {
                return Some(mesh_ok(
                    id,
                    json!({ "draft": crate::bots::bridge::fallback_distill_draft(content) }),
                ));
            };
            let settings = match crate::bots::commands::ensure_lead_bot(db) {
                Ok(st) => st,
                Err(e) => return Some(mesh_err(id, e)),
            };
            let bot = p
                .get("botId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|x| !x.is_empty())
                .and_then(|bid| settings.agent(bid))
                .or_else(|| settings.agent(crate::bots::model::LEAD_BOT_ID))
                .or_else(|| settings.agents.first().cloned());
            let Some(mut bot) = bot else {
                return Some(mesh_ok(
                    id,
                    json!({ "draft": crate::bots::bridge::fallback_distill_draft(content) }),
                ));
            };
            crate::bots::engine::enforce_remote_connector_policy(&mut bot, false);
            let clipped: String = content.chars().take(12_000).collect();
            let prompt =
                format!("请从以下内容提炼一张可执行任务卡（严格返回 JSON）：\n\n{clipped}");
            let draft = match tokio::time::timeout(
                Duration::from_secs(60),
                crate::bots::engine::invoke_bot_chat_readonly(
                    &app_handle,
                    &bot,
                    crate::bots::commands::DISTILL_SYSTEM_PROMPT,
                    &prompt,
                ),
            )
            .await
            {
                Ok(Ok((raw, _, _))) => crate::bots::bridge::parse_distill_response(&raw, content),
                Ok(Err(err)) => {
                    log::warn!("remote bot.distill_task LLM failed, using fallback: {err}");
                    crate::bots::bridge::fallback_distill_draft(content)
                }
                Err(_) => {
                    log::warn!("remote bot.distill_task LLM timed out, using fallback");
                    crate::bots::bridge::fallback_distill_draft(content)
                }
            };
            Some(mesh_ok(id, json!({ "draft": draft })))
        }
        phi_mesh_core::protocol::ops::BOT_PROMOTE_TASK => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let _ = crate::bots::commands::ensure_lead_bot(db);
            let input: crate::bots::bridge::PromoteTaskInput =
                match serde_json::from_value(p.clone()) {
                    Ok(v) => v,
                    Err(e) => return Some(mesh_err(id, format!("invalid-params:{e}"))),
                };
            let (detail, held) = match crate::bots::bridge::create_structured_task(db, &input) {
                Ok(pair) => pair,
                Err(e) => return Some(mesh_err(id, e.to_string())),
            };
            let mut auto_started = false;
            let mut start_error = None;
            if !held && input.auto_start {
                if let Some(app_handle) = runtime_slot().lock().await.app_handle.clone() {
                    let _guard = crate::super_agent::tick::TICK_LOCK.lock().await;
                    match crate::super_agent::commands::start_task_locked(
                        &app_handle,
                        db,
                        input.workspace_root.trim(),
                        &detail.task.id,
                    )
                    .await
                    {
                        Ok(()) => auto_started = true,
                        Err(e) => start_error = Some(e),
                    }
                }
            }
            Some(mesh_ok(
                id,
                json!({
                    "detail": detail,
                    "heldForQuestions": held,
                    "autoStarted": auto_started,
                    "startError": start_error,
                }),
            ))
        }
        phi_mesh_core::protocol::ops::BOT_DISTILL_TASK_BATCH => {
            if !peer_can_chat(db, remote_id) && !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:chat"));
            }
            let content = s("content");
            if content.is_empty() {
                return Some(mesh_err(id, "promote-content-empty"));
            }
            let Some(app_handle) = runtime_slot().lock().await.app_handle.clone() else {
                return Some(mesh_ok(
                    id,
                    json!({ "draft": crate::bots::bridge::fallback_distill_batch(content) }),
                ));
            };
            let settings = match crate::bots::commands::ensure_lead_bot(db) {
                Ok(st) => st,
                Err(e) => return Some(mesh_err(id, e)),
            };
            let bot = p
                .get("botId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|x| !x.is_empty())
                .and_then(|bid| settings.agent(bid))
                .or_else(|| settings.agent(crate::bots::model::LEAD_BOT_ID))
                .or_else(|| settings.agents.first().cloned());
            let Some(mut bot) = bot else {
                return Some(mesh_ok(
                    id,
                    json!({ "draft": crate::bots::bridge::fallback_distill_batch(content) }),
                ));
            };
            crate::bots::engine::enforce_remote_connector_policy(&mut bot, false);
            let clipped: String = content.chars().take(12_000).collect();
            let prompt = format!(
                "请将以下方案拆解为 2～6 张带依赖关系的子任务卡（严格返回 JSON）：\n\n{clipped}"
            );
            let draft = match tokio::time::timeout(
                Duration::from_secs(60),
                crate::bots::engine::invoke_bot_chat_readonly(
                    &app_handle,
                    &bot,
                    crate::bots::commands::DISTILL_BATCH_SYSTEM_PROMPT,
                    &prompt,
                ),
            )
            .await
            {
                Ok(Ok((raw, _, _))) => {
                    crate::bots::bridge::parse_distill_batch_response(&raw, content)
                }
                Ok(Err(err)) => {
                    log::warn!("remote bot.distill_task_batch LLM failed, using fallback: {err}");
                    crate::bots::bridge::fallback_distill_batch(content)
                }
                Err(_) => {
                    log::warn!("remote bot.distill_task_batch LLM timed out, using fallback");
                    crate::bots::bridge::fallback_distill_batch(content)
                }
            };
            Some(mesh_ok(id, json!({ "draft": draft })))
        }
        phi_mesh_core::protocol::ops::BOT_PROMOTE_TASK_BATCH => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let _ = crate::bots::commands::ensure_lead_bot(db);
            let input: crate::bots::bridge::PromoteTaskBatchInput =
                match serde_json::from_value(p.clone()) {
                    Ok(v) => v,
                    Err(e) => return Some(mesh_err(id, format!("invalid-params:{e}"))),
                };
            let (created, batch_tag) =
                match crate::bots::bridge::create_structured_task_batch(db, &input) {
                    Ok(pair) => pair,
                    Err(e) => return Some(mesh_err(id, e.to_string())),
                };
            let mut out_items = Vec::with_capacity(created.len());
            let app_handle = runtime_slot().lock().await.app_handle.clone();
            for row in created {
                let mut auto_started = false;
                let mut start_error = None;
                if input.auto_start && row.dependency_ids.is_empty() {
                    if let Some(ref handle) = app_handle {
                        let _guard = crate::super_agent::tick::TICK_LOCK.lock().await;
                        match crate::super_agent::commands::start_task_locked(
                            handle,
                            db,
                            input.workspace_root.trim(),
                            &row.detail.task.id,
                        )
                        .await
                        {
                            Ok(()) => auto_started = true,
                            Err(e) => start_error = Some(e),
                        }
                    }
                }
                out_items.push(json!({
                    "key": row.key,
                    "detail": row.detail,
                    "dependencyIds": row.dependency_ids,
                    "autoStarted": auto_started,
                    "startError": start_error,
                }));
            }
            Some(mesh_ok(
                id,
                json!({ "items": out_items, "batchTag": batch_tag }),
            ))
        }

        // ── P0: 跨机收件箱与任务/调度操控 ───────────────────────────────
        "task.inbox" => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            Some(match crate::tasks::commands::collect_inbox(db) {
                Ok(items) => mesh_ok(id, json!({ "items": items })),
                Err(e) => mesh_err(id, e),
            })
        }
        "task.archive" => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let root = s("root");
            let task_id = s("taskId");
            let fp = s("fingerprint");
            Some(
                match crate::tasks::commands::open_in(db, root)
                    .and_then(|ws| crate::tasks::repository::archive(&ws, task_id, fp))
                {
                    Ok(()) => mesh_ok(id, json!({ "archived": true })),
                    Err(e) => mesh_err(id, e),
                },
            )
        }
        "task.set_schedule" => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let root = s("root");
            let task_id = s("taskId");
            let fp = s("fingerprint");
            let recurrence = p.get("recurrence").and_then(Value::as_str);
            let schedule = p.get("schedule").and_then(Value::as_str);
            Some(
                match crate::tasks::commands::open_in(db, root).and_then(|ws| {
                    crate::tasks::repository::set_schedule(&ws, task_id, recurrence, schedule, fp)
                }) {
                    Ok(detail) => mesh_ok(id, json!({ "detail": detail })),
                    Err(e) => mesh_err(id, e),
                },
            )
        }
        "router.status" => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let settings = match crate::bots::commands::ensure_lead_bot(db) {
                Ok(st) => st,
                Err(e) => return Some(mesh_err(id, e)),
            };
            let runs = db.router_runs().unwrap_or_default();
            Some(mesh_ok(
                id,
                json!({
                    "agents": settings.agents,
                    "workerApps": settings.worker_apps,
                    "runs": runs,
                }),
            ))
        }
        "router.start" => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let Some(app_handle) = runtime_slot().lock().await.app_handle.clone() else {
                return Some(mesh_err(id, "app-not-ready"));
            };
            let _guard = crate::super_agent::tick::TICK_LOCK.lock().await;
            Some(
                match crate::super_agent::commands::start_task_locked(
                    &app_handle,
                    db,
                    s("root"),
                    s("taskId"),
                )
                .await
                {
                    Ok(()) => mesh_ok(id, json!({ "started": true })),
                    Err(e) => mesh_err(id, e),
                },
            )
        }
        "router.pause" => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let Some(app_handle) = runtime_slot().lock().await.app_handle.clone() else {
                return Some(mesh_err(id, "app-not-ready"));
            };
            let _guard = crate::super_agent::tick::TICK_LOCK.lock().await;
            Some(
                match crate::super_agent::commands::pause_task_locked(
                    &app_handle,
                    db,
                    s("root"),
                    s("taskId"),
                )
                .await
                {
                    Ok(()) => mesh_ok(id, json!({ "paused": true })),
                    Err(e) => mesh_err(id, e),
                },
            )
        }
        "router.resume" => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let _guard = crate::super_agent::tick::TICK_LOCK.lock().await;
            let root = s("root");
            let task_id = s("taskId");
            let run = match db.router_run(root, task_id) {
                Ok(Some(r)) => r,
                Ok(None) => return Some(mesh_err(id, "run-not-found")),
                Err(e) => return Some(mesh_err(id, e.to_string())),
            };
            if !matches!(
                run.state,
                crate::super_agent::model::RunState::Paused
                    | crate::super_agent::model::RunState::Failed
            ) {
                return Some(mesh_err(id, "run-state-not-resumable"));
            }
            let res = db.put_router_run(
                &run.root,
                &run.task_id,
                crate::super_agent::store::RunWrite {
                    state: crate::super_agent::model::RunState::Queued,
                    worker_app: run.worker_app.as_deref(),
                    session_id: None,
                    attempts: run.attempts,
                    detail: None,
                    card_fingerprint: run.card_fingerprint.as_deref(),
                    shadow: false,
                },
                crate::super_agent::store::now_ms(),
            );
            if let Some(app_handle) = runtime_slot().lock().await.app_handle.clone() {
                crate::super_agent::runtime::kick(&app_handle);
            }
            Some(match res {
                Ok(()) => mesh_ok(id, json!({ "resumed": true })),
                Err(e) => mesh_err(id, e.to_string()),
            })
        }
        "router.force_end" => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let Some(app_handle) = runtime_slot().lock().await.app_handle.clone() else {
                return Some(mesh_err(id, "app-not-ready"));
            };
            let _guard = crate::super_agent::tick::TICK_LOCK.lock().await;
            Some(
                match crate::super_agent::commands::force_end_locked(
                    &app_handle,
                    db,
                    s("root"),
                    s("taskId"),
                )
                .await
                {
                    Ok(()) => mesh_ok(id, json!({ "ended": true })),
                    Err(e) => mesh_err(id, e),
                },
            )
        }
        "router.resolve" => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let _guard = crate::super_agent::tick::TICK_LOCK.lock().await;
            let decision = match s("decision") {
                "complete" => crate::super_agent::commands::HumanDecision::Complete,
                "pause" => crate::super_agent::commands::HumanDecision::Pause,
                _ => crate::super_agent::commands::HumanDecision::Continue,
            };
            let expected_updated_at = p
                .get("expectedUpdatedAt")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            Some(
                match crate::super_agent::commands::resolve_confirmation(
                    db,
                    s("root"),
                    s("taskId"),
                    decision,
                    expected_updated_at,
                    s("fingerprint"),
                ) {
                    Ok(()) => mesh_ok(id, json!({ "resolved": true })),
                    Err(e) => mesh_err(id, e),
                },
            )
        }
        "router.assign" => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let root = s("root");
            let task_id = s("taskId");
            let fp = s("fingerprint");
            let agent_id = p
                .get("agentId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|x| !x.is_empty());
            let start = p.get("start").and_then(Value::as_bool).unwrap_or(false);
            let assignees: Vec<String> = agent_id.map(|a| vec![a.to_string()]).unwrap_or_default();
            let updated = match crate::tasks::commands::open_in(db, root).and_then(|ws| {
                crate::tasks::repository::set_assignees(&ws, task_id, &assignees, fp)
            }) {
                Ok(d) => d,
                Err(e) => return Some(mesh_err(id, e)),
            };
            let mut started = false;
            let mut start_error = None;
            if start && agent_id.is_some() {
                if let Some(app_handle) = runtime_slot().lock().await.app_handle.clone() {
                    let _guard = crate::super_agent::tick::TICK_LOCK.lock().await;
                    match crate::super_agent::commands::start_task_locked(
                        &app_handle,
                        db,
                        root,
                        task_id,
                    )
                    .await
                    {
                        Ok(()) => started = true,
                        Err(e) => start_error = Some(e),
                    }
                }
            }
            Some(mesh_ok(
                id,
                json!({ "detail": updated, "started": started, "startError": start_error }),
            ))
        }

        // ── P1: 远程记忆读写与审阅一键合并 ──────────────────────────────
        "bot.memory.get" => {
            let has_ws = p
                .get("workspaceRoot")
                .and_then(Value::as_str)
                .is_some_and(|x| !x.trim().is_empty());
            if has_ws && !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            if !peer_can_chat(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:chat"));
            }
            let bot_id = s("botId");
            if bot_id.is_empty() {
                return Some(mesh_err(id, "missing-bot-id"));
            }
            let ws_raw = p
                .get("workspaceRoot")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|x| !x.is_empty());
            let ws_valid = match ws_raw {
                Some(raw) => match crate::bots::bridge::validate_registered_workspace(db, raw) {
                    Ok(v) => Some(v),
                    Err(e) => return Some(mesh_err(id, e.to_string())),
                },
                None => None,
            };
            Some(mesh_ok(
                id,
                json!({ "memory": crate::bots::store::read_dual_memory(bot_id, ws_valid.as_deref()) }),
            ))
        }
        "bot.memory.save" => {
            let has_ws = p
                .get("workspaceRoot")
                .and_then(Value::as_str)
                .is_some_and(|x| !x.trim().is_empty());
            if has_ws && !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            if !peer_can_chat(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:chat"));
            }
            let bot_id = s("botId");
            let scope = s("scope");
            if bot_id.is_empty() || scope.is_empty() {
                return Some(mesh_err(id, "invalid-params"));
            }
            if scope != "workspace" {
                return Some(mesh_err(id, "permission-denied:global-memory-write"));
            }
            let ws_raw = p
                .get("workspaceRoot")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|x| !x.is_empty());
            let ws_valid = match ws_raw {
                Some(raw) => match crate::bots::bridge::validate_registered_workspace(db, raw) {
                    Ok(v) => Some(v),
                    Err(e) => return Some(mesh_err(id, e.to_string())),
                },
                None => None,
            };
            let persona = p.get("persona").and_then(Value::as_str).unwrap_or("");
            let memory = p.get("memory").and_then(Value::as_str).unwrap_or("");
            Some(
                match crate::bots::store::save_dual_memory(
                    bot_id,
                    scope,
                    ws_valid.as_deref(),
                    persona,
                    memory,
                ) {
                    Ok(mem) => mesh_ok(id, json!({ "memory": mem })),
                    Err(e) => mesh_err(id, e.to_string()),
                },
            )
        }
        "review.deliver" => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let root = s("root");
            let task_id = s("taskId");
            let mode_raw = s("mode");
            let msg = p
                .get("commitMessage")
                .and_then(Value::as_str)
                .map(str::to_string);
            let prep = match prepare_remote_review_deliver(db, root, task_id, mode_raw) {
                Ok(p) => p,
                Err(e) => return Some(mesh_err(id, e)),
            };
            let prep_keep_for_review = prep.keep_for_review;
            let res = tokio::task::spawn_blocking(move || {
                let res = crate::super_agent::review::deliver_worktree(
                    &crate::super_agent::review::DeliverInput {
                        repo_root: &prep.root_s,
                        worktree: &prep.wt_s,
                        branch: &prep.br_s,
                        base: prep.base_s.as_deref(),
                        card_file: &prep.file_s,
                        task_id: &prep.tid_s,
                        title: &prep.title_s,
                        pr_body: &prep.body_s,
                        mode: prep.mode,
                        commit_message: msg.as_deref(),
                    },
                );
                (res, prep.guard)
            })
            .await;
            let (delivered, _guard) = match res {
                Ok((Ok(d), g)) => (d, g),
                Ok((Err(e), _)) => return Some(mesh_err(id, e)),
                Err(e) => return Some(mesh_err(id, e.to_string())),
            };
            if let Ok(ws) = crate::tasks::commands::open_in(db, root) {
                let summary = match (
                    &delivered.pr_url,
                    &delivered.target_branch,
                    &delivered.commit,
                ) {
                    (Some(url), _, _) => {
                        format!("已推送分支 `{}` 并创建 PR：{}", delivered.branch, url)
                    }
                    (None, Some(target), Some(sha)) => {
                        format!(
                            "已通过 {} 合入 `{}`（提交 {}）",
                            delivered.mode, target, sha
                        )
                    }
                    _ => format!("已交付分支 `{}`（{}）", delivered.branch, delivered.mode),
                };
                let line = format!("{} · {summary}", crate::tasks::document::timestamp());
                let _ = crate::tasks::repository::append_section_notes(
                    &ws,
                    task_id,
                    "交付记录",
                    &[line],
                    None,
                );
                if !prep_keep_for_review {
                    if let Ok(fresh) = crate::tasks::repository::read(&ws, task_id) {
                        if fresh.task.status != "Done" {
                            let _ = crate::tasks::repository::set_status(
                                &ws,
                                task_id,
                                "Done",
                                &fresh.task.fingerprint,
                            );
                        }
                    }
                    let now = crate::super_agent::store::now_ms();
                    let ws_root = ws.root.to_string_lossy().into_owned();
                    let _ = db.set_router_state(
                        &ws_root,
                        task_id,
                        crate::super_agent::model::RunState::Idle,
                        Some(&summary),
                        now,
                    );
                    let _ = db.release_router_lease(&ws_root, task_id);
                }
            }
            Some(mesh_ok(id, json!({ "result": delivered })))
        }

        // ── P2: 远程文件编辑与受限搜索 ──────────────────────────────────
        "fs.write" => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let root = s("root");
            let rel = s("path").to_string();
            let content = p
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if content.len() > 1024 * 1024 {
                return Some(mesh_err(id, "file-too-large"));
            }
            let ws_root = match crate::tasks::commands::open_in(db, root) {
                Ok(ws) => ws.root,
                Err(e) => return Some(mesh_err(id, e)),
            };
            let write_res =
                tokio::task::spawn_blocking(move || remote_fs_write(&ws_root, &rel, &content))
                    .await
                    .map_err(|e| e.to_string())
                    .and_then(|r| r);
            Some(match write_res {
                Ok(()) => mesh_ok(id, json!({ "saved": true, "path": s("path") })),
                Err(e) => mesh_err(id, e),
            })
        }
        "fs.search" => {
            if !peer_can_tasks(db, remote_id) {
                return Some(mesh_err(id, "permission-denied:tasks"));
            }
            let root = s("root");
            let query = s("query").to_lowercase();
            if query.is_empty() {
                return Some(mesh_ok(id, json!({ "matches": [] })));
            }
            let ws_root = match crate::tasks::commands::open_in(db, root) {
                Ok(ws) => ws.root,
                Err(e) => return Some(mesh_err(id, e)),
            };
            let res = tokio::task::spawn_blocking(move || {
                let mut matches = Vec::new();
                fn walk(
                    base: &std::path::Path,
                    dir: &std::path::Path,
                    q: &str,
                    depth: usize,
                    out: &mut Vec<Value>,
                ) {
                    if depth > 6 || out.len() >= 60 {
                        return;
                    }
                    let Ok(rd) = std::fs::read_dir(dir) else {
                        return;
                    };
                    for entry in rd.flatten() {
                        if out.len() >= 60 {
                            break;
                        }
                        let name = entry.file_name().to_string_lossy().into_owned();
                        if matches!(
                            name.as_str(),
                            ".git" | "node_modules" | "target" | ".worktrees" | "dist"
                        ) {
                            continue;
                        }
                        let path = entry.path();
                        let Ok(ft) = entry.file_type() else {
                            continue;
                        };
                        if ft.is_symlink() {
                            continue;
                        }
                        if ft.is_dir() {
                            walk(base, &path, q, depth + 1, out);
                        } else if ft.is_file() && name.to_lowercase().contains(q) {
                            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                            let rel = path
                                .strip_prefix(base)
                                .unwrap_or(&path)
                                .to_string_lossy()
                                .replace('\\', "/");
                            out.push(json!({ "name": name, "path": rel, "size": size }));
                        }
                    }
                }
                walk(&ws_root, &ws_root, &query, 0, &mut matches);
                matches
            })
            .await
            .unwrap_or_default();
            Some(mesh_ok(id, json!({ "matches": res })))
        }
        _ => None,
    }
}

/// 阻止远端 `fs.write` 覆写 git 元数据、任务账本、环境密钥与编辑器执行配置。
fn remote_fs_write(ws_root: &std::path::Path, rel: &str, content: &str) -> Result<(), String> {
    use std::io::Write;
    let canon_ws_root = ws_root
        .canonicalize()
        .map_err(|e| format!("无法访问工作区目录：{e}"))?;
    let clean = rel.trim().trim_start_matches(['/', '\\']);
    if clean.is_empty() || clean == "." {
        return Err("invalid-path".into());
    }
    let rel_path = std::path::Path::new(clean);
    let mut cur = canon_ws_root.clone();
    let mut components = Vec::new();
    for comp in rel_path.components() {
        match comp {
            std::path::Component::Prefix(_)
            | std::path::Component::RootDir
            | std::path::Component::ParentDir => return Err("path-outside-workspace".into()),
            std::path::Component::CurDir => {}
            std::path::Component::Normal(seg) => components.push(seg),
        }
    }
    if components.is_empty() {
        return Err("invalid-path".into());
    }
    for (idx, seg) in components.iter().enumerate() {
        cur.push(seg);
        let is_leaf = idx + 1 == components.len();
        match std::fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err("permission-denied:symlink-target".into());
                }
                if is_leaf && !meta.is_file() {
                    return Err("target-is-not-file".into());
                }
                if !is_leaf && !meta.is_dir() {
                    return Err("invalid-path".into());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
            Err(e) => return Err(format!("读取文件信息失败：{e}")),
        }
    }
    let raw_joined = canon_ws_root.join(rel_path);
    if is_sensitive_write_target(&canon_ws_root, &raw_joined) {
        return Err("permission-denied:sensitive-path".into());
    }
    let target = resolve_workspace_subpath(ws_root, rel)?;
    if is_sensitive_write_target(&canon_ws_root, &target) {
        return Err("permission-denied:sensitive-path".into());
    }
    let parent = target.parent().ok_or_else(|| "invalid-path".to_string())?;
    let tmp = parent.join(format!(".phi-write-{}.tmp", uuid::Uuid::new_v4()));
    let write_res = (|| -> Result<(), String> {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| format!("写入失败：{e}"))?;
        file.write_all(content.as_bytes())
            .map_err(|e| format!("写入失败：{e}"))?;
        file.sync_all().map_err(|e| format!("写入失败：{e}"))?;
        drop(file);
        std::fs::rename(&tmp, &target).map_err(|e| format!("写入失败：{e}"))?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    write_res
}

fn is_sensitive_write_target(ws_root: &std::path::Path, canon_target: &std::path::Path) -> bool {
    let Ok(rel) = canon_target.strip_prefix(ws_root) else {
        return true;
    };
    rel.components().any(|comp| {
        let name = comp.as_os_str().to_string_lossy();
        let lower = name.to_ascii_lowercase();
        matches!(
            lower.as_str(),
            ".git"
                | ".github"
                | ".husky"
                | ".cargo"
                | ".worktrees"
                | ".vscode"
                | ".phi"
                | ".claude"
                | ".cursor"
                | ".codex"
                | ".gemini"
                | ".agents"
                | ".agents-rules"
                | ".claude.json"
                | ".mcp.json"
                | "agents.md"
                | "agents.local.md"
                | "claude.md"
                | "claude.local.md"
                | "codex.md"
                | "gemini.md"
                | "backlog"
                | ".backlog"
                | "backlog.config.yml"
                | "backlog.config.yaml"
                | ".env"
                | ".envrc"
                | ".gitmodules"
                | ".gitattributes"
                | ".pre-commit-config.yaml"
                | ".npmrc"
                | "build.rs"
                | "cargo.toml"
                | "cargo.lock"
                | "package.json"
                | "pnpm-lock.yaml"
                | "pyproject.toml"
                | "makefile"
        ) || lower.starts_with(".env.")
    })
}

/// 获取或建立到目标节点的复用 QUIC 连接（per-peer singleflight 合并并发拨号 + 离线指数退避）。
async fn get_or_connect_peer(
    db: &Arc<Database>,
    target_clean: &str,
    connect_timeout: Duration,
    bypass_backoff: bool,
) -> Result<Connection, String> {
    if is_user_paused() {
        return Err("p2p-paused".to_string());
    }
    {
        let mut pool = connection_pool().lock().await;
        if let Some(conn) = pool.get(target_clean) {
            if conn.close_reason().is_none() {
                return Ok(conn.clone());
            }
            pool.remove(target_clean);
        }
    }
    let dial_mutex = peer_dial_lock(target_clean).await;
    let _dial_guard = dial_mutex.lock().await;
    // 拿到单节点拨号锁后二次检查：可能已被前一个并发拨号者建连成功
    {
        let mut pool = connection_pool().lock().await;
        if let Some(conn) = pool.get(target_clean) {
            if conn.close_reason().is_none() {
                return Ok(conn.clone());
            }
            pool.remove(target_clean);
        }
    }
    if !bypass_backoff {
        check_dial_backoff(target_clean).await?;
    }
    ensure_started(db.clone()).await?;
    let endpoint = {
        let guard = runtime_slot().lock().await;
        guard.endpoint.clone()
    }
    .ok_or_else(|| "P2P 节点未就绪".to_string())?;
    let endpoint_id = target_clean
        .parse::<EndpointId>()
        .map_err(|_| "节点 ID 格式无效".to_string())?;
    let conn = match tokio::time::timeout(connect_timeout, endpoint.connect(endpoint_id, MESH_ALPN))
        .await
    {
        Ok(Ok(conn)) => {
            record_dial_success(target_clean).await;
            conn
        }
        Ok(Err(e)) => {
            record_dial_failure(target_clean).await;
            return Err(format!("连接失败：{e}"));
        }
        Err(_) => {
            record_dial_failure(target_clean).await;
            return Err("连接超时，对方可能离线".to_string());
        }
    };
    let mut pool = connection_pool().lock().await;
    if let Some(existing) = pool.get(target_clean) {
        if existing.close_reason().is_none() {
            conn.close(0u32.into(), b"duplicate");
            return Ok(existing.clone());
        }
    }
    pool.insert(target_clean.to_string(), conn.clone());
    Ok(conn)
}

async fn drain_recv_eof(recv: &mut iroh::endpoint::RecvStream) {
    let _ = tokio::time::timeout(Duration::from_millis(50), recv.read_chunk(1)).await;
}

async fn evict_peer_if_same(target_clean: &str, expected: &Connection) {
    let mut pool = connection_pool().lock().await;
    if pool
        .get(target_clean)
        .is_some_and(|cur| cur.stable_id() == expected.stable_id())
    {
        if let Some(conn) = pool.remove(target_clean) {
            conn.close(0u32.into(), b"evicted");
        }
    }
}

pub async fn evict_peer_connection(target_clean: &str) {
    bump_peer_watch(peer_terminal_watches(), target_clean).await;
    bump_peer_watch(peer_revoke_watches(), target_clean).await;
    {
        let mut inbound = inbound_connections().lock().await;
        if let Some(conns) = inbound.remove(target_clean) {
            for (_, conn) in conns {
                conn.close(403u32.into(), b"peer-revoked");
            }
        }
    }
    let mut pool = connection_pool().lock().await;
    if let Some(conn) = pool.remove(target_clean) {
        conn.close(0u32.into(), b"evicted");
    }
    drop(pool);
    dial_backoffs().lock().await.remove(target_clean);
}

fn is_safe_retry_op(op: &str) -> bool {
    matches!(
        op,
        "node.hello"
            | "node.ping"
            | "engine.list"
            | "bot.list"
            | "group.list"
            | "workspace.list"
            | "task.list"
            | "connector.list"
    )
}

/// 向受信任远端节点发起单次 P2P QUIC RPC 调用（仅对建立流前失败或幂等只读操作自动重连重试）。
pub async fn call_peer(
    db: Arc<Database>,
    target_node_id: &str,
    op: &str,
    payload: Value,
    timeout: Duration,
) -> Result<(MeshResponse, u64), String> {
    call_peer_with_options(
        db,
        target_node_id,
        op,
        payload,
        timeout,
        !is_safe_retry_op(op),
    )
    .await
}

async fn call_peer_with_options(
    db: Arc<Database>,
    target_node_id: &str,
    op: &str,
    payload: Value,
    timeout: Duration,
    bypass_backoff: bool,
) -> Result<(MeshResponse, u64), String> {
    let target_clean = target_node_id.trim();
    if !is_trusted(db.as_ref(), target_clean) {
        return Err("设备不在受信任列表中".into());
    }
    let connect_budget = timeout.min(Duration::from_secs(8));
    let conn = get_or_connect_peer(&db, target_clean, connect_budget, bypass_backoff).await?;

    let req = MeshRequest {
        id: uuid::Uuid::new_v4().to_string(),
        op: op.to_string(),
        payload,
    };
    let started = Instant::now();
    // 仅在 open_bi 失败（请求尚未发出）或操作本身幂等只读时才重连重试，防止重复执行非幂等操作
    enum SendError {
        BeforeSend(String),
        AfterSend(String),
    }
    let attempt = tokio::time::timeout(timeout, async {
        let (mut send, mut recv) = conn
            .open_bi()
            .await
            .map_err(|e| SendError::BeforeSend(format!("打开流失败：{e}")))?;
        write_frame(&mut send, &req)
            .await
            .map_err(SendError::AfterSend)?;
        let _ = send.finish();
        let resp = read_frame::<MeshResponse>(&mut recv)
            .await
            .map_err(SendError::AfterSend)?;
        tokio::spawn(async move {
            drain_recv_eof(&mut recv).await;
        });
        Ok(resp)
    })
    .await;
    match attempt {
        Ok(Ok(resp)) => Ok((resp, started.elapsed().as_millis() as u64)),
        Ok(Err(SendError::BeforeSend(err))) => {
            evict_peer_if_same(target_clean, &conn).await;
            let retry_conn =
                get_or_connect_peer(&db, target_clean, connect_budget, bypass_backoff).await?;
            let retry_start = Instant::now();
            let resp = tokio::time::timeout(timeout, async {
                let (mut send, mut recv) = retry_conn
                    .open_bi()
                    .await
                    .map_err(|e| format!("打开流失败：{e}"))?;
                write_frame(&mut send, &req).await?;
                let _ = send.finish();
                let resp = read_frame::<MeshResponse>(&mut recv).await?;
                tokio::spawn(async move {
                    drain_recv_eof(&mut recv).await;
                });
                Ok::<_, String>(resp)
            })
            .await
            .map_err(|_| "远端响应超时".to_string())?
            .map_err(|_| err)?;
            Ok((resp, retry_start.elapsed().as_millis() as u64))
        }
        Ok(Err(SendError::AfterSend(err))) => {
            let safe_retry = is_safe_retry_op(op);
            if conn.close_reason().is_some() || safe_retry {
                evict_peer_if_same(target_clean, &conn).await;
            }
            if safe_retry {
                let retry_conn =
                    get_or_connect_peer(&db, target_clean, connect_budget, bypass_backoff).await?;
                let retry_start = Instant::now();
                let resp = tokio::time::timeout(timeout, async {
                    let (mut send, mut recv) = retry_conn
                        .open_bi()
                        .await
                        .map_err(|e| format!("打开流失败：{e}"))?;
                    write_frame(&mut send, &req).await?;
                    let _ = send.finish();
                    let resp = read_frame::<MeshResponse>(&mut recv).await?;
                    tokio::spawn(async move {
                        drain_recv_eof(&mut recv).await;
                    });
                    Ok::<_, String>(resp)
                })
                .await
                .map_err(|_| "远端响应超时".to_string())?
                .map_err(|retry_err| format!("{err} (retry: {retry_err})"))?;
                return Ok((resp, retry_start.elapsed().as_millis() as u64));
            }
            Err(err)
        }
        Err(_) => {
            // 超时时连接可能已半开/僵尸（close_reason 为 None），无条件驱逐避免持续打满 Relay。
            evict_peer_if_same(target_clean, &conn).await;
            Err("远端响应超时".to_string())
        }
    }
}

/// 流式调用远端 `terminal.stream`，逐帧回调 `on_chunk` 并返回最终退出帧。
pub async fn call_peer_stream<F>(
    db: Arc<Database>,
    target_node_id: &str,
    op: &str,
    payload: Value,
    timeout: Duration,
    mut on_chunk: F,
) -> Result<MeshResponse, String>
where
    F: FnMut(&MeshResponse) + Send,
{
    let target_clean = target_node_id.trim();
    if !is_trusted(db.as_ref(), target_clean) {
        return Err("设备不在受信任列表中".into());
    }
    let connect_budget = timeout.min(Duration::from_secs(8));
    let mut conn = get_or_connect_peer(&db, target_clean, connect_budget, true).await?;
    let req = MeshRequest {
        id: uuid::Uuid::new_v4().to_string(),
        op: op.to_string(),
        payload,
    };
    let (mut send, mut recv) = match tokio::time::timeout(connect_budget, conn.open_bi()).await {
        Ok(Ok(pair)) => pair,
        _ => {
            evict_peer_if_same(target_clean, &conn).await;
            let retry_conn = get_or_connect_peer(&db, target_clean, connect_budget, true).await?;
            let pair = tokio::time::timeout(connect_budget, retry_conn.open_bi())
                .await
                .map_err(|_| "打开流超时".to_string())?
                .map_err(|e| format!("打开流失败：{e}"))?;
            conn = retry_conn;
            pair
        }
    };
    match tokio::time::timeout(connect_budget, write_frame(&mut send, &req)).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            if conn.close_reason().is_some() {
                evict_peer_if_same(target_clean, &conn).await;
            }
            return Err(e);
        }
        Err(_) => {
            evict_peer_if_same(target_clean, &conn).await;
            return Err("写入远端流超时".to_string());
        }
    }
    let _ = send.finish();

    let res = tokio::time::timeout(timeout, async {
        loop {
            let chunk = read_frame::<MeshResponse>(&mut recv).await?;
            let is_exit = chunk
                .payload
                .get("stream")
                .and_then(Value::as_str)
                .is_some_and(|s| s == "exit");
            on_chunk(&chunk);
            if is_exit {
                tokio::spawn(async move {
                    drain_recv_eof(&mut recv).await;
                });
                return Ok::<MeshResponse, String>(chunk);
            }
        }
    })
    .await;
    match res {
        Ok(Ok(exit)) => Ok(exit),
        Ok(Err(e)) => {
            if conn.close_reason().is_some() {
                evict_peer_if_same(target_clean, &conn).await;
            }
            Err(e)
        }
        Err(_) => {
            // Only evict the shared QUIC connection when the transport is actually dead;
            // a single slow stream hitting caller timeout must not tear down healthy RPC/PTYs.
            if conn.close_reason().is_some() {
                evict_peer_if_same(target_clean, &conn).await;
            }
            Err("远端流响应超时".to_string())
        }
    }
}

pub async fn open_remote_pty<F>(
    db: Arc<Database>,
    target_node_id: &str,
    session_id: String,
    cwd: Option<String>,
    mut on_chunk: F,
) -> Result<(), String>
where
    F: FnMut(&MeshResponse) + Send + 'static,
{
    let target_clean = target_node_id.trim();
    if !is_trusted(db.as_ref(), target_clean) {
        return Err("设备不在受信任列表中".into());
    }
    let init_req = MeshRequest {
        id: session_id.clone(),
        op: "terminal.pty".into(),
        payload: json!({ "cwd": cwd }),
    };
    let (conn, (mut send, mut recv)) = {
        let mut last_err = String::new();
        let mut opened = None;
        for attempt in 0..2 {
            let conn =
                match get_or_connect_peer(&db, target_clean, Duration::from_secs(8), true).await {
                    Ok(c) => c,
                    Err(e) => {
                        last_err = e;
                        break;
                    }
                };
            match tokio::time::timeout(Duration::from_secs(8), conn.open_bi()).await {
                Ok(Ok(streams)) => {
                    opened = Some((conn, streams));
                    break;
                }
                Ok(Err(e)) => {
                    last_err = format!("打开 PTY 流失败：{e}");
                    evict_peer_if_same(target_clean, &conn).await;
                    if attempt == 1 {
                        break;
                    }
                }
                Err(_) => {
                    last_err = "打开 PTY 流超时".to_string();
                    evict_peer_if_same(target_clean, &conn).await;
                    if attempt == 1 {
                        break;
                    }
                }
            }
        }
        match opened {
            Some(s) => s,
            None => return Err(last_err),
        }
    };
    match tokio::time::timeout(Duration::from_secs(8), write_frame(&mut send, &init_req)).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            evict_peer_if_same(target_clean, &conn).await;
            return Err(e);
        }
        Err(_) => {
            evict_peer_if_same(target_clean, &conn).await;
            return Err("发送 PTY 初始化请求超时".to_string());
        }
    }

    let my_conn_id = next_pty_conn_id();
    let (tx_in, mut rx_in) = tokio::sync::mpsc::channel::<MeshRequest>(64);
    let replaced_tx = {
        let mut sessions = active_pty_sessions().lock().await;
        sessions
            .insert(session_id.clone(), (my_conn_id, tx_in))
            .map(|(_, old_tx)| old_tx)
    };
    if let Some(old_tx) = replaced_tx {
        let _ = old_tx
            .send(MeshRequest {
                id: uuid::Uuid::new_v4().to_string(),
                op: "pty.close".into(),
                payload: json!({}),
            })
            .await;
    }

    let sid_reader = session_id.clone();
    let reader_handle = tokio::spawn(async move {
        while let Ok(chunk) = read_frame::<MeshResponse>(&mut recv).await {
            let is_exit = chunk
                .payload
                .get("stream")
                .and_then(Value::as_str)
                .is_some_and(|s| s == "exit");
            on_chunk(&chunk);
            if is_exit {
                break;
            }
        }
        let mut sessions = active_pty_sessions().lock().await;
        if sessions
            .get(&sid_reader)
            .is_some_and(|(id, _)| *id == my_conn_id)
        {
            sessions.remove(&sid_reader);
        }
    });

    let sid_writer = session_id.clone();
    tokio::spawn(async move {
        while let Some(msg) = rx_in.recv().await {
            let is_close = msg.op == "pty.close";
            if write_frame(&mut send, &msg).await.is_err() || is_close {
                break;
            }
        }
        let _ = send.finish();
        reader_handle.abort();
        let mut sessions = active_pty_sessions().lock().await;
        if sessions
            .get(&sid_writer)
            .is_some_and(|(id, _)| *id == my_conn_id)
        {
            sessions.remove(&sid_writer);
        }
    });

    Ok(())
}

pub async fn write_remote_pty(session_id: &str, data: String) -> Result<(), String> {
    let tx = {
        let sessions = active_pty_sessions().lock().await;
        sessions.get(session_id.trim()).map(|(_, tx)| tx.clone())
    }
    .ok_or_else(|| "PTY 会话不存在或已关闭".to_string())?;
    tx.send(MeshRequest {
        id: uuid::Uuid::new_v4().to_string(),
        op: "pty.stdin".into(),
        payload: json!({ "data": data }),
    })
    .await
    .map_err(|_| "写入 PTY 失败：会话已断开".to_string())
}

pub async fn close_remote_pty(session_id: &str) -> bool {
    let tx = {
        let mut sessions = active_pty_sessions().lock().await;
        sessions.remove(session_id.trim()).map(|(_, tx)| tx)
    };
    if let Some(tx) = tx {
        let _ = tx
            .send(MeshRequest {
                id: uuid::Uuid::new_v4().to_string(),
                op: "pty.close".into(),
                payload: json!({}),
            })
            .await;
        true
    } else {
        false
    }
}

pub async fn ping_peer(db: Arc<Database>, target_node_id: &str) -> PingResult {
    ping_peer_with_options(db, target_node_id, true).await
}

pub async fn ping_peer_with_options(
    db: Arc<Database>,
    target_node_id: &str,
    force: bool,
) -> PingResult {
    let target_clean = target_node_id.trim();
    match call_peer_with_options(
        db.clone(),
        target_clean,
        "node.ping",
        json!({}),
        Duration::from_secs(8),
        force,
    )
    .await
    {
        Ok((resp, rtt_ms)) if resp.ok => {
            let path = {
                let pool = connection_pool().lock().await;
                pool.get(target_clean)
                    .map(detect_connection_path)
                    .unwrap_or_else(|| "unknown".to_string())
            };
            let _ = record_node_ping(db.as_ref(), target_clean, rtt_ms, &path);
            PingResult {
                node_id: target_clean.to_string(),
                ok: true,
                rtt_ms: Some(rtt_ms),
                path,
                error: None,
            }
        }
        Ok((resp, _)) => PingResult {
            node_id: target_node_id.trim().to_string(),
            ok: false,
            rtt_ms: None,
            path: "unknown".into(),
            error: resp.error,
        },
        Err(err) => PingResult {
            node_id: target_node_id.trim().to_string(),
            ok: false,
            rtt_ms: None,
            path: "unknown".into(),
            error: Some(err),
        },
    }
}

fn check_remote_taskspec_write_perms(db: &Database, remote_id: &str) -> Result<bool, &'static str> {
    if !peer_can_tasks(db, remote_id) {
        return Err("permission-denied:tasks");
    }
    if !peer_can_chat(db, remote_id) {
        return Err("permission-denied:chat");
    }
    Ok(peer_can_connectors(db, remote_id))
}

fn validate_remote_taskspec_trigger(
    trigger_kind: crate::bots::task_specs::TriggerKind,
) -> Result<(), &'static str> {
    match trigger_kind {
        crate::bots::task_specs::TriggerKind::Once => Ok(()),
        crate::bots::task_specs::TriggerKind::Timer
        | crate::bots::task_specs::TriggerKind::Signal => {
            Err("permission-denied:remote-persistent-trigger")
        }
    }
}

struct PreparedRemoteDeliver {
    mode: crate::super_agent::review::DeliverMode,
    root_s: String,
    wt_s: String,
    br_s: String,
    base_s: Option<String>,
    file_s: String,
    tid_s: String,
    title_s: String,
    body_s: String,
    keep_for_review: bool,
    guard: crate::super_agent::delivery_gate::DeliveryGuard,
}

fn parse_deliver_mode(raw: &str) -> Result<crate::super_agent::review::DeliverMode, String> {
    match raw {
        "merge" => Ok(crate::super_agent::review::DeliverMode::Merge),
        "squash" => Ok(crate::super_agent::review::DeliverMode::Squash),
        "pr" => Ok(crate::super_agent::review::DeliverMode::Pr),
        _ => Err("invalid-mode".into()),
    }
}

fn prepare_remote_review_deliver(
    db: &crate::Database,
    root: &str,
    task_id: &str,
    mode_raw: &str,
) -> Result<PreparedRemoteDeliver, String> {
    let mode = parse_deliver_mode(mode_raw)?;
    let ws = crate::tasks::commands::open_in(db, root)?;
    let guard = crate::super_agent::delivery_gate::DeliveryGuard::acquire(&ws.root)?;
    let detail = crate::tasks::repository::read(&ws, task_id)?;
    if detail.task.status == "Done" {
        return Err("task-already-delivered".into());
    }
    let (Some(wt), Some(br)) = (
        detail.task.worktree.as_deref(),
        detail.task.branch.as_deref(),
    ) else {
        return Err("no-worktree".into());
    };
    let worktrees_root = ws
        .root
        .join(".worktrees")
        .canonicalize()
        .map_err(|_| "worktree-missing".to_string())?;
    let wt_canon = std::path::Path::new(wt)
        .canonicalize()
        .map_err(|_| "worktree-missing".to_string())?;
    if !wt_canon.starts_with(&worktrees_root) {
        return Err("worktree-outside-repo".into());
    }
    if br.starts_with('-') || br.contains('\0') {
        return Err("invalid-branch".into());
    }
    let keep_for_review = mode == crate::super_agent::review::DeliverMode::Pr
        && crate::super_agent::delivery_gate::required(&ws.root)?;
    Ok(PreparedRemoteDeliver {
        mode,
        root_s: ws.root.to_string_lossy().into_owned(),
        wt_s: wt_canon.to_string_lossy().into_owned(),
        br_s: br.to_string(),
        base_s: detail.task.base,
        file_s: detail.task.file,
        tid_s: detail.task.id,
        title_s: detail.task.title,
        body_s: detail.body,
        keep_for_review,
        guard,
    })
}
async fn wait_terminal_exec_child(
    mut child: tokio::process::Child,
    stdout_task: tokio::task::JoinHandle<(Vec<u8>, bool)>,
    stderr_task: tokio::task::JoinHandle<(Vec<u8>, bool)>,
    mut term_revoke_rx: tokio::sync::watch::Receiver<u64>,
    timeout: Duration,
) -> Result<(std::process::ExitStatus, Vec<u8>, bool, Vec<u8>, bool), String> {
    let stdout_abort = stdout_task.abort_handle();
    let stderr_abort = stderr_task.abort_handle();
    if term_revoke_rx.has_changed().unwrap_or(false) {
        stdout_abort.abort();
        stderr_abort.abort();
        kill_child_group(&mut child).await;
        let _ = child.wait().await;
        return Err("permission-denied:terminal-revoked".into());
    }
    let sleep = tokio::time::sleep(timeout);
    tokio::pin!(sleep);
    let status = tokio::select! {
        res = child.wait() => match res {
            Ok(status) => status,
            Err(e) => {
                stdout_abort.abort();
                stderr_abort.abort();
                kill_child_group(&mut child).await;
                let _ = child.wait().await;
                return Err(format!("terminal-spawn-failed:{e}"));
            }
        },
        _ = &mut sleep => {
            stdout_abort.abort();
            stderr_abort.abort();
            kill_child_group(&mut child).await;
            let _ = child.wait().await;
            return Err("terminal-timeout".into());
        }
        changed = term_revoke_rx.changed() => {
            let _ = changed;
            stdout_abort.abort();
            stderr_abort.abort();
            kill_child_group(&mut child).await;
            let _ = child.wait().await;
            return Err("permission-denied:terminal-revoked".into());
        }
    };
    let (out_bytes, out_trunc, err_bytes, err_trunc) = tokio::select! {
        res = async {
            let out = stdout_task.await.unwrap_or_default();
            let err = stderr_task.await.unwrap_or_default();
            (out.0, out.1, err.0, err.1)
        } => res,
        _ = &mut sleep => {
            stdout_abort.abort();
            stderr_abort.abort();
            kill_child_group(&mut child).await;
            let _ = child.wait().await;
            return Err("terminal-timeout".into());
        }
        changed = term_revoke_rx.changed() => {
            let _ = changed;
            stdout_abort.abort();
            stderr_abort.abort();
            kill_child_group(&mut child).await;
            let _ = child.wait().await;
            return Err("permission-denied:terminal-revoked".into());
        }
    };
    Ok((status, out_bytes, out_trunc, err_bytes, err_trunc))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn engine_list_denies_peer_without_chat_permission() {
        let db = Database::memory().expect("mem db");
        let req = MeshRequest {
            id: "r1".into(),
            op: "engine.list".into(),
            payload: json!({}),
        };
        let resp = dispatch_rpc("untrusted-peer", req, &db).await;
        assert!(!resp.ok);
        assert_eq!(resp.error.as_deref(), Some("permission-denied:chat"));
    }

    #[tokio::test]
    async fn bot_invoke_denies_peer_without_chat_permission() {
        let db = Database::memory().expect("mem db");
        let req = MeshRequest {
            id: "r2".into(),
            op: "bot.invoke".into(),
            payload: json!({ "appId": "antigravity", "prompt": "hi" }),
        };
        let resp = dispatch_rpc("untrusted-peer", req, &db).await;
        assert!(!resp.ok);
        assert_eq!(resp.error.as_deref(), Some("permission-denied:chat"));
    }

    #[tokio::test]
    async fn workspace_and_task_rpcs_deny_peer_without_tasks_permission() {
        let db = Database::memory().expect("mem db");
        for op in ["workspace.list", "task.list", "task.create"] {
            let req = MeshRequest {
                id: format!("r-{op}"),
                op: op.into(),
                payload: json!({ "root": "/tmp", "title": "test" }),
            };
            let resp = dispatch_rpc("untrusted-peer", req, &db).await;
            assert!(!resp.ok);
            assert_eq!(resp.error.as_deref(), Some("permission-denied:tasks"));
        }
    }

    #[tokio::test]
    async fn connector_and_terminal_rpcs_deny_by_default() {
        let db = Database::memory().expect("mem db");
        let conn_resp = dispatch_rpc(
            "untrusted-peer",
            MeshRequest {
                id: "rc".into(),
                op: "connector.list".into(),
                payload: json!({}),
            },
            &db,
        )
        .await;
        assert!(!conn_resp.ok);
        assert_eq!(
            conn_resp.error.as_deref(),
            Some("permission-denied:connectors")
        );

        let term_resp = dispatch_rpc(
            "untrusted-peer",
            MeshRequest {
                id: "rt".into(),
                op: "terminal.exec".into(),
                payload: json!({ "command": "echo hi" }),
            },
            &db,
        )
        .await;
        assert!(!term_resp.ok);
        assert_eq!(
            term_resp.error.as_deref(),
            Some("permission-denied:terminal")
        );
    }

    #[tokio::test]
    async fn group_rpcs_deny_peer_without_chat_permission() {
        let db = Database::memory().expect("mem db");
        for op in ["group.list", "group.send"] {
            let resp = dispatch_rpc(
                "untrusted-peer",
                MeshRequest {
                    id: format!("rg-{op}"),
                    op: op.into(),
                    payload: json!({ "groupId": "g1", "content": "hi" }),
                },
                &db,
            )
            .await;
            assert!(!resp.ok);
            assert_eq!(resp.error.as_deref(), Some("permission-denied:chat"));
        }
    }

    #[test]
    fn idempotency_cache_key_is_scoped_by_peer_and_op() {
        let a_group = scoped_idempotency_key("peer-a", "group.send", "req-1");
        let b_group = scoped_idempotency_key("peer-b", "group.send", "req-1");
        let a_bot = scoped_idempotency_key("peer-a", "bot.invoke", "req-1");
        assert_ne!(a_group, b_group);
        assert_ne!(a_group, a_bot);
        assert_ne!(b_group, a_bot);
    }

    #[tokio::test]
    async fn node_ping_denies_untrusted_peer() {
        let db = Database::memory().expect("mem db");
        let resp = dispatch_rpc(
            "revoked-peer",
            MeshRequest {
                id: "rp-1".into(),
                op: "node.ping".into(),
                payload: json!({}),
            },
            &db,
        )
        .await;
        assert!(!resp.ok);
        assert_eq!(resp.error.as_deref(), Some("untrusted-node"));
    }

    #[tokio::test]
    async fn task_update_status_denies_peer_without_tasks_permission() {
        let db = Database::memory().expect("mem db");
        let resp = dispatch_rpc(
            "untrusted-peer",
            MeshRequest {
                id: "rtu-1".into(),
                op: "task.update_status".into(),
                payload: json!({ "root": "/tmp", "taskId": "T1", "status": "done" }),
            },
            &db,
        )
        .await;
        assert!(!resp.ok);
        assert_eq!(resp.error.as_deref(), Some("permission-denied:tasks"));
    }

    #[tokio::test]
    async fn idempotency_inflight_blocks_duplicate_concurrent_request() {
        let key = scoped_idempotency_key("peer-x", "group.send", "dup-test-1");
        assert!(check_or_reserve_idempotency(&key, "r1")
            .await
            .expect("first ok")
            .is_none());
        let dup = check_or_reserve_idempotency(&key, "r2")
            .await
            .expect_err("second must be rejected as in-flight");
        assert_eq!(dup.error.as_deref(), Some("request-in-flight"));
        finish_idempotency(
            key.clone(),
            MeshResponse {
                id: "r1".into(),
                ok: true,
                payload: json!({ "done": true }),
                error: None,
            },
        )
        .await;
        let cached = check_or_reserve_idempotency(&key, "r3")
            .await
            .expect("cache hit ok")
            .expect("should return cached response");
        assert_eq!(cached.id, "r3");
        assert!(cached.ok);
    }

    #[test]
    fn resolve_workspace_subpath_blocks_traversal() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("hello.txt"), "ok").expect("write");
        assert!(resolve_workspace_subpath(dir.path(), "hello.txt").is_ok());
        assert!(resolve_workspace_subpath(dir.path(), "../etc/passwd").is_err());
    }

    #[test]
    fn read_workspace_file_safe_detects_binary_and_truncates_utf8() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("bin.dat"), [0u8, 1, 2, 3]).expect("write bin");
        let (_, _, _, is_bin) = read_workspace_file_safe(dir.path(), "bin.dat").expect("read bin");
        assert!(is_bin);

        let big = "中".repeat(100_000); // 300 KB UTF-8
        std::fs::write(dir.path().join("big.txt"), big.as_bytes()).expect("write big");
        let (content, _, truncated, is_bin_txt) =
            read_workspace_file_safe(dir.path(), "big.txt").expect("read big");
        assert!(!is_bin_txt);
        assert!(truncated);
        assert!(content.len() <= 256 * 1024);
        assert!(content.chars().all(|c| c == '中'));
    }

    #[test]
    fn truncate_utf8_bytes_keeps_valid_boundary() {
        let s = "hello世界";
        let (out, trunc) = truncate_utf8_bytes(s.as_bytes(), 7);
        assert!(trunc);
        assert_eq!(out, "hello");
    }

    #[tokio::test]
    async fn inbound_revoke_and_terminal_watch_are_scoped_per_peer() {
        let a_conn = subscribe_peer_watch(peer_revoke_watches(), "peer-a").await;
        let mut a_term = subscribe_peer_watch(peer_terminal_watches(), "peer-a").await;
        let b_conn = subscribe_peer_watch(peer_revoke_watches(), "peer-b").await;
        let b_term = subscribe_peer_watch(peer_terminal_watches(), "peer-b").await;

        revoke_peer_terminal_sessions("peer-a").await;
        assert!(a_term.has_changed().unwrap());
        assert!(!a_conn.has_changed().unwrap());
        assert!(!b_term.has_changed().unwrap());
        a_term.borrow_and_update();

        evict_peer_connection("peer-a").await;
        assert!(a_conn.has_changed().unwrap());
        assert!(a_term.has_changed().unwrap());
        assert!(!b_conn.has_changed().unwrap());
        assert!(!b_term.has_changed().unwrap());
    }

    #[tokio::test]
    async fn run_git_stdout_bounded_truncates_large_output() {
        let dir = tempfile::tempdir().expect("tempdir");
        let run = |args: &[&str]| {
            std::process::Command::new("git")
                .args(args)
                .current_dir(dir.path())
                .status()
                .expect("git cmd")
        };
        assert!(run(&["init"]).success());
        assert!(run(&["config", "user.email", "t@example.com"]).success());
        assert!(run(&["config", "user.name", "t"]).success());
        std::fs::write(dir.path().join("big.txt"), "a\n").expect("write");
        assert!(run(&["add", "big.txt"]).success());
        assert!(run(&["commit", "-m", "init"]).success());
        std::fs::write(dir.path().join("big.txt"), "x".repeat(400 * 1024)).expect("write big");
        let (buf, truncated) = run_git_stdout_bounded(
            dir.path(),
            &["diff", "--no-color"],
            64 * 1024,
            Duration::from_secs(10),
        )
        .await
        .expect("diff output");
        assert!(truncated);
        assert_eq!(buf.len(), 64 * 1024);
    }

    #[tokio::test]
    async fn new_task_thread_fs_and_diff_rpcs_enforce_permissions() {
        let db = Database::memory().expect("mem db");
        for op in ["task.read", "task.delete", "fs.list", "fs.read", "git.diff"] {
            let resp = dispatch_rpc(
                "untrusted-peer",
                MeshRequest {
                    id: format!("rp-{op}"),
                    op: op.into(),
                    payload: json!({ "root": "/tmp", "taskId": "T1", "path": "a.txt" }),
                },
                &db,
            )
            .await;
            assert!(!resp.ok);
            assert_eq!(resp.error.as_deref(), Some("permission-denied:tasks"));
        }
        for op in ["thread.list", "thread.messages"] {
            let resp = dispatch_rpc(
                "untrusted-peer",
                MeshRequest {
                    id: format!("rc-{op}"),
                    op: op.into(),
                    payload: json!({ "targetKind": "bot", "targetId": "b1", "threadId": "t1" }),
                },
                &db,
            )
            .await;
            assert!(!resp.ok);
            assert_eq!(resp.error.as_deref(), Some("permission-denied:chat"));
        }
    }

    #[test]
    fn f038_is_sensitive_write_target_blocks_protected_paths() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().canonicalize().expect("canon");
        for blocked in [
            ".git/config",
            ".worktrees/task-1/a.rs",
            ".vscode/tasks.json",
            "backlog/tasks/task-1.md",
            ".backlog/state.json",
            "backlog.config.yml",
            "backlog.config.yaml",
            ".env",
            ".env.local",
        ] {
            let candidate = root.join(blocked);
            assert!(
                is_sensitive_write_target(&root, &candidate),
                "expected blocked: {blocked}"
            );
        }
        assert!(!is_sensitive_write_target(&root, &root.join("src/main.rs")));
        assert!(is_sensitive_write_target(
            &root,
            std::path::Path::new("/etc/passwd")
        ));
    }

    #[tokio::test]
    async fn f039_bot_memory_save_denies_global_scope() {
        let db = Database::memory().expect("mem db");
        let peer_id = "trusted-chat-peer-1";
        crate::net::trust::upsert_trusted_node(
            &db,
            crate::net::protocol::TrustedNode {
                node_id: peer_id.into(),
                display_name: "phone".into(),
                platform: "ios".into(),
                paired_at_ms: 0,
                permissions: crate::net::protocol::NodePermissions {
                    chat: true,
                    tasks: false,
                    connectors: false,
                    terminal: false,
                },
                last_seen_ms: None,
                last_rtt_ms: None,
                last_path: None,
            },
        )
        .expect("upsert");

        let resp = dispatch_rpc(
            peer_id,
            MeshRequest {
                id: "mem-global-1".into(),
                op: "bot.memory.save".into(),
                payload: json!({
                    "botId": "bot-1",
                    "scope": "global",
                    "persona": "hijacked",
                    "memory": "hijacked"
                }),
            },
            &db,
        )
        .await;
        assert!(!resp.ok);
        assert_eq!(
            resp.error.as_deref(),
            Some("permission-denied:global-memory-write")
        );
    }

    #[test]
    fn resolve_requested_workspace_accepts_plain_registered_dir_and_rejects_unregistered() {
        let db = Database::memory().expect("mem db");
        let peer_id = "trusted-tasks-peer";
        crate::net::trust::upsert_trusted_node(
            &db,
            crate::net::protocol::TrustedNode {
                node_id: peer_id.into(),
                display_name: "laptop".into(),
                platform: "macos".into(),
                paired_at_ms: 0,
                permissions: crate::net::protocol::NodePermissions {
                    chat: true,
                    tasks: true,
                    connectors: false,
                    terminal: false,
                },
                last_seen_ms: None,
                last_rtt_ms: None,
                last_path: None,
            },
        )
        .expect("upsert");

        // 1. 普通已登记目录（未初始化 backlog/）应当允许挂载
        let plain_dir = tempfile::tempdir().expect("plain dir");
        let plain_str = plain_dir.path().to_string_lossy().into_owned();
        let plain_canon = plain_dir
            .path()
            .canonicalize()
            .expect("canon")
            .to_string_lossy()
            .into_owned();
        db.add_task_workspace(&plain_str).expect("register plain");

        let ok = resolve_requested_workspace(&db, peer_id, Some(&plain_str), None)
            .expect("plain registered dir should be accepted");
        assert_eq!(ok.as_deref(), Some(plain_canon.as_str()));

        // 2. 通过符号链接登记的目录也应被正确识别
        #[cfg(unix)]
        {
            let link_parent = tempfile::tempdir().expect("link parent");
            let link_path = link_parent.path().join("alias-ws");
            std::os::unix::fs::symlink(plain_dir.path(), &link_path).expect("symlink");
            let link_str = link_path.to_string_lossy().into_owned();
            let db_sym = Database::memory().expect("mem db sym");
            crate::net::trust::upsert_trusted_node(
                &db_sym,
                crate::net::protocol::TrustedNode {
                    node_id: peer_id.into(),
                    display_name: "laptop".into(),
                    platform: "macos".into(),
                    paired_at_ms: 0,
                    permissions: crate::net::protocol::NodePermissions {
                        chat: true,
                        tasks: true,
                        connectors: false,
                        terminal: false,
                    },
                    last_seen_ms: None,
                    last_rtt_ms: None,
                    last_path: None,
                },
            )
            .expect("upsert sym");
            db_sym
                .add_task_workspace(&link_str)
                .expect("register symlink");
            let ok_sym = resolve_requested_workspace(&db_sym, peer_id, Some(&link_str), None)
                .expect("symlinked registered dir should be accepted");
            assert_eq!(ok_sym.as_deref(), Some(plain_canon.as_str()));
        }

        // 3. 未登记目录必须拒绝
        let unregistered = tempfile::tempdir().expect("unregistered dir");
        let unreg_str = unregistered.path().to_string_lossy().into_owned();
        let err = resolve_requested_workspace(&db, peer_id, Some(&unreg_str), None)
            .expect_err("unregistered dir must be denied");
        assert!(
            err.contains("workspace-not-registered"),
            "unexpected err: {err}"
        );

        // 4. 无 tasks 权限的对端必须拒绝
        let perm_err = resolve_requested_workspace(&db, "untrusted-peer", Some(&plain_str), None)
            .expect_err("peer without tasks permission must be denied");
        assert_eq!(perm_err, "permission-denied:tasks");
    }

    #[test]
    fn dial_backoff_duration_scales_exponentially_and_caps_at_300s() {
        assert_eq!(dial_backoff_duration(1), Duration::from_secs(15));
        assert_eq!(dial_backoff_duration(2), Duration::from_secs(30));
        assert_eq!(dial_backoff_duration(3), Duration::from_secs(60));
        assert_eq!(dial_backoff_duration(4), Duration::from_secs(120));
        assert_eq!(dial_backoff_duration(5), Duration::from_secs(240));
        assert_eq!(dial_backoff_duration(6), Duration::from_secs(300));
        assert_eq!(dial_backoff_duration(99), Duration::from_secs(300));
    }

    #[tokio::test]
    async fn dial_backoff_blocks_until_success_clears_it() {
        let peer = format!("test-backoff-{}", uuid::Uuid::new_v4());
        assert!(check_dial_backoff(&peer).await.is_ok());
        record_dial_failure(&peer).await;
        let err = check_dial_backoff(&peer)
            .await
            .expect_err("should be cooling down");
        assert!(err.contains("离线冷却中"), "unexpected err: {err}");
        record_dial_success(&peer).await;
        assert!(check_dial_backoff(&peer).await.is_ok());
    }

    #[tokio::test]
    async fn peer_dial_lock_coalesces_same_peer_and_separates_distinct_peers() {
        let a = format!("peer-a-{}", uuid::Uuid::new_v4());
        let b = format!("peer-b-{}", uuid::Uuid::new_v4());
        let lock_a1 = peer_dial_lock(&a).await;
        let lock_a2 = peer_dial_lock(&a).await;
        let lock_b = peer_dial_lock(&b).await;
        assert!(Arc::ptr_eq(&lock_a1, &lock_a2));
        assert!(!Arc::ptr_eq(&lock_a1, &lock_b));
    }

    #[test]
    fn mobile_consumer_platforms_are_detected_case_insensitively() {
        assert!(is_mobile_consumer_platform("ios"));
        assert!(is_mobile_consumer_platform(" iOS "));
        assert!(is_mobile_consumer_platform("Android"));
        assert!(!is_mobile_consumer_platform("macos"));
        assert!(!is_mobile_consumer_platform("windows"));
        assert!(!is_mobile_consumer_platform("linux"));
    }

    #[test]
    fn validate_relay_url_accepts_https_and_loopback_http_only() {
        assert!(validate_relay_url("https://relay.example.com").is_ok());
        assert!(validate_relay_url("https://relay.example.com:8443/").is_ok());
        assert!(validate_relay_url("http://127.0.0.1:3340").is_ok());
        assert!(validate_relay_url("http://localhost:3340").is_ok());
        assert!(validate_relay_url("http://relay.example.com").is_err());
        assert!(validate_relay_url("https://user:pass@relay.example.com").is_err());
        assert!(validate_relay_url("ftp://relay.example.com").is_err());
        assert!(validate_relay_url("   ").is_err());
    }

    #[test]
    fn relay_mode_for_url_selects_default_or_custom() {
        assert!(matches!(
            relay_mode_for_url(None).unwrap(),
            iroh::RelayMode::Default
        ));
        assert!(matches!(
            relay_mode_for_url(Some("https://relay.example.com")).unwrap(),
            iroh::RelayMode::Custom(_)
        ));
        assert!(relay_mode_for_url(Some("http://evil.example.com")).is_err());
    }

    #[test]
    fn resolve_relay_url_reads_valid_setting_and_ignores_invalid() {
        let db = crate::Database::memory().expect("db");
        assert!(resolve_relay_url(&db).is_none());
        db.set_setting(MESH_RELAY_URL_KEY, "http://insecure.example.com")
            .unwrap();
        assert!(resolve_relay_url(&db).is_none());
        db.set_setting(MESH_RELAY_URL_KEY, "https://relay.example.com")
            .unwrap();
        assert_eq!(
            resolve_relay_url(&db).as_deref(),
            Some("https://relay.example.com")
        );
    }

    #[test]
    fn remote_connector_policy_blocks_fallback_and_unpermitted_peers() {
        let db = crate::Database::memory().expect("db");
        db.save_mcp_server(&crate::app_config::McpServer {
            id: "connector-github".into(),
            name: "GitHub".into(),
            server: json!({ "url": "https://mcp.example.com/github" }),
            apps: crate::app_config::McpApps::default(),
            description: None,
            homepage: None,
            docs: None,
            tags: vec!["connector".into()],
        })
        .expect("save mcp connector");

        // 1. Fallback RouterAgent must NEVER expose connectors (even if allow_connectors=true)
        let (fallback_bot, _, _) =
            build_remote_invoke_bot(None, Some("claude".into()), None, "sys", true);
        assert_eq!(fallback_bot.allowed_connector_ids, Some(Vec::new()));
        assert_eq!(fallback_bot.allowed_skill_ids, Some(Vec::new()));
        assert!(
            crate::bots::engine::resolve_authorized_mcp_servers_from_db(&db, &fallback_bot)
                .is_empty()
        );

        // 2. Real bot with allowed_connector_ids: None must be stripped when connectors=false
        let real = crate::super_agent::model::RouterAgent {
            id: "bot-real".into(),
            name: "Real".into(),
            app_id: "claude".into(),
            allowed_connector_ids: None,
            ..Default::default()
        };
        let (denied_bot, _, _) = build_remote_invoke_bot(Some(real.clone()), None, None, "", false);
        assert_eq!(denied_bot.allowed_connector_ids, Some(Vec::new()));
        assert!(
            crate::bots::engine::resolve_authorized_mcp_servers_from_db(&db, &denied_bot)
                .is_empty()
        );

        // 3. Real bot keeps configured connectors when connectors=true
        let (allowed_bot, _, _) = build_remote_invoke_bot(Some(real), None, None, "", true);
        assert_eq!(
            crate::bots::engine::resolve_authorized_mcp_servers_from_db(&db, &allowed_bot).len(),
            1
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminal_exec_aborts_on_peer_revocation() {
        let peer_id = "peer-term-revoke-test";
        let rx = subscribe_peer_watch(peer_terminal_watches(), peer_id).await;
        let mut cmd = tokio::process::Command::new("sh");
        cmd.arg("-lc")
            .arg("sleep 3")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .process_group(0);
        let child = cmd.spawn().expect("spawn sleep");
        let stdout_task = tokio::spawn(async { (Vec::new(), false) });
        let stderr_task = tokio::spawn(async { (Vec::new(), false) });

        let started = Instant::now();
        let revoker = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            revoke_peer_terminal_sessions(peer_id).await;
        });

        let res =
            wait_terminal_exec_child(child, stdout_task, stderr_task, rx, Duration::from_secs(5))
                .await;
        revoker.await.expect("revoker");
        assert_eq!(
            res.err().as_deref(),
            Some("permission-denied:terminal-revoked"),
            "terminal.exec must abort immediately when peer is revoked"
        );
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "abort took too long: {:?}",
            started.elapsed()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminal_exec_timeout_and_revoke_fire_when_grandchild_holds_pipes() {
        let spawn_holder = || {
            let mut cmd = tokio::process::Command::new("sh");
            cmd.arg("-lc")
                .arg("sleep 10 & echo spawned")
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .kill_on_drop(true)
                .process_group(0);
            let mut child = cmd.spawn().expect("spawn holder");
            let stdout = child.stdout.take().expect("stdout");
            let stderr = child.stderr.take().expect("stderr");
            let stdout_task = tokio::spawn(async move {
                let mut reader = stdout;
                let mut buf = Vec::new();
                let _ = tokio::io::AsyncReadExt::read_to_end(&mut reader, &mut buf).await;
                (buf, false)
            });
            let stderr_task = tokio::spawn(async move {
                let mut reader = stderr;
                let mut buf = Vec::new();
                let _ = tokio::io::AsyncReadExt::read_to_end(&mut reader, &mut buf).await;
                (buf, false)
            });
            (child, stdout_task, stderr_task)
        };

        // 1. Timeout must still fire even after parent shell exits while grandchild holds pipes.
        let peer_id = "peer-term-pipe-timeout";
        let rx = subscribe_peer_watch(peer_terminal_watches(), peer_id).await;
        let (child, out_t, err_t) = spawn_holder();
        let started = Instant::now();
        let res =
            wait_terminal_exec_child(child, out_t, err_t, rx, Duration::from_millis(200)).await;
        assert_eq!(res.err().as_deref(), Some("terminal-timeout"));
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "took {:?}",
            started.elapsed()
        );

        // 2. Peer revocation must also cancel the open-pipe drain.
        let peer_rev = "peer-term-pipe-revoke";
        let rx_rev = subscribe_peer_watch(peer_terminal_watches(), peer_rev).await;
        let (child2, out_t2, err_t2) = spawn_holder();
        let revoker = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            revoke_peer_terminal_sessions(peer_rev).await;
        });
        let started_rev = Instant::now();
        let res_rev =
            wait_terminal_exec_child(child2, out_t2, err_t2, rx_rev, Duration::from_secs(5)).await;
        revoker.await.expect("revoker");
        assert_eq!(
            res_rev.err().as_deref(),
            Some("permission-denied:terminal-revoked")
        );
        assert!(
            started_rev.elapsed() < Duration::from_secs(2),
            "took {:?}",
            started_rev.elapsed()
        );
    }

    #[test]
    fn chat_only_peer_cannot_inherit_fallback_workspace() {
        let db = Database::memory().expect("mem db");
        let peer_id = "chat-only-peer";
        crate::net::trust::upsert_trusted_node(
            &db,
            crate::net::protocol::TrustedNode {
                node_id: peer_id.into(),
                display_name: "phone".into(),
                platform: "ios".into(),
                paired_at_ms: 0,
                permissions: crate::net::protocol::NodePermissions {
                    chat: true,
                    tasks: false,
                    connectors: false,
                    terminal: false,
                },
                last_seen_ms: None,
                last_rtt_ms: None,
                last_path: None,
            },
        )
        .expect("upsert");

        let err = resolve_requested_workspace(&db, peer_id, None, Some("/some/ws".into()))
            .expect_err("chat-only peer must not inherit fallback workspace");
        assert_eq!(err, "permission-denied:tasks");

        assert_eq!(
            resolve_requested_workspace(&db, peer_id, None, None).unwrap(),
            None
        );
    }

    #[test]
    fn bot_invoke_preflight_blocks_chat_only_peer_on_workspace_thread() {
        let db = Database::memory().expect("mem db");
        let peer_id = "chat-only-peer";
        crate::net::trust::upsert_trusted_node(
            &db,
            crate::net::protocol::TrustedNode {
                node_id: peer_id.into(),
                display_name: "phone".into(),
                platform: "ios".into(),
                paired_at_ms: 0,
                permissions: crate::net::protocol::NodePermissions {
                    chat: true,
                    tasks: false,
                    connectors: false,
                    terminal: false,
                },
                last_seen_ms: None,
                last_rtt_ms: None,
                last_path: None,
            },
        )
        .expect("upsert");

        let thread = db
            .create_bot_thread(
                crate::bots::model::ThreadTargetKind::Bot,
                "bot-1",
                Some("ws thread".into()),
                Some("/tmp/secret-ws".into()),
            )
            .expect("create thread");

        let err = preflight_bot_invoke_workspace(
            &db,
            peer_id,
            "bot-1",
            true,
            Some(&thread.id),
            false,
            None,
        )
        .expect_err("chat-only peer must be rejected before mutating thread or inserting message");
        assert_eq!(err, "permission-denied:tasks");
        assert!(
            db.list_bot_messages(&thread.id)
                .expect("list messages")
                .is_empty(),
            "no message may be persisted when permission check fails"
        );
        assert_eq!(
            db.get_bot_thread(&thread.id)
                .expect("get thread")
                .expect("thread exists")
                .workspace_root
                .as_deref(),
            Some("/tmp/secret-ws")
        );

        // Chat-only peer attempting to unmount an existing workspace-bound thread must also fail.
        let err_unmount = preflight_bot_invoke_workspace(
            &db,
            peer_id,
            "bot-1",
            true,
            Some(&thread.id),
            true,
            None,
        )
        .expect_err("chat-only peer must not unmount workspace-bound thread");
        assert_eq!(err_unmount, "permission-denied:tasks");

        // Tasks-enabled peer is allowed and resolves the existing workspace.
        let task_peer = "task-peer";
        crate::net::trust::upsert_trusted_node(
            &db,
            crate::net::protocol::TrustedNode {
                node_id: task_peer.into(),
                display_name: "laptop".into(),
                platform: "macos".into(),
                paired_at_ms: 0,
                permissions: crate::net::protocol::NodePermissions {
                    chat: true,
                    tasks: true,
                    connectors: false,
                    terminal: false,
                },
                last_seen_ms: None,
                last_rtt_ms: None,
                last_path: None,
            },
        )
        .expect("upsert task peer");
        let (matched_tid, eff_ws) = preflight_bot_invoke_workspace(
            &db,
            task_peer,
            "bot-1",
            true,
            Some(&thread.id),
            false,
            None,
        )
        .expect("task peer allowed");
        assert_eq!(matched_tid.as_deref(), Some(thread.id.as_str()));
        assert_eq!(eff_ws.as_deref(), Some("/tmp/secret-ws"));

        // Non-real bot fallback workspace must also be rejected for chat-only peer.
        let err_probe = preflight_bot_invoke_workspace(
            &db,
            peer_id,
            "probe",
            false,
            None,
            false,
            Some("/tmp/secret-ws"),
        )
        .expect_err("chat-only peer must not invoke non-real bot with default workspace");
        assert_eq!(err_probe, "permission-denied:tasks");
    }

    #[tokio::test]
    async fn chat_only_peer_cannot_access_or_mutate_workspace_bound_threads() {
        let db = Database::memory().expect("mem db");
        let chat_peer = "chat-only-thread-peer";
        let task_peer = "task-thread-peer";
        for (id, tasks) in [(chat_peer, false), (task_peer, true)] {
            crate::net::trust::upsert_trusted_node(
                &db,
                crate::net::protocol::TrustedNode {
                    node_id: id.into(),
                    display_name: "peer".into(),
                    platform: "ios".into(),
                    paired_at_ms: 0,
                    permissions: crate::net::protocol::NodePermissions {
                        chat: true,
                        tasks,
                        connectors: false,
                        terminal: false,
                    },
                    last_seen_ms: None,
                    last_rtt_ms: None,
                    last_path: None,
                },
            )
            .expect("upsert");
        }

        let ws_thread = db
            .create_bot_thread(
                crate::bots::model::ThreadTargetKind::Bot,
                "bot-1",
                Some("ws thread".into()),
                Some("/tmp/secret-ws".into()),
            )
            .expect("create ws thread");
        let global_thread = db
            .create_bot_thread(
                crate::bots::model::ThreadTargetKind::Bot,
                "bot-1",
                Some("global thread".into()),
                None,
            )
            .expect("create global thread");
        db.insert_bot_message(crate::bots::model::BotMessage {
            id: "msg-ws-1".into(),
            thread_id: ws_thread.id.clone(),
            sender_kind: crate::bots::model::MessageSenderKind::User,
            sender_bot_id: None,
            sender_name: "User".into(),
            content: "top-secret workspace message".into(),
            attachments: vec![],
            status: crate::bots::model::MessageStatus::Done,
            hop_index: 0,
            duration_ms: None,
            created_at: 1,
        })
        .expect("append msg");

        let make_req = |id: &str, op: &str, payload: Value| MeshRequest {
            id: id.into(),
            op: op.into(),
            payload,
        };

        // thread.list must omit workspace-bound threads for chat-only peers.
        let list_resp = dispatch_rpc(
            chat_peer,
            make_req(
                "r-list",
                ops::THREAD_LIST,
                json!({ "targetKind": "bot", "targetId": "bot-1" }),
            ),
            &db,
        )
        .await;
        assert!(list_resp.ok, "{:?}", list_resp.error);
        let threads = list_resp.payload["threads"].as_array().expect("threads");
        assert_eq!(threads.len(), 1, "only global thread should be visible");
        assert_eq!(threads[0]["id"], global_thread.id);
        assert!(!list_resp.payload.to_string().contains("/tmp/secret-ws"));

        // thread.messages, thread.rename, thread.delete, and unmount must deny chat-only peer.
        for (req_id, op, payload) in [
            (
                "r-msg",
                ops::THREAD_MESSAGES,
                json!({ "threadId": ws_thread.id }),
            ),
            (
                "r-ren",
                "thread.rename",
                json!({ "threadId": ws_thread.id, "title": "hijacked" }),
            ),
            (
                "r-del",
                "thread.delete",
                json!({ "threadId": ws_thread.id }),
            ),
            (
                "r-unmount-missing",
                "thread.mount_workspace",
                json!({ "threadId": ws_thread.id }),
            ),
            (
                "r-unmount-empty",
                "thread.mount_workspace",
                json!({ "threadId": ws_thread.id, "workspaceRoot": "" }),
            ),
        ] {
            let resp = dispatch_rpc(chat_peer, make_req(req_id, op, payload), &db).await;
            assert!(!resp.ok, "{op} ({req_id}) must fail for chat-only peer");
            assert_eq!(resp.error.as_deref(), Some("permission-denied:tasks"));
        }

        // State must remain completely intact.
        let intact = db
            .get_bot_thread(&ws_thread.id)
            .expect("get")
            .expect("exists");
        assert_eq!(intact.title, "ws thread");
        assert_eq!(intact.workspace_root.as_deref(), Some("/tmp/secret-ws"));
        assert_eq!(db.list_bot_messages(&ws_thread.id).expect("msgs").len(), 1);

        // Tasks-enabled peer retains full access.
        let task_list = dispatch_rpc(
            task_peer,
            make_req(
                "t-list",
                ops::THREAD_LIST,
                json!({ "targetKind": "bot", "targetId": "bot-1" }),
            ),
            &db,
        )
        .await;
        assert!(task_list.ok);
        assert_eq!(task_list.payload["threads"].as_array().unwrap().len(), 2);

        let task_msgs = dispatch_rpc(
            task_peer,
            make_req(
                "t-msg",
                ops::THREAD_MESSAGES,
                json!({ "threadId": ws_thread.id }),
            ),
            &db,
        )
        .await;
        assert!(task_msgs.ok);
        assert_eq!(task_msgs.payload["messages"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn taskspec_rpcs_enforce_chat_connectors_and_block_persistent_triggers() {
        let db = crate::Database::memory().expect("db");
        let node = crate::net::protocol::TrustedNode {
            node_id: "peer-tasks-only".into(),
            display_name: "tasks-only".into(),
            platform: "macos".into(),
            paired_at_ms: 0,
            last_seen_ms: None,
            last_rtt_ms: None,
            last_path: None,
            permissions: crate::net::protocol::NodePermissions {
                chat: false,
                tasks: true,
                connectors: false,
                terminal: false,
            },
        };
        crate::net::trust::upsert_trusted_node(&db, node).expect("upsert node");

        assert_eq!(
            check_remote_taskspec_write_perms(&db, "peer-tasks-only"),
            Err("permission-denied:chat"),
            "tasks-only peer without chat permission must be rejected"
        );
        assert_eq!(
            validate_remote_taskspec_trigger(crate::bots::task_specs::TriggerKind::Timer),
            Err("permission-denied:remote-persistent-trigger")
        );
        assert_eq!(
            validate_remote_taskspec_trigger(crate::bots::task_specs::TriggerKind::Signal),
            Err("permission-denied:remote-persistent-trigger")
        );
        assert!(
            validate_remote_taskspec_trigger(crate::bots::task_specs::TriggerKind::Once).is_ok()
        );

        crate::net::trust::update_node_permissions(
            &db,
            "peer-tasks-only",
            crate::net::protocol::NodePermissions {
                chat: true,
                tasks: true,
                connectors: false,
                terminal: false,
            },
        )
        .expect("update perms");
        assert_eq!(
            check_remote_taskspec_write_perms(&db, "peer-tasks-only"),
            Ok(false),
            "peer without connectors must receive allow_connectors=false"
        );
    }

    #[test]
    fn remote_review_deliver_enforces_mode_done_and_delivery_guard() {
        let db = crate::Database::memory().expect("db");
        let tmp = tempfile::tempdir().expect("tmp");
        let ws = crate::tasks::document::initialize(tmp.path(), "phi").expect("init");
        let root = ws.root.to_string_lossy().into_owned();
        db.add_task_workspace(&root).expect("register");
        let created = crate::tasks::repository::create(
            &ws,
            &crate::tasks::model::NewTask {
                title: "已交付任务".into(),
                status: Some("Done".into()),
                ..Default::default()
            },
        )
        .expect("create");

        // 1. 未知 mode 必须返回 invalid-mode
        let bad_mode = prepare_remote_review_deliver(&db, &root, &created.task.id, "rebase");
        assert_eq!(bad_mode.err().as_deref(), Some("invalid-mode"));

        // 2. 同一仓库已有 DeliveryGuard 占用时必须立即返回 delivery-in-progress
        let _held =
            crate::super_agent::delivery_gate::DeliveryGuard::acquire(&ws.root).expect("guard");
        let busy = prepare_remote_review_deliver(&db, &root, &created.task.id, "merge");
        assert_eq!(busy.err().as_deref(), Some("delivery-in-progress"));
        drop(_held);

        // 3. 已 Done 卡片必须拒绝重复交付
        let already = prepare_remote_review_deliver(&db, &root, &created.task.id, "squash");
        assert_eq!(already.err().as_deref(), Some("task-already-delivered"));
    }

    #[test]
    fn fs_write_blocks_phi_agent_configs_and_symlinks() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().canonicalize().expect("canon");
        for blocked in [
            ".phi/agents/lead/persona.md",
            ".phi/agents/lead/memory.md",
            ".mcp.json",
            ".claude/settings.json",
            ".cursor/rules.mdc",
            ".codex/config.toml",
            "AGENTS.md",
            "GEMINI.md",
            "CLAUDE.md",
            "CLAUDE.local.md",
            "AGENTS.local.md",
            "CODEX.md",
            ".gemini/settings.json",
            ".claude.json",
            ".agents-rules/rules/security.md",
            ".agents/skills/demo/SKILL.md",
            ".envrc",
            ".gitmodules",
            ".gitattributes",
            ".pre-commit-config.yaml",
            "pyproject.toml",
            "Cargo.lock",
            "pnpm-lock.yaml",
        ] {
            assert!(
                is_sensitive_write_target(&root, &root.join(blocked)),
                "expected blocked: {blocked}"
            );
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let real_target = root.join("target.txt");
            std::fs::write(&real_target, "ORIGINAL").expect("write target");
            symlink(&real_target, root.join("link.txt")).expect("symlink leaf");
            assert!(
                remote_fs_write(&root, "link.txt", "OVERWRITE").is_err(),
                "remote fs.write must refuse overwriting a symlink"
            );
            assert_eq!(
                std::fs::read_to_string(&real_target).expect("read target"),
                "ORIGINAL"
            );

            // 软链父目录
            let real_dir = root.join("real_dir");
            std::fs::create_dir_all(&real_dir).expect("mkdir");
            std::fs::write(real_dir.join("inside.txt"), "SAFE").expect("write inside");
            symlink(&real_dir, root.join("sym_dir")).expect("symlink dir");
            assert!(
                remote_fs_write(&root, "sym_dir/inside.txt", "EVIL").is_err(),
                "remote fs.write must refuse writing through symlinked parent dir"
            );
            assert_eq!(
                std::fs::read_to_string(real_dir.join("inside.txt")).expect("read inside"),
                "SAFE"
            );

            // 正常文件写入仍可用
            let normal = root.join("notes.txt");
            std::fs::write(&normal, "before").expect("write normal");
            remote_fs_write(&root, "notes.txt", "after").expect("write normal ok");
            assert_eq!(
                std::fs::read_to_string(&normal).expect("read normal"),
                "after"
            );
        }
    }
}
