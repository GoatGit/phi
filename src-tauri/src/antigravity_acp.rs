//! Antigravity CLI（`agy`）的 ACP 客户端：只做两件事——列会话、读会话。
//!
//! agy 的会话存在 SQLite 里，正文列是无 schema 的 protobuf（厂商私有格式），反解
//! 等于给每次升级埋一颗随时会静默错位的雷。所以这里走它自己公开的 Agent Client
//! Protocol：起一个 `agy acp` 子进程，用 JSON-RPC over stdio 问 `session/list` 与
//! `session/load`，回放出来的 `session/update` 就是这条会话的全部内容。
//!
//! 三件事决定了这一层的形态：
//!
//! - **登录态复用，不代登录**。agy 的凭据在它自己的 keyring 里，用户在终端登录过
//!   一次就够了，phi 什么都不用做。只有服务端明确回 `-32000 Authentication required`
//!   时才兜底调一次 `authenticate`：用命令层按「当前供应商」写进来的
//!   `GEMINI_API_KEY` 走 `gemini-api-key` 方法（这是 agy 自己在错误信息里给出的两条
//!   路之一）。phi 不写 `.env`、不改 keyring、不往子进程注入环境变量。
//! - **进程要复用**。冷启动的第一次 `session/list` 要给全部会话建索引，本机实测约
//!   2.4s；同一个子进程里再问一次是 3ms。会话页每次刷新都重开进程是不能接受的，
//!   所以这里留一个单例子进程，空闲 [`IDLE_TIMEOUT`] 后回收。
//! - **回放是流**。`session/load` 先回 result，再把整条会话当作一串 `session/update`
//!   推过来。实测三次回放的全部更新都在响应后 60ms 内到齐，所以收完响应再等一个
//!   [`REPLAY_QUIET`] 的静默窗口即可，另用 [`REPLAY_CAP`] 兜住「会话正在被别的进程
//!   写」时不会一直收下去。

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::session_manager::providers::utils::parse_timestamp_to_ms;

/// 应用 id（与 `AppType`/前端一致），用它查 CLI 名与可执行文件。
const APP: &str = "antigravity";
/// ACP 目前只有 v1；服务端回别的版本说明协议对不上，宁可报错也不要猜。
const PROTOCOL_VERSION: i64 = 1;
/// 兜底登录用的认证方式 id，取自 `initialize` 回的 `authMethods`。
const API_KEY_METHOD: &str = "gemini-api-key";

/// 子进程空闲多久后回收
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(20);
const AUTHENTICATE_TIMEOUT: Duration = Duration::from_secs(20);
const LIST_TIMEOUT: Duration = Duration::from_secs(30);
const LOAD_TIMEOUT: Duration = Duration::from_secs(60);
/// 回放响应之后继续收更新的静默窗口
const REPLAY_QUIET: Duration = Duration::from_millis(250);
/// 回放的总上限（会话正在被写时不至于卡死）
const REPLAY_CAP: Duration = Duration::from_secs(20);
/// stderr 只留最后几行，报错时附在消息后面
const STDERR_TAIL_LINES: usize = 8;
/// 会话 id 的最大长度（它会被拼进文件名，不接受任何路径分隔符）
const SESSION_ID_MAX_LEN: usize = 64;

/// agy 还没登录时给用户的动作，别再让他对着「加载失败」猜。
const LOGIN_HINT: &str = "Antigravity CLI 还没有登录：先在终端运行一次 `agy` 完成登录，再回来看会话（phi 复用 agy 自己的登录态，不代你登录）";

/// `session/list` 里的一条会话。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcpSessionInfo {
    pub session_id: String,
    pub cwd: Option<String>,
    pub title: Option<String>,
    /// 毫秒时间戳（服务端给的是 RFC3339）
    pub updated_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum AcpError {
    /// 服务端要求先登录（agy 的 -32000）
    AuthRequired,
    Rpc {
        code: i64,
        message: String,
    },
    /// 进程超时、退出或管道断了——这时进程状态不可信，要重开
    Transport(String),
}

impl AcpError {
    fn is_fatal(&self) -> bool {
        matches!(self, AcpError::Transport(_))
    }

