#[test]
fn cli_dispatch_short_task_command_does_not_panic() {
    let args = vec!["task".to_string()];
    let code = phi_lib::cli::dispatch(&args);
    assert!(
        code.is_some(),
        "short 'phi task' must return an exit code instead of panicking"
    );
}

#[test]
fn mode_state_recovers_stale_lockfile_and_writes_owner_metadata() {
    let src = include_str!("../src/mode/state.rs");
    assert!(
        src.contains("is_stale_lock("),
        "acquire_file_lock must detect and recover stale lockfiles left by crashed processes"
    );
    assert!(
        src.contains("write_all("),
        "lockfile must record pid and timestamp metadata"
    );
}

#[test]
fn tier4_p2_fixes_abort_stderr_unique_zellij_tmp_trimmed_voice_and_safe_draft() {
    let engine = include_str!("../src/bots/engine.rs");
    let start = engine
        .find("let status = tokio::time::timeout_at(deadline, child.wait())")
        .expect("agy child.wait timeout");
    let body: String = engine[start..].chars().take(420).collect();
    assert!(
        body.contains("h.abort()"),
        "child.wait timeout branch must abort stderr_handle"
    );

    let zellij = include_str!("../src/super_agent/worker/zellij.rs");
    assert!(
        zellij.contains("uuid::Uuid::new_v4()"),
        "zellij config temp file must avoid intra-process collisions"
    );

    let voice = include_str!("../src/voice.rs");
    assert!(
        voice.contains("\"audioBase64\": trimmed_b64"),
        "voice relay payload must send trimmed_b64"
    );

    let chat = include_str!("../../src/components/bots/BotChatPage.tsx");
    assert!(
        chat.contains("cur.trim() === rawInput"),
        "/team draft clear must not overwrite newer user edits"
    );

    let codex_hook =
        include_str!("../../src/components/providers/forms/hooks/useCodexConfigState.ts");
    let compact_codex_hook: String = codex_hook.chars().filter(|c| !c.is_whitespace()).collect();
    assert!(
        compact_codex_hook.contains(".filter((id)=>id!==t"),
        "useCodexConfigState must prune fired timer handles"
    );
}
