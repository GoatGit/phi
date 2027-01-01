//! 跨平台无头子进程后端（G5）：不依赖 Ghostty 或 Zellij，在 macOS / Linux / Windows 上均可运行。
//!
//! 设计要点：
//! 1. 复用 [`crate::terminal::launch::cli`] 与智能体编译出的非交互参数，保持与托管终端 / Zellij 一致。
//! 2. stdout / stderr 合并写入 `<config_dir>/worker-logs/<session_id>.log`，便于事后排障。
//! 3. 后台等待线程在子进程退出后确定性拿到退出码，更新内存表并追加标准格式记录到
//!    `exit_hook` journal，使现有 `reconcile` 结算链路零改动复用。
//! 4. `WorkerRecord.pane_id` 记录子进程 PID；重启后通过 `sysinfo` 探测存活或执行跨重启终止。

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};

use sysinfo::{Pid, ProcessesToUpdate, System};
use tauri::Manager;

use crate::super_agent::model::{DispatchOutcome, DispatchSpec};
use crate::super_agent::store::{WorkerBackend, WorkerRecord};
use crate::super_agent::worker::{WorkerRuntime, WorkerState};

/// 内存中最多保留的已退出子进程状态条数，超限时淘汰最旧记录并记日志。
const MAX_TRACKED_EXITED_PROCESSES: usize = 256;

#[derive(Clone, Debug)]
struct TrackedProcess {
    pid: u32,
    start_time: Option<u64>,
    exited: Option<i32>,
    updated_at: i64,
}

static REGISTRY: OnceLock<Mutex<HashMap<String, TrackedProcess>>> = OnceLock::new();

fn registry() -> &'static Mutex<HashMap<String, TrackedProcess>> {
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) struct ProcessWorker {
    app: tauri::AppHandle,
}

impl ProcessWorker {
    pub(crate) fn new(app: tauri::AppHandle) -> Self {
        Self { app }
    }

    fn record(&self, session_id: &str) -> Option<WorkerRecord> {
        let state = self.app.state::<crate::store::AppState>();
        state.db.worker(session_id).ok().flatten()
    }
}

/// 定位 CLI 可执行文件：先查显式环境变量 `PHI_CLI_<APP>_BIN`（测试/排障用），再查 PATH。
fn resolve_executable(program: &str, app_id: &str) -> Result<PathBuf, String> {
    let env_key = format!(
        "PHI_CLI_{}_BIN",
        app_id.to_ascii_uppercase().replace('-', "_")
    );
    if let Ok(explicit) = std::env::var(&env_key) {
        let path = PathBuf::from(explicit.trim());
        if path.is_file() {
            return Ok(path);
        }
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join(program);
            if candidate.is_file() {
                return Ok(candidate);
            }
            #[cfg(windows)]
            for ext in ["exe", "cmd", "bat"] {
                let with_ext = dir.join(format!("{program}.{ext}"));
                if with_ext.is_file() {
                    return Ok(with_ext);
                }
            }
        }
    }
    Err(format!("cli-not-found:{program}"))
}

fn worker_log_path(log_dir: &Path, session_id: &str) -> Result<PathBuf, String> {
    std::fs::create_dir_all(log_dir).map_err(|error| format!("worker-log-dir:{error}"))?;
    Ok(log_dir.join(format!("{session_id}.log")))
}

/// 将退出码折算到 `exit_hook::journal::parse_line` 认可的 `0..=255` 区间。
fn normalize_exit_code(code: Option<i32>) -> i32 {
    match code {
        Some(value) if (0..=255).contains(&value) => value,
        Some(_) => 1,
        // 信号终止拿不到数字码时记为 143（SIGTERM 惯例），绝不补 0。
        None => 143,
    }
}

/// 追加一条符合 `exit_hook::journal::parse_line` 契约的 5 字段 TAB 退出记录。
fn append_journal(journal: &Path, session_id: &str, exit_code: i32, app_id: &str, cwd: &Path) {
    if let Some(parent) = journal.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(1)
        .max(1);
    let abs_cwd = cwd.canonicalize().unwrap_or_else(|_| cwd.to_path_buf());
    let line = format!(
        "{}\t{}\t{}\t{}\t{}\n",
        session_id,
        exit_code,
        at,
        app_id,
        abs_cwd.to_string_lossy()
    );
    match OpenOptions::new().create(true).append(true).open(journal) {
        Ok(mut file) => {
            if let Err(error) = file.write_all(line.as_bytes()) {
                log::warn!("process worker journal write failed session={session_id}: {error}");
            }
        }
        Err(error) => {
            log::warn!("process worker journal open failed session={session_id}: {error}");
        }
    }
}

