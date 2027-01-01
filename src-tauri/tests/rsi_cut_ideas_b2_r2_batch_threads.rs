//! Super RSI Cut — IDEAS.md I-004 (Batch 2, Round 2)
//! 锁定 Bot 话题原子批量删除：
//! 1. 空列表 / 空白 ID 返回 `Ok(0)` 且不误删现有数据；
//! 2. 重复 ID 与前后空白被归一化，返回真实删除的话题数（不含不存在的 ID）；
//! 3. 被删除话题下的消息一并清空，未选中的话题与消息完好无损。

use phi_lib::bots::model::{BotMessage, MessageSenderKind, MessageStatus, ThreadTargetKind};
use phi_lib::Database;

fn make_msg(id: &str, thread_id: &str) -> BotMessage {
    BotMessage {
        id: id.into(),
        thread_id: thread_id.into(),
        sender_kind: MessageSenderKind::User,
        sender_bot_id: None,
        sender_name: "user".into(),
        content: "hello".into(),
        attachments: Vec::new(),
        status: MessageStatus::Done,
        hop_index: 0,
        duration_ms: None,
        created_at: 1,
    }
}

#[test]
fn delete_bot_threads_is_atomic_deduped_and_preserves_other_threads() {
    let db = Database::memory().expect("in-memory db");
    let t1 = db
        .create_bot_thread(ThreadTargetKind::Bot, "bot-lead", Some("t1".into()), None)
        .expect("create t1");
    let t2 = db
        .create_bot_thread(ThreadTargetKind::Bot, "bot-lead", Some("t2".into()), None)
        .expect("create t2");
    let t3 = db
        .create_bot_thread(ThreadTargetKind::Bot, "bot-lead", Some("t3".into()), None)
        .expect("create t3");

    for tid in [&t1.id, &t2.id, &t3.id] {
        db.insert_bot_message(make_msg(&format!("m-{tid}"), tid))
            .expect("insert msg");
    }

    // 空输入与纯空白不删任何记录
    assert_eq!(db.delete_bot_threads(&[]).expect("empty"), 0);
    assert_eq!(
        db.delete_bot_threads(&["   ".into(), "".into()])
            .expect("blank"),
        0
    );
    assert_eq!(
        db.list_bot_threads(ThreadTargetKind::Bot, "bot-lead")
            .expect("list")
            .len(),
        3
    );

    // 批量删除 t1（带空白与重复）、t2、以及不存在的 missing
    let deleted = db
        .delete_bot_threads(&[
            format!(" {} ", t1.id),
            t1.id.clone(),
            t2.id.clone(),
            "missing".into(),
        ])
        .expect("batch delete");
    assert_eq!(deleted, 2);

    let remaining = db
        .list_bot_threads(ThreadTargetKind::Bot, "bot-lead")
        .expect("list remaining");
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, t3.id);

    assert!(db.list_bot_messages(&t1.id).expect("t1 msgs").is_empty());
    assert!(db.list_bot_messages(&t2.id).expect("t2 msgs").is_empty());
    assert_eq!(db.list_bot_messages(&t3.id).expect("t3 msgs").len(), 1);
}
