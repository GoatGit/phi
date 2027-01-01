//! 命令行入口（R-CT-5）：`phi task` / `phi run` / `phi mcp`。
//!
//! 三条规矩：
//!
//! 1. **没有第二套实现**。所有命令都是拿同一份 HTTP 请求打给正在运行的 phi 的
//!    控制面，工具语义、权限、限流、审计全在服务端那一份里。
//! 2. **没有 app 就直说**。控制面没开或 phi 没在跑时，报错要说清是哪种，
//!    而不是抛一个连接被拒。
//! 3. **`phi mcp` 只是转发**。它把 stdin 的 JSON-RPC 原样转给 `/mcp`，
//!    所以命令行挂载的 MCP 与直接连 HTTP 的行为一模一样。

use serde_json::{json, Value};

use crate::daemon::{
    default_state_dir, format_gateway_env, gateway_origin, inspect_status,
    read_configured_gateway_endpoint, run_foreground, run_gateway_foreground, start_detached,
    stop_daemon, DEFAULT_DAEMON_PORT,
};
use crate::super_agent::control::{cli_endpoint, endpoint, tools};

/// `phi daemon` 子命令解析结果。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DaemonCommand {
    Start {
        port: u16,
        foreground: bool,
        with_gateway: bool,
        gateway_port: Option<u16>,
    },
    Stop,
    Status,
}

/// `phi gateway` 子命令解析结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GatewayCommand {
    Start {
        host: Option<String>,
        port: Option<u16>,
        print_env: bool,
    },
    Env {
        host: Option<String>,
        port: Option<u16>,
        app: Option<String>,
    },
    Status {
        host: Option<String>,
        port: Option<u16>,
    },
}

/// 纯函数解析 `phi gateway [start|env|status] [--host <h>] [--port <p>] [--app <a>] [--print-env]`。
pub fn parse_gateway_command(args: &[String]) -> Result<GatewayCommand, String> {
    let (sub, start_idx) = match args.first().map(String::as_str) {
        Some("start") => ("start", 1),
        Some("env") => ("env", 1),
        Some("status") => ("status", 1),
        Some(flag) if flag.starts_with('-') => ("start", 0),
        None => ("start", 0),
        Some(other) => return Err(format!("unknown-gateway-subcommand:{other}")),
    };
    let mut host = None;
    let mut port = None;
    let mut app = None;
    let mut print_env = false;
    let mut i = start_idx;
    while i < args.len() {
        match args[i].as_str() {
            "--host" => {
                let raw = args
                    .get(i + 1)
                    .ok_or_else(|| "missing-host-value".to_string())?;
                crate::proxy::ingress::listen_ip(raw)?;
                host = Some(raw.clone());
                i += 2;
            }
            "--port" => {
                let raw = args
                    .get(i + 1)
                    .ok_or_else(|| "missing-port-value".to_string())?;
                let parsed: u16 = raw
                    .parse()
                    .map_err(|_| format!("invalid-gateway-port:{raw}"))?;
                if parsed == 0 {
                    return Err("invalid-gateway-port:0".into());
                }
                port = Some(parsed);
                i += 2;
            }
            "--app" if sub == "env" => {
                let raw = args
                    .get(i + 1)
                    .ok_or_else(|| "missing-app-value".to_string())?;
                app = Some(raw.clone());
                i += 2;
            }
            "--print-env" if sub == "start" => {
                print_env = true;
                i += 1;
            }
            other => return Err(format!("unknown-gateway-flag:{other}")),
        }
    }
    Ok(match sub {
        "env" => GatewayCommand::Env { host, port, app },
        "status" => GatewayCommand::Status { host, port },
        _ => GatewayCommand::Start {
            host,
            port,
            print_env,
        },
    })
}

