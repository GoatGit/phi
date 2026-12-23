//! Super RSI Cut — IDEAS.md I-002 & I-003 (Round 3)
//! 验证：
//! 1. `prompt_with()` 对记忆文本做确定性瘦身（清除行尾空白、折叠多余连续空行，不丢语义正文）；
//! 2. `reconcile_escalation_detail()` 在 `worker_app` 指向 `can_escalate_to_user == false` 的 Bot 时，
//!    为 `NeedsYou` 说明自动加上 `[需 Lead 汇总]` 前缀；`true` 或未匹配时保持原样。

use phi_lib::super_agent::model::{RouterAgent, RouterSettings};

#[test]
fn prompt_with_compacts_trailing_whitespace_and_blank_lines() {
    let agent = RouterAgent {
        id: "worker-slim".into(),
        name: "Slim Worker".into(),
        app_id: "claude".into(),
        ..RouterAgent::default()
    };

    let bloated_memory = "第一条记忆   \n\n\n\n\n第二条记忆\t\t\n\n\n第三条记忆   \n\n";
    let prompt = agent.prompt_with("tasks/TASK-1.md", Some(bloated_memory));

    assert!(prompt.contains("第一条记忆"));
    assert!(prompt.contains("第二条记忆"));
    assert!(prompt.contains("第三条记忆"));
    assert!(
        !prompt.contains("\n\n\n"),
        "expected triple+ newlines to be collapsed, got:\n{prompt}"
    );
    assert!(
        !prompt.contains("   \n"),
        "expected trailing spaces to be trimmed, got:\n{prompt}"
    );
}

#[test]
fn reconcile_escalation_detail_tags_restricted_worker_only() {
    let mut settings = RouterSettings::default();
    settings.agents = vec![
        RouterAgent {
            id: "lead".into(),
            name: "Lead".into(),
            app_id: "claude".into(),
            can_escalate_to_user: true,
            ..RouterAgent::default()
        },
        RouterAgent {
            id: "sub".into(),
            name: "Sub".into(),
            app_id: "claude".into(),
            can_escalate_to_user: false,
            ..RouterAgent::default()
        },
    ];

    assert_eq!(
        settings.format_needs_you_detail(Some("sub"), "任务卡住"),
        "[需 Lead 汇总] 任务卡住"
    );
    assert_eq!(
        settings.format_needs_you_detail(Some("lead"), "任务卡住"),
        "任务卡住"
    );
    assert_eq!(
        settings.format_needs_you_detail(None, "任务卡住"),
        "任务卡住"
    );
}