fn prune_registry(map: &mut HashMap<String, TrackedProcess>) {
    let exited_count = map.values().filter(|entry| entry.exited.is_some()).count();
    if exited_count <= MAX_TRACKED_EXITED_PROCESSES {
        return;
    }
    let excess = exited_count - MAX_TRACKED_EXITED_PROCESSES;
    let mut exited_keys: Vec<(String, i64)> = map
        .iter()
        .filter_map(|(k, v)| v.exited.map(|_| (k.clone(), v.updated_at)))
        .collect();
    exited_keys.sort_by_key(|(_, updated)| *updated);
    log::warn!(
        "process worker registry exceeded limit ({MAX_TRACKED_EXITED_PROCESSES}), pruning {excess} exited entries"
    );
    for (key, _) in exited_keys.into_iter().take(excess) {
        map.remove(&key);
    }
}

/// 纯进程派发核心（无 Tauri 依赖），方便跨平台集成测试直接覆盖真实子进程生命周期。
#[allow(clippy::too_many_arguments)]
pub(crate) fn spawn_process(
    session_id: &str,
    app_id: &str,
    executable: &Path,
    argv: &[String],
    cwd: &Path,
    log_dir: &Path,
    journal: &Path,
    extra_env: &[(String, String)],
) -> Result<u32, String> {
    if !cwd.is_dir() {
        return Err("invalid-directory".into());
    }
    let log_path = worker_log_path(log_dir, session_id)?;
    let stdout = File::create(&log_path).map_err(|error| format!("worker-log-create:{error}"))?;
    let stderr = stdout
        .try_clone()
        .map_err(|error| format!("worker-log-clone:{error}"))?;

    let mut command = Command::new(executable);
    command
        .args(argv)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout))
        .stderr(Stdio::from(stderr))
        .env("PHI_BATON_ID", session_id)
        .env("PHI_BATON_APP", app_id)
        .env("PHI_BATON_JOURNAL", journal)
        .env("GIT_TERMINAL_PROMPT", "0");
    for (key, value) in extra_env {
        command.env(key, value);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }

    let child = command
        .spawn()
        .map_err(|error| format!("process-spawn-failed:{error}"))?;
    let pid = child.id();
    let start_time = process_start_time(pid);

    if let Ok(mut map) = registry().lock() {
        map.insert(
            session_id.to_string(),
            TrackedProcess {
                pid,
                start_time,
                exited: None,
                updated_at: crate::super_agent::store::now_ms(),
            },
        );
        prune_registry(&mut map);
    }

    let child_slot = std::sync::Arc::new(std::sync::Mutex::new(Some(child)));
    let watcher_child = child_slot.clone();
    let wait_session = session_id.to_string();
    let wait_app = app_id.to_string();
    let wait_cwd = cwd.to_path_buf();
    let wait_journal = journal.to_path_buf();
    if let Err(error) = std::thread::Builder::new()
        .name(format!("phi-worker-{pid}"))
        .spawn(move || {
            let mut child = match watcher_child.lock().ok().and_then(|mut g| g.take()) {
                Some(c) => c,
                None => return,
            };
            let code = match child.wait() {
                Ok(status) => normalize_exit_code(status.code()),
                Err(error) => {
                    log::warn!("process worker wait failed session={wait_session}: {error}");
                    1
                }
            };
            if let Ok(mut map) = registry().lock() {
                map.insert(
                    wait_session.clone(),
                    TrackedProcess {
                        pid,
                        start_time,
                        exited: Some(code),
                        updated_at: crate::super_agent::store::now_ms(),
                    },
                );
                prune_registry(&mut map);
            }
            append_journal(&wait_journal, &wait_session, code, &wait_app, &wait_cwd);
        })
    {
        if let Some(mut child) = child_slot.lock().ok().and_then(|mut g| g.take()) {
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Ok(mut map) = registry().lock() {
            map.remove(session_id);
        }
        return Err(format!("process-watcher-spawn:{error}"));
    }

    Ok(pid)
}

fn process_start_time(pid: u32) -> Option<u64> {
    let mut system = System::new();
    let target = Pid::from_u32(pid);
    system.refresh_processes(ProcessesToUpdate::Some(&[target]), true);
    system.process(target).map(|p| p.start_time())
}

fn pid_alive(pid: u32) -> bool {
    let mut system = System::new();
    let target = Pid::from_u32(pid);
    system.refresh_processes(ProcessesToUpdate::Some(&[target]), true);
    system.process(target).is_some()
}