/// 纯函数解析 `phi daemon <start|stop|status> [--port <p>] [--foreground] [--with-gateway] [--gateway-port <p>]`。
pub fn parse_daemon_command(args: &[String]) -> Result<DaemonCommand, String> {
    match args.first().map(String::as_str).unwrap_or("status") {
        "status" => {
            if let Some(extra) = args.get(1) {
                return Err(format!("unknown-daemon-flag:{extra}"));
            }
            Ok(DaemonCommand::Status)
        }
        "stop" => {
            if let Some(extra) = args.get(1) {
                return Err(format!("unknown-daemon-flag:{extra}"));
            }
            Ok(DaemonCommand::Stop)
        }
        "start" => {
            let (mut port, mut foreground, mut with_gateway, mut gateway_port, mut i) =
                (DEFAULT_DAEMON_PORT, false, false, None, 1);
            while i < args.len() {
                match args[i].as_str() {
                    "--foreground" => {
                        foreground = true;
                        i += 1;
                    }
                    "--with-gateway" => {
                        with_gateway = true;
                        i += 1;
                    }
                    "--gateway-port" => {
                        let raw = args
                            .get(i + 1)
                            .ok_or_else(|| "missing-gateway-port-value".to_string())?;
                        let parsed: u16 = raw
                            .parse()
                            .map_err(|_| format!("invalid-gateway-port:{raw}"))?;
                        if parsed == 0 {
                            return Err("invalid-gateway-port:0".into());
                        }
                        with_gateway = true;
                        gateway_port = Some(parsed);
                        i += 2;
                    }
                    "--port" => {
                        let raw = args
                            .get(i + 1)
                            .ok_or_else(|| "missing-port-value".to_string())?;
                        let parsed: u16 = raw
                            .parse()
                            .map_err(|_| format!("invalid-daemon-port:{raw}"))?;
                        if parsed == 0 {
                            return Err("invalid-daemon-port:0".into());
                        }
                        port = parsed;
                        i += 2;
                    }
                    other => return Err(format!("unknown-daemon-flag:{other}")),
                }
            }
            Ok(DaemonCommand::Start {
                port,
                foreground,
                with_gateway,
                gateway_port,
            })
        }
        other => Err(format!("unknown-daemon-subcommand:{other}")),
    }
}

/// 处理一次命令行调用。返回 `None` 表示「这不是命令行参数，照常开窗口」。
pub fn dispatch(args: &[String]) -> Option<i32> {
    let command = args.first()?.as_str();
    if !matches!(
        command,
        "task" | "run" | "control" | "mcp" | "tools" | "daemon" | "gateway"
    ) {
        return None;
    }
    let code = match command {
        "daemon" => run_daemon_cli(&args[1..]),
        "gateway" => run_gateway_cli(&args[1..]),
        "mcp" => serve_stdio(),
        "tools" => {
            for spec in tools() {
                let name = spec.get("name").and_then(Value::as_str).unwrap_or_default();
                let description = spec
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                println!("{name}\t{description}");
            }
            0
        }
        "control" => {
            let tool = args.get(1).cloned().unwrap_or_default();
            let arguments = match args.get(2) {
                Some(raw) => match serde_json::from_str::<Value>(raw) {
                    Ok(v) => v,
                    Err(err) => {
                        eprintln!("JSON 参数解析失败：{err}");
                        return Some(2);
                    }
                },
                None => json!({}),
            };
            report(call(&tool, arguments))
        }
        other => {
            let group = other;
            let action = args.get(1).map(String::as_str).unwrap_or("list");
            let options = match Options::parse(args.get(2..).unwrap_or(&[])) {
                Ok(opts) => opts,
                Err(msg) => return Some(report(Err(msg))),
            };
            match (group, action) {
                ("task", "list") => report(call("board.list", options.args(json!({})))),
                ("task", "show") => report(call("task.get", options.args(json!({})))),
                ("task", "create") => {
                    let mut arguments = options.args(json!({}));
                    arguments["title"] = json!(options.title);
                    if let Some(description) = &options.description {
                        arguments["description"] = json!(description);
                    }
                    report(call("task.create", arguments))
                }
                ("task", "status") => report(call(
                    "task.set_status",
                    options.args(json!({ "status": options.status })),
                )),
                ("task", "comment") => report(call(
                    "task.comment",
                    options.args(json!({ "text": options.title })),
                )),
                ("run", "status") => {
                    // 没给卡片就查全部：`phi run status` 是最常见的用法。
                    let mut arguments = options.args(json!({}));
                    if arguments.get("taskId").is_none() {
                        arguments
                            .as_object_mut()
                            .map(|object| object.remove("taskId"));
                    }
                    report(call("run.status", arguments))
                }
                ("run", "start") => report(call("run.start", options.args(json!({})))),
                ("run", "stop") => report(call("run.stop", options.args(json!({})))),
                (group, action) => {
                    eprintln!("未知命令：phi {group} {action}");
                    eprintln!("{}", usage());
                    2
                }
            }
        }
    };
    Some(code)
}

