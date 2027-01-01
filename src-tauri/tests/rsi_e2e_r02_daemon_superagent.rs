const DAEMON_RS: &str = include_str!("../src/daemon.rs");
const PROXY_SERVICE_RS: &str = include_str!("../src/services/proxy.rs");
const CIRCUIT_BREAKER_RS: &str = include_str!("../src/proxy/circuit_breaker.rs");
const EXIT_HOOK_SERVICE_RS: &str = include_str!("../src/exit_hook/service.rs");
const SUPER_AGENT_COMMANDS_RS: &str = include_str!("../src/super_agent/commands.rs");
const SUPER_AGENT_TICK_RS: &str = include_str!("../src/super_agent/tick.rs");
const WORKER_TERMINAL_RS: &str = include_str!("../src/super_agent/worker/terminal.rs");
const WORKER_ZELLIJ_RS: &str = include_str!("../src/super_agent/worker/zellij.rs");

#[test]
fn r02_gateway_initializes_token_and_daemon_handles_ctrl_c_and_lock_order() {
    let gw_fn = DAEMON_RS
        .split("pub async fn start_headless_gateway")
        .nth(1)
        .and_then(|s| s.split("pub fn run_gateway_foreground").next())
        .unwrap_or("");
    assert!(
        gw_fn.contains("ingress::token("),
        "start_headless_gateway must initialize local-tokens.json before serving so `phi gateway status` does not report 401"
    );

    let fg_fn = DAEMON_RS
        .split("pub fn run_foreground")
        .nth(1)
        .and_then(|s| s.split("pub fn start_detached").next())
        .unwrap_or("");
    assert!(
        fg_fn.contains("tokio::signal::ctrl_c()"),
        "daemon run_foreground must handle Ctrl+C cleanly"
    );
    let lock_pos = fg_fn
        .find("acquire_lock_with_gateway")
        .expect("acquire_lock_with_gateway present");
    let gw_pos = fg_fn
        .find("start_headless_gateway")
        .expect("start_headless_gateway present");
    assert!(
        lock_pos < gw_pos,
        "daemon run_foreground must acquire lock before starting gateway/binding ports"
    );
}

#[test]
fn r02_proxy_start_failure_rolls_back_and_circuit_breaker_open_is_idempotent() {
    let start_fn = PROXY_SERVICE_RS
        .split("async fn start_server")
        .nth(1)
        .and_then(|s| s.split("async fn stop_server").next())
        .unwrap_or("");
    assert!(
        start_fn.contains("enabled_before") || start_fn.contains("restore_enabled"),
        "ProxyService::start_server must rollback proxy_enabled if server.start fails"
    );

    let open_fn = CIRCUIT_BREAKER_RS
        .split("async fn transition_to_open")
        .nth(1)
        .and_then(|s| s.split("async fn transition_to_closed").next())
        .unwrap_or("");
    assert!(
        open_fn.contains("CircuitState::Open") && open_fn.contains("return"),
        "transition_to_open must guard idempotently when already Open"
    );
}

#[test]
fn r02_exit_hook_excludes_router_workers_to_prevent_double_spawn() {
    let handle_fn = EXIT_HOOK_SERVICE_RS
        .split("fn handle_record(")
        .nth(1)
        .and_then(|s| s.split("let collected =").next())
        .unwrap_or("");
    assert!(
        handle_fn.contains("db.worker(&record.terminal_id)"),
        "exit_hook::service::handle_record must ignore Super Agent router_workers"
    );
}

#[test]
fn r02_super_agent_lifecycle_fingerprint_begin_finish_stall_and_timeouts() {
    let start_fn = SUPER_AGENT_COMMANDS_RS
        .split("pub(crate) async fn start_task_locked")
        .nth(1)
        .and_then(|s| s.split("}\n\n").next())
        .unwrap_or("");
    // Check full body by splitting at next fn comment/pub
    let start_body = SUPER_AGENT_COMMANDS_RS
        .split("let result = workers.dispatch(&spec);")
        .nth(1)
        .and_then(|s| s.split("\n/// ").next())
        .unwrap_or("");
    assert!(
        start_body.contains("begin_router_run"),
        "start_task_locked must call begin_router_run on successful dispatch"
    );
    assert!(
        start_body.contains("Some(fingerprint.as_str())")
            && !start_body.contains("run.card_fingerprint.as_deref()"),
        "start_task_locked must persist latest fingerprint on dispatch failure"
    );
    let _ = start_fn;

    let pause_body = SUPER_AGENT_COMMANDS_RS
        .split("pub(crate) async fn pause_task_locked")
        .nth(1)
        .and_then(|s| s.split("pub(crate) async fn force_end_locked").next())
        .unwrap_or("");
    assert!(
        pause_body.contains("finish_router_run"),
        "pause_task_locked must call finish_router_run"
    );
    let force_body = SUPER_AGENT_COMMANDS_RS
        .split("pub(crate) fn force_end_settle")
        .nth(1)
        .and_then(|s| s.split("fn leftover_worktree").next())
        .unwrap_or("");
    assert!(
        force_body.contains("finish_router_run"),
        "force_end_settle must call finish_router_run"
    );

    let stall_body = SUPER_AGENT_TICK_RS
        .split("// 超过上限还没结束")
        .nth(1)
        .and_then(|s| {
            s.split("report\n                .degraded\n                .push(format!(\"stalled:")
                .next()
        })
        .unwrap_or("");
    assert!(
        !stall_body.contains("let attempts = run.attempts + 1;"),
        "stalled watchdog must not double-increment attempts already incremented at dispatch"
    );
    assert!(
        stall_body.contains("finish_router_run"),
        "stalled watchdog must call finish_router_run"
    );

    assert!(
        !WORKER_TERMINAL_RS.contains("let _ = state.db.put_worker")
            && WORKER_TERMINAL_RS.contains("close_by_id(&snapshot.id);"),
        "TerminalWorker must close PTY if put_worker fails"
    );
    let put_worker_err_branch = WORKER_TERMINAL_RS
        .split("if let Err(error) = state.db.put_worker")
        .nth(1)
        .unwrap_or("");
    assert!(
        put_worker_err_branch.contains("close_by_id"),
        "TerminalWorker put_worker Err branch must close PTY"
    );

    let dispatch_body = WORKER_ZELLIJ_RS
        .split("fn dispatch(&self")
        .nth(1)
        .and_then(|s| s.split("fn cancel(&self").next())
        .unwrap_or("");
    assert!(
        !dispatch_body.contains("command.output()"),
        "ZellijWorkers::dispatch must not block TICK_LOCK indefinitely with raw command.output()"
    );
}
