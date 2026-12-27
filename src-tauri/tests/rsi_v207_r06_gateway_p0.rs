#[test]
fn handlers_bounds_request_decompression_and_returns_400_on_bad_json() {
    let src = include_str!("../src/proxy/handlers.rs");
    let start = src
        .find("pub(crate) fn decode_codex_request_body")
        .expect("decode_codex_request_body present");
    let body = &src[start..start + 2000];
    assert!(
        body.contains("decompress_body_with_limit("),
        "request decompression must be bounded against zip bombs"
    );
    assert!(
        !body.contains("decompress_body("),
        "must not call unbounded decompress_body"
    );
    assert!(
        !src.contains("ProxyError::Internal(format!(\"Failed to parse request body:"),
        "malformed client JSON must return InvalidRequest (400), not Internal (500)"
    );
}

#[test]
fn streaming_anthropic_to_chat_preserves_cache_billing_and_detects_truncation() {
    let src = include_str!("../src/proxy/providers/streaming_anthropic_to_chat.rs");
    assert!(
        src.contains("self.input_tokens\n                .saturating_add(self.cache_read_tokens)\n                .saturating_add(self.cache_creation_tokens)")
            || src.contains(".saturating_add(self.cache_read_tokens)"),
        "OpenAI prompt_tokens must include cache_read + cache_creation to prevent double-subtraction"
    );
    assert!(
        src.contains("\"cache_write_tokens\""),
        "prompt_tokens_details must emit cache_write_tokens"
    );
    assert!(
        src.contains("upstream_stream_error") && src.contains("truncated"),
        "truncated Anthropic stream without stop_reason/message_stop must emit error, not fake stop"
    );
}

#[test]
fn usage_parser_handles_cache_write_and_gemini_all_cache_hits() {
    let src = include_str!("../src/proxy/usage/parser.rs");
    let cw_start = src
        .find("fn openai_cache_write_tokens")
        .expect("openai_cache_write_tokens present");
    let cw_body = &src[cw_start..cw_start + 500];
    assert!(
        cw_body.contains("provided_nonzero("),
        "openai_cache_write_tokens must skip stub zero values"
    );
    assert!(
        src.contains("total_input > 0 || total_output > 0 || total_cache_read > 0"),
        "from_gemini_stream_chunks must keep all-cache-hit responses"
    );
    let codex_auto = src
        .find("pub fn from_codex_stream_events_auto")
        .expect("from_codex_stream_events_auto present");
    let codex_body = &src[codex_auto..codex_auto + 800];
    assert!(
        codex_body.contains("if let Some(parsed) = Self::from_codex_response_auto(response)"),
        "from_codex_stream_events_auto must continue scanning if a response.completed lacks usage"
    );
}

#[test]
fn proxy_never_treats_null_error_field_as_error_and_recovers_ledger() {
    for (name, src) in [
        (
            "ledger_observer",
            include_str!("../src/proxy/ledger_observer.rs"),
        ),
        (
            "gateway_observer",
            include_str!("../src/proxy/gateway_observer.rs"),
        ),
        (
            "streaming_codex_chat",
            include_str!("../src/proxy/providers/streaming_codex_chat.rs"),
        ),
        (
            "chat_to_anthropic",
            include_str!("../src/proxy/providers/chat_to_anthropic.rs"),
        ),
        (
            "streaming_codex_anthropic",
            include_str!("../src/proxy/providers/streaming_codex_anthropic.rs"),
        ),
        (
            "transform_codex_anthropic",
            include_str!("../src/proxy/providers/transform_codex_anthropic.rs"),
        ),
        (
            "codec_anthropic",
            include_str!("../src/proxy/protocol/codec/anthropic.rs"),
        ),
    ] {
        assert!(
            !src.contains("get(\"error\").is_some()"),
            "{name} must ignore JSON \"error\": null via is_some_and(|e| !e.is_null())"
        );
    }
    let ledger = include_str!("../src/proxy/ledger_observer.rs");
    assert!(
        ledger.contains("try_recover_ledger("),
        "ledger_observer must probe and recover ledger_available after transient DB failure"
    );
}
