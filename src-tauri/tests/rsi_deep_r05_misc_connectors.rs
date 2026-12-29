use std::path::PathBuf;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

#[test]
fn misc_uses_private_unpredictable_temp_files_and_shell_quoting() {
    let src = std::fs::read_to_string(repo_root().join("src/commands/misc.rs"))
        .expect("read src/commands/misc.rs");

    assert!(src.contains("fn sanitize_temp_label("));
    assert!(src.contains("fn write_private_temp_file("));
    assert!(src.contains(".create_new(true)"));
    assert!(src.contains("0o600"));
    assert!(src.contains("0o700"));
    assert!(!src.contains("format!(\n        \"claude_{}_{}.json\""));
    assert!(!src.contains("format!(\"phi_launcher_{}.sh\", std::process::id())"));
    assert!(!src.contains("trap 'rm -f \"{config_path}\" \"{script_file}\"' EXIT"));
    assert!(!src.contains("let ps_cmd = format!(\"& '{}'\", bat_path);"));
    assert!(src.contains("bat_path.replace('\\'', \"''\")"));
}

#[test]
fn connectors_enforce_oauth_endpoint_validation_and_safe_ids() {
    let src = std::fs::read_to_string(repo_root().join("src/connectors.rs"))
        .expect("read src/connectors.rs");

    let broker_start = src
        .split("pub async fn connector_oauth_broker_start(")
        .nth(1)
        .and_then(|s| {
            s.split("pub async fn connector_mcp_dcr_oauth_start(")
                .next()
        })
        .expect("locate connector_oauth_broker_start");
    assert!(
        broker_start.contains("validate_oauth_endpoint(&origin)?"),
        "broker OAuth start must use validate_oauth_endpoint"
    );
    assert!(
        broker_start.contains("percent_encode(&prov_name)"),
        "broker OAuth fallback MCP URL must percent-encode prov_name"
    );
    assert!(
        !broker_start.contains("\"{}/oauth/{prov_name}/mcp\""),
        "must not interpolate raw prov_name into OAuth MCP URL"
    );

    let dcr_start = src
        .split("pub async fn connector_mcp_dcr_oauth_start(")
        .nth(1)
        .and_then(|s| s.split("tokio::spawn(async move").next())
        .expect("locate connector_mcp_dcr_oauth_start");
    assert!(
        dcr_start.contains("validate_oauth_endpoint(&mcp_url)?"),
        "DCR OAuth start must use validate_oauth_endpoint"
    );
    assert!(
        dcr_start.contains("starts_with(\"connector-\")"),
        "DCR OAuth start must validate connector_id starts with connector-"
    );
}