fn run_gateway_cli(args: &[String]) -> i32 {
    let cmd = match parse_gateway_command(args) {
        Ok(cmd) => cmd,
        Err(error) => {
            eprintln!("{error}\n{}", usage());
            return 2;
        }
    };
    match cmd {
        GatewayCommand::Start {
            host,
            port,
            print_env,
        } => match run_gateway_foreground(host.as_deref(), port, print_env) {
            Ok(()) => 0,
            Err(error) => {
                eprintln!("{error}");
                1
            }
        },
        GatewayCommand::Env { host, port, app } => {
            let resolved = (|| {
                let (h, p) = match (host.as_deref(), port) {
                    (Some(h), Some(p)) => (h.to_string(), p),
                    (h_opt, p_opt) => {
                        let (cfg_host, cfg_port) = read_configured_gateway_endpoint()?;
                        (
                            h_opt.unwrap_or(&cfg_host).to_string(),
                            p_opt.unwrap_or(cfg_port),
                        )
                    }
                };
                let origin = gateway_origin(&h, p)?;
                format_gateway_env(&origin, app.as_deref())
            })();
            match resolved {
                Ok(out) => {
                    println!("{out}");
                    0
                }
                Err(error) => {
                    eprintln!("{error}");
                    1
                }
            }
        }
        GatewayCommand::Status { host, port } => {
            let resolved = (|| {
                let (h, p) = match (host.as_deref(), port) {
                    (Some(h), Some(p)) => (h.to_string(), p),
                    (h_opt, p_opt) => {
                        let (cfg_host, cfg_port) = read_configured_gateway_endpoint()?;
                        (
                            h_opt.unwrap_or(&cfg_host).to_string(),
                            p_opt.unwrap_or(cfg_port),
                        )
                    }
                };
                let origin = gateway_origin(&h, p)?;
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(|e| format!("gateway-runtime:{e}"))?;
                runtime.block_on(async {
                    let http = reqwest::Client::builder()
                        .no_proxy()
                        .timeout(std::time::Duration::from_secs(2))
                        .build()
                        .map_err(|e| format!("http-client:{e}"))?;
                    let mut req = http.get(format!("{origin}/status"));
                    if let Some(tok) = crate::proxy::ingress::try_read_token("codex") {
                        req = req.header("x-phi-token", tok);
                    }
                    match req.send().await {
                        Ok(resp) if resp.status().is_success() => {
                            let body = resp.text().await.unwrap_or_default();
                            let status: Value =
                                serde_json::from_str(&body).unwrap_or_else(|_| json!({}));
                            Ok(json!({ "running": true, "url": origin, "status": status }))
                        }
                        Ok(resp) => Ok(json!({
                            "running": false,
                            "url": origin,
                            "httpStatus": resp.status().as_u16()
                        })),
                        Err(err) => Ok(json!({
                            "running": false,
                            "url": origin,
                            "error": err.to_string()
                        })),
                    }
                })
            })();
            report(resolved)
        }
    }
}

fn run_daemon_cli(args: &[String]) -> i32 {
    let cmd = match parse_daemon_command(args) {
        Ok(cmd) => cmd,
        Err(error) => {
            eprintln!("{error}\n{}", usage());
            return 2;
        }
    };
    let dir = default_state_dir();
    let to_json = |res: Result<crate::daemon::DaemonStatus, String>| {
        report(res.and_then(|s| serde_json::to_value(s).map_err(|e| e.to_string())))
    };
    match cmd {
        DaemonCommand::Status => to_json(inspect_status(&dir)),
        DaemonCommand::Stop => to_json(stop_daemon(&dir)),
        DaemonCommand::Start {
            port,
            foreground: true,
            with_gateway,
            gateway_port,
        } => match run_foreground(&dir, port, with_gateway, gateway_port) {
            Ok(()) => 0,
            Err(error) => {
                eprintln!("{error}");
                1
            }
        },
        DaemonCommand::Start {
            port,
            foreground: false,
            with_gateway,
            gateway_port,
        } => to_json(start_detached(&dir, port, with_gateway, gateway_port)),
    }
}

