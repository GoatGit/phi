//! 回归测试：
//! 1. `list_engine_catalog_in` 准确读取 Antigravity / Gemini / OpenCode 等引擎的真实配置模型，
//!    不再把未配置引擎错误回退成 `router_settings.episode_model`（如 `group/路由2`）。
//! 2. `select_arena_contenders` 精确执行同题竞跑参战 Bot 多选筛选（>= 2、<= 4、保序去重）。

use phi_lib::bots::domain::{extract_provider_models, list_engine_catalog_in};
use phi_lib::bots::engine::{parse_mentions, resolve_bot_model_for_db, select_arena_contenders};
use phi_lib::super_agent::model::{RouterAgent, RouterSettings};
use phi_lib::{AppType, Database, Provider};
use serde_json::json;

fn make_bot(id: &str, name: &str, app_id: &str) -> RouterAgent {
    let mut b = RouterAgent::default();
    b.id = id.to_string();
    b.name = name.to_string();
    b.app_id = app_id.to_string();
    b
}

#[test]
fn engine_catalog_reads_antigravity_native_model_and_never_fakes_unconfigured_engines() {
    let cfg = tempfile::tempdir().expect("tempdir");
    let db = Database::memory().expect("memory db");

    // 即使全局路由器配置了 episode_model = "group/路由2"，未配置引擎也绝不能伪造绿点 + group/路由2
    let mut settings = RouterSettings::default();
    settings.episode_model = "group/路由2".into();
    db.save_router_settings(&settings).expect("save settings");

    // 为 Antigravity 写入真实原生模型配置
    let agy_provider = Provider::with_id(
        "default".into(),
        "default".into(),
        json!({ "model": "Gemini 4 Neon (High)" }),
        None,
    );
    db.save_provider("antigravity", &agy_provider)
        .expect("save agy provider");
    db.set_current_provider("antigravity", "default")
        .expect("set current agy");

    let catalog = list_engine_catalog_in(cfg.path(), &db).expect("list catalog");

    let agy = catalog
        .iter()
        .find(|e| e.id == "antigravity")
        .expect("antigravity entry");
    assert!(agy.configured, "Antigravity 配置了原生模型应标记为已配置");
    assert_eq!(agy.active_model.as_deref(), Some("Gemini 4 Neon (High)"));

    let gemini = catalog
        .iter()
        .find(|e| e.id == "gemini")
        .expect("gemini entry");
    assert!(
        !gemini.configured,
        "未配置供应商的 Gemini CLI 不应被伪造为已配置"
    );
    assert_eq!(gemini.active_model, None);

    let opencode = catalog
        .iter()
        .find(|e| e.id == "opencode")
        .expect("opencode entry");
    assert!(
        !opencode.configured,
        "未配置供应商的 OpenCode 不应被伪造为已配置"
    );
    assert_eq!(opencode.active_model, None);

    // 验证 Antigravity Bot 在无网关目录限制时直接解析为自身真实模型
    let lead = make_bot("lead", "Lead", "antigravity");
    let resolved = resolve_bot_model_for_db(&db, &lead).expect("resolve agy model");
    assert_eq!(resolved, "Gemini 4 Neon (High)");
}

#[test]
fn extract_provider_models_handles_antigravity_api_key_gemini_and_opencode() {
    let agy_api_key = Provider::with_id(
        "gw-agy".into(),
        "Gateway".into(),
        json!({
            "model": "Stale Native",
            "modelProvider": "gemini",
            "env": { "GEMINI_MODEL": "gemini-3.1-pro-preview" }
        }),
        None,
    );
    assert_eq!(
        extract_provider_models(&AppType::Antigravity, &agy_api_key),
        vec!["gemini-3.1-pro-preview", "Stale Native"]
    );

    let gemini = Provider::with_id(
        "g1".into(),
        "Gemini".into(),
        json!({ "env": { "GEMINI_MODEL": "gemini-2.5-pro" } }),
        None,
    );
    assert_eq!(
        extract_provider_models(&AppType::Gemini, &gemini),
        vec!["gemini-2.5-pro"]
    );

    let opencode = Provider::with_id(
        "oc1".into(),
        "OpenCode".into(),
        json!({ "models": { "gpt-5.6-sol": { "name": "gpt-5.6-sol" } } }),
        None,
    );
    assert_eq!(
        extract_provider_models(&AppType::OpenCode, &opencode),
        vec!["gpt-5.6-sol"]
    );
}

#[test]
fn select_arena_contenders_respects_custom_selection_order_and_bounds() {
    let members = vec![
        make_bot("lead", "Lead", "claude"),
        make_bot("pm", "产品", "codex"),
        make_bot("eng", "工程", "antigravity"),
        make_bot("qa", "测试", "gemini"),
        make_bot("sec", "安全", "opencode"),
    ];

    // 1. 未指定时默认取前 4 位
    let default_selected = select_arena_contenders(&members, None).expect("default contenders");
    let default_ids: Vec<&str> = default_selected.iter().map(|b| b.id.as_str()).collect();
    assert_eq!(default_ids, vec!["lead", "pm", "eng", "qa"]);

    // 2. 指定自定义子集（含乱序、重复与非法 id），按群成员顺序去重返回
    let requested = vec![
        "sec".to_string(),
        "pm".to_string(),
        "sec".to_string(),
        "ghost".to_string(),
    ];
    let custom = select_arena_contenders(&members, Some(&requested)).expect("custom contenders");
    let custom_ids: Vec<&str> = custom.iter().map(|b| b.id.as_str()).collect();
    assert_eq!(custom_ids, vec!["pm", "sec"]);

    // 3. 勾选超过 4 位时上限截断为 4 位
    let five: Vec<String> = members.iter().map(|b| b.id.clone()).collect();
    let capped = select_arena_contenders(&members, Some(&five)).expect("capped contenders");
    assert_eq!(capped.len(), 4);

    // 4. 有效勾选不足 2 位时拒绝
    let one = vec!["lead".to_string(), "nonexistent".to_string()];
    let err = select_arena_contenders(&members, Some(&one)).expect_err("must reject < 2");
    assert!(err.to_string().contains("arena-group-requires-two-bots"));
}

#[test]
fn parse_mentions_matches_chinese_display_name_for_legacy_opaque_agent_id() {
    let members = vec![
        make_bot("lead", "Lead", "claude"),
        make_bot("agent-uwyfe5", "文档调研员", "codex"),
        make_bot("文档审查员", "文档审查员", "antigravity"),
    ];

    let routing = parse_mentions("@文档调研员 帮我梳理一下需求", &members, Some("lead"));
    assert_eq!(routing.target_bot_ids, vec!["agent-uwyfe5"]);
    assert!(!routing.mentioned_all);
    assert!(routing.routing_note.is_none());
}
