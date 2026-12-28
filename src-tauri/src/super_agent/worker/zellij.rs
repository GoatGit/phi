//! zellij 后端：后台 worker 放进一个共享 session，一个 worker 一个 pane。
//!
//! 为什么是「一个 session 多个 pane」而不是「一个 worker 一个 session」：
//! 每个 zellij session 都有自己的 server 常驻（实测单 pane 空会话约 90MB），
//! 按 session 分会随任务数线性涨；共享一个 session 只多一个 server。
//!
//! 三条边界写死在实现里：
//!
//! 1. **只认 `phi-` 前缀**：用户自己的 zellij session 用同样的 socket 目录时
//!    也不会被误杀，实现里没有 `kill-all-sessions` 这条路。
//! 2. **退出码有两份**：`worker.sh` 写 journal（唯一事实），pane 自己的
//!    `exit_status` 是旁证。journal 没写成功时还有的看。
//! 3. **不落回 shell**：pane 跟着 CLI 结束，否则 worker 会永远看起来在跑。

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::{Command, Stdio};

use tauri::Manager;

use crate::super_agent::model::{DispatchOutcome, DispatchSpec};
use crate::super_agent::store::{WorkerBackend, WorkerRecord};
use crate::super_agent::worker::{ViewerPlan, WorkerRuntime, WorkerState};

/// 旧版共享 session 名（兼容存量未结束的 worker 记录）。
pub(crate) const SESSION: &str = "phi-workers";
/// 新版每 worker 独占 session 前缀：严格以 `phi-` 开头，避免误碰用户自己的 session。
pub(crate) const WORKER_SESSION_PREFIX: &str = "phi-w-";
/// 覆盖 zellij 可执行文件（开发与排障用）。
const BINARY_ENV: &str = "PHI_ZELLIJ_BIN";
/// 随包分发时与主程序放在一起的那个名字。
const BINARY_NAME: &str = "zellij";
/// 启动等待：`attach --create-background` 返回后 server 还没登记完的窗口。
const READY_ATTEMPTS: usize = 40;
const READY_INTERVAL: std::time::Duration = std::time::Duration::from_millis(50);
/// 建会话用的最小布局：一个终端 pane，没有 tab 栏、没有状态栏。
///
/// 这不是审美选择：worker 的 session 是后台工作区，不是给人浏览的界面；
/// 默认布局还会额外塞一个「Welcome to Zellij」浮层，那东西会跟着 attach 出现。
const LAYOUT: &str = "layout { pane; }";
/// 默认布局里那个教程浮层的标题，建完会话要关掉它。
const WELCOME_TITLE: &str = "Welcome to Zellij";

/// 我们自己的 zellij 配置：去掉一切「zellij 界面」，只留终端里的程序。
///
/// 这不是审美选择，是体验差异的来源：后台 worker 是 `codex exec` 这类命令行，
/// 用户熟悉的是它自己的输出。默认的 zellij 会在外面套一圈 pane 标题、状态栏，
/// 并把按键先给 zellij 自己的模式——看起来就不是同一个东西了。
///
/// - `pane_frames false`：不画 pane 边框与标题；
/// - `simplified_ui true`：插件类 UI 用简版字形；
/// - `default_mode "locked"`：按键直接交给前台程序，不再先被 zellij 截一层；
/// - `mouse_mode true`：锁定的是键盘，滚轮与复制照旧；
/// - `scroll_buffer_size`：agent 的长输出要能往回翻。
const CONFIG: &str = "\
simplified_ui true
show_startup_tips false
show_release_notes false
pane_frames false
pane_frame_style \"none\"
default_mode \"locked\"
mouse_mode true
scroll_buffer_size 100000
copy_command \"pbcopy\"
";

pub(crate) struct ZellijWorkers {
    app: tauri::AppHandle,
    binary: PathBuf,
}

impl ZellijWorkers {
    /// 找一个能用的 zellij。三种来源按「越靠内越可信」排：显式指定、随包分发、
    /// 系统 PATH——用户自己装的版本也能跑，只是我们不为它的版本变化负责。
    pub(crate) fn detect(app: &tauri::AppHandle) -> Option<Self> {
        let binary = binary_candidates()
            .into_iter()
            .find(|path| path.is_file())?;
        Some(Self {
            app: app.clone(),
            binary,
        })
    }

    fn root_dir(&self) -> PathBuf {
        crate::config::get_app_config_dir().join("zellij")
    }

    fn config_dir(&self) -> PathBuf {
        self.root_dir().join("config")
    }

    fn data_dir(&self) -> PathBuf {
        self.root_dir().join("data")
    }

    fn socket_dir(&self) -> PathBuf {
        self.root_dir().join("socket")
    }