fn usage() -> &'static str {
    "用法：
  phi gateway [start] [--host <回环地址>] [--port <端口>] [--print-env]  启动独立本地 AI 流量网关
  phi gateway env [--host <回环地址>] [--port <端口>] [--app claude|codex|gemini|all]  输出接入环境变量
  phi gateway status [--host <回环地址>] [--port <端口>]                 查看本地网关运行状态
  phi daemon start [--port <端口>] [--foreground] [--with-gateway] [--gateway-port <端口>]  启动独立无头守护进程
  phi daemon status                                查看守护进程运行状态
  phi daemon stop                                  停止守护进程
  phi task list [--root <仓库>]            看板
  phi task show --root <仓库> --task <id>   一张卡：正文、验收、运行态、调用历史
  phi task create --root <仓库> --title <标题> [--status <列>] [--description <说明>]
  phi task status --root <仓库> --task <id> --status <列>
  phi task comment --root <仓库> --task <id> --title <一句话>
  phi run status [--root <仓库>] [--task <id>]
  phi run start|stop --root <仓库> --task <id>
  phi tools                                 列出控制面暴露的工具
  phi control <工具> [JSON 参数]            直接调一个工具
  phi mcp                                   stdio MCP 服务（给 Claude Code / Codex 挂载）"
}

/// 把结果打到 stdout。错误进 stderr 并返回非零。
fn report(result: Result<Value, String>) -> i32 {
    match result {
        Ok(value) => {
            println!(
                "{}",
                serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string())
            );
            0
        }
        Err(error) => {
            eprintln!("{error}");
            1
        }
    }
}

/// 命令行参数。只解析长选项，够用且不引第三方库。
struct Options {
    root: Option<String>,
    task: Option<String>,
    status: Option<String>,
    title: String,
    description: Option<String>,
}

impl Options {
    fn parse(args: &[String]) -> Result<Self, String> {
        let mut options = Options {
            root: None,
            task: None,
            status: None,
            title: String::new(),
            description: None,
        };
        let mut index = 0;
        while index < args.len() {
            let key = args[index].as_str();
            let value = args
                .get(index + 1)
                .ok_or_else(|| format!("参数 {key} 缺少取值"))?
                .clone();
            match key {
                "--root" => options.root = Some(value),
                "--task" | "--task-id" => options.task = Some(value),
                "--status" => options.status = Some(value),
                "--title" => options.title = value,
                "--description" => options.description = Some(value),
                _ => return Err(format!("未知参数: {key}")),
            }
            index += 2;
        }
        Ok(options)
    }

    /// 把公共参数合进具体工具的参数里。值为 `None` 的键直接去掉：
    /// 服务端看到 `taskId: null` 会当成「传了一个空字符串」。
    fn args(&self, extra: Value) -> Value {
        let mut object = match extra {
            Value::Object(map) => map,
            _ => serde_json::Map::new(),
        };
        if let Some(root) = &self.root {
            object.insert("root".into(), json!(root));
        }
        if let Some(task) = &self.task {
            object.insert("taskId".into(), json!(task));
        }
        if let Some(status) = &self.status {
            if !object.contains_key("status") {
                object.insert("status".into(), json!(status));
            }
        }
        if let Some(title) = object
            .get("title")
            .and_then(Value::as_str)
            .map(str::to_string)
        {
            if title.is_empty() {
                object.remove("title");
            }
        }
        Value::Object(object)
    }
}

fn caller() -> String {
    std::env::var("PHI_CALLER").unwrap_or_else(|_| "cli:phi".into())
}

fn mcp_caller() -> String {
    std::env::var("PHI_CALLER").unwrap_or_default()
}

/// 控制面地址、令牌与一个当前线程的运行时。
///
/// 刻意不用 `reqwest::blocking`：那会再拉一套独立的运行时；这里只是把
/// 一次性的请求放进同一个 runtime 里跑完就丢。
fn client_with(
    pair: Option<(u16, String)>,
) -> Result<(String, String, reqwest::Client, tokio::runtime::Runtime), String> {
    let (port, token) = pair.ok_or_else(|| {
        "phi 的控制面没有在运行：先在 phi 设置里打开「控制面」，或确认 phi 已经启动".to_string()
    })?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| format!("runtime:{error}"))?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|error| format!("http-client:{error}"))?;
    Ok((format!("http://127.0.0.1:{port}"), token, client, runtime))
}

