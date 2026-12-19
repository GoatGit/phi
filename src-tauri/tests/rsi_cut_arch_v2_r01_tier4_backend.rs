//! Super RSI Tier 4 Adversarial Cut (v2 Round 1):
//! 锁定 Tier 4 独立审查发现的全部 Rust 后端 P0/P1/P2 缺陷：
//! - P0-1 & P2-2: `resolve_workspace_ref` 剥离 `?token=`、`#fragment`、`file://`、大写 `.GIT`、默认端口与 SCP 路径 `@`
//! - P1-2 & P2-1: `load_or_create_node_identity_in` 并发冷启动零分裂脑 + 损坏 JSON 恢复 + `write_text_atomic` 零残留临时文件
//! - P1-1: Relay 每跳保留 `engine_id`/`model` 并产出 `ExecutionMeta`；Arena 采纳胜出者同步写入胜出 Bot 的 `ExecutionMeta`
//! - P1-4: `resolve_bot_model_for_db` 严格忽略历史 `bot.model`，且 `normalize_router_settings_for_bots` 保护 Lead Bot 置顶不变量

use std::process::Command;
use std::sync::Arc;
use std::thread;

use phi_lib::bots::domain::{
    load_or_create_node_identity_in, normalize_router_settings_for_bots, resolve_workspace_ref,
    write_text_atomic, LEAD_BOT_ID,
};
use phi_lib::bots::engine::{
    build_relay_message_attachments, resolve_bot_model_for_db, run_relay_loop_with_meta,
};
use phi_lib::bots::model::{
    ArenaCandidateReply, BotAttachment, BotMessage, MessageSenderKind, MessageStatus,
    ThreadTargetKind,
};
use phi_lib::super_agent::model::{RouterAgent, RouterSettings};
use phi_lib::Database;

fn git_init_with_origin(dir: &std::path::Path, origin_url: &str) {
    let status = Command::new("git")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .arg("init")
        .arg("-q")
        .arg(dir)
        .status()
        .expect("git init");
    assert!(status.success());
    let status = Command::new("git")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .current_dir(dir)
        .args(["remote", "add", "origin", origin_url])
        .status()
        .expect("git remote add");
    assert!(status.success());
}

#[test]
fn p0_1_sanitize_strips_query_fragment_file_scheme_default_ports_and_uppercase_git() {
    let tmp = tempfile::tempdir().expect("tempdir");

    // 1. URL query token & fragment 必须彻底脱敏，绝不泄露密钥
    let repo_query = tmp.path().join("repo-query");
    std::fs::create_dir_all(&repo_query).unwrap();
    git_init_with_origin(
        &repo_query,
        "https://user:ghp_TOPSECRET@github.com/AcmeOrg/Phi.GIT?token=glpat-LEAK999#branch-main",
    );
    let ref_query = resolve_workspace_ref("node-1", &repo_query);
    assert_eq!(ref_query.portable_key, "git:github.com/acmeorg/phi");
    assert!(!ref_query.portable_key.contains("LEAK999"));
    assert!(!ref_query.portable_key.contains("TOPSECRET"));
    assert!(!ref_query.portable_key.contains('?'));
    assert!(!ref_query.portable_key.contains('#'));

    // 2. file:// 本机隐私路径必须拒绝并回退到 local:<slug>
    let repo_file = tmp.path().join("secret-proj");
    std::fs::create_dir_all(&repo_file).unwrap();
    git_init_with_origin(&repo_file, "file:///Users/alice/private/secret-proj.git");
    let ref_file = resolve_workspace_ref("node-1", &repo_file);
    assert_eq!(ref_file.portable_key, "local:secret-proj");
    assert!(!ref_file.portable_key.contains("alice"));

    // 3. ssh:// 默认端口 :22 归一到同一 portable_key
    let repo_ssh = tmp.path().join("repo-ssh");
    std::fs::create_dir_all(&repo_ssh).unwrap();
    git_init_with_origin(&repo_ssh, "ssh://git@github.com:22/AcmeOrg/phi.git");
    let ref_ssh = resolve_workspace_ref("node-1", &repo_ssh);
    assert_eq!(ref_ssh.portable_key, "git:github.com/acmeorg/phi");

    // 4. SCP 风格路径中包含 @ 时，仅剥离 host 前的 user@，不误截路径
    let repo_scp = tmp.path().join("repo-scp");
    std::fs::create_dir_all(&repo_scp).unwrap();
    git_init_with_origin(&repo_scp, "git@github.com:AcmeOrg/pkg@v2.git");
    let ref_scp = resolve_workspace_ref("node-1", &repo_scp);
    assert_eq!(ref_scp.portable_key, "git:github.com/acmeorg/pkg@v2");
}