    /// 把我们的配置写下去。内容变了就覆盖：升级要能生效，不然只能靠用户手动删。
    fn ensure_config(&self) -> Result<PathBuf, String> {
        let directory = self.config_dir();
        std::fs::create_dir_all(&directory).map_err(|e| format!("zellij-config-dir:{e}"))?;
        let path = directory.join("config.kdl");
        let current = std::fs::read_to_string(&path).ok();
        if current.as_deref() != Some(CONFIG) {
            let tmp = directory.join(format!(
                "config.kdl.{}.{}.tmp",
                std::process::id(),
                uuid::Uuid::new_v4()
            ));
            std::fs::write(&tmp, CONFIG).map_err(|e| format!("zellij-config-write:{e}"))?;
            if let Err(e) = std::fs::rename(&tmp, &path) {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("zellij-config-write:{e}"));
            }
        }
        Ok(directory)
    }

    /// 一个配好隔离的客户端命令。
    ///
    /// 隔离要干净到「用户在 phi 里再开 zellij 也不串」：socket 目录、配置、
    /// 插件目录各归各的；同时把 `ZELLIJ*` 变量摘掉——phi 自己常常就跑在
    /// zellij 里，那些变量会让客户端去连**外面**那个 session。
    fn client(&self) -> Result<Command, String> {
        let config = self.ensure_config()?;
        let data = self.data_dir();
        let socket = self.socket_dir();
        let cache = self.root_dir().join("cache");
        std::fs::create_dir_all(&data).map_err(|e| format!("zellij-data-dir:{e}"))?;
        std::fs::create_dir_all(&socket).map_err(|e| format!("zellij-socket-dir:{e}"))?;
        std::fs::create_dir_all(&cache).map_err(|e| format!("zellij-cache-dir:{e}"))?;
        let mut command = Command::new(&self.binary);
        command
            .arg("--config-dir")
            .arg(&config)
            .arg("--data-dir")
            .arg(&data)
            .env("ZELLIJ_SOCKET_DIR", &socket)
            .env("ZELLIJ_CACHE_DIR", &cache)
            .env("XDG_CACHE_HOME", &cache)
            .env("TERM", "xterm-256color")
            .env("COLORTERM", "truecolor")
            .env_remove("ZELLIJ")
            .env_remove("ZELLIJ_SESSION_NAME")
            .env_remove("ZELLIJ_PANE_ID")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        Ok(command)
    }

    fn run_command(&self, mut command: Command) -> Result<std::process::Output, String> {
        let mut child = command.spawn().map_err(|e| format!("zellij-spawn:{e}"))?;
        let mut out_pipe = child.stdout.take();
        let mut err_pipe = child.stderr.take();
        let out_t = std::thread::spawn(move || {
            let mut v = Vec::new();
            if let Some(ref mut p) = out_pipe {
                let _ = std::io::Read::read_to_end(p, &mut v);
            }
            v
        });
        let err_t = std::thread::spawn(move || {
            let mut v = Vec::new();
            if let Some(ref mut p) = err_pipe {
                let _ = std::io::Read::read_to_end(p, &mut v);
            }
            v
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        let status = loop {
            match child.try_wait().map_err(|e| format!("zellij-wait:{e}"))? {
                Some(s) => break s,
                None if std::time::Instant::now() >= deadline => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("zellij-timeout".into());
                }
                None => std::thread::sleep(std::time::Duration::from_millis(25)),
            }
        };
        Ok(std::process::Output {
            status,
            stdout: out_t.join().unwrap_or_default(),
            stderr: err_t.join().unwrap_or_default(),
        })
    }

    fn run(&self, args: &[&str]) -> Result<std::process::Output, String> {
        let mut command = self.client()?;
        command.args(args);
        self.run_command(command)
    }

    /// 会话是不是**真在跑**。
    ///
    /// 这里不能用 `list-sessions`：它把「可以复活的历史会话」也列出来，
    /// 机器重启后 `phi-workers` 会以 `EXITED - attach to resurrect` 的身份出现，
    /// 拿它当「还在」会让第一次派发直接撞上 "There is no active session"。
    /// 同时注意 zellij 0.46.0 在**别的**会话存在时，对不存在的 `--session` 执行
    /// `action list-panes -a -j` 会**返回退出码 0**，把提示写到 stderr、把其它会话列表
    /// 写到 stdout！因此必须同时校验 stderr 不含会话缺失文案且 stdout 是合法 JSON。
    fn session_active_in(&self, session: &str) -> bool {
        matches!(self.panes_in(session), Ok(_))
    }

    fn panes_in(&self, session: &str) -> Result<Vec<PaneState>, String> {
        let output = self.run(&["--session", session, "action", "list-panes", "-a", "-j"])?;
        let stderr = String::from_utf8_lossy(&output.stderr);
        if is_session_missing_stderr(&stderr) {
            return Err("zellij-session-missing".into());
        }
        if !output.status.success() {
            if stderr.to_ascii_lowercase().contains("not found") {
                return Err("zellij-session-missing".into());
            }
            return Err(format!("zellij-list-panes-failed:{}", stderr.trim()));
        }
        parse_panes(&String::from_utf8_lossy(&output.stdout))
    }

    /// 保证指定 session 在。已经在了就什么都不做（不会抢用户当前的界面）。
    fn ensure_session_in(&self, session: &str) -> Result<(), String> {
        if self.session_active_in(session) {
            return Ok(());
        }
        // 上一次运行留下的会话元数据会被当成「可复活会话」：直接 attach 会把
        // 一堆早就结束的 pane 接回来。先删干净再建。`delete-session` 在会话
        // 还活着时会被拒绝（要求 --force），所以这一步不会误杀正在跑的 worker。
        let _ = self.run(&["delete-session", session]);
        let output = self.run(&[
            "--layout-string",
            LAYOUT,
            "attach",
            "--create-background",
            session,
        ])?;
        if !output.status.success() {
            let reason = String::from_utf8_lossy(&output.stderr);
            return Err(format!("zellij-create-failed:{}", reason.trim()));
        }
        for _ in 0..READY_ATTEMPTS {
            if self.session_active_in(session) {
                self.close_welcome_panes_in(session);
                return Ok(());
            }
            std::thread::sleep(READY_INTERVAL);
        }
        Err("zellij-session-missing".into())
    }

    /// 关掉默认布局自带的教程浮层。它是给人第一次用 zellij 时看的，
    /// 在 phi 的 worker 会话里只会挡住 attach 之后的画面。
    fn close_welcome_panes_in(&self, session: &str) {
        let Ok(output) = self.run(&["--session", session, "action", "list-panes", "-a", "-j"])
        else {
            return;
        };
        for pane in welcome_panes(&String::from_utf8_lossy(&output.stdout)) {
            let _ = self.run(&[
                "--session",
                session,
                "action",
                "close-pane",
                "--pane-id",
                &pane,
            ]);
        }
    }

    fn tab_is_fullscreen(&self, session: &str, tab_id: u64) -> Option<bool> {
        let output = self
            .run(&["--session", session, "action", "list-tabs", "-a", "-j"])
            .ok()?;
        let stderr = String::from_utf8_lossy(&output.stderr);
        if !output.status.success() || is_session_missing_stderr(&stderr) {
            return None;
        }
        parse_tab_fullscreen(&String::from_utf8_lossy(&output.stdout), tab_id)
    }

    fn kill_worker_session(&self, session: &str) -> Result<(), String> {
        // 安全硬护栏：绝不允许 kill 非 `phi-w-` 前缀的会话（保护用户自己的 zellij）。
        if !is_worker_session(session) {
            return Err(format!("refuse-kill-non-worker-session:{session}"));
        }
        let output = self.run(&["kill-session", session])?;
        if !output.status.success() {
            let reason = String::from_utf8_lossy(&output.stderr);
            let lower = reason.to_ascii_lowercase();
            if !lower.contains("not found") && !lower.contains("no active session") {
                return Err(format!("zellij-kill-session-failed:{}", reason.trim()));
            }
        }
        let _ = self.run(&["delete-session", session]);
        Ok(())
    }

    fn record(&self, session_id: &str) -> Option<WorkerRecord> {
        let state = self.app.state::<crate::store::AppState>();
        state.db.worker(session_id).ok().flatten()
    }
}

