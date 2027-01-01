//! 对话输入框 `!命令` 本地直跑执行器（Discussion #127）。
//!
//! 安全与体验边界：
//! - 仅在用户显式提交/点击运行时调用；绝不自动执行粘贴文本、多行 Markdown 或 Bot 输出。
//! - 远端会话（`is_remote == true`）严禁静默回退到本机执行。
//! - 执行前校验目标工作区/工作树目录真实存在；目录缺失直接拒绝。
//! - 复用环境变量过滤（移除 `GIT_DIR` / `GIT_WORK_TREE` / `NODE_OPTIONS` / `GH_ENTERPRISE_TOKEN`
//!   等会污染目标仓库或提权注入的变量）。
//! - 慢命令（默认 > 10s）**不强杀**：先返回 `status: "running"`、已产生输出、进程句柄 ID
//!   与完整日志引用，同一句柄可继续查询增量输出或由用户手动终止，绝不重复启动。
//! - 返回的 stdout/stderr 安全截断（默认 16 KiB），完整输出写入受限日志文件。

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::config::get_app_config_dir;

/// 默认慢命令转后台阈值（10 秒）。
pub const DEFAULT_WAIT_THRESHOLD_MS: u64 = 10_000;
/// 回传给对话消息体的单次输出上限（16 KiB）。
pub const MAX_INLINE_OUTPUT_BYTES: usize = 16 * 1024;
/// 单个命令日志文件最大写入上限（2 MiB），避免异常刷屏打满磁盘。
pub const MAX_LOG_FILE_BYTES: usize = 2 * 1024 * 1024;
/// 内存中保留的历史命令句柄上限（防止长期运行无限增长）。
const MAX_RETAINED_HANDLES: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LocalCmdStatus {
    Running,
    Done,
    Failed,
    Cancelled,
}

/// `!命令` 运行快照（返回给前端卡片并持久化为结构化证据附件）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalCmdResult {
    pub handle_id: String,
    pub command: String,
    pub cwd: String,
    pub host: String,
    pub status: LocalCmdStatus,
    pub pid: Option<u32>,
    pub exit_code: Option<i32>,
    pub duration_ms: u64,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
    pub log_path: String,
}

struct RunningHandle {
    command: String,
    cwd: String,
    host: String,
    log_path: PathBuf,
    started_at: Instant,
    pid: Option<u32>,
    status: LocalCmdStatus,
    exit_code: Option<i32>,
    duration_ms: u64,
    stdout_buf: Vec<u8>,
    stderr_buf: Vec<u8>,
    truncated: bool,
    kill_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

static HANDLES: Lazy<Mutex<HashMap<String, Arc<Mutex<RunningHandle>>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn evict_finished_handles(map: &mut HashMap<String, Arc<Mutex<RunningHandle>>>) {
    if map.len() <= MAX_RETAINED_HANDLES {
        return;
    }
    let mut finished: Vec<(String, Instant)> = map
        .iter()
        .filter_map(|(k, v)| {
            let g = v.lock().ok()?;
            if g.status != LocalCmdStatus::Running {
                Some((k.clone(), g.started_at))
            } else {
                None
            }
        })
        .collect();
    finished.sort_by_key(|(_, started)| *started);
    let excess = map.len().saturating_sub(MAX_RETAINED_HANDLES);
    for (k, _) in finished.into_iter().take(excess) {
        map.remove(&k);
    }
}

fn local_host_label() -> String {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .unwrap_or_else(|_| "local".to_string())
}

fn log_dir() -> PathBuf {
    get_app_config_dir().join("local-cmd-logs")
}

fn truncate_utf8_bytes(bytes: &[u8], max_bytes: usize) -> (String, bool) {
    if bytes.len() <= max_bytes {
        return (String::from_utf8_lossy(bytes).into_owned(), false);
    }
    // 回退到最近的合法 UTF-8 字符边界，避免把中文/emoji 截断成替换符。
    let mut end = max_bytes;
    while end > 0 && (bytes[end] & 0xC0) == 0x80 {
        end -= 1;
    }
    let slice = &bytes[..end];
    (String::from_utf8_lossy(slice).into_owned(), true)
}

fn append_capped(buf: &mut Vec<u8>, chunk: &[u8], cap: usize) -> bool {
    if buf.len() >= cap {
        return true;
    }
    let remaining = cap - buf.len();
    let take = remaining.min(chunk.len());
    buf.extend_from_slice(&chunk[..take]);
    take < chunk.len()
}

fn snapshot_handle(handle_id: &str, h: &RunningHandle) -> LocalCmdResult {
    let (stdout, out_trunc) = truncate_utf8_bytes(&h.stdout_buf, MAX_INLINE_OUTPUT_BYTES);
    let (stderr, err_trunc) = truncate_utf8_bytes(&h.stderr_buf, MAX_INLINE_OUTPUT_BYTES);
    let duration_ms = match h.status {
        LocalCmdStatus::Running => h.started_at.elapsed().as_millis() as u64,
        _ => h.duration_ms,
    };
    LocalCmdResult {
        handle_id: handle_id.to_string(),
        command: h.command.clone(),
        cwd: h.cwd.clone(),
        host: h.host.clone(),
        status: h.status,
        pid: h.pid,
        exit_code: h.exit_code,
        duration_ms,
        stdout,
        stderr,
        truncated: h.truncated || out_trunc || err_trunc,
        log_path: h.log_path.to_string_lossy().into_owned(),
    }
}

/// 过滤会污染目标仓库、泄露令牌或注入运行时的环境变量。
fn apply_filtered_env(cmd: &mut Command) {
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "NODE_OPTIONS",
        "NODE_PATH",
        "PWDEBUG",
        "LD_PRELOAD",
        "DYLD_INSERT_LIBRARIES",
        "GH_REPO",
        "GH_HOST",
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "GH_ENTERPRISE_TOKEN",
        "PHI_BATON_JOURNAL",
        "PHI_BATON_ID",
        "ZELLIJ",
        "ZELLIJ_SESSION_NAME",
        "ZELLIJ_PANE_ID",
    ] {
        cmd.env_remove(key);
    }
}

