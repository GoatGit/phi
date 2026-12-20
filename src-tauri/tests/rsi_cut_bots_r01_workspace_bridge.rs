//! Super RSI Cut R01: 验证 Bots & 群组 × 工作区 深度闭环后端能力：
//! 1. 挂载工作区时的实时上下文快照（git 分支/脏文件/任务摘要 + 未挂载零泄露 + 严格长度上限）
//! 2. 双向多对多查询：工作区反查已挂载的所有 Bot/群组线程（含路径尾部斜杠归一）
//! 3. 对话一键升格为工作区真实 Backlog 任务卡（拒绝未登记路径，零越权写盘）
//! 4. 双层记忆一键追加沉淀（不覆盖既有内容，未挂载时拒绝写 workspace 层）
//! 5. Relay 人工纠偏续跑（带纠偏指令承接待接力目标，而非重置回首棒）与一键结束接力。

use std::process::Command;

use phi_lib::bots::bridge::promote_message_to_task;
use phi_lib::bots::engine::resolve_relay_resume;
use phi_lib::bots::model::{
    BotAttachment, BotMessage, MessageSenderKind, MessageStatus, ThreadTargetKind,
};
use phi_lib::bots::store::{append_dual_memory_in, read_dual_memory_in};
use phi_lib::bots::workspace_ctx::{collect_workspace_context, WORKSPACE_CTX_MAX_CHARS};
use phi_lib::Database;

fn git(dir: &std::path::Path, args: &[&str]) {
    let status = Command::new("git")
        .current_dir(dir)
        .args(args)
        .status()
        .expect("git command");
    assert!(status.success(), "git {args:?} failed");
}

#[test]
fn workspace_context_captures_git_and_backlog_and_isolates_unmounted() {
    assert!(collect_workspace_context(None).is_none());
    assert!(collect_workspace_context(Some("/nonexistent/path/for/phi-rsi")).is_none());

    let repo = tempfile::tempdir().expect("temp repo");
    git(repo.path(), &["init", "-b", "feat/bots-v2"]);
    git(repo.path(), &["config", "user.name", "PHI Test"]);
    git(repo.path(), &["config", "user.email", "phi@test.local"]);
    std::fs::write(repo.path().join("README.md"), "# Demo\n").expect("readme");
    git(repo.path(), &["add", "README.md"]);
    git(repo.path(), &["commit", "-m", "initial demo commit"]);

    // 制造大量脏文件验证上限截断 + 展示关键变更
    for idx in 0..40 {
        std::fs::write(
            repo.path().join(format!("dirty_{idx:02}.txt")),
            format!("payload {idx}\n"),
        )
        .expect("dirty file");
    }

    let ctx = collect_workspace_context(repo.path().to_str()).expect("workspace context");
    assert!(
        ctx.contains("[工作区实时快照]"),
        "missing provenance header"
    );
    assert!(ctx.contains("feat/bots-v2"), "missing current git branch");
    assert!(
        ctx.contains("dirty_00.txt"),
        "missing dirty file summary: {ctx}"
    );
    assert!(
        ctx.chars().count() <= WORKSPACE_CTX_MAX_CHARS,
        "context exceeded hard cap: {}",
        ctx.chars().count()
    );
}

#[test]
fn bidirectional_workspace_threads_query_and_unmount_isolation() {
    let db = Database::memory().expect("mem db");
    let t1 = db
        .create_bot_thread(
            ThreadTargetKind::Bot,
            "engineer",
            Some("修锁竞争".into()),
            Some("/tmp/demo-ws/".into()),
        )
        .expect("t1");
    let t2 = db
        .create_bot_thread(
            ThreadTargetKind::Group,
            "grp-review",
            Some("架构评审".into()),
            Some("/tmp/demo-ws".into()),
        )
        .expect("t2");
    let _t3 = db
        .create_bot_thread(ThreadTargetKind::Bot, "pm", Some("全局思考".into()), None)
        .expect("t3");

    let attached = db
        .list_bot_threads_for_workspace("/tmp/demo-ws")
        .expect("query attached");
    assert_eq!(attached.len(), 2);
    let ids: Vec<&str> = attached.iter().map(|t| t.id.as_str()).collect();
    assert!(ids.contains(&t1.id.as_str()));
    assert!(ids.contains(&t2.id.as_str()));

    db.mount_bot_thread_workspace(&t1.id, None)
        .expect("unmount");
    let after_unmount = db
        .list_bot_threads_for_workspace("/tmp/demo-ws")
        .expect("after unmount");
    assert_eq!(after_unmount.len(), 1);
    assert_eq!(after_unmount[0].id, t2.id);
}

