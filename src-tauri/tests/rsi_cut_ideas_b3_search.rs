//! Super RSI Cut — IDEAS.md I-006 (Batch 3)
//! 锁定跨 Bot / 群组聊天全局搜索：
//! 1. 空查询或纯空白返回空列表；
//! 2. SQLite LIKE 通配符 `%` / `_` / `\` 必须严格按字面量匹配，不得越界命中其他消息；
//! 3. 跨 Bot 与群组返回匹配命中，按 `created_at` 降序排列并遵守 `limit` 上限；
//! 4. 命中摘要 `snippet` 正确保留关键词且单行截断。

use phi_lib::bots::model::{BotMessage, MessageSenderKind, MessageStatus, ThreadTargetKind};
use phi_lib::Database;

fn make_msg(id: &str, thread_id: &str, content: &str, created_at: i64) -> BotMessage {
    BotMessage {
        id: id.into(),
        thread_id: thread_id.into(),
        sender_kind: MessageSenderKind::Bot,
        sender_bot_id: Some("bot-a".into()),
        sender_name: "Bot A".into(),
        content: content.into(),
        attachments: Vec::new(),
        status: MessageStatus::Done,
        hop_index: 0,
        duration_ms: None,
        created_at,
    }
}

#[test]
fn search_bot_messages_escapes_wildcards_and_ranks_newest_first() {
    let db = Database::memory().expect("in-memory db");
    let t_bot = db
        .create_bot_thread(
            ThreadTargetKind::Bot,
            "bot-a",
            Some("架构讨论".into()),
            None,
        )
        .expect("create bot thread");
    let t_grp = db
        .create_bot_thread(
            ThreadTargetKind::Group,
            "grp-1",
            Some("评审群".into()),
            None,
        )
        .expect("create group thread");

    db.insert_bot_message(make_msg("m1", &t_bot.id, "早期方案提到 100% 覆盖率", 100))
        .expect("m1");
    db.insert_bot_message(make_msg("m2", &t_grp.id, "最新方案也要求 100% 测试", 200))
        .expect("m2");
    db.insert_bot_message(make_msg("m3", &t_bot.id, "这条消息只是 1000 个样本", 300))
        .expect("m3");
    db.insert_bot_message(make_msg("m4", &t_bot.id, "带下划线 foo_bar 的标识符", 400))
        .expect("m4");
    db.insert_bot_message(make_msg("m5", &t_bot.id, "不带下划线 fooxbar 的文本", 500))
        .expect("m5");

    // 空查询 / 纯空白
    assert!(db.search_bot_messages("", 10).expect("empty").is_empty());
    assert!(db.search_bot_messages("   ", 10).expect("blank").is_empty());

    // `%` 按字面量匹配，不得命中 "1000"
    let pct_hits = db.search_bot_messages("100%", 10).expect("pct");
    assert_eq!(pct_hits.len(), 2);
    assert_eq!(pct_hits[0].message_id, "m2");
    assert_eq!(pct_hits[0].target_kind, ThreadTargetKind::Group);
    assert_eq!(pct_hits[1].message_id, "m1");
    assert!(pct_hits[0].snippet.contains("100%"));

    // limit=1 仅返回最新一条
    let limited = db.search_bot_messages("100%", 1).expect("limit 1");
    assert_eq!(limited.len(), 1);
    assert_eq!(limited[0].message_id, "m2");

    // `_` 按字面量匹配，不得命中 "fooxbar"
    let under_hits = db.search_bot_messages("foo_bar", 10).expect("underscore");
    assert_eq!(under_hits.len(), 1);
    assert_eq!(under_hits[0].message_id, "m4");
}
