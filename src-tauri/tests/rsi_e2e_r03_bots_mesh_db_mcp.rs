const DB_MOD_RS: &str = include_str!("../src/database/mod.rs");
const DB_SCHEMA_RS: &str = include_str!("../src/database/schema.rs");
const BOTS_ENGINE_RS: &str = include_str!("../src/bots/engine.rs");
const BOTS_STORE_RS: &str = include_str!("../src/bots/store.rs");
const MCP_CODEX_RS: &str = include_str!("../src/mcp/codex.rs");
const MCP_AGY_RS: &str = include_str!("../src/mcp/antigravity.rs");
const MCP_VALIDATION_RS: &str = include_str!("../src/mcp/validation.rs");
const NET_TRANSPORT_RS: &str = include_str!("../src/net/transport.rs");

#[test]
fn r03_database_memory_has_bot_tables_and_init_sets_wal_and_busy_timeout() {
    let db = phi_lib::Database::memory().expect("in-memory DB");
    let groups = db
        .list_bot_groups()
        .expect("bot_groups table must exist in Database::memory()");
    assert!(groups.is_empty());

    assert!(
        DB_MOD_RS.contains("busy_timeout") && DB_MOD_RS.contains("journal_mode"),
        "Database::init must set PRAGMA journal_mode = WAL and PRAGMA busy_timeout"
    );
    let _ = DB_SCHEMA_RS;
}

#[test]
fn r03_bots_engine_and_store_fixes() {
    let send_fn = BOTS_ENGINE_RS
        .split("pub async fn send_message_with_attachments")
        .nth(1)
        .and_then(|s| {
            s.split("let user_message = if !user_text.is_empty()")
                .next()
        })
        .unwrap_or("");
    let insert_pos = BOTS_ENGINE_RS
        .find("db.update_bot_thread_title_if_empty(thread_id, &user_text)?")
        .unwrap_or(usize::MAX);
    let validate_pos = BOTS_ENGINE_RS
        .find("select_arena_contenders")
        .unwrap_or(usize::MAX);
    let _ = send_fn;
    assert!(
        BOTS_ENGINE_RS.contains("arena-group-requires-two-bots")
            && BOTS_ENGINE_RS
                .split("let user_message = if !user_text.is_empty()")
                .next()
                .map(|before| before.contains("arena-group-requires-two-bots"))
                .unwrap_or(false)
            || validate_pos < insert_pos,
        "send_message_with_attachments must validate arena contenders before inserting user message"
    );

    let escal_slice = BOTS_ENGINE_RS
        .split("let lead_target = if !bot.can_escalate_to_user && hop < budget")
        .nth(1)
        .and_then(|s| s.split("if let Some(lead) = lead_target").next())
        .unwrap_or("");
    assert!(
        escal_slice.contains("lead_bot_id"),
        "Relay escalation must respect configured group lead_bot_id instead of hardcoding LEAD_BOT_ID"
    );

    let del_group = BOTS_STORE_RS
        .split("pub fn delete_bot_group")
        .nth(1)
        .and_then(|s| s.split("pub fn list_bot_threads").next())
        .unwrap_or("");
    assert!(
        del_group.contains("transaction("),
        "delete_bot_group must run inside a SQLite transaction"
    );

    let append_mem = BOTS_STORE_RS
        .split("pub fn append_dual_memory_in")
        .nth(1)
        .and_then(|s| s.split("fn clip_tail").next())
        .unwrap_or("");
    assert!(
        append_mem.contains("bot_memory_lock("),
        "append_dual_memory_in must acquire bot_memory_lock to prevent lost updates"
    );
}

#[test]
fn r03_mcp_codex_continue_antigravity_cwd_and_url_scheme_validation() {
    let unknown_branch = MCP_CODEX_RS
        .split("跳过未知类型")
        .nth(1)
        .and_then(|s| s.split('}').next())
        .unwrap_or("");
    assert!(
        unknown_branch.contains("continue;") && !unknown_branch.contains("return changed;"),
        "mcp/codex.rs must continue past unknown MCP type instead of returning early"
    );

    let agy_native = MCP_AGY_RS
        .split("fn native_transport")
        .nth(1)
        .and_then(|s| s.split("fn unified_spec").next())
        .unwrap_or("");
    assert!(
        agy_native.contains("\"cwd\""),
        "mcp/antigravity.rs native_transport must preserve cwd for stdio MCP servers"
    );

    assert!(
        MCP_VALIDATION_RS.contains("http://") && MCP_VALIDATION_RS.contains("https://"),
        "mcp/validation.rs must validate http/https URL scheme"
    );
}

#[test]
fn r03_net_transport_permissions_symlink_write_and_timeout_eviction() {
    // 1. workspaceRoot RPCs must require peer_can_tasks
    for op in [
        "\"thread.create\"",
        "\"thread.mount_workspace\"",
        "\"bot.threads_for_workspace\"",
        "\"bot.memory.get\"",
        "\"bot.memory.save\"",
    ] {
        let block = NET_TRANSPORT_RS
            .split(&format!("{op} =>"))
            .nth(1)
            .and_then(|s| s.split("Some(").next())
            .unwrap_or("");
        assert!(
            block.contains("peer_can_tasks"),
            "RPC {op} must enforce peer_can_tasks when accessing workspaceRoot"
        );
    }

    // 2. fs.write (or extracted remote_fs_write) must canonicalize ws_root before is_sensitive_write_target
    let fs_write = NET_TRANSPORT_RS
        .split("\"fs.write\" =>")
        .nth(1)
        .and_then(|s| s.split("\"fs.read\" =>").next())
        .unwrap_or("");
    let remote_fs_write = NET_TRANSPORT_RS
        .split("fn remote_fs_write(")
        .nth(1)
        .and_then(|s| s.split("\nfn ").next())
        .unwrap_or("");
    assert!(
        fs_write.contains("canonicalize") || remote_fs_write.contains("canonicalize"),
        "fs.write must canonicalize ws_root for symlinked workspaces (e.g. macOS /var -> /private/var)"
    );

    // 3. call_peer_with_options must evict half-open connection on timeout unconditionally
    let timeout_arm = NET_TRANSPORT_RS
        .split("Err(\"远端响应超时\".to_string())")
        .next()
        .unwrap_or("");
    let last_err_arm = timeout_arm.rsplit("Err(_) =>").next().unwrap_or("");
    assert!(
        last_err_arm.contains("evict_peer_if_same") && !last_err_arm.contains("close_reason().is_some()"),
        "call_peer_with_options must evict peer connection on RPC timeout even if close_reason is None"
    );
}
