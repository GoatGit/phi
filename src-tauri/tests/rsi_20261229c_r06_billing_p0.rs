use axum::{http::StatusCode, routing::post, Json, Router};
use phi_lib::access::Binding;
use phi_lib::provider::Provider;
use phi_lib::proxy::{ProxyConfig, ProxyServer};
use phi_lib::Database;
use serde_json::json;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

async fn send_post_json(addr: &str, path: &str, token: &str, body: &str) -> u16 {
    let mut stream = tokio::net::TcpStream::connect(addr)
        .await
        .expect("connect proxy");
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(req.as_bytes()).await.expect("write req");
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.expect("read resp");
    let text = String::from_utf8_lossy(&buf);
    text.lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse::<u16>().ok())
        .expect("http status")
}

#[tokio::test]
async fn external_chat_completions_does_not_double_count_cached_tokens() {
    let mock_app = Router::new().route(
        "/v1/chat/completions",
        post(|| async {
            (
                StatusCode::OK,
                Json(json!({
                    "id": "chatcmpl-cache-test-1",
                    "object": "chat.completion",
                    "model": "gpt-5.5",
                    "choices": [{
                        "index": 0,
                        "message": { "role": "assistant", "content": "ok" },
                        "finish_reason": "stop"
                    }],
                    "usage": {
                        "prompt_tokens": 1000,
                        "completion_tokens": 50,
                        "total_tokens": 1050,
                        "prompt_tokens_details": {
                            "cached_tokens": 600
                        }
                    }
                })),
            )
        }),
    );
    let mock_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind mock");
    let mock_addr = mock_listener.local_addr().expect("mock addr");
    let mock_handle = tokio::spawn(async move {
        let _ = axum::serve(mock_listener, mock_app).await;
    });

    let db = Arc::new(Database::memory().expect("mem db"));
    let provider = Provider::with_id(
        "openai-chat-cache".into(),
        "openai-chat-cache".into(),
        json!({
            "base_url": format!("http://{mock_addr}/v1"),
            "auth": { "OPENAI_API_KEY": "sk-test" }
        }),
        None,
    );
    db.save_provider("opencode", &provider)
        .expect("save provider");
    db.set_current_provider("opencode", &provider.id)
        .expect("select provider");

    let issued = db
        .issue_access_binding(Binding {
            id: String::new(),
            name: "Ext Chat".into(),
            agent: "ext".into(),
            tool: "external".into(),
            project_id: None,
            allowed_groups: vec![],
            enabled: true,
        })
        .expect("issue binding");

    let server = ProxyServer::new(
        ProxyConfig {
            listen_address: "127.0.0.1".into(),
            listen_port: 0,
            ..ProxyConfig::default()
        },
        db.clone(),
        None,
    );
    let info = server.start().await.expect("start proxy");
    let addr = format!("127.0.0.1:{}", info.port);

    let body = json!({
        "model": "gpt-5.5",
        "messages": [{ "role": "user", "content": "hi" }]
    })
    .to_string();
    let status = send_post_json(&addr, "/v1/chat/completions", &issued.token, &body).await;
    assert_eq!(status, 200, "expected 200 from proxy");

    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let summary = db
        .get_usage_summary(None, None, Some("opencode"), None, None)
        .expect("usage summary");
    assert_eq!(summary.total_requests, 1, "expected 1 usage log row");
    assert_eq!(summary.total_cache_read_tokens, 600);
    assert_eq!(
        summary.total_input_tokens, 400,
        "fresh input tokens must be 1000 - 600 = 400, not double-counted as {}",
        summary.total_input_tokens
    );

    let _ = server.stop().await;
    mock_handle.abort();
}
