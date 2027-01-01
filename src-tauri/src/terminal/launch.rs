#[cfg(target_os = "macos")]
use std::{collections::BTreeMap, path::PathBuf};

pub const CLI_APPS: [&str; 10] = [
    "claude",
    "codex",
    "gemini",
    "antigravity",
    "grokbuild",
    "opencode",
    "openclaw",
    "hermes",
    "pi",
    "mcode",
];
pub fn cli(app: &str) -> Option<(&'static str, &'static [&'static str])> {
    Some(match app {
        "claude" => ("claude", &[]),
        "codex" => ("codex", &[]),
        "gemini" => ("gemini", &[]),
        "antigravity" => ("agy", &[]),
        "grokbuild" => ("grok", &[]),
        "opencode" => ("opencode", &[]),
        "openclaw" => ("openclaw", &["tui"]),
        "hermes" => ("hermes", &[]),
        "pi" => ("pi", &[]),
        "mcode" => ("mcode", &[]),
        _ => return None,
    })
}
pub fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// 工作区级 Shell 覆盖（I-057 / I-060）：支持 Windows/WSL2/PowerShell/CMD/sh。
#[cfg_attr(not(test), allow(dead_code))]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ShellOverride {
    #[default]
    Auto,
    Wsl,
    PowerShell,
    Cmd,
    Sh,
}

#[cfg_attr(not(test), allow(dead_code))]
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceShellSpec {
    #[serde(default)]
    pub shell: ShellOverride,
    #[serde(default)]
    pub wsl_distro: Option<String>,
}

/// 校验 WSL 发行版名称，避免参数注入。
#[cfg_attr(not(test), allow(dead_code))]
pub fn validate_wsl_distro(raw: &str) -> Result<String, String> {
    let clean = raw.trim();
    if clean.is_empty() {
        return Ok(String::new());
    }
    if clean.len() > 64
        || !clean
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
    {
        return Err("invalid-wsl-distro".into());
    }
    Ok(clean.to_string())
}

/// Windows 盘符路径转为 WSL 挂载路径（如 `C:\Users\a b` → `/mnt/c/Users/a b`）。
#[cfg_attr(not(test), allow(dead_code))]
pub fn windows_to_wsl_path(path: &str) -> Option<String> {
    let bytes = path.trim().as_bytes();
    if bytes.len() < 2 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' {
        return None;
    }
    if bytes.len() > 2 && bytes[2] != b'\\' && bytes[2] != b'/' {
        return None;
    }
    let drive = (bytes[0] as char).to_ascii_lowercase();
    let rest = if bytes.len() > 2 {
        path.trim()[3..].replace('\\', "/")
    } else {
        String::new()
    };
    let rest = rest.trim_start_matches('/');
    if rest.is_empty() {
        Some(format!("/mnt/{drive}"))
    } else {
        Some(format!("/mnt/{drive}/{rest}"))
    }
}

/// WSL 挂载路径转回 Windows 盘符路径（如 `/mnt/c/Users/a b` → `C:\Users\a b`）。
#[cfg_attr(not(test), allow(dead_code))]
pub fn wsl_to_windows_path(path: &str) -> Option<String> {
    let trimmed = path.trim();
    let after = trimmed.strip_prefix("/mnt/")?;
    let mut chars = after.chars();
    let drive = chars.next()?;
    if !drive.is_ascii_alphabetic() {
        return None;
    }
    match chars.next() {
        None => Some(format!("{}:\\", drive.to_ascii_uppercase())),
        Some('/') => {
            let rest = &after[2..].replace('/', "\\");
            let rest = rest.trim_start_matches('\\');
            if rest.is_empty() {
                Some(format!("{}:\\", drive.to_ascii_uppercase()))
            } else {
                Some(format!("{}:\\{}", drive.to_ascii_uppercase(), rest))
            }
        }
        Some(_) => None,
    }
}

