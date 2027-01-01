#[test]
fn identity_key_created_atomically_with_0600_mode() {
    let src = include_str!("../../crates/phi-mesh-core/src/identity.rs");
    let start = src
        .find("fn write_private_file")
        .expect("write_private_file present");
    let body = &src[start..];
    assert!(
        body.contains("mode(0o600)") && body.contains("create_new(true)") && body.contains("rename("),
        "write_private_file must atomically create temp file with mode 0o600 and rename (no TOCTOU chmod window)"
    );
    assert!(
        body.contains("sync_all()"),
        "write_private_file must fsync before rename"
    );
}

#[test]
fn bots_engine_passes_real_workspace_root_to_memory_consolidation() {
    let src = include_str!("../src/bots/engine.rs");
    let anchor = src
        .find("if should_auto_consolidate_memory")
        .expect("auto consolidate call site present");
    let block = &src[anchor..anchor + 600];
    assert!(
        !block.contains("let ws_bg = workspace_key.clone();"),
        "consolidate_memory_in_background must receive thread.workspace_root, not workspace_key slug"
    );
    assert!(
        block.contains("thread.workspace_root.clone()"),
        "must pass thread.workspace_root.clone() as ws_bg"
    );
}

#[test]
fn connectors_hardens_browser_open_dcr_xss_and_oauth_state_order() {
    let src = include_str!("../src/connectors.rs");

    // 1. open_system_browser validates URL before all platform branches
    let ob_start = src
        .find("fn open_system_browser")
        .expect("open_system_browser present");
    let ob_head = &src[ob_start..ob_start + 200];
    assert!(
        ob_head.contains("validate_http_url(url)?"),
        "open_system_browser must validate URL scheme before platform cfg branches"
    );

    // 2. build_oauth_result_html escapes title and detail
    let html_start = src
        .find("fn build_oauth_result_html")
        .expect("build_oauth_result_html present");
    let html_body = &src[html_start..html_start + 700];
    assert!(
        html_body.contains("escape_html(title)") && html_body.contains("escape_html(detail)"),
        "build_oauth_result_html must HTML-escape title and detail against reflected XSS"
    );

    // 3. state check happens before consuming done_slot in both OAuth callbacks
    assert!(
        src.matches("if !constant_time_eq(").count() >= 2,
        "OAuth callbacks must verify state"
    );
    let broker_start = src
        .find("pub async fn connector_oauth_broker_start")
        .expect("broker start");
    let broker_body = &src[broker_start..broker_start + 4500];
    let state_pos = broker_body
        .find("constant_time_eq(got_state.as_bytes()")
        .expect("broker state check");
    let done_pos = broker_body
        .find("if let Some(tx) = guard.take()")
        .expect("broker done_slot take");
    assert!(
        state_pos < done_pos,
        "broker callback must verify state BEFORE closing listener via done_slot"
    );
    assert!(
        !broker_body.contains("https://phi-oauth.semibot.ai/oauth/"),
        "broker callback must use configured origin instead of hardcoded host"
    );

    let dcr_start = src
        .find("pub async fn connector_mcp_dcr_oauth_start")
        .expect("dcr start");
    let dcr_body = &src[dcr_start..dcr_start + 5500];
    assert!(
        dcr_body.contains("validate_oauth_endpoint(auth_endpoint)")
            && dcr_body.contains("validate_oauth_endpoint(token_endpoint)")
            && dcr_body.contains("validate_oauth_endpoint(reg_endpoint)"),
        "DCR must validate authorization/token/registration endpoints"
    );
}

#[test]
fn sidecar_test_script_runs_cleanly_on_node24() {
    let pkg = include_str!("../../sidecar/package.json");
    assert!(
        !pkg.contains("\"node --test test/\""),
        "sidecar/package.json test script must not pass bare directory test/ (fails on Node 24)"
    );
}
