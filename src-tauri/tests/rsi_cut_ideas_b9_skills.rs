//! Super RSI Cut — IDEAS.md I-041 (Batch 9)
//! 锁定按 Bot 独立挂载 Skills 白名单策略。

use phi_lib::super_agent::model::RouterAgent;

#[test]
fn allows_skill_enforces_inherit_deny_all_and_allowlist() {
    let mut bot = RouterAgent {
        id: "researcher".into(),
        name: "研究员".into(),
        app_id: "claude".into(),
        ..RouterAgent::default()
    };

    // 默认 None：继承全部
    assert!(bot.allows_skill("git-ops"));
    assert!(bot.allows_skill("web-search"));

    // Some([])：禁用全部技能
    bot.allowed_skill_ids = Some(Vec::new());
    assert!(!bot.allows_skill("git-ops"));
    assert!(!bot.allows_skill("web-search"));

    // Some([...])：仅放行清单内
    bot.allowed_skill_ids = Some(vec!["web-search".into(), " docs-reader ".into()]);
    assert!(!bot.allows_skill("git-ops"));
    assert!(bot.allows_skill("web-search"));
    assert!(bot.allows_skill("docs-reader"));
    assert!(!bot.allows_skill("   "));
}
