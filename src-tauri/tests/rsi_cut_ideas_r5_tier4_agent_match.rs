//! Super RSI Cut — Tier 4 P0 Fix (Round 5)
//! 锁定真实运行时接线：自定义受限 Worker（`id: "sub"`, `app_id: "claude"`, `can_escalate_to_user: false`）
//! 在 `TaskRun` 中落盘的 `worker_app` 是 `"claude"`（应用 ID）而非 `"sub"`（智能体 ID）。
//! `format_needs_you_for_run(&run, detail)` 必须优先按 `run.agent_id`（以及 `agent_for_run`）匹配到 `"sub"`，
//! 绝不能因误用 `worker_app` 匹配而静默漏掉 `[需 Lead 汇总]` 标记。

use phi_lib::super_agent::model::{RouterAgent, RouterSettings, RunState, TaskRun};

fn sample_run(worker_app: Option<&str>, agent_id: Option<&str>) -> TaskRun {
    TaskRun {
        task_id: "TASK-9".into(),
        root: "/tmp/repo".into(),
        state: RunState::NeedsYou,
        worker_app: worker_app.map(str::to_string),
        agent_id: agent_id.map(str::to_string),
        agent_name: None,
        agent_model: None,
        session_id: None,
        attempts: 1,
        detail: None,
        card_fingerprint: None,
        shadow: false,
        backend: None,
        started_at: None,
        ended_at: None,
        exit_code: None,
        evidence: None,
        updated_at: 0,
    }
}

#[test]
fn format_needs_you_for_run_matches_agent_id_when_worker_app_is_cli_name() {
    let mut settings = RouterSettings::default();
    settings.worker_apps = vec!["lead".into(), "sub".into()];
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

    // 真实场景：run.worker_app 存的是 "claude"，run.agent_id 存的是 "sub"
    let sub_run = sample_run(Some("claude"), Some("sub"));
    assert_eq!(
        settings.format_needs_you_for_run(&sub_run, "已达到尝试上限"),
        "[需 Lead 汇总] 已达到尝试上限"
    );

    // 即使 sub 后来被移出 worker_apps，只要 run.agent_id 快照还在仍应命中
    settings.worker_apps = vec!["lead".into()];
    assert_eq!(
        settings.format_needs_you_for_run(&sub_run, "任务卡住"),
        "[需 Lead 汇总] 任务卡住"
    );

    // Lead Bot 正常允许直接上报，不加前缀
    let lead_run = sample_run(Some("claude"), Some("lead"));
    assert_eq!(
        settings.format_needs_you_for_run(&lead_run, "需人工拍板"),
        "需人工拍板"
    );
}