/// 构造跨平台安全的 Shell 启动 argv（用于工作区 Shell 覆盖与 WSL CWD 恢复）。
#[cfg_attr(not(test), allow(dead_code))]
pub fn build_shell_launch_argv(
    spec: &WorkspaceShellSpec,
    cwd: &str,
) -> Result<Vec<String>, String> {
    let clean_cwd = cwd.trim();
    if clean_cwd.contains('\0') {
        return Err("invalid-directory".into());
    }
    match spec.shell {
        ShellOverride::Auto => Ok(Vec::new()),
        ShellOverride::Wsl => {
            let mut argv = vec!["wsl.exe".to_string()];
            if let Some(ref distro) = spec.wsl_distro {
                let valid = validate_wsl_distro(distro)?;
                if !valid.is_empty() {
                    argv.push("-d".into());
                    argv.push(valid);
                }
            }
            if !clean_cwd.is_empty() {
                let wsl_cwd = windows_to_wsl_path(clean_cwd)
                    .or_else(|| clean_cwd.starts_with('/').then(|| clean_cwd.to_string()))
                    .ok_or_else(|| "invalid-wsl-directory".to_string())?;
                argv.push("--cd".into());
                argv.push(wsl_cwd);
            }
            Ok(argv)
        }
        ShellOverride::PowerShell => {
            let mut argv = vec![
                "powershell.exe".to_string(),
                "-NoLogo".to_string(),
                "-NoExit".to_string(),
            ];
            if !clean_cwd.is_empty() {
                // PowerShell 单引号字面量内用双单引号转义，避免 `$()`/反引号注入
                let escaped = clean_cwd.replace('\'', "''");
                argv.push("-Command".into());
                argv.push(format!("Set-Location -LiteralPath '{escaped}'"));
            }
            Ok(argv)
        }
        ShellOverride::Cmd => {
            if clean_cwd.contains('"') {
                return Err("invalid-directory".into());
            }
            let mut argv = vec!["cmd.exe".to_string()];
            if !clean_cwd.is_empty() {
                argv.push("/K".into());
                argv.push(format!("cd /d \"{clean_cwd}\""));
            }
            Ok(argv)
        }
        ShellOverride::Sh => Ok(vec!["sh".to_string(), "-il".to_string()]),
    }
}

/// 后台 worker 的非交互启动参数。
///
/// 这不是风格选择，是「调度器能不能知道任务停了」的前提：交互式 TUI 跑完一轮会
/// 停在提示符等人，进程不死、也没有退出码——卡片就只能永远显示「运行中」，一直
/// 占着并发位，后面的卡一张也派不出去。换到这些 CLI 自己的非交互模式后，跑完就
/// 带退出码退出，`exit_hook` 的 journal 与 pane 双重佐证才真的成立。
///
/// 没把握的 CLI 一律返回 `None`，保持原来的交互式启动；卡死由调度器的
/// `stall_seconds` 上限兜底，不会比改动前更差。
pub fn worker_flags(app: &str) -> Option<&'static [&'static str]> {
    Some(match app {
        // `exec` 默认就是 approval=never：无人值守时没人能点「允许」，内置浏览这类走
        // 审批的工具一律会被直接拒掉，所以 worker 只能自己从 shell 联网。而
        // `workspace-write` 的默认策略是断网（实测 curl 报 Could not resolve host），
        // 这里只放开 network_access：写边界仍锁在工作区，没有取消沙箱。
        "codex" => &[
            "exec",
            "-s",
            "workspace-write",
            "-c",
            "sandbox_workspace_write.network_access=true",
            "--skip-git-repo-check",
        ],
        // 非交互模式下没人能点「允许」：至少要放开编辑，否则它一个字都改不了。
        // 注意：claude 的 `-p` 是布尔开关（prompt 为末尾位置参数）；
        // gemini / antigravity(agy) 的 `-p` 是带值选项，必须写成 `-p=<prompt>` 并放在最后，
        // 否则 `-p` 会吞掉紧跟其后的 `--approval-mode` / `--mode` 导致退出码 2。
        "claude" => &["-p", "--permission-mode", "acceptEdits"],
        "gemini" => &["--approval-mode", "auto_edit"],
        // agy 没有 --approval-mode：对应物是 `--mode`（accept-edits / auto / plan，
        // 见 `agy --help`）。`-p` 无头模式下 `accept-edits` 仍会因无法弹窗而自动拒绝
        // `command` 工具并以退出码 0 结束；按用户选择默认跳过审批。
        // 使用 `--output-format stream-json` 让终端实时展示工具调用与执行过程，
        // 并在 `prepare_worker` 里通过 `agy_stream.sh` 格式化为可读输出（同时保留退出码）。
        "antigravity" => &[
            "--mode",
            "accept-edits",
            "--dangerously-skip-permissions",
            "--output-format",
            "stream-json",
        ],
        "opencode" => &["run"],
        _ => return None,
    })
}