    fn message(self) -> String {
        match self {
            AcpError::AuthRequired => LOGIN_HINT.to_string(),
            AcpError::Rpc { code, message } => format!("agy acp 返回错误 {code}: {message}"),
            AcpError::Transport(detail) => detail,
        }
    }
}

fn rpc_error(error: &Value) -> AcpError {
    let code = error.get("code").and_then(Value::as_i64).unwrap_or(0);
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    // agy 用 -32000 表示「还没登录」；消息文案再兜一层，免得它换码之后变成普通错误
    if code == -32000
        || message
            .to_ascii_lowercase()
            .contains("authentication required")
    {
        AcpError::AuthRequired
    } else {
        AcpError::Rpc { code, message }
    }
}

/// 兜底 `authenticate` 用的 API Key：由命令层按当前供应商写入，可为空。
static API_KEY: LazyLock<Mutex<Option<String>>> = LazyLock::new(Default::default);
/// 单例子进程。所有 ACP 调用串行（同一时刻只有一个人在问它）。
static CLIENT: LazyLock<Mutex<Option<Client>>> = LazyLock::new(Default::default);

/// 由命令层在扫描/读取前调用（`None` 表示当前没有可用 Key）。
pub fn set_api_key(key: Option<String>) {
    if let Ok(mut slot) = API_KEY.lock() {
        *slot = key
            .map(|key| key.trim().to_string())
            .filter(|key| !key.is_empty());
    }
}

fn api_key() -> Option<String> {
    API_KEY.lock().ok().and_then(|slot| slot.clone())
}

/// 列顶层会话。agy 不返回子代理会话（`depth > 0`），这是它的口径，不是我们过滤的。
pub fn list_sessions() -> Result<Vec<AcpSessionInfo>, String> {
    with_ready_client(|client| client.list())
}

/// 回放一条会话的全部 `session/update`（按到达顺序）。
pub fn load_session(session_id: &str, cwd: Option<&str>) -> Result<Vec<Value>, String> {
    if !is_session_id(session_id) {
        return Err("Invalid Antigravity session id".into());
    }
    // cwd 只是随请求带上的元数据：实测用一个和原会话不同的 cwd 也能正常回放，
    // 拿不到原始目录时退到家目录，不去猜。
    let cwd = cwd
        .map(str::to_string)
        .unwrap_or_else(|| crate::config::get_home_dir().to_string_lossy().into_owned());
    with_ready_client(|client| {
        let params = json!({ "sessionId": session_id, "cwd": cwd, "mcpServers": [] });
        let (_, mut events) = client.request("session/load", params, LOAD_TIMEOUT)?;
        events.extend(client.drain(REPLAY_QUIET, REPLAY_CAP));
        Ok(events)
    })
}

/// 某条会话的记录目录（`session/list` 里带着）；找不到就算了。
pub fn session_cwd(session_id: &str) -> Option<String> {
    list_sessions()
        .ok()?
        .into_iter()
        .find(|session| session.session_id == session_id)?
        .cwd
}

/// 应用退出时回收子进程。没调也没事：phi 一退，子进程的 stdin 就断了，agy 自己会退。
pub fn shutdown() {
    if let Ok(mut slot) = CLIENT.lock() {
        if let Some(client) = slot.take() {
            client.shutdown();
        }
    }
}

fn is_session_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= SESSION_ID_MAX_LEN
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// 「初始化 + 按需登录」的调用入口：服务端第一次说需要登录时才 authenticate，
/// 然后重试一次；再失败就把登录提示交给用户。
fn with_ready_client<T>(
    mut f: impl FnMut(&mut Client) -> Result<T, AcpError>,
) -> Result<T, String> {
    with_client(|client| {
        client.initialize()?;
        match f(client) {
            Err(AcpError::AuthRequired) => {
                authenticate(client)?;
                f(client)
            }
            other => other,
        }
    })
}

fn authenticate(client: &mut Client) -> Result<(), AcpError> {
    let mut params = json!({ "methodId": API_KEY_METHOD });
    if let Some(key) = api_key() {
        params["_meta"] = json!({ "apiKey": key });
    }
    client
        .request("authenticate", params, AUTHENTICATE_TIMEOUT)
        .map(|_| ())
        .map_err(|error| match error {
            // 兜底登录也失败：结论都是「phi 复用不到登录态」，交回登录提示
            AcpError::Rpc { .. } => AcpError::AuthRequired,
            other => other,
        })
}

