//! Super RSI Cut R07: 边界与对抗安全加固：
//! 1. Arena 部分候选失败时，严禁采纳失败候选为主线（必须返回 arena-candidate-failed），
//!    同时允许采纳成功的兄弟候选；
//! 2. 删除 Bot 时 `purge_bot_references` 原子级联清理：删单 Bot 线程、移出群成员、
//!    重选 lead_bot_id、2 人 Arena 降级为 Mention、空群自动删除；
//! 3. `collect_workspace_context` 对普通非 Git 目录与含 NUL/文件路径安全处理不崩溃。

use phi_lib::bots::model::{
    ArenaCandidateReply, BotAttachment, BotGroup, BotMessage, GroupMode, MessageSenderKind,
    MessageStatus, ThreadTargetKind,
};
use phi_lib::bots::workspace_ctx::collect_workspace_context;
use phi_lib::Database;

#[test]
fn arena_rejects_adopting_failed_candidate_but_accepts_healthy_sibling() {
    let db = Database::memory().expect("mem db");
    let thread = db
        .create_bot_thread(ThreadTargetKind::Group, "grp-a", Some("竞跑".into()), None)
        .expect("thread");

    let msg = db
        .insert_bot_message(BotMessage {
            id: String::new(),
            thread_id: thread.id.clone(),
            sender_kind: MessageSenderKind::Bot,
            sender_bot_id: None,
            sender_name: "竞跑组 · Arena".into(),
            content: "竞跑结果".into(),
            attachments: vec![BotAttachment::ArenaCompare {
                candidates: vec![
                    ArenaCandidateReply {
                        bot_id: "broken-bot".into(),
                        bot_name: "超时 Bot".into(),
                        bot_avatar: "avatar-01".into(),
                        model: "claude".into(),
                        content: String::new(),
                        duration_ms: 0,
                        error: Some("timeout after 90s".into()),
                    },
                    ArenaCandidateReply {
                        bot_id: "healthy-bot".into(),
                        bot_name: "稳健 Bot".into(),
                        bot_avatar: "avatar-02".into(),
                        model: "codex".into(),
                        content: "完整的工程实施方案".into(),
                        duration_ms: 820,
                        error: None,
                    },
                ],
                winner_bot_id: None,
                worktree_arena_task_id: None,
            }],
            status: MessageStatus::Done,
            hop_index: 0,
            duration_ms: None,
            created_at: 10,
        })
        .expect("insert arena");

    let err = db
        .select_arena_winner(&msg.id, "broken-bot")
        .expect_err("must reject adopting failed arena candidate");
    assert!(
        err.to_string().contains("arena-candidate-failed"),
        "unexpected error: {err}"
    );

    let ok = db
        .select_arena_winner(&msg.id, "healthy-bot")
        .expect("must adopt healthy candidate");
    assert_eq!(ok.sender_bot_id.as_deref(), Some("healthy-bot"));
    assert_eq!(ok.content, "完整的工程实施方案");
}

#[test]
fn purge_bot_references_cascades_threads_repoints_lead_downgrades_arena_and_drops_empty_groups() {
    let db = Database::memory().expect("mem db");

    // 单 Bot 线程
    let bot_thread = db
        .create_bot_thread(ThreadTargetKind::Bot, "pm", Some("私聊".into()), None)
        .expect("bot thread");

    // 2 人 Arena 群（pm 为主持人）
    let arena_group = db
        .save_bot_group(BotGroup {
            name: "双人竞跑".into(),
            mode: GroupMode::Arena,
            member_bot_ids: vec!["pm".into(), "eng".into()],
            lead_bot_id: Some("pm".into()),
            ..Default::default()
        })
        .expect("arena group");

    // 1 人独狼群（仅 pm）
    let solo_group = db
        .save_bot_group(BotGroup {
            name: "PM 专属组".into(),
            mode: GroupMode::Mention,
            member_bot_ids: vec!["pm".into()],
            lead_bot_id: Some("pm".into()),
            ..Default::default()
        })
        .expect("solo group");

    db.purge_bot_references("pm").expect("purge pm");

    // 1. 单 Bot 线程被清理
    assert!(db.get_bot_thread(&bot_thread.id).expect("get").is_none());

    // 2. 双人 Arena 群降级为 Mention，仅剩 eng 且主持人顺延为 eng
    let updated_arena = db
        .get_bot_group(&arena_group.id)
        .expect("get arena")
        .expect("arena group should survive");
    assert_eq!(updated_arena.member_bot_ids, vec!["eng"]);
    assert_eq!(updated_arena.mode, GroupMode::Mention);
    assert_eq!(updated_arena.lead_bot_id.as_deref(), Some("eng"));

    // 3. 空群被彻底删除
    assert!(db
        .get_bot_group(&solo_group.id)
        .expect("get solo")
        .is_none());
}

#[test]
fn workspace_context_handles_plain_non_git_dir_and_rejects_file_or_nul_paths() {
    assert!(collect_workspace_context(Some("/tmp/bad\0path")).is_none());

    let plain = tempfile::tempdir().expect("plain dir");
    let file_path = plain.path().join("single.txt");
    std::fs::write(&file_path, "hello").expect("write file");
    assert!(collect_workspace_context(file_path.to_str()).is_none());

    let ctx = collect_workspace_context(plain.path().to_str()).expect("plain dir context");
    assert!(ctx.contains("[工作区实时快照]"));
    assert!(!ctx.contains("Git 分支："));
}