/// 续接一个指定会话要追加的参数；`None` 表示这个应用没有「按 id 续接」这条路。
///
/// 只收「非交互模式下也能按 id 续接」的两家，而且都验过真实 CLI：
/// - claude：`--resume <uuid>`
/// - opencode：`run -s <id>`
///
/// 其余应用有意不放进来，而不是「能凑就先凑」：gemini 的 `--resume` 收的是
/// 当前项目里的会话序号（`latest` / `5`），换台机器或清理过就指向别的对话；
/// codex 的 `exec resume` 是子命令，沙箱参数挂在父命令上，续接时能不能沿用
/// 现有那套 `-s workspace-write` 没有可靠依据——两边都宁可让卡片停在「等你」，
/// 也不要挂着一个人的名字去聊别人的上下文。
pub fn resume_arguments(app: &str, session: &str) -> Option<Vec<String>> {
    if !crate::tasks::repository::session_id_ok(session) {
        return None;
    }
    match app {
        "claude" => Some(vec!["--resume".into(), session.to_string()]),
        "opencode" => Some(vec!["-s".into(), session.to_string()]),
        "antigravity" => Some(vec!["--conversation".into(), session.to_string()]),
        _ => None,
    }
}

/// worker 的完整 arguments：非交互参数在前，续接参数其次（要跟在子命令后面、
/// 指令前面），指令最后，每一段单独转义。
///
/// 与 `prepare_with` 的 `arguments` 同一种格式，所以两条派发路径（zellij 与托管
/// 终端）不需要各写一套：谁能把 CLI 非交互地跑起来，谁就拿到同一份参数。
pub fn worker_arguments(app: &str, extra: &[String], resume: &[String], prompt: &str) -> String {
    let mut parts: Vec<String> = worker_flags(app)
        .unwrap_or(&[])
        .iter()
        .map(|part| quote(part))
        .collect();
    parts.extend(resume.iter().map(|part| quote(part)));
    parts.extend(extra.iter().map(|part| quote(part)));
    // gemini 与 antigravity(agy) 的 `-p` 会立即吃掉下一个 token 作为 prompt；
    // 使用 `-p=<prompt>` 既避免吞掉其他 flag，也防止以 `-` 开头的 prompt 被当成选项。
    if matches!(app, "antigravity" | "gemini") {
        parts.push(quote(&format!("-p={prompt}")));
    } else {
        parts.push(quote(prompt));
    }
    parts.join(" ")
}
#[cfg(any(target_os = "macos", test))]
fn session_command(shell: &str, executable: &str, args: &[String]) -> String {
    [
        "/bin/sh",
        "-c",
        include_str!("session.sh"),
        "phi-terminal",
        shell,
        executable,
    ]
    .into_iter()
    .chain(args.iter().map(String::as_str))
    .map(quote)
    .collect::<Vec<_>>()
    .join(" ")
}
pub fn parse_arguments(value: &str) -> Result<Vec<String>, String> {
    if value.len() > 16_384 || value.contains('\0') {
        return Err("invalid-arguments".into());
    }
    let args = shlex::split(value).ok_or("invalid-arguments")?;
    if args.len() > 256 {
        return Err("invalid-arguments".into());
    }
    Ok(args)
}
pub fn validate_directory(value: &str) -> Result<(), String> {
    let path = std::path::Path::new(value);
    if value.len() > 4096 || value.contains('\0') || !path.is_absolute() || !path.is_dir() {
        return Err("invalid-directory".into());
    }
    std::fs::read_dir(path).map_err(|_| "invalid-directory")?;
    Ok(())
}
#[cfg(target_os = "macos")]
pub struct LaunchPlan {
    pub command: String,
    pub cwd: PathBuf,
    pub environment: BTreeMap<String, String>,
}

/// 接棒需要的两样东西：哪个终端会话、退出记账往哪写。
/// 只有托管在 phi 自己的 PTY 里的会话才拿得到 CLI 的退出码。
#[cfg(target_os = "macos")]
pub struct ExitHookEnv<'a> {
    pub terminal_id: &'a str,
    pub journal: &'a std::path::Path,
}
/// 后台 worker 交给 pane 的东西：一条 argv，没有 shell 参与拼接。
///
/// 为什么不用 LaunchPlan 的那条命令串：zellij 的 pane 由 server 起的，
/// 客户端的环境变量不会被带进 pane（实测 `FOO=bar zellij action new-pane`
/// 里看不到 FOO）。所以 CLI 自己的配置目录、PATH、退出记账路径都必须写进
/// argv 本身——`/usr/bin/env K=V ...` 是唯一不需要再拼引号的做法。
#[cfg(target_os = "macos")]
pub struct WorkerLaunch {
    pub argv: Vec<String>,
    pub cwd: PathBuf,
}

/// `session.sh` 的同门师弟：跑 CLI、记退出码、不落回交互式 shell。
#[cfg(target_os = "macos")]
pub const WORKER_SUPERVISOR: &str = include_str!("worker.sh");