#[test]
fn p1_2_concurrent_cold_start_node_identity_never_splits_brain_and_recovers_corrupt_json() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let root = Arc::new(tmp.path().to_path_buf());

    let mut handles = Vec::new();
    for _ in 0..8 {
        let dir = Arc::clone(&root);
        handles.push(thread::spawn(move || {
            load_or_create_node_identity_in(&dir).expect("load or create")
        }));
    }

    let results: Vec<_> = handles
        .into_iter()
        .map(|h| h.join().expect("thread join"))
        .collect();
    let first_id = &results[0].node_id;
    assert!(first_id.starts_with("node-"));
    for item in &results[1..] {
        assert_eq!(
            &item.node_id, first_id,
            "并发冷启动不得产生分裂脑 node_id"
        );
    }

    // 确认无残留 .tmp-* 文件
    let leftovers: Vec<_> = std::fs::read_dir(root.as_ref())
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().contains(".tmp-"))
        .collect();
    assert!(leftovers.is_empty(), "原子写不应残留临时文件");

    // 损坏 JSON 应优雅恢复为合法新身份
    let id_file = root.join("node-identity.json");
    write_text_atomic(&id_file, "{broken json!!!").expect("write corrupt");
    let recovered = load_or_create_node_identity_in(root.as_ref()).expect("recover");
    assert!(recovered.node_id.starts_with("node-"));
    let reread = load_or_create_node_identity_in(root.as_ref()).expect("reread");
    assert_eq!(recovered.node_id, reread.node_id);
}