fn with_client<T>(f: impl FnMut(&mut Client) -> Result<T, AcpError>) -> Result<T, String> {
    let mut guard = CLIENT
        .lock()
        .map_err(|_| "agy acp 客户端不可用（锁中毒）".to_string())?;
    let stale = match guard.as_mut() {
        Some(client) => client.idle_for() >= IDLE_TIMEOUT || !client.alive(),
        None => true,
    };
    if stale {
        if let Some(client) = guard.take() {
            client.shutdown();
        }
    }
    if guard.is_none() {
        *guard = Some(Client::spawn()?);
    }

    let outcome = {
        let client = guard.as_mut().expect("client was just created");
        let mut f = f;
        let result = f(client);
        if result.is_ok() {
            client.touch();
        }
        result.map_err(|error| (error.is_fatal(), error.message()))
    };
    match outcome {
        Ok(value) => Ok(value),
        Err((fatal, message)) => {
            // 超时/断管之后不要留着这个进程：它的响应队列里可能还卡着上一次的残包
            if fatal {
                if let Some(client) = guard.take() {
                    client.shutdown();
                }
            }
            Err(message)
        }
    }
}

struct Client {
    child: Child,
    stdin: ChildStdin,
    rx: Receiver<Value>,
    stderr: Arc<Mutex<VecDeque<String>>>,
    next_id: i64,
    last_used: Instant,
    initialized: bool,
}

impl Client {
    fn spawn() -> Result<Self, String> {
        let (tool, _) = crate::terminal::launch::cli(APP)
            .ok_or_else(|| format!("{APP} 没有对应的命令行程序"))?;
        let (executable, path) = resolve_executable(tool)?;
        let mut command = Command::new(&executable);
        command.arg("acp");
        if let Some(path) = path {
            command.env("PATH", path);
        }
        Self::with_command(command)
    }

    /// 把子进程做成可替换的形态：单测塞一个只会回 JSON 的假服务端进来。
    fn with_command(mut command: Command) -> Result<Self, String> {
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command
            .spawn()
            .map_err(|error| format!("启动 agy acp 失败: {error}"))?;
        let stdout = child.stdout.take().ok_or("agy acp 没有 stdout")?;
        let stderr = child.stderr.take().ok_or("agy acp 没有 stderr")?;
        let stdin = child.stdin.take().ok_or("agy acp 没有 stdin")?;

        let (tx, rx) = mpsc::channel();
        std::thread::Builder::new()
            .name("agy-acp-stdout".into())
            .spawn(move || {
                for line in BufReader::new(stdout).lines() {
                    let Ok(line) = line else { break };
                    let line = line.trim();
                    if line.is_empty() {
                        continue;
                    }
                    match serde_json::from_str::<Value>(line) {
                        Ok(value) => {
                            if tx.send(value).is_err() {
                                break;
                            }
                        }
                        Err(error) => {
                            let sample: String = line.chars().take(200).collect();
                            log::debug!("agy acp 输出了非 JSON 的行: {error}: {sample}");
                        }
                    }
                }
            })
            .map_err(|error| format!("启动 agy acp 读取线程失败: {error}"))?;

        let tail = Arc::new(Mutex::new(VecDeque::new()));
        let tail_for_reader = Arc::clone(&tail);
        std::thread::Builder::new()
            .name("agy-acp-stderr".into())
            .spawn(move || {
                for line in BufReader::new(stderr).lines() {
                    let Ok(line) = line else { break };
                    if let Ok(mut tail) = tail_for_reader.lock() {
                        if tail.len() >= STDERR_TAIL_LINES {
                            tail.pop_front();
                        }
                        tail.push_back(line);
                    }
                }
            })
            .map_err(|error| format!("启动 agy acp 错误流线程失败: {error}"))?;

        Ok(Self {
            child,
            stdin,
            rx,
            stderr: tail,
            next_id: 1,
            last_used: Instant::now(),
            initialized: false,
        })
    }

