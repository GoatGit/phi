//! Super RSI Cut — IDEAS.md I-001 (Batch 4)
//! 锁定后台自动化任务默认关闭周期模型、单轮步数护栏与日费用熔断逻辑：
//! 1. 默认 `episode_model` 为空（周期循环模型默认关，符合 `LESSONS.md`）；
//! 2. `effective_episode_steps()` 正确钳位 `1..=24`，`None`/`0` 退回默认值；
//! 3. `daily_cost_budget_exceeded()` 对 `None`/`<=0`/`NaN`/`Infinity` 安全放行，
//!    达到或超过阈值时确定性触发熔断。

use phi_lib::super_agent::model::RouterSettings;

#[test]
fn background_model_defaults_off_and_budget_guard_clamps_safely() {
    let mut settings = RouterSettings::default();
    assert!(
        settings.episode_model.is_empty(),
        "周期循环模型默认必须是关的"
    );
    assert_eq!(settings.effective_episode_steps(8), 8);

    settings.episode_max_steps = Some(0);
    assert_eq!(settings.effective_episode_steps(8), 8);

    settings.episode_max_steps = Some(3);
    assert_eq!(settings.effective_episode_steps(8), 3);

    settings.episode_max_steps = Some(999);
    assert_eq!(settings.effective_episode_steps(8), 24);

    assert!(!settings.daily_cost_budget_exceeded(100.0));

    settings.daily_cost_budget_usd = Some(0.0);
    assert!(!settings.daily_cost_budget_exceeded(1.0));

    settings.daily_cost_budget_usd = Some(f64::NAN);
    assert!(!settings.daily_cost_budget_exceeded(1.0));

    settings.daily_cost_budget_usd = Some(2.5);
    assert!(!settings.daily_cost_budget_exceeded(2.49));
    assert!(settings.daily_cost_budget_exceeded(2.5));
    assert!(settings.daily_cost_budget_exceeded(5.0));
    assert!(!settings.daily_cost_budget_exceeded(f64::NAN));
}