impl WorkerRuntime for ZellijWorkers {
    fn dispatch(&self, spec: &DispatchSpec) -> Result<DispatchOutcome, String> {
        crate::terminal::is_cli_app(&spec.app_id)?;
        let session_id = uuid::Uuid::new_v4().to_string();
        let journal = crate::exit_hook::journal_path();
        // 与托管终端同一句话、同一份参数：两条入口不能各说一套。
        let base_args = spec.agent.launch_arguments_with(
            &spec.file,
            spec.session.as_deref(),
            spec.memory.as_deref(),
        );
        let arguments = if spec.app_id.eq_ignore_ascii_case("antigravity") {
            let dir =
                shlex::try_quote(spec.workdir()).map_err(|_| "invalid-directory".to_string())?;
            format!("--add-dir {dir} {base_args}")
        } else {
            base_args
        };
        let extra_env = crate::terminal::antigravity_launch_env(&self.app, &spec.app_id);
        let launch = crate::terminal::prepare_worker(
            &spec.app_id,
            // pane 开在 worker 的工作树里（R-WT-2），不是用户工作区。
            spec.workdir(),
            &arguments,
            crate::terminal::ExitHookEnv {
                terminal_id: &session_id,
                journal: &journal,
            },
            extra_env,
        )?;

        // 结束了的独占 worker 会话保守清理：只动已退出的 `phi-w-*`，保留最近 8 个。
        self.prune_finished_sessions(8);
        let name = pane_name(&spec.app_id, &spec.task_id);
        let session_name = worker_session_name(&spec.task_id, &session_id);
        // 每个新 worker 独占一个 zellij session（单 tab 单无框 pane）：
        // 彻底规避 zellij 0.46.0 在共享 session 下的 6x6 重叠、0 客户端 new-tab
        // 静默失败、CLIENT_ID 焦点错位、以及 focus-pane-id 自动退出全屏等问题。
        let pane_id =
            self.dispatch_in_isolated_session(&session_name, &name, &launch.cwd, &launch.argv)?;

        let record = WorkerRecord {
            session_id: session_id.clone(),
            root: spec.root.clone(),
            task_id: spec.task_id.clone(),
            backend: WorkerBackend::Zellij,
            session_name: Some(session_name.clone()),
            pane_id: Some(pane_id.clone()),
            app_id: spec.app_id.clone(),
            created_at: crate::super_agent::store::now_ms(),
        };
        let state = self.app.state::<crate::store::AppState>();
        if let Err(error) = state.db.put_worker(&record) {
            // 归属写不下去就别留一个没人认领的会话。
            log::error!("router worker record failed task={}: {error}", spec.task_id);
            let _ = self.kill_worker_session(&session_name);
            return Err(format!("worker-record-failed:{error}"));
        }
        Ok(DispatchOutcome::new(session_id, WorkerBackend::Zellij))
    }

    fn cancel(&self, session_id: &str) -> Result<(), String> {
        let Some(record) = self.record(session_id) else {
            return Ok(());
        };
        let session = record.session_name.as_deref().unwrap_or(SESSION);
        if is_worker_session(session) {
            self.kill_worker_session(session)?;
        } else if let Some(pane) = record.pane_id.as_deref() {
            self.close_pane(pane)?;
        }
        let state = self.app.state::<crate::store::AppState>();
        let _ = state.db.delete_worker(session_id);
        Ok(())
    }

    fn probe(&self, session_id: &str) -> WorkerState {
        let Some(record) = self.record(session_id) else {
            return WorkerState::Unknown;
        };
        let Some(pane) = record.pane_id.as_deref() else {
            return WorkerState::Unknown;
        };
        let session = record.session_name.as_deref().unwrap_or(SESSION);
        match self.panes_in(session) {
            Ok(panes) => match panes.iter().find(|state| state.pane_id == pane) {
                // pane 已经不在了：停了，但没有退出码。
                None => WorkerState::Unknown,
                // exited 但没有退出码时不能补个 0：调用方会把它当成「跑成功了」，
                // 一条真实的失败就变成完成。缺数就如实说不知道，交给 journal 判。
                Some(state) if state.exited => match state.exit_status {
                    Some(code) => WorkerState::Exited(code),
                    None => {
                        log::debug!("router probe exited pane without status pane={pane}");
                        WorkerState::Unknown
                    }
                },
                // held：命令结束了、pane 还留着（zellij 在我们没拿退出码时会这样）。
                // 它是「停了但没数」，交给 journal 去判，不要当成还在跑。
                Some(state) if state.held => WorkerState::Unknown,
                Some(_) => WorkerState::Alive,
            },
            Err(error) => {
                log::debug!("router probe failed session={session_id}: {error}");
                WorkerState::Unknown
            }
        }
    }

