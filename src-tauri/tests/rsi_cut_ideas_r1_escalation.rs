//! Super RSI Cut — IDEAS.md I-003 & I-002 (Round 1)
//! 锁定层级 Bot 的 `canEscalateToUser` 上报权限硬策略与 Worker 启动指令瘦身：
//! 1. 默认值向后兼容：`RouterAgent` 缺字段反序列化时 `can_escalate_to_user == true`；
//! 2. `can_escalate_to_user == false` 时：
//!    - `harness()` 必须包含禁止直接上报用户、转交 Lead Bot 汇总的硬策略；
//!    - `harness()` 不得再向底层 Worker 注入直接问用户的 `需要先问用户` 条目；
//!    - `format_escalation_detail()` 必须为上报说明加上 `[需 Lead 汇总]` 前缀；
//! 3. `can_escalate_to_user == true` 时：保持原有行为不变，不冗余注入限制文案。

use phi_lib::super_agent::model::RouterAgent;

#[test]
fn default_router_agent_allows_user_escalation() {
    let raw = r#"{
        "id": "worker-1",
        "name": "Worker",
        "appId": "claude"
    }"#;
    let agent: RouterAgent = serde_json::from_str(raw).expect("deserialize RouterAgent");
    assert!(agent.can_escalate_to_user);
    assert_eq!(
        agent.format_escalation_detail("需要确认方案"),
        "需要确认方案"
    );
}

#[test]
fn restricted_worker_routes_escalation_to_lead_and_slims_ask_user_prompt() {
    let mut agent = RouterAgent {
        id: "sub-worker".into(),
        name: "Sub Worker".into(),
        description: "执行子任务".into(),
        app_id: "claude".into(),
        outcome: "完成指定改动".into(),
        ask_user_when: vec![
            "遇到不确定的数据库迁移方案".into(),
            "涉及生产环境配置变更".into(),
        ],
        can_escalate_to_user: false,
        ..RouterAgent::default()
    };

    let restricted_harness = agent.harness();
    assert!(
        restricted_harness.contains("禁止直接向用户发起 Needs You"),
        "expected hard escalation restriction in harness, got: {restricted_harness}"
    );
    assert!(
        restricted_harness.contains("Lead Bot"),
        "expected Lead Bot escalation target in harness, got: {restricted_harness}"
    );
    assert!(
        !restricted_harness.contains("需要先问用户"),
        "non-escalating worker should not receive ask_user_when block: {restricted_harness}"
    );
    assert_eq!(
        agent.format_escalation_detail("遇到阻塞"),
        "[需 Lead 汇总] 遇到阻塞"
    );

    agent.can_escalate_to_user = true;
    let open_harness = agent.harness();
    assert!(open_harness.contains("需要先问用户"));
    assert!(!open_harness.contains("禁止直接向用户发起 Needs You"));
    assert!(restricted_harness.chars().count() <= open_harness.chars().count() + 80);
}
