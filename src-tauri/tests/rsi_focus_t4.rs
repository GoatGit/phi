use phi_lib::bots::bridge::parse_distill_batch_response;
use phi_lib::bots::engine::{parse_relay_directive, RelayDirective};

#[test]
fn parse_relay_directive_handles_nested_fences_info_string_and_inline_triple_backticks() {
    // Nested 4-backtick outer fence containing a 3-backtick inner fence
    let nested = concat!(
        "````markdown\n",
        "```text\n",
        "example\n",
        "```\n",
        "[[HANDOFF:@eng]] 示例代码里的交接\n",
        "````\n",
        "[[HANDOFF:@lead]] 真实交接"
    );
    let (cleaned_nested, dir_nested) = parse_relay_directive(nested);
    assert!(cleaned_nested.contains("[[HANDOFF:@eng]] 示例代码里的交接"));
    assert_eq!(
        dir_nested,
        RelayDirective::Handoff {
            target: "lead".into(),
            note: "真实交接".into()
        }
    );

    // Single-line triple-backtick snippet must NOT swallow subsequent directives
    let inline = "```[[HANDOFF:@eng]]```\n[[HANDOFF:@reviewer]] 请审阅";
    let (_cleaned_inline, dir_inline) = parse_relay_directive(inline);
    assert_eq!(
        dir_inline,
        RelayDirective::Handoff {
            target: "reviewer".into(),
            note: "请审阅".into()
        }
    );

    // Closing fence with trailing info string must NOT close the outer fence
    let bad_close = "```\n```text\n[[AWAIT_USER]] 假等待\n```\n[[DONE]]";
    let (cleaned_bad_close, dir_bad_close) = parse_relay_directive(bad_close);
    assert!(cleaned_bad_close.contains("[[AWAIT_USER]] 假等待"));
    assert_eq!(dir_bad_close, RelayDirective::Done);
}

#[test]
fn parse_distill_batch_response_preserves_truncated_28_char_dependency_keys() {
    let long_key = "step-very-long-identifier-1234567890";
    let raw = format!(
        r#"{{
            "tasks": [
                {{ "key": "{long_key}", "title": "First", "goal": "g1", "scope": "", "acceptance": [], "dependsOnKeys": [] }},
                {{ "key": "step-second", "title": "Second", "goal": "g2", "scope": "", "acceptance": [], "dependsOnKeys": ["{long_key}"] }}
            ]
        }}"#
    );
    let draft = parse_distill_batch_response(&raw, "fallback");
    assert_eq!(draft.items.len(), 2);
    assert_eq!(
        draft.items[1].depends_on_keys,
        vec![draft.items[0].key.clone()],
        "truncated dependency key must remain linked to first item"
    );
}