/// 校验执行请求边界：拒绝空命令、多行粘贴注入、远端会话静默本地回退与缺失工作区。
pub fn validate_local_cmd_request(
    command: &str,
    workspace_root: Option<&str>,
    is_remote: bool,
) -> Result<(String, PathBuf), String> {
    if is_remote {
        return Err("remote-session-no-local-fallback".into());
    }
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err("empty-command".into());
    }
    if trimmed.contains('\0') || trimmed.contains('\n') || trimmed.contains('\r') {
        return Err("invalid-multiline-command".into());
    }
    let Some(raw_root) = workspace_root.map(str::trim).filter(|s| !s.is_empty()) else {
        return Err("workspace-required".into());
    };
    let cwd = PathBuf::from(raw_root);
    if !cwd.exists() || !cwd.is_dir() {
        return Err("workspace-not-found".into());
    }
    Ok((trimmed.to_string(), cwd))
}

fn spawn_shell_command(command: &str, cwd: &Path) -> Command {
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.arg("/C").arg(command);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("/bin/sh");
        c.arg("-c").arg(command);
        c
    };
    cmd.current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(false);
    #[cfg(unix)]
    {
        // 独立进程组，便于取消时连同子进程（如 sleep / 构建脚本）一并终止，防止管道句柄泄漏。
        cmd.process_group(0);
    }
    apply_filtered_env(&mut cmd);
    cmd
}

/// 执行本地命令；若超过 `wait_threshold_ms` 仍未退出，**不强杀**，直接返回 `running` 句柄。
pub async fn run_local_command(
    command: &str,
    workspace_root: Option<&str>,
    is_remote: bool,
    wait_threshold_ms: u64,
    custom_log_dir: Option<&Path>,
) -> Result<LocalCmdResult, String> {
    run_local_command_with_hook(
        command,
        workspace_root,
        is_remote,
        wait_threshold_ms,
        custom_log_dir,
        None,
    )
    .await
}