    fn viewer(&self, session_id: &str) -> Result<Option<ViewerPlan>, String> {
        let Some(record) = self.record(session_id) else {
            return Ok(None);
        };
        let Some(pane) = record.pane_id.as_deref() else {
            return Ok(None);
        };
        let session = record.session_name.as_deref().unwrap_or(SESSION);
        // 这个 worker 的 pane 已经不在了：不能把人挂到同一个 session 里**别的**
        // worker 的画面上，那样标题写着 A、里面演的是 B。
        let panes = match self.panes_in(session) {
            Ok(list) => list,
            Err(err) if err == "zellij-session-missing" => return Ok(None),
            Err(err) => return Err(err),
        };
        let Some(target) = panes.iter().find(|state| state.pane_id == pane) else {
            log::debug!("router viewer: pane already gone session={session} pane={pane}");
            return Ok(None);
        };
        if is_worker_session(session) {
            // 新版独占会话只有这一块 pane，无需切 tab / 全屏竞态；确保无框并隐藏 bars。
            let _ = self.run(&[
                "--session",
                session,
                "action",
                "set-pane-borderless",
                "--pane-id",
                pane,
                "--borderless",
            ]);
            let _ = self.run(&["--session", session, "action", "hide-bars"]);
        } else {
            // 兼容旧版共享 `phi-workers` 会话：先切 tab 并聚焦目标 pane。
            if let Some(tab_id) = target.tab_id {
                let tab_str = tab_id.to_string();
                let switched =
                    self.run(&["--session", session, "action", "go-to-tab-by-id", &tab_str])?;
                if !switched.status.success() {
                    let reason = String::from_utf8_lossy(&switched.stderr);
                    log::debug!(
                        "router viewer: switch tab failed tab={tab_id}: {}",
                        reason.trim()
                    );
                }
            }
            let focused = self.run(&["--session", session, "action", "focus-pane-id", pane])?;
            if !focused.status.success() {
                let reason = String::from_utf8_lossy(&focused.stderr);
                log::debug!("router viewer: focus failed pane={pane}: {}", reason.trim());
                return Ok(None);
            }
            // 实测 zellij 0.46.0：`focus-pane-id` 会把所在 tab 的全屏状态自动关掉，
            // 所以必须在聚焦**之后**重新查询，并用 `--pane-id` 精确全屏目标 pane。
            let shared_tab = target
                .tab_id
                .is_some_and(|tid| panes.iter().filter(|p| p.tab_id == Some(tid)).count() > 1);
            if shared_tab {
                let after = match self.panes_in(session) {
                    Ok(list) => list,
                    Err(err) if err == "zellij-session-missing" => return Ok(None),
                    Err(err) => return Err(err),
                };
                let target_fs = after
                    .iter()
                    .find(|p| p.pane_id == pane)
                    .map(|p| p.is_fullscreen)
                    .unwrap_or(false);
                let tab_fs = target
                    .tab_id
                    .and_then(|tid| self.tab_is_fullscreen(session, tid))
                    .unwrap_or(target_fs);
                if !target_fs || !tab_fs {
                    let _ = self.run(&[
                        "--session",
                        session,
                        "action",
                        "toggle-fullscreen",
                        "--pane-id",
                        pane,
                    ]);
                }
                let _ = self.run(&[
                    "--session",
                    session,
                    "action",
                    "set-pane-borderless",
                    "--pane-id",
                    pane,
                    "--borderless",
                ]);
                let _ = self.run(&["--session", session, "action", "hide-bars"]);
            }
        }
        let config = self.ensure_config()?;
        let mut environment = BTreeMap::new();
        environment.insert(
            "ZELLIJ_SOCKET_DIR".to_string(),
            self.socket_dir().to_string_lossy().into_owned(),
        );
        environment.insert("TERM".to_string(), "xterm-256color".to_string());
        environment.insert("COLORTERM".to_string(), "truecolor".to_string());
        let mut argv = vec![self.binary.to_string_lossy().into_owned()];
        for arg in [
            "--config-dir",
            &config.to_string_lossy(),
            "--data-dir",
            &self.data_dir().to_string_lossy(),
            "attach",
            session,
        ] {
            argv.push(arg.to_string());
        }
        Ok(Some(ViewerPlan {
            app_id: record.app_id.clone(),
            title: format!("zellij · {}", record.task_id),
            cwd: viewer_cwd(&record.root, &crate::config::get_app_config_dir()),
            argv,
            environment,
            // 查看器只是旁路：界面的状态跟着 worker 走，不跟着这个窗格走。
            worker_session: record.session_id.clone(),
        }))
    }
}

