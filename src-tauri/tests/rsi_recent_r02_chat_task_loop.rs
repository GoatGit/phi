use std::path::PathBuf;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("repo root")
        .to_path_buf()
}

fn read(rel: &str) -> String {
    std::fs::read_to_string(repo_root().join(rel)).expect(rel)
}

#[test]
fn r02_notify_origin_threads_resolves_artifacts_serializes_and_avoids_blocking() {
    let runtime = read("src-tauri/src/super_agent/runtime.rs");
    let fn_body = runtime
        .split("fn notify_origin_threads")
        .nth(1)
        .and_then(|s| s.split("fn emit_wake_debounced").next())
        .expect("notify_origin_threads");

    assert!(
        fn_body.contains("resolve_with_worktree"),
        "notify_origin_threads must resolve artifacts via resolve_with_worktree (repository::read leaves artifacts empty)"
    );
    assert!(
        fn_body.contains("spawn_blocking"),
        "notify_origin_threads must run DB/FS work inside spawn_blocking"
    );
    assert!(
        runtime.contains("NOTIFY_LOCK"),
        "notify_origin_threads must serialize concurrent tick_once calls via NOTIFY_LOCK"
    );
    assert!(
        !fn_body.contains("MessageStatus::Error"),
        "task result cards must use MessageStatus::Done so MessageBubble renders TaskResultCard instead of raw JSON error banner"
    );
}

#[test]
fn r02_bot_post_task_card_and_link_origin_validate_inputs_and_prevent_spoofing() {
    let cmds = read("src-tauri/src/bots/commands.rs");
    let link_fn = cmds
        .split("pub fn task_link_origin_thread")
        .nth(1)
        .and_then(|s| s.split("pub fn bot_post_task_card").next())
        .expect("task_link_origin_thread");
    assert!(
        link_fn.contains("get_bot_thread"),
        "task_link_origin_thread must verify thread_id exists"
    );
    assert!(
        link_fn.contains("is_empty()"),
        "task_link_origin_thread must reject empty task_id"
    );

    let post_fn = cmds
        .split("pub fn bot_post_task_card")
        .nth(1)
        .and_then(|s| s.split("const MAX_TEMP_ATTACHMENT_BYTES").next())
        .expect("bot_post_task_card");
    assert!(
        post_fn.contains("[[PHI_TASK_CARD:"),
        "bot_post_task_card must require [[PHI_TASK_CARD: prefix to block spoofing PHI_TASK_RESULT"
    );
    assert!(
        post_fn.contains("MAX_TASK_CARD") || post_fn.contains("len() >"),
        "bot_post_task_card must enforce a content length cap"
    );
}

#[test]
fn r02_bot_chat_page_renders_inline_cards_before_error_and_guards_double_submit() {
    let page = read("src/components/bots/BotChatPage.tsx");
    let card_pos = page
        .find(") : inlineTaskCard ? (")
        .expect("inlineTaskCard branch");
    let error_pos = page
        .find(") : message.status === \"error\" ? (")
        .expect("error branch");
    assert!(
        card_pos < error_pos,
        "inlineTaskCard/inlineTaskResult must be checked before message.status === 'error'"
    );
    assert!(
        page.contains("taskSubmittingRef"),
        "handleConfirmTask must guard against rapid double-click via synchronous ref"
    );
    assert!(
        page.contains("onOpenWorker"),
        "BotChatPage must pass onOpenWorker down to TaskRunCard"
    );
}

#[test]
fn r02_task_run_card_uses_on_open_worker_and_guards_stale_refresh() {
    let card = read("src/components/bots/TaskRunCard.tsx");
    assert!(
        card.contains("onOpenWorker"),
        "TaskRunCard must call onOpenWorker so opened.sessionId is preserved"
    );
    assert!(
        !card.contains("onOpenWorkspaceTerminal?.(card.root!, opened.appId)"),
        "TaskRunCard must not discard opened.sessionId"
    );
    assert!(
        card.contains("seqRef") || card.contains("requestSeq"),
        "TaskRunCard refresh must guard against out-of-order async responses"
    );
    assert!(
        card.contains("mountedRef"),
        "TaskRunCard refresh must guard against setState after unmount"
    );
}