fn call(tool: &str, arguments: Value) -> Result<Value, String> {
    let (base, token, client, runtime) = client_with(cli_endpoint())?;
    let response = runtime.block_on(async {
        client
            .post(format!("{base}/control"))
            .header("x-phi-token", token)
            .header("x-phi-caller", caller())
            .json(&json!({ "tool": tool, "args": arguments }))
            .send()
            .await
            .map_err(|error| format!("control-request:{error}"))
    })?;
    let status = response.status().as_u16();
    // 先按文本读：控制面拒绝请求时回的是纯文本（`unauthorized`、
    // `caller-required: ...`），先 `.json()` 会把真正的原因换成
    // 「expected value at line 1 column 1」，用户只能看到一句解析错误。
    let body = runtime
        .block_on(response.text())
        .map_err(|error| format!("control-body:{error}"))?;
    interpret_response(status, &body)
}

/// 把控制面的响应翻译成命令行能看懂的结果。
///
/// 只有成功响应与工具执行失败（400 + JSON）带 JSON 体；认证失败、请求体不合法
/// 这些是纯文本，要原样带出去，不能让调用方以为「连上了但解析不了」。
fn interpret_response(status: u16, body: &str) -> Result<Value, String> {
    let parsed: Option<Value> = serde_json::from_str(body).ok();
    if (200..300).contains(&status) {
        return Ok(parsed
            .as_ref()
            .and_then(|value| value.get("result"))
            .cloned()
            .unwrap_or(Value::Null));
    }
    if let Some(error) = parsed
        .as_ref()
        .and_then(|value| value.get("error"))
        .and_then(Value::as_str)
    {
        return Err(error.to_string());
    }
    let detail = body.trim();
    Err(match status {
        401 | 403 => "控制面令牌不对：phi 重启后可能已经换了新令牌，重新运行一次命令；\
                      仍然不行就在设置里关掉再打开「控制面」"
            .to_string(),
        429 => format!("控制面拒绝了这次写入（频次上限）{detail}"),
        // 4xx 的纯文本体是控制面自己写的说明（`caller-required: ...`、
        // `invalid-json`），已经是给人看的，再套一层前缀反而埋掉重点。
        _ if status < 500 && !detail.is_empty() => detail.to_string(),
        _ if detail.is_empty() => format!("control-failed:{status}"),
        _ => format!("control-failed:{status} {detail}"),
    })
}