impl ZellijWorkers {
    fn dispatch_in_isolated_session(
        &self,
        session: &str,
        name: &str,
        cwd: &std::path::Path,
        argv: &[String],
    ) -> Result<String, String> {
        self.ensure_session_in(session)?;
        let mut last_err = String::from("empty-pane-list");
        let initial_pane = (0..READY_ATTEMPTS).find_map(|_| {
            match self.panes_in(session) {
                Ok(panes) => {
                    if let Some(first) = panes.first() {
                        return Some(first.pane_id.clone());
                    }
                    last_err = "empty-pane-list".into();
                }
                Err(err) => {
                    last_err = err;
                }
            }
            std::thread::sleep(READY_INTERVAL);
            None
        });
        let Some(initial_pane) = initial_pane else {
            log::warn!("router zellij initial pane missing session={session} last_err={last_err}");
            let _ = self.kill_worker_session(session);
            return Err("zellij-initial-pane-missing".into());
        };
        let mut command = self.client()?;
        command
            .arg("--session")
            .arg(session)
            .args([
                "action",
                "new-pane",
                "--in-place",
                "--close-replaced-pane",
                "--pane-id",
                &initial_pane,
                "--borderless",
                "true",
                "--name",
                name,
                "--cwd",
            ])
            .arg(cwd)
            .arg("--")
            .args(argv);
        let output = match self.run_command(command) {
            Ok(out) => out,
            Err(err) => {
                let _ = self.kill_worker_session(session);
                return Err(err);
            }
        };
        if !output.status.success() {
            let reason = String::from_utf8_lossy(&output.stderr);
            let _ = self.kill_worker_session(session);
            return Err(format!("zellij-new-pane-failed:{}", reason.trim()));
        }
        match parse_pane_id(&String::from_utf8_lossy(&output.stdout)) {
            Ok(id) => Ok(id),
            Err(err) => {
                // 实测 zellij 0.46.0 在冷启动会话上执行 `new-pane --in-place` 时，
                // 偶尔会返回退出码 0 但 stdout 为空，实际新 pane 已经建起并开始执行。
                // 先回查 `list-panes` 捞回真实 pane id，避免误判失败并强杀刚起好的会话。
                let stdout = String::from_utf8_lossy(&output.stdout);
                for _ in 0..20 {
                    if let Ok(panes) = self.panes_in(session) {
                        if let Some(recovered) = recover_pane_id(&stdout, &panes, &initial_pane) {
                            log::warn!(
                                "router zellij new-pane returned unparseable stdout ({err}), recovered pane={recovered} session={session}"
                            );
                            return Ok(recovered);
                        }
                    }
                    std::thread::sleep(READY_INTERVAL);
                }
                let _ = self.kill_worker_session(session);
                Err(err)
            }
        }
    }

    /// 清理已结束的独占 `phi-w-*` 会话，仅保留最近 `keep` 个供回看输出。
    /// 绝不触碰非 `phi-w-` 前缀的会话，也绝不杀仍在运行中的 worker。
    fn prune_finished_sessions(&self, keep: usize) {
        let Ok(output) = self.run(&["list-sessions", "-n", "-s"]) else {
            return;
        };
        if !output.status.success() {
            return;
        }
        let sessions = parse_worker_sessions(&String::from_utf8_lossy(&output.stdout));
        let mut finished: Vec<String> = Vec::new();
        for session in sessions {
            match self.panes_in(&session) {
                Ok(panes) => {
                    // 空会话可能正处于 dispatch 冷启动窗口，不能强杀。
                    if !panes.is_empty() && panes.iter().all(|p| p.exited || p.held) {
                        finished.push(session);
                    }
                }
                Err(err) if err == "zellij-session-missing" => {
                    // 仅确认无活跃 server 时视为已退出待复活的元数据。
                    finished.push(session);
                }
                Err(err) => {
                    log::debug!("router prune skip session {session}: {err}");
                }
            }
        }
        if finished.len() <= keep {
            return;
        }
        // `list-sessions -n -s` 默认按创建顺序升序排列：先清理最老的。
        let excess = finished.len() - keep;
        for session in finished.into_iter().take(excess) {
            if let Err(error) = self.kill_worker_session(&session) {
                log::debug!("router prune worker session {session} failed: {error}");
            }
        }
    }

    fn close_tab(&self, tab_id: u64) -> Result<(), String> {
        if !self.session_active_in(SESSION) {
            return Ok(());
        }
        let tab_str = tab_id.to_string();
        let output = self.run(&["--session", SESSION, "action", "close-tab-by-id", &tab_str])?;
        if output.status.success() {
            return Ok(());
        }
        let reason = String::from_utf8_lossy(&output.stderr);
        let lower = reason.to_ascii_lowercase();
        if lower.contains("no active session")
            || lower.contains("session not found")
            || lower.contains("tab not found")
            || lower.contains("no tab with id")
        {
            return Ok(());
        }
        Err(format!("zellij-close-tab-failed:{}", reason.trim()))
    }

    fn close_pane(&self, pane: &str) -> Result<(), String> {
        if !self.session_active_in(SESSION) {
            // session 整个不在了：pane 自然也没了，不算失败。
            return Ok(());
        }
        if let Ok(panes) = self.panes_in(SESSION) {
            if let Some(tab_id) = panes
                .iter()
                .find(|p| p.pane_id == pane)
                .and_then(|p| p.tab_id)
                .filter(|&tid| panes.iter().filter(|p| p.tab_id == Some(tid)).count() == 1)
            {
                return self.close_tab(tab_id);
            }
        }
        let output = self.run(&[
            "--session",
            SESSION,
            "action",
            "close-pane",
            "--pane-id",
            pane,
        ])?;
        if output.status.success() {
            return Ok(());
        }
        let reason = String::from_utf8_lossy(&output.stderr);
        let lower = reason.to_ascii_lowercase();
        if lower.contains("no active session")
            || lower.contains("session not found")
            || lower.contains("pane not found")
            || lower.contains("pane_id not found")
            || lower.contains("no pane with id")
        {
            return Ok(());
        }
        Err(format!("zellij-close-pane-failed:{}", reason.trim()))
    }
}

