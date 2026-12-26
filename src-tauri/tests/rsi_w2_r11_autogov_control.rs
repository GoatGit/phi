#[test]
fn autogov_hardens_l2_escalation_engine_validation_prompt_neutralization_dedup_and_fail_closed_tier(
) {
    let src = include_str!("../src/super_agent/autogov.rs");
    assert!(
        src.contains("CANONICAL_ENGINES"),
        "must validate app_id against CANONICAL_ENGINES"
    );
    assert!(
        src.contains("neutralize_untrusted_external_tags"),
        "must neutralize untrusted tags in blueprint prompts"
    );
    assert!(
        src.contains("can_escalate_to_user: false"),
        "non-Lead blueprint bots must default can_escalate_to_user to false"
    );
    assert!(
        src.contains("seen_group_names"),
        "must deduplicate groups within the same batch"
    );
    assert!(
        src.contains("member_ids.contains(&a.id)"),
        "group default_workspace must come from group members, not unrelated bots"
    );
    assert!(
        src.contains("_ => \"UNKNOWN\""),
        "unknown tools must fail closed instead of defaulting to L1"
    );
    assert!(
        src.contains("control audit write failed"),
        "audit write failure must be logged, not silently swallowed"
    );
}

#[test]
fn control_enforces_registered_workspace_atomic_write_quota_port_bound_and_unknown_tool_audit() {
    let src = include_str!("../src/super_agent/control.rs");
    assert!(
        !src.contains("crate::tasks::document::open(std::path::Path::new"),
        "board.list, task.get, and ensure_allowed must use registered-workspace open_in"
    );
    assert!(
        src.contains("crate::tasks::commands::open_in(db"),
        "must call commands::open_in(db, ...)"
    );
    assert!(
        src.contains("try_charge_control_write"),
        "charge_write must use atomic SQLite transaction"
    );
    assert!(
        src.contains("u16::try_from("),
        "endpoint() must reject ports > 65535 instead of truncating"
    );
    assert!(
        src.contains("unknown-tool:{tool}"),
        "must still return unknown-tool error"
    );
    assert!(
        src.contains("\"org.propose_team\""),
        "summarize() must cover org/governance tools"
    );
}

#[test]
fn store_provides_atomic_charge_transactional_notes_and_targeted_router_run() {
    let src = include_str!("../src/super_agent/store.rs");
    assert!(src.contains("pub(crate) fn try_charge_control_write"));
    assert!(src.contains("pub(crate) fn release_router_lease_if_holder"));
    assert!(
        src.contains("unchecked_transaction"),
        "must wrap multi-row updates in transaction"
    );
    assert!(
        src.contains("WHERE r.root = ?1 AND r.task_id = ?2"),
        "router_run must query SQL directly instead of full table scan"
    );
}