    fn touch(&mut self) {
        self.last_used = Instant::now();
    }

    fn idle_for(&self) -> Duration {
        self.last_used.elapsed()
    }

    fn alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    fn shutdown(mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }

    fn stderr_suffix(&self) -> String {
        let tail = self
            .stderr
            .lock()
            .map(|lines| {
                lines
                    .iter()
                    .map(String::as_str)
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default();
        if tail.trim().is_empty() {
            String::new()
        } else {
            format!("\n{tail}")
        }
    }

    fn initialize(&mut self) -> Result<(), AcpError> {
        if self.initialized {
            return Ok(());
        }
        // 不声明 fs / terminal 能力：phi 不替 agy 读文件、也不给它开终端，
        // 声明了就得有人应答 fs/read_text_file 这类反向请求，否则它会一直等。
        let params = json!({
            "protocolVersion": PROTOCOL_VERSION,
            "clientCapabilities": { "fs": {}, "terminal": false },
        });
        let (result, _) = self.request("initialize", params, INITIALIZE_TIMEOUT)?;
        let version = result.get("protocolVersion").and_then(Value::as_i64);
        if version != Some(PROTOCOL_VERSION) {
            return Err(AcpError::Rpc {
                code: 0,
                message: format!("agy acp 的协议版本是 {version:?}，phi 只认 v{PROTOCOL_VERSION}"),
            });
        }
        self.initialized = true;
        Ok(())
    }

    fn list(&mut self) -> Result<Vec<AcpSessionInfo>, AcpError> {
        let (result, _) = self.request("session/list", json!({}), LIST_TIMEOUT)?;
        Ok(result
            .get("sessions")
            .and_then(Value::as_array)
            .map(|sessions| sessions.iter().filter_map(parse_session_info).collect())
            .unwrap_or_default())
    }

    /// 发一条请求，等到同 id 的响应为止；期间到达的 `session/update` 一并带回。
    fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<(Value, Vec<Value>), AcpError> {
        let id = self.next_id;
        self.next_id += 1;
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))?;

        let deadline = Instant::now() + timeout;
        let mut events = Vec::new();
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(self.timeout(method, timeout));
            }
            match self.rx.recv_timeout(remaining) {
                Ok(message) => {
                    // 服务端反向请求（fs/*、terminal/*、权限询问）：一律回「不支持」，
                    // 让它立刻失败，而不是挂在那里等一个永远不会来的答案。
                    if is_server_request(&message) {
                        self.answer_unsupported(&message);
                        continue;
                    }
                    if message.get("id").and_then(Value::as_i64) == Some(id) {
                        if let Some(error) = message.get("error") {
                            return Err(rpc_error(error));
                        }
                        let result = message.get("result").cloned().unwrap_or(Value::Null);
                        return Ok((result, events));
                    }
                    if is_session_update(&message) {
                        events.push(message);
                    }
                }
                Err(RecvTimeoutError::Timeout) => return Err(self.timeout(method, timeout)),
                Err(RecvTimeoutError::Disconnected) => {
                    return Err(AcpError::Transport(format!(
                        "agy acp 进程已经退出{}",
                        self.stderr_suffix()
                    )))
                }
            }
        }
    }

    fn timeout(&self, method: &str, timeout: Duration) -> AcpError {
        AcpError::Transport(format!(
            "等待 agy acp 的 `{method}` 响应超时（{}s，如需登录请先在终端运行 agy）{}",
            timeout.as_secs(),
            self.stderr_suffix()
        ))
    }

    fn send(&mut self, payload: &Value) -> Result<(), AcpError> {
        let mut line = serde_json::to_string(payload)
            .map_err(|error| AcpError::Transport(format!("序列化 ACP 请求失败: {error}")))?;
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .and_then(|_| self.stdin.flush())
            .map_err(|error| {
                // 子进程可能在请求写入前退出，比接收线程先报告断开。
                if error.kind() == std::io::ErrorKind::BrokenPipe {
                    return AcpError::Transport(format!(
                        "agy acp 进程已经退出或关闭了输入管道: {error}{}",
                        self.stderr_suffix()
                    ));
                }
                AcpError::Transport(format!(
                    "写入 agy acp 失败: {error}{}",
                    self.stderr_suffix()
                ))
            })
    }

    fn answer_unsupported(&mut self, message: &Value) {
        let Some(id) = message.get("id").cloned() else {
            return;
        };
        let _ = self.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": "phi 不提供这个能力（fs/terminal）" },
        }));
    }

    /// 收完 `session/load` 的响应后，把还在路上的更新收干净。
    fn drain(&mut self, quiet: Duration, cap: Duration) -> Vec<Value> {
        let started = Instant::now();
        let mut events = Vec::new();
        loop {
            let budget = cap.saturating_sub(started.elapsed());
            let wait = quiet.min(budget);
            if wait.is_zero() {
                break;
            }
            match self.rx.recv_timeout(wait) {
                Ok(message) => {
                    if is_server_request(&message) {
                        self.answer_unsupported(&message);
                        continue;
                    }
                    if is_session_update(&message) {
                        events.push(message);
                    }
                }
                Err(_) => break,
            }
        }
        events
    }
}

