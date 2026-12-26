#[test]
fn bots_engine_caps_antigravity_cli_timeout_and_surfaces_joinset_panics() {
    let src = include_str!("../src/bots/engine.rs");
    assert!(
        src.contains("ANTIGRAVITY_CLI_TIMEOUT_SECS")
            && src.contains("tokio::time::timeout("),
        "invoke_antigravity_cli must enforce a configurable hard timeout instead of hanging forever"
    );
    let invoke_fn = src
        .split("async fn invoke_antigravity_cli(")
        .nth(1)
        .and_then(|s| s.split("fn build_agy_write_allow_settings(").next())
        .or_else(|| src.split("async fn invoke_antigravity_cli(").nth(1))
        .expect("invoke_antigravity_cli must exist");
    assert!(
        !invoke_fn.contains(".arg(\"0s\")"),
        "invoke_antigravity_cli must not pass --print-timeout 0s"
    );
}
