#[test]
fn voice_avoids_init_timeout_deadlock_crlf_injection_and_unbounded_decode_or_response() {
    let src = include_str!("../src/voice.rs");
    let start = src
        .find("Err(_) => {")
        .expect("mic init timeout branch present");
    let body: String = src[start..].chars().take(260).collect();
    assert!(
        body.contains("std::thread::spawn"),
        "mic init timeout must not block join.join() while holding recorder_slot mutex"
    );
    assert!(
        src.contains("MAX_AUDIO_BYTES * 4 / 3"),
        "must reject oversized base64 before decoding"
    );
    assert!(
        src.contains("has_crlf("),
        "must reject CR/LF in multipart model/language/mime_type fields"
    );
    assert!(
        src.contains("read_voice_response_limited"),
        "must cap STT and relay response reads"
    );
}

#[test]
fn proxy_handlers_and_forwarder_bound_sse_collection_prime_deadline_and_strip_sensitive_headers() {
    let handlers = include_str!("../src/proxy/handlers.rs");
    let start = handlers
        .find("fn responses_sse_stream_to_anthropic_message")
        .expect("responses_sse_stream_to_anthropic_message present");
    let body: String = handlers[start..].chars().take(1200).collect();
    assert!(
        body.contains("MAX_RESPONSE_BODY_BYTES"),
        "responses_sse_stream_to_anthropic_message must enforce MAX_RESPONSE_BODY_BYTES"
    );

    let forwarder = include_str!("../src/proxy/forwarder.rs");
    let p_start = forwarder
        .find("fn prime_responses_stream_start")
        .expect("prime_responses_stream_start present");
    let p_body: String = forwarder[p_start..].chars().take(1500).collect();
    assert!(
        p_body.contains("timeout_at(deadline"),
        "prime_responses_stream_start must use a single overall deadline"
    );
    assert!(
        forwarder.contains("| \"cookie\"") && forwarder.contains("| \"proxy-authorization\""),
        "forwarder must strip cookie and proxy-authorization headers"
    );
}

#[test]
fn usage_parser_preserves_gemini_fields_and_skips_partial_openai_usage() {
    let src = include_str!("../src/proxy/usage/parser.rs");
    let g_start = src
        .find("pub fn from_gemini_stream_chunks")
        .expect("from_gemini_stream_chunks present");
    let g_body: String = src[g_start..].chars().take(900).collect();
    assert!(
        g_body.contains("if let Some(v) = usage.get(\"promptTokenCount\")"),
        "Gemini stream must preserve prior promptTokenCount when later chunks omit it"
    );
    let o_start = src
        .find("pub fn from_openai_stream_events")
        .expect("from_openai_stream_events present");
    let o_body: String = src[o_start..].chars().take(900).collect();
    assert!(
        o_body.contains("if let Some(mut parsed) = Self::from_openai_response(event)"),
        "OpenAI stream must skip partial/empty trailing usage objects"
    );
}
