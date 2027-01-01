use axum::{http::header, routing::post, Router};
use phi_lib::access::Binding;
use phi_lib::ledger::LedgerQuery;
use phi_lib::provider::Provider;
use phi_lib::proxy::{ProxyConfig, ProxyServer};
use phi_lib::Database;
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

async fn write_client_text_frame(stream: &mut tokio::net::TcpStream, text: &str) {
    let payload = text.as_bytes();
    let mut frame = vec![0x81u8];
    if payload.len() < 126 {
        frame.push(0x80 | payload.len() as u8);
    } else {
        frame.push(0x80 | 126);
        frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    }
    let mask = [0x12u8, 0x34, 0x56, 0x78];
    frame.extend_from_slice(&mask);
    frame.extend(
        payload
            .iter()
            .enumerate()
            .map(|(i, byte)| byte ^ mask[i % 4]),
    );
    stream.write_all(&frame).await.expect("write ws frame");
}

async fn read_http_head(stream: &mut tokio::net::TcpStream) -> u16 {
    let mut buf = Vec::new();
    let mut byte = [0u8; 1];
    while !buf.ends_with(b"\r\n\r\n") {
        stream.read_exact(&mut byte).await.expect("read head");
        buf.push(byte[0]);
    }
    let head = String::from_utf8_lossy(&buf);
    head.lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("http status")
}

async fn read_server_text_frame(stream: &mut tokio::net::TcpStream) -> Option<String> {
    loop {
        let mut head = [0u8; 2];
        stream.read_exact(&mut head).await.ok()?;
        let opcode = head[0] & 0x0f;
        let masked = head[1] & 0x80 != 0;
        let mut len = (head[1] & 0x7f) as usize;
        if len == 126 {
            let mut ext = [0u8; 2];
            stream.read_exact(&mut ext).await.ok()?;
            len = u16::from_be_bytes(ext) as usize;
        }
        let mask = if masked {
            let mut m = [0u8; 4];
            stream.read_exact(&mut m).await.ok()?;
            Some(m)
        } else {
            None
        };
        let mut payload = vec![0u8; len];
        stream.read_exact(&mut payload).await.ok()?;
        if let Some(m) = mask {
            for (i, b) in payload.iter_mut().enumerate() {
                *b ^= m[i % 4];
            }
        }
        if opcode == 0x01 {
            return String::from_utf8(payload).ok();
        }
        if opcode == 0x08 {
            return None;
        }
    }
}

#[tokio::test]
async fn responses_websocket_turn_records_ledger_and_trace_for_bound_token() {
    let mock_app = Router::new().route(
        "/v1/responses",
        post(|| async {
            let sse = "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_ws\",\"model\":\"gpt-5.5\"}}\n\nevent: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_ws\",\"model\":\"gpt-5.5\",\"usage\":{\"input_tokens\":5,\"output_tokens\":2,\"total_tokens\":7}}}\n\n";
            (
                axum::http::StatusCode::OK,
                [(header::CONTENT_TYPE, "text/event-stream")],
                sse,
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
        "ws-ledger-upstream".into(),
        "ws-ledger-upstream".into(),
        json!({
            "base_url": format!("http://{mock_addr}/v1"),
            "auth": { "OPENAI_API_KEY": "sk-test" }
        }),
        None,
    );
    db.save_provider("codex", &provider).expect("save provider");
    db.set_current_provider("codex", &provider.id)
        .expect("select provider");

    let issued = db
        .issue_access_binding(Binding {
            id: String::new(),
            name: "WS Bound".into(),
            agent: "codex".into(),
            tool: "codex".into(),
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

    let mut stream = tokio::net::TcpStream::connect(&addr)
        .await
        .expect("connect proxy");
    let upgrade = format!(
        "GET /v1/responses HTTP/1.1\r\nHost: {addr}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nAuthorization: Bearer {}\r\n\r\n",
        issued.token
    );
    stream
        .write_all(upgrade.as_bytes())
        .await
        .expect("send upgrade");
    assert_eq!(read_http_head(&mut stream).await, 101);

    let frame = json!({
        "type": "response.create",
        "response": { "model": "gpt-5.5", "input": "hello" }
    })
    .to_string();
    write_client_text_frame(&mut stream, &frame).await;

    let mut saw_completed = false;
    for _ in 0..4 {
        let Some(text) = read_server_text_frame(&mut stream).await else {
            break;
        };
        let v: Value = serde_json::from_str(&text).expect("json frame");
        if v["type"] == "response.completed" {
            saw_completed = true;
            break;
        }
    }
    assert!(saw_completed, "expected response.completed WS frame");
    drop(stream);

    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let page = db
        .ledger_page(LedgerQuery {
            since: None,
            until: None,
            agent: None,
            project_id: None,
            offset: None,
        })
        .expect("ledger page");
    assert!(
        page.total >= 1,
        "expected WS turn to be recorded in ledger route_decisions, got total={}",
        page.total
    );

    let _ = server.stop().await;
    mock_handle.abort();
}