/// macOS 上复用与内嵌终端同一套解析（登录 shell + 用户级 bin 兜底），其余平台交给 PATH。
#[cfg(target_os = "macos")]
fn resolve_executable(tool: &str) -> Result<(PathBuf, Option<String>), String> {
    let (executable, path) = crate::commands::misc::embedded_cli_environment(tool)?;
    Ok((executable, Some(path)))
}

#[cfg(not(target_os = "macos"))]
fn resolve_executable(tool: &str) -> Result<(PathBuf, Option<String>), String> {
    // 非 macOS 交给 PATH：这些平台上 agy 的安装方式还没有可核对的定位规则，
    // 猜一个目录比找不到更糟。
    Ok((PathBuf::from(tool), None))
}

fn is_server_request(message: &Value) -> bool {
    message.get("method").is_some() && message.get("id").is_some()
}

fn is_session_update(message: &Value) -> bool {
    message.get("method").and_then(Value::as_str) == Some("session/update")
        && message
            .pointer("/params/update")
            .map(Value::is_object)
            .unwrap_or(false)
}

fn parse_session_info(session: &Value) -> Option<AcpSessionInfo> {
    let session_id = session
        .get("sessionId")
        .and_then(Value::as_str)?
        .to_string();
    if !is_session_id(&session_id) {
        log::warn!("agy 返回的会话 id 不像 id，跳过: {session_id}");
        return None;
    }
    Some(AcpSessionInfo {
        session_id,
        cwd: session
            .get("cwd")
            .and_then(Value::as_str)
            .map(str::to_string)
            .filter(|cwd| !cwd.trim().is_empty()),
        title: session
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .map(str::to_string),
        updated_at: session.get("updatedAt").and_then(parse_timestamp_to_ms),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_session_list_items_and_drops_junk_ids() {
        let info = parse_session_info(&json!({
            "sessionId": "00fad5b7-e6d0-44f6-bc15-a6adb35b8107",
            "cwd": "/tmp/project",
            "title": "  子项目深度审查与改进  ",
            "updatedAt": "2026-12-06T09:58:26Z",
        }))
        .expect("session");
        assert_eq!(info.session_id, "00fad5b7-e6d0-44f6-bc15-a6adb35b8107");
        assert_eq!(info.cwd.as_deref(), Some("/tmp/project"));
        assert_eq!(info.title.as_deref(), Some("子项目深度审查与改进"));
        assert_eq!(info.updated_at, Some(1_796_551_106_000));

        assert!(parse_session_info(&json!({ "sessionId": "../../etc/passwd" })).is_none());
        assert!(parse_session_info(&json!({ "sessionId": "" })).is_none());
    }

    #[test]
    fn blank_titles_and_missing_cwd_stay_none() {
        let info = parse_session_info(&json!({
            "sessionId": "b65b9b54-1fff-45e8-a4d1-5a0267fe5939",
            "cwd": "  ",
            "title": "",
        }))
        .expect("session");
        assert_eq!(info.cwd, None);
        assert_eq!(info.title, None);
        assert_eq!(info.updated_at, None);
    }

    #[test]
    fn auth_required_is_recognised_by_code_and_message() {
        assert_eq!(
            rpc_error(&json!({ "code": -32000, "message": "Authentication required" })),
            AcpError::AuthRequired
        );
        // 码换了但文案没换时仍然按「要登录」处理
        assert_eq!(
            rpc_error(&json!({ "code": -1, "message": "Authentication required" })),
            AcpError::AuthRequired
        );
        assert_eq!(
            rpc_error(&json!({ "code": -32002, "message": "Session not found" })),
            AcpError::Rpc {
                code: -32002,
                message: "Session not found".into()
            }
        );
        assert_eq!(AcpError::AuthRequired.message(), LOGIN_HINT.to_string());
    }

    #[test]
    fn only_session_update_notifications_count_as_events() {
        assert!(is_session_update(&json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": { "sessionId": "s", "update": { "sessionUpdate": "agent_message_chunk" } },
        })));
        assert!(!is_session_update(&json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": { "sessionId": "s" },
        })));
        assert!(!is_session_update(&json!({
            "jsonrpc": "2.0",
            "method": "$/progress",
            "params": { "update": {} },
        })));
        // 服务端反向请求带 id，不能被当成响应
        assert!(is_server_request(&json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "fs/read_text_file",
            "params": { "path": "/etc/passwd" },
        })));
        assert!(!is_server_request(
            &json!({ "jsonrpc": "2.0", "id": 7, "result": {} })
        ));
    }

    #[test]
    fn session_ids_are_restricted_to_plain_ids() {
        assert!(is_session_id("00fad5b7-e6d0-44f6-bc15-a6adb35b8107"));
        assert!(is_session_id("abc_1"));
        assert!(!is_session_id("../escape"));
        assert!(!is_session_id("a/b"));
        assert!(!is_session_id(""));
        assert!(!is_session_id(&"a".repeat(SESSION_ID_MAX_LEN + 1)));
    }

    /// 用一个只会回 JSON 的假服务端，验证分帧、id 配对与事件收集。
    #[cfg(unix)]
    #[test]
    fn request_matches_ids_and_collects_session_updates() {
        use std::os::unix::fs::PermissionsExt as _;

        let dir = tempfile::tempdir().expect("tempdir");
        let script = dir.path().join("fake-acp.sh");
        std::fs::write(
            &script,
            "#!/bin/sh
while IFS= read -r line; do
  case \"$line\" in
    *session/list*)
      printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"s\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\"}}}'
      printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"sessions\":[{\"sessionId\":\"abc\",\"cwd\":\"/w\",\"title\":\"t\",\"updatedAt\":\"2026-12-06T09:58:26Z\"}]}}'
      ;;
    *initialize*)
      printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}'
      ;;
  esac
