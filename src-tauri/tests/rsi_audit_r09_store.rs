#[test]
fn super_agent_store_uses_atomic_state_update_and_transactional_plan_replace() {
    let store = include_str!("../src/super_agent/store.rs");
    let set_state_fn = store
        .split("pub(crate) fn set_router_state(")
        .nth(1)
        .and_then(|s| s.split("pub(crate) fn acquire_router_lease(").next())
        .expect("set_router_state must exist");
    assert!(
        set_state_fn.contains("router_task_runs") && set_state_fn.contains("ON CONFLICT"),
        "set_router_state must perform single-lock atomic upsert/update instead of read-drop-write"
    );
    let replace_plan_fn = store
        .split("pub(crate) fn replace_router_plan(")
        .nth(1)
        .and_then(|s| s.split("pub(crate) fn router_plan(").next())
        .expect("replace_router_plan must exist");
    assert!(
        replace_plan_fn.contains("unchecked_transaction")
            || replace_plan_fn.contains("transaction("),
        "replace_router_plan must run DELETE + INSERT inside a SQLite transaction"
    );
}

#[test]
fn control_write_endpoint_is_atomic_and_bots_store_delete_thread_is_transactional() {
    let control = include_str!("../src/super_agent/control.rs");
    let write_fn = control
        .split("fn write_endpoint(")
        .nth(1)
        .and_then(|s| s.split("struct HttpState").next())
        .expect("write_endpoint must exist");
    assert!(
        write_fn.contains("rename(") && write_fn.contains("sync_all()"),
        "control::write_endpoint must write temp file, fsync, and rename atomically"
    );

    let bots_store = include_str!("../src/bots/store.rs");
    let del_fn = bots_store
        .split("pub fn delete_bot_thread(&self")
        .nth(1)
        .and_then(|s| s.split("pub fn delete_bot_threads(").next())
        .expect("delete_bot_thread must exist");
    assert!(
        del_fn.contains("unchecked_transaction") || del_fn.contains("transaction("),
        "delete_bot_thread must wrap message+thread deletion in a transaction"
    );

    let worktree = include_str!("../src/super_agent/worktree.rs");
    assert!(
        !worktree.contains("let _ = std::fs::write(&owner, owner_label);"),
        "worktree must not swallow .owner write failures"
    );
    assert!(
        worktree.contains("process_group(0)") && worktree.contains("killpg"),
        "worktree hooks must kill the entire Unix process group on timeout"
    );
}
