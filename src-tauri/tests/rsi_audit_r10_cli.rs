#[test]
fn cli_rejects_bad_json_sets_timeout_and_forwards_mcp_http_errors() {
    let cli = include_str!("../src/cli.rs");
    assert!(
        !cli.contains(".map(|raw| serde_json::from_str(raw).unwrap_or_else(|_| json!({})))"),
        "phi control must return exit 2 on invalid JSON instead of executing with empty args"
    );
    let client_fn = cli
        .split("fn client() ->")
        .nth(1)
        .and_then(|s| s.split("fn call(").next())
        .expect("cli::client must exist");
    assert!(
        client_fn.contains(".timeout("),
        "cli::client must configure a request timeout"
    );
    let serve_fn = cli
        .split("fn serve_stdio() ->")
        .nth(1)
        .expect("serve_stdio must exist");
    assert!(
        serve_fn.contains("\"-32000\"") || serve_fn.contains("-32000"),
        "serve_stdio must emit a JSON-RPC error frame when control plane returns non-2xx"
    );
    assert!(
        cli.contains("try_read_token"),
        "phi gateway status must use read-only try_read_token instead of minting/overwriting tokens"
    );
}

#[test]
fn ingress_write_private_uses_unique_temp_filename_and_exposes_try_read_token() {
    let ingress = include_str!("../src/proxy/ingress.rs");
    assert!(
        ingress.contains("pub(crate) fn try_read_token(")
            || ingress.contains("pub fn try_read_token("),
        "proxy::ingress must expose read-only try_read_token"
    );
    let write_fn = ingress
        .split("fn write_private(")
        .nth(1)
        .and_then(|s| s.split("\n}").next())
        .expect("write_private must exist");
    assert!(
        !write_fn.contains("with_extension(\"json.tmp\")"),
        "write_private must use a PID/UUID-unique temp filename to avoid concurrent writer clobber"
    );
}