#[test]
fn promote_message_to_task_enforces_registered_workspace_and_writes_card() {
    let db = Database::memory().expect("mem db");
    let ws = tempfile::tempdir().expect("ws");
    let ws_root = ws.path().canonicalize().expect("canon");
    let ws_str = ws_root.to_string_lossy().into_owned();

    // 初始化标准 backlog 结构
    let backlog_dir = ws_root.join("backlog");
    std::fs::create_dir_all(backlog_dir.join("tasks")).expect("tasks dir");
    std::fs::write(
        backlog_dir.join("config.yml"),
        "project_name: \"PHI Demo\"\ndefault_status: \"To Do\"\ntask_prefix: \"TASK\"\nstatuses:\n  - \"To Do\"\n  - \"In Progress\"\n  - \"Done\"\n",
    )
    .expect("config.yml");

    // 1. 未登记的工作区必须拒绝（零越权写盘）
    let err = promote_message_to_task(
        &db,
        &ws_str,
        "实现双层记忆",
        "将全局记忆与工作区记忆解耦。",
        Some("engineer"),
    )
    .expect_err("unregistered workspace must fail");
    assert!(
        err.to_string().contains("workspace-not-registered"),
        "unexpected error: {err}"
    );

    // 2. 登记工作区后可成功升格为真实任务卡并指派给原 Bot
    db.add_task_workspace(&ws_str).expect("register ws");
    let detail = promote_message_to_task(
        &db,
        &ws_str,
        "实现双层记忆",
        "将全局记忆与工作区记忆解耦。",
        Some("engineer"),
    )
    .expect("promote task");
    assert_eq!(detail.task.title, "实现双层记忆");
    assert!(detail.task.assignees.contains(&"engineer".to_string()));
    assert!(detail.task.labels.contains(&"from-bot".to_string()));
    assert!(detail.body.contains("将全局记忆与工作区记忆解耦"));
}

#[test]
fn append_dual_memory_preserves_existing_and_guards_unmounted_workspace() {
    let cfg = tempfile::tempdir().expect("cfg");
    let ws = tempfile::tempdir().expect("ws");
    let ws_str = ws.path().to_str().unwrap();

    // 未挂载时写 workspace 层必须拒绝
    let err = append_dual_memory_in(cfg.path(), "engineer", "workspace", None, "一条项目经验")
        .expect_err("must reject unmounted workspace append");
    assert!(err.to_string().contains("workspace-not-mounted"));

    // 连续追加两条全局经验：不覆盖第一条
    append_dual_memory_in(
        cfg.path(),
        "engineer",
        "global",
        None,
        "先跑类型检查再改逻辑",
    )
    .expect("append 1");
    append_dual_memory_in(
        cfg.path(),
        "engineer",
        "global",
        None,
        "保持四语 locale 对齐",
    )
    .expect("append 2");
    let dual = read_dual_memory_in(cfg.path(), "engineer", Some(ws_str));
    assert!(dual.global_memory.contains("先跑类型检查再改逻辑"));
    assert!(dual.global_memory.contains("保持四语 locale 对齐"));
    assert!(dual.workspace_memory.is_empty());

    // 追加工作区叠加经验
    append_dual_memory_in(
        cfg.path(),
        "engineer",
        "workspace",
        Some(ws_str),
        "本项目 cargo 需带 llhttp 路径",
    )
    .expect("append ws");
    let dual2 = read_dual_memory_in(cfg.path(), "engineer", Some(ws_str));
    assert!(dual2.workspace_memory.contains("llhttp"));
}

#[test]
fn relay_steering_continues_from_pending_target_and_dismiss_clears_awaiting() {
    let db = Database::memory().expect("mem db");
    let thread = db
        .create_bot_thread(
            ThreadTargetKind::Group,
            "grp-relay",
            Some("接力".into()),
            None,
        )
        .expect("thread");

    let msg = db
        .insert_bot_message(BotMessage {
            id: String::new(),
            thread_id: thread.id.clone(),
            sender_kind: MessageSenderKind::Bot,
            sender_bot_id: Some("pm".into()),
            sender_name: "产品经理".into(),
            content: "需求拆解完成".into(),
            attachments: vec![BotAttachment::RelayHandoff {
                from_bot_id: "pm".into(),
                to_bot_id: Some("eng".into()),
                hop: 2,
                max_hops: 2,
                note: "交接给工程师".into(),
                awaiting_user: true,
            }],
            status: MessageStatus::AwaitingUser,
            hop_index: 2,
            duration_ms: Some(120),
            created_at: 100,
        })
        .expect("insert");

    let history = db.list_bot_messages(&thread.id).expect("history");
    let (next_target, prompt) =
        resolve_relay_resume(&history, Some("pm"), "pm", "重点补并发安全测试");
    assert_eq!(next_target, "eng", "must resume at pending handoff target");
    assert!(
        prompt.contains("重点补并发安全测试"),
        "steering text must be injected into next hop prompt"
    );

    let dismissed = db
        .dismiss_relay_awaiting(&thread.id)
        .expect("dismiss awaiting");
    assert_eq!(dismissed, 1);
    let after = db.list_bot_messages(&thread.id).expect("after");
    assert_eq!(after[0].id, msg.id);
    assert_eq!(after[0].status, MessageStatus::Done);
    match &after[0].attachments[0] {
        BotAttachment::RelayHandoff { awaiting_user, .. } => assert!(!awaiting_user),
        other => panic!("unexpected attachment: {other:?}"),
    }
}