fn kill_pid(pid: u32, expected_start: Option<u64>) -> Result<(), String> {
    if pid <= 1 || pid == std::process::id() {
        return Err(format!("process-kill-refused:{pid}"));
    }
    let Some(expected) = expected_start else {
        // 缺少可验证的进程启动时间时不盲杀，防 PID 复用误伤无关进程或进程组；
        // 若 PID 仍存活，显式报错，禁止静默 Ok(()) 导致误删归属记录与释放租约。
        if pid_alive(pid) {
            return Err(format!("process-cancel-unverified:{pid}"));
        }
        return Ok(());
    };
    let mut system = System::new();
    let target = Pid::from_u32(pid);
    system.refresh_processes(ProcessesToUpdate::Some(&[target]), true);
    let Some(process) = system.process(target) else {
        return Ok(());
    };
    if process.start_time() != expected {
        return Ok(());
    }
    #[cfg(unix)]
    {
        // 因 spawn_process 建立了独立进程组 (pgid == pid)，向 -pid 发信号可一并回收子孙进程。
        let pgid = format!("-{pid}");
        let _ = Command::new("/bin/kill")
            .args(["-TERM", "--", &pgid])
            .status();
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(300);
        while std::time::Instant::now() < deadline {
            if process_start_time(pid) != Some(expected) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        if process_start_time(pid) == Some(expected) {
            let _ = Command::new("/bin/kill")
                .args(["-KILL", "--", &pgid])
                .status();
            let kill_deadline = std::time::Instant::now() + std::time::Duration::from_millis(200);
            while std::time::Instant::now() < kill_deadline
                && process_start_time(pid) == Some(expected)
            {
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
        }
        if process_start_time(pid) != Some(expected) {
            return Ok(());
        }
    }
    // 兜底前再次核验进程身份防 TOCTOU 复用。
    let mut verify = System::new();
    verify.refresh_processes(ProcessesToUpdate::Some(&[target]), true);
    let Some(live) = verify.process(target) else {
        return Ok(());
    };
    if live.start_time() != expected {
        return Ok(());
    }
    if live.kill() {
        Ok(())
    } else {
        Err(format!("process-kill-failed:{pid}"))
    }
}

pub(crate) fn probe_process(session_id: &str, recorded_pid: Option<u32>) -> WorkerState {
    if let Ok(map) = registry().lock() {
        if let Some(entry) = map.get(session_id) {
            return match entry.exited {
                Some(code) => WorkerState::Exited(code),
                None => {
                    if pid_alive(entry.pid) {
                        WorkerState::Alive
                    } else {
                        WorkerState::Unknown
                    }
                }
            };
        }
    }
    if let Some(pid) = recorded_pid {
        if pid_alive(pid) {
            return WorkerState::Alive;
        }
    }
    WorkerState::Unknown
}

pub(crate) fn cancel_process(session_id: &str, recorded_pid: Option<u32>) -> Result<(), String> {
    let tracked = registry()
        .lock()
        .ok()
        .and_then(|map| map.get(session_id).cloned());
    let (pid, expected_start) = match tracked {
        Some(entry) => {
            if entry.exited.is_some() {
                return Ok(());
            }
            (Some(entry.pid), entry.start_time)
        }
        None => (recorded_pid, None),
    };
    if let Some(pid) = pid {
        kill_pid(pid, expected_start)?;
    }
    Ok(())
}

impl WorkerRuntime for ProcessWorker {
    fn dispatch(&self, spec: &DispatchSpec) -> Result<DispatchOutcome, String> {
        crate::terminal::is_cli_app(&spec.app_id)?;
        let (program, fixed_args) = crate::terminal::launch::cli(&spec.app_id)
            .ok_or_else(|| "unsupported-app".to_string())?;
        let executable = resolve_executable(program, &spec.app_id)?;
        let raw_args = spec.agent.launch_arguments_with(
            &spec.file,
            spec.session.as_deref(),
            spec.memory.as_deref(),
        );
        let parsed = shlex::split(&raw_args).ok_or_else(|| "invalid-arguments".to_string())?;
        let mut argv: Vec<String> = fixed_args.iter().map(|s| (*s).to_string()).collect();
        if spec.app_id == "antigravity" {
            argv.push("--add-dir".to_string());
            argv.push(spec.workdir().to_string());
        }
        argv.extend(parsed);

        let session_id = uuid::Uuid::new_v4().to_string();
        let log_dir = crate::config::get_app_config_dir().join("worker-logs");
        let journal = crate::exit_hook::journal_path();
        let extra_env = crate::terminal::antigravity_launch_env(&self.app, &spec.app_id);
        let pid = spawn_process(
            &session_id,
            &spec.app_id,
            &executable,
            &argv,
            Path::new(spec.workdir()),
            &log_dir,
            &journal,
            &extra_env,
        )?;

        let record = WorkerRecord {
            session_id: session_id.clone(),
            root: spec.root.clone(),
            task_id: spec.task_id.clone(),
            backend: WorkerBackend::Process,
            session_name: None,
            pane_id: Some(pid.to_string()),
            app_id: spec.app_id.clone(),
            created_at: crate::super_agent::store::now_ms(),
        };
        let state = self.app.state::<crate::store::AppState>();
        if let Err(error) = state.db.put_worker(&record) {
            log::error!(
                "process worker record failed task={}: {error}",
                spec.task_id
            );
            let _ = cancel_process(&session_id, Some(pid));
            return Err(format!("worker-record-failed:{error}"));
        }
        Ok(DispatchOutcome::new(session_id, WorkerBackend::Process))
    }

    fn cancel(&self, session_id: &str) -> Result<(), String> {
        let recorded_pid = self
            .record(session_id)
            .and_then(|r| r.pane_id)
            .and_then(|raw| raw.parse::<u32>().ok());
        cancel_process(session_id, recorded_pid)?;
        let state = self.app.state::<crate::store::AppState>();
        let _ = state.db.delete_worker(session_id);
        Ok(())
    }

    fn probe(&self, session_id: &str) -> WorkerState {
        let recorded_pid = self
            .record(session_id)
            .and_then(|r| r.pane_id)
            .and_then(|raw| raw.parse::<u32>().ok());
        probe_process(session_id, recorded_pid)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[cfg(unix)]
    #[test]
    fn process_worker_captures_logs_exit_code_and_writes_journal() {
        let temp = tempfile::tempdir().expect("tempdir");
        let log_dir = temp.path().join("logs");
        let journal = temp.path().join("journal.log");
        let session_id = uuid::Uuid::new_v4().to_string();

        let pid = spawn_process(
            &session_id,
            "codex",
            Path::new("/bin/sh"),
            &[
                "-c".into(),
                "echo \"hello worker $GEMINI_API_KEY\" && exit 3".into(),
            ],
            temp.path(),
            &log_dir,
            &journal,
            &[("GEMINI_API_KEY".into(), "demo-key".into())],
        )
        .expect("spawn");
        assert!(pid > 0);

        let deadline = Instant::now() + Duration::from_secs(5);
        let mut final_state = WorkerState::Unknown;
        while Instant::now() < deadline {
            final_state = probe_process(&session_id, Some(pid));
            if matches!(final_state, WorkerState::Exited(_)) {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(final_state, WorkerState::Exited(3));

        let log_text =
            std::fs::read_to_string(log_dir.join(format!("{session_id}.log"))).expect("log");
        assert!(log_text.contains("hello worker demo-key"), "{log_text}");

        let exit = crate::exit_hook::journal::last_exit(&journal, &session_id)
            .expect("journal entry must parse cleanly");
        assert_eq!(exit.exit_code, 3);
        assert_eq!(exit.app_id, "codex");
    }

    #[cfg(unix)]
    #[test]
    fn process_worker_can_cancel_a_running_process() {
        let temp = tempfile::tempdir().expect("tempdir");
        let log_dir = temp.path().join("logs");
        let journal = temp.path().join("journal.log");
        let session_id = uuid::Uuid::new_v4().to_string();

        let pid = spawn_process(
            &session_id,
            "claude",
            Path::new("/bin/sh"),
            &["-c".into(), "sleep 30".into()],
            temp.path(),
            &log_dir,
            &journal,
            &[],
        )
        .expect("spawn");
        assert_eq!(probe_process(&session_id, Some(pid)), WorkerState::Alive);

        cancel_process(&session_id, Some(pid)).expect("cancel");
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if matches!(
                probe_process(&session_id, Some(pid)),
                WorkerState::Exited(_)
            ) {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(
            matches!(probe_process(&session_id, Some(pid)), WorkerState::Exited(code) if code != 0),
            "被终止的子进程不能被当成 0 退出码"
        );
    }

    #[cfg(unix)]
    #[test]
    fn cancel_process_refuses_silent_noop_when_untracked_pid_is_alive() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "sleep 30"])
            .spawn()
            .expect("spawn sleep");
        let pid = child.id();
        let err = cancel_process("untracked-after-restart", Some(pid))
            .expect_err("unverified live PID must return error instead of silent Ok");
        let _ = child.kill();
        let _ = child.wait();
        assert!(
            err.contains("process-cancel-unverified"),
            "unexpected error: {err}"
        );
    }
}