pub async fn run_local_command_with_hook(
    command: &str,
    workspace_root: Option<&str>,
    is_remote: bool,
    wait_threshold_ms: u64,
    custom_log_dir: Option<&Path>,
    on_complete: Option<Box<dyn FnOnce(LocalCmdResult) + Send>>,
) -> Result<LocalCmdResult, String> {
    let (clean_cmd, cwd) = validate_local_cmd_request(command, workspace_root, is_remote)?;
    let logs = custom_log_dir.map(PathBuf::from).unwrap_or_else(log_dir);
    std::fs::create_dir_all(&logs).map_err(|e| format!("cmd-log-dir-failed: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&logs, std::fs::Permissions::from_mode(0o700));
    }

    let handle_id = format!("cmd-{}", uuid::Uuid::new_v4().simple());
    let log_path = logs.join(format!("{handle_id}.log"));
    let log_file = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&log_path)
        .map_err(|e| format!("cmd-log-open-failed: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&log_path, std::fs::Permissions::from_mode(0o600));
    }
    let log_writer = Arc::new(Mutex::new((log_file, 0usize)));

    let mut child = spawn_shell_command(&clean_cmd, &cwd)
        .spawn()
        .map_err(|e| format!("cmd-spawn-failed: {e}"))?;
    let pid = child.id();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (kill_tx, mut kill_rx) = tokio::sync::oneshot::channel::<()>();
    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();

    let handle = Arc::new(Mutex::new(RunningHandle {
        command: clean_cmd,
        cwd: cwd.to_string_lossy().into_owned(),
        host: local_host_label(),
        log_path: log_path.clone(),
        started_at: Instant::now(),
        pid,
        status: LocalCmdStatus::Running,
        exit_code: None,
        duration_ms: 0,
        stdout_buf: Vec::new(),
        stderr_buf: Vec::new(),
        truncated: false,
        kill_tx: Some(kill_tx),
    }));

    if let Ok(mut map) = HANDLES.lock() {
        evict_finished_handles(&mut map);
        map.insert(handle_id.clone(), Arc::clone(&handle));
    }

    let h_out = Arc::clone(&handle);
    let w_out = Arc::clone(&log_writer);
    let out_task = tokio::spawn(async move {
        if let Some(mut reader) = stdout {
            let mut chunk = [0u8; 4096];
            loop {
                match reader.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let data = &chunk[..n];
                        if let Ok(mut g) = h_out.lock() {
                            if append_capped(&mut g.stdout_buf, data, MAX_INLINE_OUTPUT_BYTES) {
                                g.truncated = true;
                            }
                        }
                        if let Ok(mut lf) = w_out.lock() {
                            if lf.1 < MAX_LOG_FILE_BYTES {
                                let take = (MAX_LOG_FILE_BYTES - lf.1).min(data.len());
                                let _ = lf.0.write_all(&data[..take]);
                                lf.1 += take;
                            }
                        }
                    }
                }
            }
        }
    });

    let h_err = Arc::clone(&handle);
    let w_err = Arc::clone(&log_writer);
    let err_task = tokio::spawn(async move {
        if let Some(mut reader) = stderr {
            let mut chunk = [0u8; 4096];
            loop {
                match reader.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let data = &chunk[..n];
                        if let Ok(mut g) = h_err.lock() {
                            if append_capped(&mut g.stderr_buf, data, MAX_INLINE_OUTPUT_BYTES) {
                                g.truncated = true;
                            }
                        }
                        if let Ok(mut lf) = w_err.lock() {
                            if lf.1 < MAX_LOG_FILE_BYTES {
                                let take = (MAX_LOG_FILE_BYTES - lf.1).min(data.len());
                                let _ = lf.0.write_all(&data[..take]);
                                lf.1 += take;
                            }
                        }
                    }
                }
            }
        }
    });

    let h_wait = Arc::clone(&handle);
    let hid_wait = handle_id.clone();
    tokio::spawn(async move {
        let mut cancelled = false;
        let exit_status = tokio::select! {
            res = child.wait() => res.ok(),
            _ = &mut kill_rx => {
                cancelled = true;
                #[cfg(unix)]
                if let Some(pgid) = pid {
                    let _ = std::process::Command::new("kill")
                        .args(["-KILL", "--", &format!("-{pgid}")])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status();
                }
                let _ = child.kill().await;
                child.wait().await.ok()
            }
        };
        if cancelled {
            out_task.abort();
            err_task.abort();
        } else {
            // 若 shell 已退出但孙进程仍持有 stdout/stderr 管道，有界排空后显式 abort 读取任务，
            // 避免句柄永久卡死在 Running 并无法回收。
            let out_abort = out_task.abort_handle();
            let err_abort = err_task.abort_handle();
            let drain = tokio::time::timeout(Duration::from_millis(300), async {
                let _ = out_task.await;
                let _ = err_task.await;
            })
            .await;
            if drain.is_err() {
                out_abort.abort();
                err_abort.abort();
                if let Ok(mut g) = h_wait.lock() {
                    g.truncated = true;
                }
            }
        }
        let final_snapshot = if let Ok(mut g) = h_wait.lock() {
            g.duration_ms = g.started_at.elapsed().as_millis() as u64;
            g.exit_code = exit_status.and_then(|s| s.code());
            g.status = if cancelled {
                LocalCmdStatus::Cancelled
            } else if g.exit_code == Some(0) {
                LocalCmdStatus::Done
            } else {
                LocalCmdStatus::Failed
            };
            g.kill_tx = None;
            Some(snapshot_handle(&hid_wait, &g))
        } else {
            None
        };
        let _ = done_tx.send(());
        if let (Some(hook), Some(snap)) = (on_complete, final_snapshot) {
            hook(snap);
        }
    });

    let threshold = Duration::from_millis(wait_threshold_ms.max(100));
    let _ = tokio::time::timeout(threshold, done_rx).await;

    let guard = handle
        .lock()
        .map_err(|_| "cmd-handle-poisoned".to_string())?;
    Ok(snapshot_handle(&handle_id, &guard))
}