#[tokio::test]
async fn p1_1_relay_and_arena_winner_both_emit_execution_meta_provenance() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let node = load_or_create_node_identity_in(tmp.path()).expect("node");

    // 1. Relay 链路：每跳必须携带 engine_id & model，并能构造 ExecutionMeta 附件
    let mut lead = RouterAgent::default();
    lead.id = LEAD_BOT_ID.to_string();
    lead.name = "Lead".to_string();
    lead.app_id = "codex".to_string();

    let mut reviewer = RouterAgent::default();
    reviewer.id = "reviewer".to_string();
    reviewer.name = "审查员".to_string();
    reviewer.app_id = "gemini".to_string();

    let members = vec![lead.clone(), reviewer.clone()];
    let (steps, awaiting) = run_relay_loop_with_meta(
        &members,
        LEAD_BOT_ID,
        3,
        "请接力评审架构",
        |bot, hop, _prompt| {
            let bot_id = bot.id.clone();
            async move {
                if hop == 1 {
                    Ok((
                        "初审完毕\n[[HANDOFF:reviewer]] 请复核安全边界".to_string(),
                        120,
                        "GLM-5.3-Flash".to_string(),
                    ))
                } else {
                    Ok((
                        format!("{} 复核通过\n[[DONE]]", bot_id),
                        85,
                        "gemini-2.5-pro".to_string(),
                    ))
                }
            }
        },
    )
    .await;

    assert!(!awaiting);
    assert_eq!(steps.len(), 2);
    assert_eq!(steps[0].engine_id, "codex");
    assert_eq!(steps[0].model.as_deref(), Some("GLM-5.3-Flash"));
    assert_eq!(steps[1].engine_id, "gemini");
    assert_eq!(steps[1].model.as_deref(), Some("gemini-2.5-pro"));

    let hop1_attachments = build_relay_message_attachments(
        &steps[0],
        Some(&node),
        Some("git:github.com/acme/phi".to_string()),
    );
    assert!(hop1_attachments.iter().any(|a| matches!(
        a,
        BotAttachment::ExecutionMeta {
            node_id,
            engine_id,
            model,
            workspace_key,
            ..
        } if node_id == &node.node_id
            && engine_id == "codex"
            && model == "GLM-5.3-Flash"
            && workspace_key.as_deref() == Some("git:github.com/acme/phi")
    )));
    assert!(hop1_attachments
        .iter()
        .any(|a| matches!(a, BotAttachment::RelayHandoff { .. })));

    // 2. Arena 采纳胜出者后，消息必须包含胜出 Bot 的 ExecutionMeta
    let db = Database::memory().expect("memory db");
    let mut settings = RouterSettings::default();
    settings.agents = vec![lead, reviewer];
    db.save_router_settings(&settings).expect("save settings");

    let thread = db
        .create_bot_thread(
            ThreadTargetKind::Group,
            "grp-arena",
            Some("Arena 溯源".into()),
            None,
        )
        .expect("create thread");

    let arena_msg = db
        .insert_bot_message(BotMessage {
            id: String::new(),
            thread_id: thread.id.clone(),
            sender_kind: MessageSenderKind::Bot,
            sender_bot_id: None,
            sender_name: "评审群 · Arena".into(),
            content: "2 位 Bot 已完成同题竞跑".into(),
            attachments: vec![
                BotAttachment::ArenaCompare {
                    candidates: vec![
                        ArenaCandidateReply {
                            bot_id: LEAD_BOT_ID.into(),
                            bot_name: "Lead".into(),
                            bot_avatar: "avatar-05".into(),
                            model: "GLM-5.3-Flash".into(),
                            content: "Lead 方案".into(),
                            duration_ms: 100,
                            error: None,
                        },
                        ArenaCandidateReply {
                            bot_id: "reviewer".into(),
                            bot_name: "审查员".into(),
                            bot_avatar: "avatar-02".into(),
                            model: "gemini-2.5-pro".into(),
                            content: "审查员方案更严谨".into(),
                            duration_ms: 90,
                            error: None,
                        },
                    ],
                    winner_bot_id: None,
                    worktree_arena_task_id: None,
                },
                BotAttachment::ExecutionMeta {
                    node_id: node.node_id.clone(),
                    node_name: node.display_name.clone(),
                    engine_id: "codex".into(),
                    model: "GLM-5.3-Flash".into(),
                    workspace_key: Some("git:github.com/acme/phi".into()),
                },
            ],
            status: MessageStatus::Done,
            hop_index: 0,
            duration_ms: None,
            created_at: 2,
        })
        .expect("insert arena");

    let updated = db
        .select_arena_winner(&arena_msg.id, "reviewer")
        .expect("select winner");
    assert!(updated.attachments.iter().any(|a| matches!(
        a,
        BotAttachment::ExecutionMeta {
            node_id,
            engine_id,
            model,
            workspace_key,
            ..
        } if node_id == &node.node_id
            && engine_id == "gemini"
            && model == "gemini-2.5-pro"
            && workspace_key.as_deref() == Some("git:github.com/acme/phi")
    )));
}

#[test]
fn p1_4_model_strictly_follows_engine_and_router_settings_protects_lead() {
    let db = Database::memory().expect("memory db");
    let mut settings = RouterSettings::default();
    settings.episode_model = "episode-engine-default".into();
    let mut legacy = RouterAgent::default();
    legacy.id = "legacy-bot".into();
    legacy.name = "老助手".into();
    legacy.app_id = "bogus-cli".into();
    legacy.model = "stale-legacy-model".into();
    settings.agents = vec![legacy.clone()];

    // 1. resolve_bot_model_for_db 必须忽略陈旧的 bot.model，严格跟随引擎/路由配置
    db.save_router_settings(&settings).expect("save raw");
    let resolved = resolve_bot_model_for_db(&db, &legacy).expect("resolve model");
    assert_eq!(resolved, "episode-engine-default");
    assert_ne!(resolved, "stale-legacy-model");

    // 2. normalize_router_settings_for_bots 保护 Lead 置顶、清空 model、规范化非法 app_id
    normalize_router_settings_for_bots(&mut settings);
    assert_eq!(settings.agents[0].id, LEAD_BOT_ID);
    assert!(settings.agents[0].pinned);
    let norm_legacy = settings
        .agents
        .iter()
        .find(|a| a.id == "legacy-bot")
        .expect("legacy bot kept");
    assert_eq!(norm_legacy.app_id, "claude");
    assert!(norm_legacy.model.is_empty());
}
