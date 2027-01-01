#[test]
fn engine_uses_explicit_attached_paths_hardens_sensitive_files_and_passes_add_dir() {
    let engine = include_str!("../src/bots/engine.rs");

    assert!(
        engine.contains("fn filter_explicit_attached_read_paths("),
        "must authorize only explicit attached_paths, never parse prompt text"
    );
    assert!(
        !engine.contains("fn extract_attached_read_paths("),
        "must remove prompt-text scanning extract_attached_read_paths (prompt-injection bypass)"
    );
    assert!(
        engine.contains("\".env.\"")
            && engine.contains("\".npmrc\"")
            && engine.contains("\".pem\""),
        "is_sensitive_attached_path must block .env.*, .npmrc, and .pem"
    );
    assert!(
        engine.contains("cmd.arg(\"--add-dir\").arg(ws)"),
        "invoke_antigravity_cli must pass --add-dir for canonical workspace"
    );
    assert!(
        engine.contains("pub(crate) async fn invoke_bot_chat_readonly("),
        "must provide read-only invoke_bot_chat_readonly for distill and memory consolidation"
    );
    assert!(
        engine.contains("USERPROFILE") && engine.contains("agy.exe"),
        "find_agy_binary must support Windows USERPROFILE and agy.exe"
    );
    assert!(
        engine.contains("pub async fn send_message_with_attachments("),
        "send_message_with_attachments must pass explicit attached_paths"
    );

    let domain = include_str!("../src/bots/domain.rs");
    assert!(
        domain.contains("creation_flags(0x0800_0000)"),
        "discover_agy_models must suppress console flash on Windows"
    );

    let commands = include_str!("../src/bots/commands.rs");
    assert!(
        commands.contains("attached_paths: Option<Vec<String>>"),
        "bot_send_message must accept explicit attached_paths"
    );
    assert!(
        commands.contains("engine::invoke_bot_chat_readonly("),
        "distill commands must invoke bot chat read-only"
    );
}

#[test]
fn bot_invoke_preserves_bot_engine_solo_taskspec_keeps_workspace_and_workers_pass_add_dir() {
    let transport = include_str!("../src/net/transport.rs");
    let bi_start = transport
        .find("ops::BOT_INVOKE")
        .expect("BOT_INVOKE handler");
    let bi_body: String = transport[bi_start..].chars().take(3600).collect();
    let helper_start = transport
        .find("fn build_remote_invoke_bot(")
        .expect("build_remote_invoke_bot helper");
    let helper_body: String = transport[helper_start..]
        .split("\n}\n")
        .next()
        .unwrap_or(&transport[helper_start..])
        .to_string();
    assert!(
        !bi_body.contains(".unwrap_or(\"antigravity\")"),
        "BOT_INVOKE must not overwrite real bot.app_id with default antigravity when appId is omitted"
    );
    assert!(
        bi_body.contains("b.chat_model = Some(m)")
            || helper_body.contains("b.chat_model = Some(m)"),
        "BOT_INVOKE must write requested model override into b.chat_model, not dead b.model"
    );

    let task_specs = include_str!("../src/bots/task_specs.rs");
    let solo_start = task_specs
        .find("let bot_opt = db")
        .expect("solo task spec branch");
    let solo_body: String = task_specs[solo_start..].chars().take(900).collect();
    assert!(
        solo_body.contains("invoke_bot_chat_with_stream_and_workspace("),
        "solo TaskSpec must pass spec.workspace_root via invoke_bot_chat_with_stream_and_workspace"
    );
    assert!(
        solo_body.contains("compose_bot_system_prompt("),
        "solo TaskSpec must compose system prompt with workspace/memory/connector context"
    );

    for (name, src) in [
        (
            "process",
            include_str!("../src/super_agent/worker/process.rs"),
        ),
        (
            "zellij",
            include_str!("../src/super_agent/worker/zellij.rs"),
        ),
        (
            "terminal",
            include_str!("../src/super_agent/worker/terminal.rs"),
        ),
    ] {
        assert!(
            src.contains("--add-dir"),
            "{name} worker must pass --add-dir for antigravity"
        );
    }
}