/// 查看器要挂到哪一块 pane 上。
///
/// 目标 pane 还在就挂它；不在了宁可什么都不挂（调用方报「会话已结束」），
/// 也不要落到 session 里当前焦点的另一块 pane 上。
#[cfg_attr(not(test), allow(dead_code))]
fn viewer_pane(panes: &[PaneState], pane: &str) -> Option<String> {
    panes
        .iter()
        .find(|state| state.pane_id == pane)
        .map(|state| state.pane_id.clone())
}

/// 一个 pane 的可判定部分。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PaneState {
    pub pane_id: String,
    pub exited: bool,
    /// 命令已经结束、pane 还留着给人看（zellij 的 held pane）。
    pub held: bool,
    pub exit_status: Option<i32>,
    pub tab_id: Option<u64>,
    pub is_fullscreen: bool,
}

/// 可执行文件的候选来源，按可信度排列。
fn binary_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(value) = std::env::var(BINARY_ENV) {
        let value = value.trim();
        if !value.is_empty() {
            candidates.push(PathBuf::from(value));
        }
    }
    if let Ok(executable) = std::env::current_exe() {
        if let Some(directory) = executable.parent() {
            candidates.push(directory.join(BINARY_NAME));
        }
    }
    if let Some(path) = std::env::var_os("PATH") {
        for directory in std::env::split_paths(&path) {
            candidates.push(directory.join(BINARY_NAME));
        }
    }
    candidates
}

/// pane 名字只是给人看的标签，不进任何解析：把不安全字符换成 `-`。
pub(crate) fn pane_name(app_id: &str, task_id: &str) -> String {
    let raw = format!("{app_id}-{task_id}");
    let sanitized: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    sanitized.chars().take(40).collect()
}

/// pane id 里的序号。zellij 的 id 单调递增，所以序号就是「谁先谁后」。
#[cfg_attr(not(test), allow(dead_code))]
fn pane_number(pane_id: &str) -> u64 {
    pane_id
        .rsplit_once('_')
        .and_then(|(_, digits)| digits.parse().ok())
        .unwrap_or(0)
}

/// 独占 worker session 名：严格 `phi-w-` 前缀、全小写 ASCII、长度 ≤ 32。
pub(crate) fn worker_session_name(task_id: &str, session_id: &str) -> String {
    let task: String = task_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    let task = task.trim_matches('-');
    let short_task: String = if task.is_empty() {
        "task".into()
    } else {
        task.chars().take(16).collect()
    };
    let short_id: String = session_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .take(8)
        .collect();
    let suffix = if short_id.is_empty() {
        "0".into()
    } else {
        short_id
    };
    format!("{WORKER_SESSION_PREFIX}{short_task}-{suffix}")
}

fn is_worker_session(session: &str) -> bool {
    session.starts_with(WORKER_SESSION_PREFIX)
}

/// 从 `zellij list-sessions -n -s` 输出中只筛出本实现创建的 `phi-w-*` 会话。
fn parse_worker_sessions(stdout: &str) -> Vec<String> {
    stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && is_worker_session(line))
        .map(str::to_string)
        .collect()
}

#[derive(serde::Deserialize)]
struct TabJson {
    tab_id: u64,
    #[serde(default)]
    is_fullscreen_active: bool,
}

fn parse_tab_fullscreen(stdout: &str, tab_id: u64) -> Option<bool> {
    let tabs: Vec<TabJson> = serde_json::from_str(stdout).ok()?;
    tabs.into_iter()
        .find(|t| t.tab_id == tab_id)
        .map(|t| t.is_fullscreen_active)
}

/// 判断 `list-clients` 输出里是否存在至少 1 个已附着客户端（跳过表头行）。
#[cfg_attr(not(test), allow(dead_code))]
fn has_clients_output(stdout: &str) -> bool {
    stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .count()
        > 1
}

/// `new-tab` 成功时打印一行 tab 的数字 ID（如 `4`）。
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn parse_tab_id(stdout: &str) -> Result<u64, String> {
    stdout
        .trim()
        .parse::<u64>()
        .map_err(|_| "zellij-tab-id".to_string())
}

/// 在指定 tab 内找到唯一/首个非 plugin 的终端 pane。
#[cfg_attr(not(test), allow(dead_code))]
fn find_pane_in_tab(panes: &[PaneState], tab_id: u64) -> Option<String> {
    panes
        .iter()
        .find(|pane| pane.tab_id == Some(tab_id))
        .map(|pane| pane.pane_id.clone())
}

/// `new-pane --in-place` 返回退出码 0 但 stdout 为空/异常时，从 `list-panes` 里
/// 捞回刚替换掉 `initial_pane` 的新 pane id。
fn recover_pane_id(stdout: &str, panes: &[PaneState], initial_pane: &str) -> Option<String> {
    if let Ok(id) = parse_pane_id(stdout) {
        return Some(id);
    }
    panes
        .iter()
        .find(|pane| pane.pane_id != initial_pane)
        .map(|pane| pane.pane_id.clone())
}

/// `new-pane` 成功时只打印一行 pane id（如 `terminal_3`）。
#[allow(dead_code)]
pub(crate) fn parse_pane_id(stdout: &str) -> Result<String, String> {
    let value = stdout.trim();
    let digits = value.strip_prefix("terminal_").unwrap_or("");
    if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
        return Err("zellij-pane-id".into());
    }
    Ok(value.to_string())
}

/// 默认布局里的教程浮层在哪几块 plugin 上。
///
/// 只认标题，不认 id：plugin 的 id 随会话而变（tab 栏、状态栏也占号）。
pub(crate) fn welcome_panes(stdout: &str) -> Vec<String> {
    let Ok(rows) = serde_json::from_str::<Vec<PaneJson>>(stdout) else {
        return Vec::new();
    };
    rows.into_iter()
        .filter(|row| row.is_plugin && row.title.contains(WELCOME_TITLE))
        .map(|row| format!("plugin_{}", row.id))
        .collect()
}