/// `phi mcp`：把 stdin 的 JSON-RPC 逐行转给控制面，再把响应打回 stdout。
///
/// 不自己实现 MCP 的语义：这里一旦开始「顺便处理一下 initialize」，
/// 就会出现两套工具清单，迟早对不上。
fn serve_stdio() -> i32 {
    use std::io::{BufRead, Write};

    let (base, token, client, runtime) = match client_with(endpoint()) {
        Ok(parts) => parts,
        Err(error) => {
            eprintln!("{error}");
            return 1;
        }
    };
    let stdout = std::io::stdout();
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let caller_id = mcp_caller();
        let response = runtime.block_on(async {
            let req = client
                .post(format!("{base}/mcp"))
                .header("x-phi-token", token.clone())
                .header("content-type", "application/json")
                .body(line.clone());
            let req = if caller_id.trim().is_empty() {
                req
            } else {
                req.header("x-phi-caller", caller_id)
            };
            req.send().await
        });
        let req_id = serde_json::from_str::<Value>(&line)
            .ok()
            .and_then(|v| v.get("id").cloned());
        let mut out = stdout.lock();
        match response {
            Ok(response) => {
                // 通知请求服务端回 202 无 body：那就什么都不写，MCP 客户端看得懂。
                let status = response.status();
                let body = runtime.block_on(response.text()).unwrap_or_default();
                if status.is_success() {
                    if !body.trim().is_empty() {
                        let _ = writeln!(out, "{body}");
                    }
                } else if let Some(id) = req_id {
                    let detail = if body.trim().is_empty() {
                        format!("control-http-{}", status.as_u16())
                    } else {
                        body.trim().to_string()
                    };
                    let _ = writeln!(
                        out,
                        "{}",
                        json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": { "code": -32000, "message": detail }
                        })
                    );
                }
            }
            Err(error) => {
                if let Some(id) = req_id {
                    let _ = writeln!(
                        out,
                        "{}",
                        json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": { "code": -32000, "message": format!("phi 控制面不可达：{error}") }
                        })
                    );
                }
            }
        }
        let _ = out.flush();
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|item| item.to_string()).collect()
    }

    #[test]
    fn only_known_commands_take_over_the_process() {
        assert!(dispatch(&args(&["--hidden"])).is_none());
        assert!(dispatch(&args(&[])).is_none());
    }

    #[test]
    fn options_fold_into_tool_arguments() {
        let options = Options::parse(&args(&["--root", "/r", "--task", "TASK-1"])).unwrap();
        let merged = options.args(json!({"status": "Done"}));
        assert_eq!(merged["root"], json!("/r"));
        assert_eq!(merged["taskId"], json!("TASK-1"));
        assert_eq!(merged["status"], json!("Done"));
    }

    #[test]
    fn empty_title_is_dropped_instead_of_becoming_a_blank_card() {
        let options = Options::parse(&args(&["--root", "/r", "--title", ""])).unwrap();
        let merged = options.args(json!({"title": ""}));
        assert!(merged.get("title").is_none());
    }

    #[test]
    fn plain_text_rejections_keep_their_reason() {
        // 控制面拒绝时回纯文本：以前先按 JSON 解析，报的是「解析失败」。
        let error = interpret_response(401, "unauthorized").expect_err("401");
        assert!(error.contains("令牌"), "{error}");
        // 提示语是给人读的一句话：折行留下的缩进不许漏进正文。
        assert!(!error.contains("  "), "提示语里有多余空白: {error}");
        assert!(error.contains("命令；仍然不行"), "{error}");
        let error = interpret_response(400, "caller-required: 传 caller").expect_err("400");
        assert_eq!(error, "caller-required: 传 caller");
        let error = interpret_response(500, "").expect_err("500");
        assert_eq!(error, "control-failed:500");
        let error = interpret_response(502, "  bad gateway ").expect_err("502");
        assert_eq!(error, "control-failed:502 bad gateway");
    }

    #[test]
    fn json_results_and_tool_errors_round_trip() {
        let value = interpret_response(200, r#"{"ok":true,"result":{"id":"TASK-1"}}"#).expect("ok");
        assert_eq!(value["id"], json!("TASK-1"));
        // 工具自己失败时是 400 + JSON，原因照旧原样透出。
        let error =
            interpret_response(400, r#"{"ok":false,"error":"write-rate-limited:1 分钟内"}"#)
                .expect_err("rate limited");
        assert!(error.starts_with("write-rate-limited"), "{error}");
        // 200 但没有 result（比如返回 null）不 panic。
        assert_eq!(interpret_response(200, "null").expect("null"), Value::Null);
    }

    #[test]
    fn parse_gateway_and_daemon_gateway_flags() {
        assert_eq!(
            parse_gateway_command(&args(&["--port", "16000", "--print-env"])).expect("gw start"),
            GatewayCommand::Start {
                host: None,
                port: Some(16000),
                print_env: true
            }
        );
        assert_eq!(
            parse_gateway_command(&args(&["env", "--app", "claude", "--port", "16000"]))
                .expect("gw env"),
            GatewayCommand::Env {
                host: None,
                port: Some(16000),
                app: Some("claude".into())
            }
        );
        assert!(parse_gateway_command(&args(&["--host", "0.0.0.0"])).is_err());
        assert_eq!(
            parse_daemon_command(&args(&["start", "--gateway-port", "15999", "--foreground"]))
                .expect("daemon gw"),
            DaemonCommand::Start {
                port: DEFAULT_DAEMON_PORT,
                foreground: true,
                with_gateway: true,
                gateway_port: Some(15999)
            }
        );
    }

    #[test]
    fn gateway_status_runs_inside_tokio_reactor_without_panicking() {
        let code = run_gateway_cli(&args(&["status", "--host", "127.0.0.1", "--port", "1"]));
        assert_eq!(code, 0);
    }
}
