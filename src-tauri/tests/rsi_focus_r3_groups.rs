use phi_lib::bots::bridge::parse_distill_batch_response;
use phi_lib::bots::engine::{parse_relay_directive, RelayDirective};
use std::collections::HashSet;

#[test]
fn parse_relay_directive_ignores_markers_inside_fenced_code_blocks() {
    let raw = concat!(
        "请参考下面示例写法：\n",
        "```markdown\n",
        "[[HANDOFF:@eng]] 示例代码里的交接\n",
        "[[AWAIT_USER]] 示例等待\n",
        "```\n",
        "~~~\n",
        "[[DONE]]\n",
        "~~~\n",
        "[[HANDOFF:@reviewer]] 请实际评审"
    );
    let (cleaned, directive) = parse_relay_directive(raw);
    assert!(
        cleaned.contains("[[HANDOFF:@eng]] 示例代码里的交接"),
        "fenced handoff example must be preserved in cleaned body, got:\n{cleaned}"
    );
    assert!(
        cleaned.contains("[[DONE]]"),
        "tilde-fenced DONE example must be preserved in cleaned body, got:\n{cleaned}"
    );
    assert_eq!(
        directive,
        RelayDirective::Handoff {
            target: "reviewer".into(),
            note: "请实际评审".into()
        }
    );
}

#[test]
fn parse_distill_batch_response_deduplicates_colliding_keys() {
    let raw = r#"{
        "tasks": [
            { "key": "step-1", "title": "First", "goal": "g1", "scope": "", "acceptance": [], "dependsOnKeys": [] },
            { "key": "step-1", "title": "Second", "goal": "g2", "scope": "", "acceptance": [], "dependsOnKeys": ["step-1"] },
            { "title": "Third", "goal": "g3", "scope": "", "acceptance": [], "dependsOnKeys": ["step-1"] }
        ]
    }"#;
    let draft = parse_distill_batch_response(raw, "fallback content");
    assert_eq!(draft.items.len(), 3);
    let unique: HashSet<&str> = draft.items.iter().map(|it| it.key.as_str()).collect();
    assert_eq!(
        unique.len(),
        draft.items.len(),
        "batch keys must be unique, got: {:?}",
        draft.items.iter().map(|it| &it.key).collect::<Vec<_>>()
    );
}
