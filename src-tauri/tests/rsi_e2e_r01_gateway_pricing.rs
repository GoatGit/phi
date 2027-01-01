use serde_json::json;

const SCHEMA_RS: &str = include_str!("../src/database/schema.rs");
const USAGE_STATS_RS: &str = include_str!("../src/services/usage_stats.rs");
const MODEL_PRICING_RS: &str = include_str!("../src/services/model_pricing.rs");
const CHAT_TO_ANTHROPIC_RS: &str = include_str!("../src/proxy/providers/chat_to_anthropic.rs");
const STREAM_ANTHROPIC_TO_CHAT_RS: &str =
    include_str!("../src/proxy/providers/streaming_anthropic_to_chat.rs");
const CHAT_UPSTREAM_RS: &str = include_str!("../src/proxy/chat_upstream.rs");
const INGRESS_RS: &str = include_str!("../src/proxy/ingress.rs");
const PARSER_RS: &str = include_str!("../src/proxy/usage/parser.rs");

#[test]
fn r01_pricing_lookup_is_case_insensitive_and_escapes_like_wildcards() {
    assert!(
        SCHEMA_RS.contains("\"glm-5.4\""),
        "schema.rs must include default pricing row for glm-5.4 (seen in phi.log USG-002)"
    );
    assert!(
        USAGE_STATS_RS.contains("LOWER(model_id) = LOWER(?1)")
            || USAGE_STATS_RS.contains("LOWER(model_id) = ?1"),
        "query_model_pricing_exact must match model_id case-insensitively"
    );
    assert!(
        USAGE_STATS_RS.contains("ESCAPE '\\'") || USAGE_STATS_RS.contains("ESCAPE '\\\\'"),
        "query_model_pricing_prefix must escape LIKE wildcards (% and _)"
    );
    assert!(
        USAGE_STATS_RS.contains("\"-max\""),
        "strip_reasoning_effort_suffix must strip -max"
    );
    assert!(
        MODEL_PRICING_RS.contains("to_ascii_lowercase"),
        "normalize_pricing should normalize model_id case consistently"
    );
}

#[test]
fn r01_chat_to_anthropic_usage_semantics_are_consistent_and_captured_without_include_usage() {
    // Non-streaming and streaming must agree on cache_creation_tokens and cache-inclusive prompt_tokens
    assert!(
        CHAT_TO_ANTHROPIC_RS.contains("cache_read_input_tokens")
            && CHAT_TO_ANTHROPIC_RS.contains("prompt_tokens = input") == false,
        "anthropic_usage_to_chat should include cache tokens in prompt_tokens to match streaming"
    );
    let non_stream_fn = CHAT_TO_ANTHROPIC_RS
        .split("fn anthropic_usage_to_chat")
        .nth(1)
        .unwrap_or("");
    let non_stream_body = non_stream_fn.split("\n#[cfg(test)]").next().unwrap_or("");
    assert!(
        non_stream_body.contains("saturating_add") || non_stream_body.contains("cache_read"),
        "anthropic_usage_to_chat must sum input + cache tokens consistently with streaming"
    );
    assert!(
        STREAM_ANTHROPIC_TO_CHAT_RS.contains("\"cache_write_tokens\""),
        "streaming_anthropic_to_chat must emit canonical cache_write_tokens matching proxy usage parsers"
    );
    assert!(
        CHAT_UPSTREAM_RS.contains("ANTHROPIC_PARSER_CONFIG")
            || CHAT_UPSTREAM_RS.contains("capture_anthropic_usage")
            || CHAT_UPSTREAM_RS.contains("raw_usage"),
        "chat_upstream must capture Anthropic SSE usage even when stream_options.include_usage is false"
    );
}

#[test]
fn r01_stream_usage_parsers_handle_response_incomplete_and_gemini_output_tokens() {
    // Real parser calls on the exact failing payloads
    let codex_events = vec![json!({
        "type": "response.incomplete",
        "response": {
            "id": "resp_inc_1",
            "model": "gpt-5-codex",
            "usage": {
                "input_tokens": 120,
                "output_tokens": 35,
                "input_tokens_details": { "cached_tokens": 20 }
            }
        }
    })];
    let parsed_codex =
        phi_lib::proxy::usage::parser::TokenUsage::from_codex_stream_events_auto(&codex_events);
    assert!(
        parsed_codex.is_some(),
        "from_codex_stream_events_auto must parse response.incomplete usage"
    );
    assert_eq!(parsed_codex.unwrap().output_tokens, 35);

    let gemini_chunks = vec![json!({
        "responseId": "gem_1",
        "modelVersion": "gemini-2.5-pro",
        "usageMetadata": {
            "promptTokenCount": 100,
            "candidatesTokenCount": 18,
            "thoughtsTokenCount": 7
        }
    })];
    let parsed_gemini =
        phi_lib::proxy::usage::parser::TokenUsage::from_gemini_stream_chunks(&gemini_chunks)
            .expect("gemini usage parsed");
    assert_eq!(
        parsed_gemini.output_tokens, 25,
        "from_gemini_stream_chunks must fall back to candidatesTokenCount + thoughtsTokenCount when totalTokenCount is absent"
    );
    assert!(
        PARSER_RS.contains("response.incomplete"),
        "parser.rs must recognize response.incomplete"
    );
}

#[test]
fn r01_ingress_bearer_scheme_is_case_insensitive() {
    assert!(
        !INGRESS_RS.contains("value.strip_prefix(\"Bearer \")"),
        "ingress auth must accept RFC 9110 case-insensitive Bearer scheme"
    );
}
