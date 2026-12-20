//! Super RSI Cut R08 (Backend): 锁定 Tier 4 独立审查发现的全部后端 P0/P1 缺陷：
//! - P0 #1: 统一 `validate_registered_workspace` 拦截未登记工作区路径，允许已登记的普通无 backlog 目录；
//! - P1 #5: `collect_workspace_context` 在父 Git 仓库内部的普通非 Git 子目录绝不越界泄露父仓库信息；
//! - P1 #6: `resolve_relay_resume` 仅读取最近一条 `awaiting_user == true` 的 RelayHandoff，
//!          遇到 `[[AWAIT_USER]] (to_bot_id: None)` 时回到 `from_bot_id`，不误抓前轮历史交接；
//! - P1 #7: `format_arena_summary` 在全员失败时汇总真实报错原因，不显示“同题竞跑已完成”。

use std::process::Command;

use phi_lib::bots::bridge::validate_registered_workspace;
use phi_lib::bots::engine::{format_arena_summary, resolve_relay_resume};
use phi_lib::bots::model::{
    ArenaCandidateReply, BotAttachment, BotMessage, MessageSenderKind, MessageStatus,
};
use phi_lib::bots::workspace_ctx::collect_workspace_context;
use phi_lib::Database;

fn git(dir: &std::path::Path, args: &[&str]) {
    let status = Command::new("git")
        .current_dir(dir)
        .args(args)
        .status()
        .expect("git");
    assert!(status.success(), "git {args:?} failed");
}

#[test]
fn validate_registered_workspace_blocks_unregistered_and_allows_plain_registered_dir() {
    let db = Database::memory().expect("mem db");
    let plain_dir = tempfile::tempdir().expect("plain");
    let canon = plain_dir.path().canonicalize().expect("canon");
    let canon_str = canon.to_string_lossy().into_owned();

    // 未登记必须拒绝
    let err = validate_registered_workspace(&db, &canon_str)
        .expect_err("unregistered workspace must be rejected");
    assert!(err.to_string().contains("workspace-not-registered"));

    // 登记后即使是未初始化 backlog/ 的普通目录也允许挂载和读写工作区记忆
    db.add_task_workspace(&canon_str).expect("register");
    let validated = validate_registered_workspace(&db, &canon_str)
        .expect("registered plain dir must be allowed");
    assert_eq!(validated, canon_str);
}

#[test]
fn workspace_context_never_leaks_parent_git_repo_into_non_git_subdir() {
    let parent = tempfile::tempdir().expect("parent git repo");
    git(parent.path(), &["init", "-b", "secret-parent-branch"]);
    git(parent.path(), &["config", "user.name", "PHI"]);
    git(parent.path(), &["config", "user.email", "phi@test.local"]);
    std::fs::write(parent.path().join("secret.txt"), "top secret\n").expect("secret");
    git(parent.path(), &["add", "secret.txt"]);
    git(parent.path(), &["commit", "-m", "secret parent commit"]);

    let child = parent.path().join("plain-subproject");
    std::fs::create_dir_all(&child).expect("child dir");

    let ctx = collect_workspace_context(child.to_str()).expect("child ctx");
    assert!(
        !ctx.contains("secret-parent-branch"),
        "parent git branch leaked into non-git child dir: {ctx}"
    );
    assert!(
        !ctx.contains("secret parent commit"),
        "parent commit leaked into non-git child dir: {ctx}"
    );
}

#[test]
fn relay_resume_targets_latest_awaiting_message_and_ignores_old_completed_handoffs() {
    let history = vec![
        // 第 1 轮已结束的历史交接（to_bot_id = old-bot, awaiting_user = false）
        BotMessage {
            id: "m1".into(),
            thread_id: "t1".into(),
            sender_kind: MessageSenderKind::Bot,
            sender_bot_id: Some("pm".into()),
            sender_name: "PM".into(),
            content: "第一轮".into(),
            attachments: vec![BotAttachment::RelayHandoff {
                from_bot_id: "pm".into(),
                to_bot_id: Some("old-bot".into()),
                hop: 1,
                max_hops: 2,
                note: "历史交接".into(),
                awaiting_user: false,
            }],
            status: MessageStatus::Done,
            hop_index: 1,
            duration_ms: Some(10),
            created_at: 1,
        },
        // 第 2 轮 Bot reviewer 输出 [[AWAIT_USER]]（to_bot_id = None, awaiting_user = true）
        BotMessage {
            id: "m2".into(),
            thread_id: "t1".into(),
            sender_kind: MessageSenderKind::Bot,
            sender_bot_id: Some("reviewer".into()),
            sender_name: "审阅官".into(),
            content: "请确认是否采用方案 B".into(),
            attachments: vec![BotAttachment::RelayHandoff {
                from_bot_id: "reviewer".into(),
                to_bot_id: None,
                hop: 1,
                max_hops: 2,
                note: "等待人类拍板".into(),
                awaiting_user: true,
            }],
            status: MessageStatus::AwaitingUser,
            hop_index: 1,
            duration_ms: Some(10),
            created_at: 2,
        },
    ];

    let (next_target, prompt) = resolve_relay_resume(&history, Some("pm"), "pm", "采用方案 B");
    assert_eq!(
        next_target, "reviewer",
        "must return awaiting from_bot_id, not stale old-bot"
    );
    assert!(prompt.contains("采用方案 B"));
}

#[test]
fn arena_summary_surfaces_real_errors_when_all_candidates_fail() {
    let failed = vec![
        ArenaCandidateReply {
            bot_id: "pm".into(),
            bot_name: "产品经理".into(),
            bot_avatar: "".into(),
            model: "claude".into(),
            content: String::new(),
            duration_ms: 0,
            error: Some("bot-model-missing".into()),
        },
        ArenaCandidateReply {
            bot_id: "eng".into(),
            bot_name: "工程师".into(),
            bot_avatar: "".into(),
            model: "codex".into(),
            content: String::new(),
            duration_ms: 0,
            error: Some("sidecar timeout".into()),
        },
    ];

    let summary = format_arena_summary(&failed, true);
    assert!(
        summary.contains("bot-model-missing"),
        "missing error 1: {summary}"
    );
    assert!(
        summary.contains("sidecar timeout"),
        "missing error 2: {summary}"
    );
    assert!(
        !summary.contains("请选择要采纳"),
        "must not claim success: {summary}"
    );
}
