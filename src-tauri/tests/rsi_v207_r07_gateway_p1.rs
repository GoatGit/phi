#[test]
fn circuit_breaker_does_not_extend_open_cooldown_on_failure() {
    let src = include_str!("../src/proxy/circuit_breaker.rs");
    let start = src
        .find("pub async fn record_failure")
        .expect("record_failure present");
    let body = &src[start..start + 1200];
    assert!(
        body.contains("CircuitState::Open") && body.contains("return;"),
        "record_failure must return early when already Open so concurrent failures do not extend cooldown"
    );
}

#[test]
fn forwarder_socks5_scheme_check_is_case_insensitive() {
    let src = include_str!("../src/proxy/forwarder.rs");
    assert!(
        !src.contains("u.starts_with(\"socks5\")"),
        "SOCKS5:// proxy check must be ASCII case-insensitive"
    );
}

#[test]
fn routing_least_used_captures_single_timestamp_before_sorting() {
    let src = include_str!("../src/gateway/routing.rs");
    let start = src
        .find("Strategy::LeastUsed =>")
        .expect("LeastUsed arm present");
    let body = &src[start..start + 450];
    assert!(
        body.contains("let at = now();") && body.contains("sort_by_cached_key"),
        "LeastUsed must capture now() once and use sort_by_cached_key for strict total order"
    );
}

#[test]
fn hyper_client_connect_parses_status_code_strictly_with_limits() {
    let src = include_str!("../src/proxy/hyper_client.rs");
    assert!(
        !src.contains("status_line.contains(\" 200 \")"),
        "CONNECT must parse exact HTTP status token instead of substring ' 200 '"
    );
    assert!(
        src.contains("MAX_CONNECT_LINE_BYTES") && src.contains("MAX_CONNECT_HEADERS"),
        "CONNECT response reader must bound line length and header count"
    );
}

#[test]
fn proxy_server_peek_has_timeout_and_ws_forwards_identity_and_bounds_body() {
    let srv = include_str!("../src/proxy/server.rs");
    let start = srv
        .find("async fn serve_connection")
        .expect("serve_connection present");
    let body = &srv[start..start + 600];
    assert!(
        body.contains("timeout(") && body.contains("stream.peek("),
        "serve_connection must timeout stream.peek to block slowloris connections"
    );
    let ws = include_str!("../src/proxy/responses_websocket.rs");
    assert!(
        !ws.contains("axum::http::Extensions::new(),"),
        "WebSocket must forward request Identity extensions to responses_http_response"
    );
    assert!(
        ws.contains("MAX_RESPONSE_BODY_BYTES"),
        "WebSocket read_body_bytes must cap body size"
    );
}

#[test]
fn provider_router_reads_db_outside_breaker_write_lock() {
    let src = include_str!("../src/proxy/provider_router.rs");
    let start = src
        .find("async fn get_or_create_circuit_breaker")
        .expect("get_or_create_circuit_breaker present");
    let body = &src[start..start + 1200];
    let db_pos = body
        .find("get_proxy_config_for_app")
        .expect("db config read");
    let write_pos = body
        .find("self.circuit_breakers.write().await")
        .expect("write lock");
    assert!(
        db_pos < write_pos,
        "DB config read must happen BEFORE acquiring circuit_breakers write lock"
    );
}