done
",
        )
        .expect("write script");
        let mut permissions = std::fs::metadata(&script).expect("meta").permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&script, permissions).expect("chmod");

        let mut command = Command::new("/bin/sh");
        command.arg(&script);
        let mut client = Client::with_command(command).expect("spawn fake server");
        client.initialize().expect("initialize");
        let sessions = client.list().expect("list");
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].session_id, "abc");
        assert_eq!(sessions[0].title.as_deref(), Some("t"));
        assert_eq!(sessions[0].updated_at, Some(1_796_551_106_000));
        client.shutdown();
    }

    #[cfg(unix)]
    #[test]
    fn exited_process_surfaces_as_transport_error() {
        check_exit_error(false);
    }

    #[cfg(unix)]
    #[test]
    fn exited_before_write_surfaces_as_transport_error() {
        check_exit_error(true);
    }

    #[cfg(unix)]
    fn check_exit_error(wait_for_exit: bool) {
        let mut command = Command::new("/bin/sh");
        command.arg("-c").arg("exit 3");
        let mut client = Client::with_command(command).expect("spawn");
        if wait_for_exit {
            assert_eq!(client.child.wait().unwrap().code(), Some(3));
        }
        let error = client
            .request("session/list", json!({}), Duration::from_secs(5))
            .expect_err("dead process");
        assert!(error.is_fatal());
        let message = error.message();
        assert!(message.contains("已经退出"), "unexpected error: {message}");
    }
}
