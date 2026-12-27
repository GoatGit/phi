const CHAT_UPSTREAM_RS: &str = include_str!("../src/proxy/chat_upstream.rs");
const MCP_CODEX_RS: &str = include_str!("../src/mcp/codex.rs");
const SIDECAR_SERVER_MJS: &str = include_str!("../../sidecar-connectors/src/server.mjs");
const BOT_CHAT_TSX: &str = include_str!("../../src/components/bots/BotChatPage.tsx");
const REMOTE_BOT_TSX: &str = include_str!("../../src/components/net/RemoteBotChatView.tsx");

#[test]
fn r06_chat_to_anthropic_non_streaming_uses_raw_claude_parser_not_openai_parser() {
    let conv_fn = CHAT_UPSTREAM_RS
        .split("pub(crate) async fn convert_response")
        .nth(1)
        .and_then(|s| s.split("async fn convert_stream").next())
        .unwrap_or("");
    assert!(
        conv_fn.contains("CLAUDE_PARSER_CONFIG"),
        "convert_response must log raw Anthropic usage via CLAUDE_PARSER_CONFIG to prevent cache double-billing"
    );
    assert!(
        conv_fn.contains("raw_anthropic"),
        "convert_response must retain raw Anthropic body for accurate fresh-input usage accounting"
    );
}

#[test]
fn r06_tier4_nonblocking_polish() {
    assert!(
        !SIDECAR_SERVER_MJS.contains("import net from \"node:net\";"),
        "unused net import must be removed from sidecar-connectors/src/server.mjs"
    );
    assert!(
        SIDECAR_SERVER_MJS.contains("runtime?.close()")
            && SIDECAR_SERVER_MJS.contains("runtimeReady?.catch"),
        "sidecar-connectors shutdown must await runtimeReady safely before closing runtime"
    );
    assert!(
        MCP_CODEX_RS.contains("log::debug!(\"unknown Codex MCP"),
        "mcp/codex.rs must emit debug detail when warning refers to debug log"
    );
    let bot_confirm = BOT_CHAT_TSX
        .split("const handleConfirmTask = useCallback(")
        .nth(1)
        .and_then(|s| s.split("const slashMenuQuery =").next())
        .unwrap_or("");
    assert!(
        bot_confirm.contains("setDraft(\"\");") && bot_confirm.contains("setAttachments([]);"),
        "BotChatPage handleConfirmTask must clear draft and attachments after task creation succeeds"
    );
    let remote_confirm = REMOTE_BOT_TSX
        .split("const handleConfirmTask = async")
        .nth(1)
        .and_then(|s| s.split("const quoteToDraft =").next())
        .unwrap_or("");
    assert!(
        remote_confirm.contains("setDraft(\"\");") && remote_confirm.contains("setAttachments([]);"),
        "RemoteBotChatView handleConfirmTask must clear draft and attachments after task creation succeeds"
    );
}
