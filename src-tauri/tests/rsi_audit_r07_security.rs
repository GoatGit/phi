#[test]
fn connectors_url_and_loopback_use_url_parser_and_avoid_cmd_start() {
    let src = include_str!("../src/connectors.rs");
    let loopback_fn = src
        .split("fn is_loopback_url(")
        .nth(1)
        .and_then(|s| s.split("fn build_connector_http_client(").next())
        .expect("is_loopback_url must exist");
    assert!(
        loopback_fn.contains("url::Url::parse"),
        "is_loopback_url must parse URL properly to reject userinfo bypass like http://127.0.0.1@evil.com"
    );
    let browser_fn = src
        .split("fn open_system_browser(")
        .nth(1)
        .and_then(|s| s.split("fn random_hex(").next())
        .expect("open_system_browser must exist");
    assert!(
        !browser_fn.contains("Command::new(\"cmd\")"),
        "open_system_browser must not pass URLs through cmd /C start on Windows"
    );
    let dcr = src
        .split("connector_mcp_dcr_oauth_start")
        .nth(1)
        .and_then(|s| s.split("build_connector_http_client").next())
        .expect("connector_mcp_dcr_oauth_start must exist");
    assert!(
        dcr.contains("url::Url::parse"),
        "connector_mcp_dcr_oauth_start must derive origin via url::Url::parse"
    );
}

#[test]
fn temp_attachments_use_unique_private_create_new_files() {
    let src = include_str!("../src/bots/commands.rs");
    let fn_body = src
        .split("pub(crate) fn save_temp_attachment_sync(")
        .nth(1)
        .and_then(|s| s.split("pub async fn bot_save_temp_attachment").next())
        .expect("save_temp_attachment_sync must exist");
    assert!(
        fn_body.contains("create_new(true)") && fn_body.contains("new_v4()"),
        "save_temp_attachment_sync must use UUID-prefixed names and create_new(true) to prevent overwrite and symlink attacks"
    );
}

#[test]
fn super_agent_parse_remote_rejects_evil_host_containing_github_com() {
    let src = include_str!("../src/super_agent/event.rs");
    let fn_body = src
        .split("pub(crate) fn parse_remote(")
        .nth(1)
        .and_then(|s| s.split("fn github_token(").next())
        .expect("parse_remote must exist");
    assert!(
        fn_body.contains("url::Url::parse") || fn_body.contains("eq_ignore_ascii_case(\"github.com\")"),
        "parse_remote must verify exact host github.com instead of splitting anywhere on github.com/"
    );
}
