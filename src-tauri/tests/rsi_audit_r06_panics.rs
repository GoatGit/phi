use phi_lib::bots::bridge::{format_structured_description, PromoteTaskInput};

#[test]
fn format_structured_description_does_not_panic_on_malformed_untrusted_tag() {
    let input: PromoteTaskInput = serde_json::from_value(serde_json::json!({
        "workspaceRoot": "/tmp/ws",
        "title": "Malformed tag",
        "content": "<untrusted_external</untrusted_external>"
    }))
    .expect("PromoteTaskInput should deserialize minimal payload");
    let out = format_structured_description(&input);
    assert!(out.contains("<untrusted_external"));
    assert!(out.contains("</untrusted_external>"));
}

#[test]
fn mcp_sync_and_terminal_registry_do_not_panic_on_null_or_poisoned_mutex() {
    for (name, src) in [
        ("antigravity", include_str!("../src/mcp/antigravity.rs")),
        ("mcode", include_str!("../src/mcp/mcode.rs")),
        ("pi", include_str!("../src/mcp/pi.rs")),
    ] {
        assert!(
            src.contains("is_some_and(Value::is_object)"),
            "{name}.rs must guard mcpServers against null/array before as_object_mut()"
        );
    }
    assert!(
        !include_str!("../src/terminal/mod.rs").contains("registry().lock().unwrap()"),
        "terminal/mod.rs must recover poisoned registry mutex"
    );
    assert!(
        !include_str!("../src/terminal/native.rs").contains("registry().lock().unwrap()"),
        "terminal/native.rs must recover poisoned registry mutex"
    );
    assert!(
        !include_str!("../src/commands/config.rs").contains("file.parent().unwrap()"),
        "commands/config.rs must not unwrap file.parent()"
    );
}
