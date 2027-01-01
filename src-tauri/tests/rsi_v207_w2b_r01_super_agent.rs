#[test]
fn tick_reports_exhausted_needs_you_and_event_sha_slice_is_utf8_safe() {
    let src = include_str!("../src/super_agent/tick.rs");
    let exh = src
        .find("已达到自动尝试上限，请确认下一步")
        .expect("exhausted branch");
    let exh_body: String = src[exh..].chars().take(700).collect();
    assert!(
        exh_body.contains("report.needs_you.push("),
        "exhausted retry transition to NeedsYou must emit report.needs_you"
    );
    let ev = include_str!("../src/super_agent/event.rs");
    assert!(
        !ev.contains("&pull.sha[..pull.sha.len().min(12)]"),
        "must not byte-slice pull.sha"
    );
}

#[test]
fn sidecar_handles_spaces_and_finish_exempt_from_step_budget() {
    let sc = include_str!("../src/super_agent/sidecar.rs");
    let fe = sc.find("fn from_env(").expect("from_env");
    let fe_body: String = sc[fe..].chars().take(400).collect();
    assert!(
        fe_body.contains("shlex::split("),
        "sidecar from_env must use shlex::split for paths with spaces"
    );
    let call = sc.find("async fn call(&mut self").expect("Session::call");
    let call_body: String = sc[call..].chars().take(500).collect();
    assert!(
        call_body.contains("name != \"finish\""),
        "finish tool must be exempt from step-budget-exhausted"
    );
}

#[test]
fn zellij_close_pane_worktree_symlink_and_control_fail_closed() {
    let zj = include_str!("../src/super_agent/worker/zellij.rs");
    assert!(
        !zj.contains("if reason.contains(\"not found\") || reason.contains(\"no active session\")"),
        "close_pane must not treat arbitrary 'not found' errors (e.g. config/binary) as closed"
    );
    let wt = include_str!("../src/super_agent/worktree.rs");
    let rm = wt.find("pub fn remove(").expect("worktree remove");
    let rm_body: String = wt[rm..].chars().take(1200).collect();
    assert!(
        rm_body.contains("symlink_metadata(&base)"),
        "worktree remove must reject symlinked .worktrees base directory"
    );
    let cfb = wt
        .find("pub fn create_from_branch(")
        .expect("create_from_branch");
    let cfb_body: String = wt[cfb..].chars().take(600).collect();
    assert!(
        cfb_body.contains("validate_branch_ref("),
        "create_from_branch must validate branch ref"
    );
    let ctl = include_str!("../src/super_agent/control.rs");
    let ea = ctl.find("fn ensure_allowed(").expect("ensure_allowed");
    let ea_body: String = ctl[ea..].chars().take(800).collect();
    assert!(
        !ea_body.contains("Err(_) => return Ok(())"),
        "ensure_allowed must fail closed when card read fails"
    );
}
