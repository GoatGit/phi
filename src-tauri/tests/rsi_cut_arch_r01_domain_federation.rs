//! RSI Architecture R01 防线：多机联合工作台节点身份、跨机工作区脱敏指纹、引擎目录 SSOT 与 Bot/Lead 强制不变量。

use std::process::Command;

use phi_lib::bots::domain::{
    list_engine_catalog_in, load_or_create_node_identity_in, normalize_bot_for_save,
    resolve_workspace_ref,
};
use phi_lib::bots::model::LEAD_BOT_ID;
use phi_lib::super_agent::model::RouterAgent;
use phi_lib::Database;

fn git(dir: &std::path::Path, args: &[&str]) {
    let status = Command::new("git")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .current_dir(dir)
        .args(args)
        .status()
        .expect("git command should run");
    assert!(status.success(), "git {:?} failed", args);
}

#[test]
fn node_identity_is_persistent_and_stable_across_reloads() {
    let cfg = tempfile::tempdir().expect("tempdir");
    let first = load_or_create_node_identity_in(cfg.path()).expect("first load");
    assert!(first.node_id.starts_with("node-"));
    assert_eq!(first.protocol_version, 1);
    assert!(!first.display_name.is_empty());

    let second = load_or_create_node_identity_in(cfg.path()).expect("second load");
    assert_eq!(first.node_id, second.node_id);
    assert_eq!(first.platform, second.platform);
}

#[test]
fn workspace_ref_strips_git_credentials_and_never_leaks_parent_repo() {
    let parent = tempfile::tempdir().expect("parent");
    git(parent.path(), &["init"]);
    git(
        parent.path(),
        &[
            "remote",
            "add",
            "origin",
            "https://alice:ghp_SUPER_SECRET_TOKEN@github.com/AcmeOrg/phi.git",
        ],
    );

    let ws_ref = resolve_workspace_ref("node-abc", parent.path());
    assert_eq!(ws_ref.node_id, "node-abc");
    assert_eq!(ws_ref.portable_key, "git:github.com/acmeorg/phi");
    assert!(
        !ws_ref.portable_key.contains("SUPER_SECRET"),
        "portable_key must never leak git credentials"
    );

    // 非 git 子目录绝不向上穿透继承父仓 origin
    let plain_child = parent.path().join("plain-sub");
    std::fs::create_dir_all(&plain_child).expect("mkdir child");
    let child_ref = resolve_workspace_ref("node-abc", &plain_child);
    assert!(
        child_ref.portable_key.starts_with("local:"),
        "plain subdir inside parent git repo must not leak parent git origin, got {}",
        child_ref.portable_key
    );
}

#[test]
fn normalize_bot_enforces_engine_bound_model_and_lead_invariants() {
    let mut bot = RouterAgent {
        id: LEAD_BOT_ID.into(),
        name: "  Lead  ".into(),
        app_id: "unknown-engine".into(),
        model: "stale-manual-model".into(),
        pinned: false,
        ..Default::default()
    };
    normalize_bot_for_save(&mut bot);
    assert_eq!(bot.name, "Lead");
    assert_eq!(bot.app_id, "claude");
    assert_eq!(
        bot.model, "",
        "model must strictly follow underlying engine"
    );
    assert!(bot.pinned, "lead bot must always remain pinned");
}

#[test]
fn engine_catalog_returns_all_five_canonical_engines_bound_to_node() {
    let cfg = tempfile::tempdir().expect("cfg");
    let db = Database::memory().expect("db");
    let catalog = list_engine_catalog_in(cfg.path(), &db).expect("catalog");
    let ids: Vec<&str> = catalog.iter().map(|e| e.id.as_str()).collect();
    assert_eq!(
        ids,
        vec!["claude", "codex", "gemini", "antigravity", "opencode"]
    );
    assert!(catalog.iter().all(|e| e.node_id.starts_with("node-")));
}