#[cfg(target_os = "macos")]
pub const AGY_STREAM_FORMATTER: &str = include_str!("agy_stream.sh");

/// 启动一个 CLI 要的全部事实。托管 PTY 与 zellij pane 共用这一份解析，
/// 免得两条路径对「用哪个可执行文件、带哪些环境变量」各说一套。
#[cfg(target_os = "macos")]
struct Resolved {
    cwd: PathBuf,
    executable: PathBuf,
    args: Vec<String>,
    path: String,
    /// 该 CLI 自己的配置目录（CLAUDE_CONFIG_DIR / CODEX_HOME …）。
    custom: Option<(&'static str, String)>,
    /// 启动时要注入子进程的额外环境变量（目前只有 Antigravity CLI 用它）。
    extra_env: Vec<(String, String)>,
}

#[cfg(target_os = "macos")]
fn resolve(
    app: &str,
    cwd: &str,
    arguments: &str,
    extra_env: Vec<(String, String)>,
) -> Result<Resolved, String> {
    let (tool, args) = cli(app).ok_or("unsupported-app")?;
    let extra_args = parse_arguments(arguments)?;
    validate_directory(cwd)?;
    // PHI's directory setting alone does not redirect these CLIs. Refuse an
    // unverified override instead of silently launching with another account.
    let unverified_directory = match app {
        "gemini" => crate::settings::get_gemini_override_dir().map(|p| (p, ".gemini")),
        "grokbuild" => crate::settings::get_grok_override_dir().map(|p| (p, ".grok")),
        _ => None,
    };
    if let Some((directory, default)) = unverified_directory {
        if directory != crate::config::get_home_dir().join(default) {
            return Err("unsupported-config-directory".into());
        }
    }
    let cwd = PathBuf::from(cwd);
    let (executable, path) = crate::commands::misc::embedded_cli_environment(tool)?;
    let args: Vec<_> = args
        .iter()
        .map(|s| s.to_string())
        .chain(extra_args)
        .collect();
    let custom = match app {
        "claude" => crate::settings::get_claude_override_dir().map(|p| ("CLAUDE_CONFIG_DIR", p)),
        "codex" => crate::settings::get_codex_override_dir().map(|p| ("CODEX_HOME", p)),
        "hermes" => Some(("HERMES_HOME", crate::hermes_config::get_hermes_dir())),
        "opencode" => Some((
            "OPENCODE_CONFIG_DIR",
            crate::opencode_config::get_opencode_dir(),
        )),
        "openclaw" => Some((
            "OPENCLAW_STATE_DIR",
            crate::openclaw_config::get_openclaw_dir(),
        )),
        "pi" => Some((
            "PI_CODING_AGENT_DIR",
            crate::pi_config::get_pi_agent_dir().map_err(|_| "invalid-config-directory")?,
        )),
        "mcode" => Some(("MINIMAX_DATA_DIR", crate::mcode_config::data_dir())),
        _ => None,
    };
    Ok(Resolved {
        cwd,
        executable,
        args,
        path,
        custom: custom.map(|(key, value)| (key, value.to_string_lossy().into_owned())),
        extra_env,
    })
}

#[cfg(target_os = "macos")]
pub fn prepare_with(
    app: &str,
    cwd: &str,
    arguments: &str,
    exit_hook: Option<ExitHookEnv<'_>>,
    extra_env: Vec<(String, String)>,
) -> Result<LaunchPlan, String> {
    let resolved = resolve(app, cwd, arguments, extra_env)?;
    // The PTY belongs to the terminal session, not to the initial CLI.
    // Run the CLI as a child, then return to a usable shell when it exits.
    let command = session_command(
        &crate::commands::misc::get_user_shell(),
        &resolved.executable.to_string_lossy(),
        &resolved.args,
    );
    let mut environment: BTreeMap<String, String> = BTreeMap::from([
        ("PATH".to_string(), resolved.path),
        ("TERM".to_string(), "xterm-256color".to_string()),
        ("COLORTERM".to_string(), "truecolor".to_string()),
    ]);
    if let Some((key, value)) = resolved.custom {
        environment.insert(key.into(), value);
    }
    for (key, value) in resolved.extra_env {
        environment.insert(key, value);
    }
    if let Some(exit_hook) = exit_hook {
        // session.sh 只认这三个环境变量：没有它们就完全不记账，
        // 不走接棒的启动路径行为不变。
        environment.insert(
            crate::exit_hook::JOURNAL_ENV.into(),
            exit_hook.journal.to_string_lossy().into_owned(),
        );
        environment.insert(
            crate::exit_hook::TERMINAL_ENV.into(),
            exit_hook.terminal_id.into(),
        );
        environment.insert(crate::exit_hook::APP_ENV.into(), app.into());
    }
    Ok(LaunchPlan {
        command,
        cwd: resolved.cwd,
        environment,
    })
}

/// 后台 worker 的 argv：环境变量内联、监督脚本内联、CLI 作为最后一个可执行文件。
#[cfg(target_os = "macos")]
pub fn prepare_worker(
    app: &str,
    cwd: &str,
    arguments: &str,
    exit_hook: ExitHookEnv<'_>,
    extra_env: Vec<(String, String)>,
) -> Result<WorkerLaunch, String> {
    let resolved = resolve(app, cwd, arguments, extra_env)?;
    let mut environment: BTreeMap<String, String> = BTreeMap::from([
        ("PATH".to_string(), resolved.path),
        ("TERM".to_string(), "xterm-256color".to_string()),
        ("COLORTERM".to_string(), "truecolor".to_string()),
    ]);
    if let Some((key, value)) = resolved.custom {
        environment.insert(key.into(), value);
    }
    for (key, value) in resolved.extra_env {
        environment.insert(key, value);
    }
    environment.insert(
        crate::exit_hook::JOURNAL_ENV.into(),
        exit_hook.journal.to_string_lossy().into_owned(),
    );
    environment.insert(
        crate::exit_hook::TERMINAL_ENV.into(),
        exit_hook.terminal_id.into(),
    );
    environment.insert(crate::exit_hook::APP_ENV.into(), app.into());
    let mut argv = vec!["/usr/bin/env".to_string()];
    argv.extend(
        environment
            .iter()
            .map(|(key, value)| format!("{key}={value}")),
    );
    argv.push("/bin/sh".into());
    argv.push("-c".into());
    argv.push(WORKER_SUPERVISOR.into());
    argv.push("phi-worker".into());
    if app.eq_ignore_ascii_case("antigravity") {
        argv.push("/bin/sh".into());
        argv.push("-c".into());
        argv.push(AGY_STREAM_FORMATTER.into());
        argv.push("phi-agy".into());
    }
    argv.push(resolved.executable.to_string_lossy().into_owned());
    argv.extend(resolved.args);
    Ok(WorkerLaunch {
        argv,
        cwd: resolved.cwd,
    })
}

/// 直接跑一条 argv（查看器：把 `zellij attach` 挂进 phi 自己的终端）。
/// 与 CLI 启动不同，这里没有 CLI 白名单，所以只接受绝对路径的 program。
#[cfg(target_os = "macos")]
pub fn prepare_raw(
    cwd: &str,
    argv: &[String],
    environment: BTreeMap<String, String>,
) -> Result<LaunchPlan, String> {
    validate_directory(cwd)?;
    let (program, args) = argv.split_first().ok_or("invalid-arguments")?;
    if program.contains('\0') || !PathBuf::from(program).is_absolute() {
        return Err("invalid-arguments".into());
    }
    let command = session_command(&crate::commands::misc::get_user_shell(), program, args);
    Ok(LaunchPlan {
        command,
        cwd: PathBuf::from(cwd),
        environment,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn workers_run_in_their_non_interactive_mode() {
        // 交互式 TUI 跑完一轮会停在提示符，进程不死也没有退出码；调度器靠退出
        // 记账判定「是不是停了」，所以后台 worker 必须走 CLI 自己的非交互模式。
        let prompt = "读 backlog/tasks/task-1 - 芳芳说的发生.md 这张任务卡";
        assert_eq!(
            parse_arguments(&worker_arguments("codex", &[], &[], prompt)).unwrap(),
            vec![
                "exec",
                "-s",
                "workspace-write",
                "-c",
                "sandbox_workspace_write.network_access=true",
                "--skip-git-repo-check",
                prompt
            ]
        );
        // 审批为 never 时联网只能走 shell；沙箱默认断网，这条覆盖必须真的开着。
        assert!(worker_flags("codex")
            .unwrap()
            .contains(&"sandbox_workspace_write.network_access=true"));
        // 只放开网络，不放开隔离：不能滑到 danger-full-access 或 bypass。
        assert!(!worker_flags("codex")
            .unwrap()
            .iter()
            .any(|flag| flag.contains("dangerously-bypass")));
        // 非交互模式没人能点「允许」：至少要能改文件。
        assert!(worker_flags("claude")
            .unwrap()
            .contains(&"--permission-mode"));
        assert!(worker_flags("claude").unwrap().contains(&"acceptEdits"));
        assert_eq!(worker_flags("gemini").unwrap()[0], "--approval-mode");
        assert_eq!(
            worker_flags("antigravity").unwrap(),
            &[
                "--mode",
                "accept-edits",
                "--dangerously-skip-permissions",
                "--output-format",
                "stream-json",
            ]
        );
        assert_eq!(worker_flags("opencode").unwrap(), &["run"]);
        // 没有验证过非交互模式的 CLI 一字不加：宁可由卡死看门狗兜底，
        // 也不能凭空塞一个它不认的参数。
        assert_eq!(worker_flags("pi"), None);
        assert_eq!(
            parse_arguments(&worker_arguments("pi", &[], &[], prompt)).unwrap(),
            vec![prompt]
        );
    }

    /// 续接会话只有两家：其余应用宁可停在「等你」，也不猜一个自己没把握的参数。
    #[test]
    fn only_apps_with_a_verified_resume_flag_can_continue_a_session() {
        assert_eq!(
            resume_arguments("claude", "6f1c8f0e-33c4-4c3a-9a2f-2b7f0d6a1b55").unwrap(),
            vec![
                "--resume".to_string(),
                "6f1c8f0e-33c4-4c3a-9a2f-2b7f0d6a1b55".to_string()
            ]
        );
        assert_eq!(
            resume_arguments("opencode", "ses_2ab31").unwrap(),
            vec!["-s".to_string(), "ses_2ab31".to_string()]
        );
        assert_eq!(
            resume_arguments("antigravity", "00fad5b7-e6d0-44f6-bc15-a6adb35b8107").unwrap(),
            vec![
                "--conversation".to_string(),
                "00fad5b7-e6d0-44f6-bc15-a6adb35b8107".to_string()
            ]
        );
        // gemini 的 --resume 收的是项目内序号，codex 的 resume 是子命令且沙箱参数
        // 挂在父命令上：都没有可靠依据，因此不支持。
        assert_eq!(resume_arguments("gemini", "latest"), None);
        assert_eq!(resume_arguments("codex", "019aff6e-1f25"), None);
        assert_eq!(resume_arguments("pi", "abc"), None);
        // 一个带空白或引号的 id 会把后面的参数拆成两段。
        assert_eq!(resume_arguments("claude", "bad id"), None);
        assert_eq!(resume_arguments("claude", "x;rm -rf /"), None);
    }

    /// 续接参数要跟在非交互参数之后、指令之前：claude 的 prompt 是位置参数，
    /// 放到最后一段才算「这一次要做什么」，而不是被当成 resume 的值。
    #[test]
    fn resume_arguments_sit_between_the_startup_flags_and_the_prompt() {
        let prompt = "读这张任务卡";
        let resume = resume_arguments("claude", "abc-123").unwrap();
        assert_eq!(
            parse_arguments(&worker_arguments("claude", &[], &resume, prompt)).unwrap(),
            vec![
                "-p",
                "--permission-mode",
                "acceptEdits",
                "--resume",
                "abc-123",
                prompt
            ]
        );
        let resume = resume_arguments("opencode", "ses_2ab31").unwrap();
        assert_eq!(
            parse_arguments(&worker_arguments("opencode", &[], &resume, prompt)).unwrap(),
            vec!["run", "-s", "ses_2ab31", prompt]
        );
        let resume = resume_arguments("antigravity", "conv-1").unwrap();
        assert_eq!(
            parse_arguments(&worker_arguments("antigravity", &[], &resume, prompt)).unwrap(),
            vec![
                "--mode",
                "accept-edits",
                "--dangerously-skip-permissions",
                "--output-format",
                "stream-json",
                "--conversation",
                "conv-1",
                &format!("-p={prompt}")
            ]
        );
        assert_eq!(
            parse_arguments(&worker_arguments("gemini", &[], &[], prompt)).unwrap(),
            vec!["--approval-mode", "auto_edit", &format!("-p={prompt}")]
        );
    }

    #[test]
    fn capabilities_are_not_proxy_apps() {
        assert_eq!(CLI_APPS.len(), 10);
        assert!(cli("claude-desktop").is_none());
        assert_eq!(cli("openclaw"), Some(("openclaw", &["tui"][..])));
        assert_eq!(cli("grokbuild").unwrap().0, "grok");
        // Antigravity CLI 的命令名是 agy，不是 antigravity。
        assert_eq!(cli("antigravity").unwrap().0, "agy");
        assert!(cli("claude; rm").is_none());
    }
    #[test]
    fn parses_arguments_without_shell_expansion() {
        assert_eq!(parse_arguments("  ").unwrap(), Vec::<String>::new());
        assert_eq!(
            parse_arguments(r#"--model "model name" --resume '中文 session' '' a\ b '$(echo unsafe)' ';' "`date`""#).unwrap(),
            ["--model", "model name", "--resume", "中文 session", "", "a b", "$(echo unsafe)", ";", "`date`"]
        );
        for invalid in [
            "\"unterminated",
            "'unterminated",
            "trailing\\",
            "nul\0value",
        ] {
            assert_eq!(parse_arguments(invalid).unwrap_err(), "invalid-arguments");
        }
        assert!(parse_arguments(&"a ".repeat(257)).is_err());
        assert!(parse_arguments(&"a".repeat(16_385)).is_err());
    }
    #[test]
    fn launch_directory_must_be_an_accessible_absolute_directory() {
        let directory = tempfile::tempdir().unwrap();
        assert!(validate_directory(directory.path().to_str().unwrap()).is_ok());
        for value in ["", "relative/path", "\0", "/phi/nonexistent/workspace"] {
            assert_eq!(validate_directory(value).unwrap_err(), "invalid-directory");
        }
        let file = directory.path().join("file");
        std::fs::write(&file, "data").unwrap();
        assert!(validate_directory(file.to_str().unwrap()).is_err());
    }
    #[test]
    #[cfg(unix)]
    fn parsed_arguments_arrive_as_literal_argv() {
        let text = r#"--model 'model name' '' '中文项目' 'a"b' "'" '$(exit 99)' '`exit 98`' '; exit 97' '*.rs' '$HOME'"#;
        let args = parse_arguments(text).unwrap();
        let command = args.iter().map(|s| quote(s)).collect::<Vec<_>>().join(" ");
        let output = std::process::Command::new("/bin/sh")
            .args(["-c", &format!("printf '%s\\0' {command}")])
            .output()
            .unwrap();
        assert!(output.status.success());
        let actual: Vec<_> = output.stdout.split(|b| *b == 0).collect();
        assert_eq!(
            &actual[..actual.len() - 1],
            args.iter().map(|s| s.as_bytes()).collect::<Vec<_>>()
        );
    }
    #[test]
    #[cfg(unix)]
    fn supervisor_preserves_cli_arguments_and_enters_shell_after_nonzero_exit() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("cli with ' quotes");
        let shell = dir.path().join("shell with spaces");
        std::fs::write(&cli, "#!/bin/sh\nprintf '%s\\0' \"$@\"\nexit 7\n").unwrap();
        std::fs::write(&shell, "#!/bin/sh\nprintf 'SHELL_READY:%s' \"$1\"\n").unwrap();
        for path in [&cli, &shell] {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let args = vec![
            "model name".into(),
            "'".into(),
            "$(exit 99)".into(),
            "".into(),
        ];
        let command = session_command(shell.to_str().unwrap(), cli.to_str().unwrap(), &args);
        let result = std::process::Command::new("/bin/sh")
            .args(["-c", &command])
            .output()
            .unwrap();
        assert!(result.status.success());
        let mut expected = args.join("\0");
        expected.push_str("\0SHELL_READY:-il");
        assert_eq!(result.stdout, expected.as_bytes());
    }
    /// worker 的监督脚本只有两个职责：记账、把退出码原样交回去。
    /// 少了后者，pane 会被判成「成功退出」，一次真实的失败就变成了「完成」。
    ///
    /// 条件必须与 [`WORKER_SUPERVISOR`] 一致：那个常量只在 macOS 下定义，
    /// 用 `cfg(unix)` 会让 Linux 的 Backend Checks 在引用处直接编不过。
    #[test]
    #[cfg(target_os = "macos")]
    fn worker_supervisor_records_the_exit_code_and_hands_it_back() {
        let dir = tempfile::tempdir().unwrap();
        let journal = dir.path().join("journal.log");
        let output = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                WORKER_SUPERVISOR,
                "phi-worker",
                "/bin/sh",
                "-c",
                "exit 7",
            ])
            .env("PHI_BATON_JOURNAL", &journal)
            .env("PHI_BATON_ID", "session-1")
            .env("PHI_BATON_APP", "codex")
            .env("PHI_BATON_WORKER_IGNORED", "1")
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(7));
        let line = std::fs::read_to_string(&journal).unwrap();
        let fields: Vec<&str> = line.trim_end().split('\t').collect();
        assert_eq!(fields[0], "session-1");
        assert_eq!(fields[1], "7");
        assert_eq!(fields[3], "codex");
    }

    /// 没有记账环境变量时不写文件、也不改变退出码：手动开的标签页不走这条路。
    #[test]
    #[cfg(target_os = "macos")]
    fn worker_supervisor_is_inert_without_the_journal_contract() {
        let output = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                WORKER_SUPERVISOR,
                "phi-worker",
                "/bin/sh",
                "-c",
                "exit 3",
            ])
            .env_remove("PHI_BATON_JOURNAL")
            .env_remove("PHI_BATON_ID")
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(3));
        assert!(output.stdout.is_empty());
    }

    #[test]
    fn windows_and_wsl_paths_roundtrip_safely() {
        assert_eq!(
            windows_to_wsl_path(r"C:\Users\dev\my repo"),
            Some("/mnt/c/Users/dev/my repo".to_string())
        );
        assert_eq!(windows_to_wsl_path("D:/"), Some("/mnt/d".to_string()));
        assert_eq!(windows_to_wsl_path(r"\\server\share"), None);
        assert_eq!(
            wsl_to_windows_path("/mnt/c/Users/dev/my repo"),
            Some(r"C:\Users\dev\my repo".to_string())
        );
        assert_eq!(wsl_to_windows_path("/mnt/d"), Some("D:\\".to_string()));
        assert_eq!(wsl_to_windows_path("/home/dev"), None);
    }

    #[test]
    fn shell_override_argv_escapes_paths_and_rejects_bad_distro() {
        let wsl = build_shell_launch_argv(
            &WorkspaceShellSpec {
                shell: ShellOverride::Wsl,
                wsl_distro: Some("Ubuntu-24.04".into()),
            },
            r"C:\work\my app",
        )
        .unwrap();
        assert_eq!(
            wsl,
            vec![
                "wsl.exe",
                "-d",
                "Ubuntu-24.04",
                "--cd",
                "/mnt/c/work/my app"
            ]
        );
        assert!(build_shell_launch_argv(
            &WorkspaceShellSpec {
                shell: ShellOverride::Wsl,
                wsl_distro: Some("Ubuntu; rm -rf /".into()),
            },
            r"C:\work",
        )
        .is_err());
        let ps = build_shell_launch_argv(
            &WorkspaceShellSpec {
                shell: ShellOverride::PowerShell,
                wsl_distro: None,
            },
            r"C:\it's $(bad)",
        )
        .unwrap();
        assert_eq!(ps[4], "Set-Location -LiteralPath 'C:\\it''s $(bad)'");
    }

    #[test]
    fn shell_tokens_are_literal() {
        #[cfg(unix)]
        for value in [
            "a b",
            "a'b",
            "$(touch /not-executed)",
            "中文\n项目",
            "`date`",
            "",
        ] {
            let output = std::process::Command::new("/bin/sh")
                .args(["-c", &format!("printf %s {}", quote(value))])
                .output()
                .unwrap();
            assert_eq!(String::from_utf8(output.stdout).unwrap(), value);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn agy_stream_formatter_formats_events_and_preserves_exit_code() {
        let emitter = r#"
printf '%s\n' '{"event":"init","conversation_id":"12345678-abcd","init":{"cwd":"/tmp/ws"}}'
printf '%s\n' 'plain warning'
printf '%s\n' '{"event":"step_update","step_update":{"step_type":"tool","state":"ACTIVE","tool_name":"run_command","tool_info":{"parameters":{"CommandLine":"echo hi"}}}}'
printf '%s\n' '{"event":"step_update","step_update":{"step_type":"tool","state":"DONE","tool_name":"run_command","duration_seconds":0.25,"tool_info":{"output":"Command exited with code 2.\nboom"}}}'
printf '%s\n' '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"DONE\n"}}'
printf '%s\n' '{"event":"result","result":{"status":"SUCCESS","duration_seconds":1.5,"usage":{"input_tokens":1200,"output_tokens":34,"cache_read_tokens":500}}}'
exit 7
"#;
        let output = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                AGY_STREAM_FORMATTER,
                "phi-agy",
                "/bin/sh",
                "-c",
                emitter,
            ])
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(7));
        let text = String::from_utf8_lossy(&output.stdout);
        assert!(text.contains("12345678"));
        assert!(text.contains("plain warning"));
        assert!(text.contains("run_command"));
        assert!(text.contains("echo hi"));
        assert!(text.contains("✗"));
        assert!(text.contains("DONE"));
        assert!(text.contains("in 1.2k / out 34 / cache 500"));
    }
}