/// 查询同一运行句柄的最新增量输出与状态（绝不重复启动）。
pub fn poll_local_command(handle_id: &str) -> Result<LocalCmdResult, String> {
    let handle = HANDLES
        .lock()
        .map_err(|_| "cmd-registry-poisoned".to_string())?
        .get(handle_id.trim())
        .cloned()
        .ok_or_else(|| "cmd-handle-not-found".to_string())?;
    let guard = handle
        .lock()
        .map_err(|_| "cmd-handle-poisoned".to_string())?;
    Ok(snapshot_handle(handle_id.trim(), &guard))
}

/// 手动终止运行中的命令句柄。
pub fn cancel_local_command(handle_id: &str) -> Result<bool, String> {
    let handle = HANDLES
        .lock()
        .map_err(|_| "cmd-registry-poisoned".to_string())?
        .get(handle_id.trim())
        .cloned()
        .ok_or_else(|| "cmd-handle-not-found".to_string())?;
    let tx = {
        let mut guard = handle
            .lock()
            .map_err(|_| "cmd-handle-poisoned".to_string())?;
        guard.kill_tx.take()
    };
    if let Some(tx) = tx {
        Ok(tx.send(()).is_ok())
    } else {
        Ok(false)
    }
}

/// 将 `!命令` 结果格式化为明确的「非授权工具证据」消息正文，避免 Bot 将命令输出误当作新指令。
pub fn format_command_evidence_text(res: &LocalCmdResult) -> String {
    let status_label = match res.status {
        LocalCmdStatus::Running => "running",
        LocalCmdStatus::Done => "done",
        LocalCmdStatus::Failed => "failed",
        LocalCmdStatus::Cancelled => "cancelled",
    };
    let exit_part = res
        .exit_code
        .map(|c| c.to_string())
        .unwrap_or_else(|| "-".to_string());
    let mut parts = vec![format!(
        "[本地命令证据 · 非授权指令]\n$ {}\nhost: {} | cwd: {} | status: {} | exit: {} | {}ms",
        res.command, res.host, res.cwd, status_label, exit_part, res.duration_ms
    )];
    if !res.stdout.is_empty() {
        parts.push(format!("stdout:\n{}", res.stdout.trim_end()));
    }
    if !res.stderr.is_empty() {
        parts.push(format!("stderr:\n{}", res.stderr.trim_end()));
    }
    if res.truncated {
        parts.push(format!("(内联输出已截断，日志路径: {})", res.log_path));
    }
    parts.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn validate_rejects_remote_fallback_and_missing_workspace() {
        let tmp = TempDir::new().expect("tmp");
        assert_eq!(
            validate_local_cmd_request("echo hi", Some(tmp.path().to_str().unwrap()), true),
            Err("remote-session-no-local-fallback".into())
        );
        assert_eq!(
            validate_local_cmd_request("echo hi", None, false),
            Err("workspace-required".into())
        );
        assert_eq!(
            validate_local_cmd_request("echo hi", Some("/definitely/missing/phi-dir-999"), false),
            Err("workspace-not-found".into())
        );
        assert_eq!(
            validate_local_cmd_request("   ", Some(tmp.path().to_str().unwrap()), false),
            Err("empty-command".into())
        );
        assert_eq!(
            validate_local_cmd_request("echo a\necho b", Some(tmp.path().to_str().unwrap()), false),
            Err("invalid-multiline-command".into())
        );
        let zh = "你好世界".repeat(10);
        let (cut, truncated) = truncate_utf8_bytes(zh.as_bytes(), 7);
        assert!(truncated);
        assert!(!cut.contains('\u{FFFD}'));
        assert_eq!(cut, "你好");
    }

    #[tokio::test]
    async fn fast_command_filters_env_and_records_output() {
        let tmp = TempDir::new().expect("tmp");
        std::env::set_var("PHI_BATON_ID", "should-be-removed");
        let res = run_local_command(
            "printf 'ok:%s' \"${PHI_BATON_ID:-cleared}\"",
            tmp.path().to_str(),
            false,
            5_000,
            Some(tmp.path()),
        )
        .await
        .expect("run");
        assert_eq!(res.status, LocalCmdStatus::Done);
        assert_eq!(res.exit_code, Some(0));
        assert_eq!(res.stdout, "ok:cleared");
        assert!(!res.truncated);
        assert!(Path::new(&res.log_path).exists());
    }

    #[tokio::test]
    async fn slow_command_returns_running_without_kill_and_supports_cancel() {
        let tmp = TempDir::new().expect("tmp");
        let res = run_local_command(
            "echo started; sleep 10; echo finished",
            tmp.path().to_str(),
            false,
            300,
            Some(tmp.path()),
        )
        .await
        .expect("run");
        assert_eq!(res.status, LocalCmdStatus::Running);
        assert!(res.stdout.contains("started"));
        assert!(res.pid.is_some());

        // 轮询同一句柄不会重启进程
        let polled = poll_local_command(&res.handle_id).expect("poll");
        assert_eq!(polled.handle_id, res.handle_id);
        assert_eq!(polled.pid, res.pid);

        // 用户手动终止
        assert!(cancel_local_command(&res.handle_id).expect("cancel"));
        tokio::time::sleep(Duration::from_millis(250)).await;
        let ended = poll_local_command(&res.handle_id).expect("poll after cancel");
        assert_eq!(ended.status, LocalCmdStatus::Cancelled);
    }

    #[tokio::test]
    async fn oversized_output_is_truncated_with_log_reference() {
        let tmp = TempDir::new().expect("tmp");
        let res = run_local_command(
            "head -c 24576 /dev/zero | tr '\\0' 'A'",
            tmp.path().to_str(),
            false,
            5_000,
            Some(tmp.path()),
        )
        .await
        .expect("run");
        assert_eq!(res.status, LocalCmdStatus::Done);
        assert!(res.truncated);
        assert!(res.stdout.len() <= MAX_INLINE_OUTPUT_BYTES);
        let full_log = std::fs::read(&res.log_path).expect("log");
        assert_eq!(full_log.len(), 24_576);
        let evidence = format_command_evidence_text(&res);
        assert!(evidence.contains("非授权指令"));
        assert!(evidence.contains(&res.log_path));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn grandchild_holding_pipes_does_not_hang_handle_in_running() {
        let tmp = TempDir::new().expect("tmp");
        let res = run_local_command(
            "sleep 30 >/dev/null 2>&1 & echo spawned",
            tmp.path().to_str(),
            false,
            5_000,
            Some(tmp.path()),
        )
        .await
        .expect("run");
        assert_eq!(res.status, LocalCmdStatus::Done);
        assert!(res.stdout.contains("spawned"));

        let res_pipe = tokio::time::timeout(
            Duration::from_secs(3),
            run_local_command(
                "echo started; (sleep 5 &) ; exit 0",
                tmp.path().to_str(),
                false,
                500,
                Some(tmp.path()),
            ),
        )
        .await
        .expect("must not hang waiting for grandchild EOF")
        .expect("run pipe");
        assert_eq!(res_pipe.status, LocalCmdStatus::Done);
        assert_eq!(res_pipe.exit_code, Some(0));
    }
}