#[derive(serde::Deserialize)]
struct PaneJson {
    id: u64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    is_plugin: bool,
    #[serde(default)]
    exited: bool,
    #[serde(default)]
    is_held: bool,
    #[serde(default)]
    exit_status: Option<i32>,
    #[serde(default)]
    tab_id: Option<u64>,
    #[serde(default)]
    is_fullscreen: bool,
}

/// 查看器会话的 `launch_cwd` 优先落回任务所在工作区根目录：
/// 既让工作区「终端」页按 `cwdBelongsToWorkspace` 命中并显示查看器窗格，
/// 又不占用 `.worktrees/<task>` 子目录以免妨碍工作树清理；
/// 若工作区目录已不存在，再回退到配置目录。
fn viewer_cwd(record_root: &str, fallback_dir: &std::path::Path) -> String {
    let root = std::path::Path::new(record_root);
    if !record_root.trim().is_empty() && root.is_dir() {
        record_root.to_string()
    } else {
        fallback_dir.to_string_lossy().into_owned()
    }
}

pub(crate) fn is_session_missing_stderr(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("no active session")
        || lower.contains("session not found")
        || (lower.contains("session '") && lower.contains("' not found"))
        || (lower.contains("session \"") && lower.contains("\" not found"))
}

pub(crate) fn parse_panes(stdout: &str) -> Result<Vec<PaneState>, String> {
    let rows: Vec<PaneJson> =
        serde_json::from_str(stdout).map_err(|_| "zellij-panes".to_string())?;
    Ok(rows
        .into_iter()
        .filter(|row| !row.is_plugin)
        .map(|row| PaneState {
            pane_id: format!("terminal_{}", row.id),
            exited: row.exited,
            held: row.is_held,
            exit_status: row.exit_status,
            tab_id: row.tab_id,
            is_fullscreen: row.is_fullscreen,
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pane_names_are_labels_not_paths() {
        assert_eq!(pane_name("codex", "TASK-3"), "codex-TASK-3");
        // 空格、斜杠、引号都不该进 pane 名：它只是一行给人看的标题。
        assert_eq!(pane_name("claude", "TASK 1/../x"), "claude-TASK-1----x");
        assert!(pane_name("codex", &"T".repeat(80)).len() <= 40);
    }

    #[test]
    fn pane_ids_come_back_as_terminal_ids() {
        assert_eq!(parse_pane_id("terminal_3\n").unwrap(), "terminal_3");
        for junk in ["", "plugin_2", "terminal_", "terminal_x", "Pane #1"] {
            assert_eq!(parse_pane_id(junk).unwrap_err(), "zellij-pane-id");
        }
    }

    #[test]
    fn finished_panes_are_ordered_by_their_id() {
        // 剪枝靠这个顺序挑最老的；解析不出来的一律当最老（0），宁可多清一块。
        assert_eq!(pane_number("terminal_3"), 3);
        assert_eq!(pane_number("terminal_12"), 12);
        assert_eq!(pane_number("weird"), 0);
    }

    #[test]
    fn the_viewer_only_attaches_to_its_own_pane() {
        let listing = r#"[
          {"id": 1, "is_plugin": false, "exited": true, "exit_status": 0},
          {"id": 2, "is_plugin": false, "exited": false}
        ]"#;
        let panes = parse_panes(listing).unwrap();
        // 目标 pane 还在：挂它（哪怕它已经退出了——退出结果正是要给人看的）。
        assert_eq!(
            viewer_pane(&panes, "terminal_1").as_deref(),
            Some("terminal_1")
        );
        // 目标 pane 没了：别落到会话里别的 worker 上。
        assert_eq!(viewer_pane(&panes, "terminal_9"), None);
    }

    #[test]
    fn the_tutorial_overlay_is_found_by_title() {
        let listing = r#"[
          {"id": 2, "is_plugin": true, "title": "Welcome to Zellij"},
          {"id": 3, "is_plugin": true, "title": "zellij:status-bar"},
          {"id": 0, "is_plugin": false, "title": "Welcome to Zellij"}
        ]"#;
        // 只关 plugin 里的那一块；同名的终端 pane 不是教程。
        assert_eq!(welcome_panes(listing), ["plugin_2"]);
        assert!(welcome_panes("There is no active session!").is_empty());
    }

    #[test]
    fn panes_decode_exit_state_and_skip_plugin_rows() {
        let listing = r#"[
          {"id": 0, "is_plugin": true, "exited": false, "exit_status": null},
          {"id": 1, "is_plugin": false, "exited": false, "exit_status": null},
          {"id": 2, "is_plugin": false, "exited": true, "is_held": true, "exit_status": 3}
        ]"#;
        assert_eq!(
            parse_panes(listing).unwrap(),
            vec![
                PaneState {
                    pane_id: "terminal_1".into(),
                    exited: false,
                    held: false,
                    exit_status: None,
                    tab_id: None,
                    is_fullscreen: false,
                },
                PaneState {
                    pane_id: "terminal_2".into(),
                    exited: true,
                    held: true,
                    exit_status: Some(3),
                    tab_id: None,
                    is_fullscreen: false,
                },
            ]
        );
        assert_eq!(parse_panes("not json").unwrap_err(), "zellij-panes");
    }

    #[test]
    fn the_client_never_targets_the_users_own_zellij() {
        // 配置与 socket 都落在 phi 自己的目录下；`ZELLIJ*` 变量必须摘掉，
        // 否则 phi 自己跑在 zellij 里时会去连外面那个 session。
        assert!(CONFIG.contains("simplified_ui true"));
        // worker 的会话不画 tab 栏/状态栏：它是后台工作区，不是给人浏览的界面。
        assert_eq!(LAYOUT, "layout { pane; }");
        assert!(!CONFIG.contains("kill"));
        assert_eq!(SESSION, "phi-workers");
    }

    #[test]
    fn the_viewer_looks_like_the_cli_inside_it() {
        // 用户看到的是 codex / claude 的输出，不是一层 zellij 界面：
        // 不画 pane 边框，按键直接交给前台程序，滚轮与复制保留。
        assert!(CONFIG.contains("pane_frames false"));
        assert!(CONFIG.contains("default_mode \"locked\""));
        assert!(CONFIG.contains("mouse_mode true"));
        assert!(CONFIG.contains("scroll_buffer_size"));
    }

    #[test]
    fn viewer_cwd_prefers_existing_workspace_root_over_config_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("workspace");
        let cfg = tmp.path().join("config");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&cfg).unwrap();
        let missing = tmp.path().join("missing");

        assert_eq!(
            viewer_cwd(&ws.to_string_lossy(), &cfg),
            ws.to_string_lossy()
        );
        assert_eq!(
            viewer_cwd(&missing.to_string_lossy(), &cfg),
            cfg.to_string_lossy()
        );
        assert_eq!(viewer_cwd("   ", &cfg), cfg.to_string_lossy());
    }

    #[test]
    fn worker_tabs_parse_id_and_resolve_pane() {
        assert_eq!(parse_tab_id("7\n").unwrap(), 7);
        for junk in ["", "terminal_3", "-1", "abc"] {
            assert_eq!(parse_tab_id(junk).unwrap_err(), "zellij-tab-id");
        }
        let listing = r#"[
          {"id": 10, "tab_id": 1, "is_plugin": true},
          {"id": 11, "tab_id": 1, "is_plugin": false, "is_fullscreen": false},
          {"id": 12, "tab_id": 2, "is_plugin": false, "is_fullscreen": true}
        ]"#;
        let panes = parse_panes(listing).unwrap();
        assert_eq!(find_pane_in_tab(&panes, 2).as_deref(), Some("terminal_12"));
        assert_eq!(find_pane_in_tab(&panes, 9), None);
        assert!(panes[1].is_fullscreen);
    }

    #[test]
    fn list_clients_distinguishes_headless_from_attached() {
        assert!(!has_clients_output(
            "CLIENT_ID  ZELLIJ_PANE_ID RUNNING_COMMAND\n"
        ));
        assert!(has_clients_output(
            "CLIENT_ID  ZELLIJ_PANE_ID RUNNING_COMMAND\n163        terminal_17    /bin/sh\n"
        ));
        assert!(!has_clients_output(""));
    }

    #[test]
    fn worker_sessions_are_isolated_and_strictly_prefixed() {
        let name = worker_session_name("TASK-5", "1234-5678-abcd-ef01");
        assert_eq!(name, "phi-w-task-5-12345678");
        assert!(is_worker_session(&name));
        assert!(!is_worker_session("phi-workers"));
        assert!(!is_worker_session("my-personal-session"));

        let parsed = parse_worker_sessions(
            "se\nfi\nphi-workers\nphi-w-task-4-aaaa1111\nphi-w-task-5-bbbb2222\n",
        );
        assert_eq!(
            parsed,
            vec!["phi-w-task-4-aaaa1111", "phi-w-task-5-bbbb2222"]
        );

        let tabs = r#"[{"tab_id": 0, "is_fullscreen_active": true}, {"tab_id": 2, "is_fullscreen_active": false}]"#;
        assert_eq!(parse_tab_fullscreen(tabs, 0), Some(true));
        assert_eq!(parse_tab_fullscreen(tabs, 2), Some(false));
        assert_eq!(parse_tab_fullscreen(tabs, 9), None);
    }

    #[test]
    fn recover_pane_id_handles_empty_zellij_stdout_race() {
        let panes = vec![PaneState {
            pane_id: "terminal_1".into(),
            exited: false,
            held: false,
            exit_status: None,
            tab_id: Some(0),
            is_fullscreen: false,
        }];
        // zellij 0.46.0 冷启动偶发 rc=0 + 空 stdout，实际 pane 已建好
        assert_eq!(parse_pane_id("").unwrap_err(), "zellij-pane-id");
        assert_eq!(
            recover_pane_id("", &panes, "terminal_0").as_deref(),
            Some("terminal_1")
        );
        // 只有初始空 pane 时不应误认
        assert_eq!(recover_pane_id("", &panes, "terminal_1"), None);
        // 正常 stdout 直接沿用
        assert_eq!(
            recover_pane_id("terminal_7\n", &panes, "terminal_0").as_deref(),
            Some("terminal_7")
        );
    }

    #[test]
    fn detects_zellij_046_missing_session_even_on_exit_zero() {
        assert!(is_session_missing_stderr(
            "Session 'phi-w-task-7-1234abcd' not found. The following sessions are active:\n"
        ));
        assert!(is_session_missing_stderr(
            "Session \"phi-w-task-7\" not found."
        ));
        assert!(is_session_missing_stderr("There is no active session!"));
        assert!(is_session_missing_stderr("Session not found"));
        assert!(!is_session_missing_stderr(""));
        assert!(!is_session_missing_stderr("pane not found"));
        // 非 JSON 的活跃会话列表输出不得被当成空 pane 列表
        assert_eq!(
            parse_panes("phi-w-task-6-5afcab67 [Created 1day ago]\n").unwrap_err(),
            "zellij-panes"
        );
        assert_eq!(parse_panes("").unwrap_err(), "zellij-panes");
    }
}
