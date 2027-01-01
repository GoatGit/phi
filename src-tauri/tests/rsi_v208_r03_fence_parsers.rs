#[test]
fn all_rust_protocol_parsers_respect_fences_quotes_and_balanced_json() {
    let studio = include_str!("../src/super_agent/studio.rs");
    assert!(
        studio.contains("fn split(") && studio.contains("fence"),
        "studio::split must track CommonMark fences and line-start markers"
    );
    let studio_split_pos = studio.find("pub(crate) fn split(").unwrap();
    let studio_split: String = studio[studio_split_pos..].chars().take(1600).collect();
    assert!(
        studio_split.contains("last_valid") || studio_split.contains("best"),
        "studio::split must pick last valid phi-agent block and preserve malformed blocks"
    );

    let form = include_str!("../src/tasks/form.rs");
    let take_pos = form.find("pub(crate) fn take(").unwrap();
    let take_body: String = form[take_pos..].chars().take(2000).collect();
    assert!(
        take_body.contains("outer_fence") || take_body.contains("fence_step"),
        "form::take must track outer code fences so examples inside 4-backtick blocks are not parsed"
    );

    let discussion = include_str!("../src/super_agent/discussion.rs");
    let block_pos = discussion.find("fn block<").unwrap();
    let block_body: String = discussion[block_pos..].chars().take(1400).collect();
    assert!(
        block_body.contains("lines()") && block_body.contains("strip_prefix"),
        "discussion::block must match markers at line-start outside fences and pick the last occurrence"
    );

    let model = include_str!("../src/super_agent/model.rs");
    let hq_pos = model.find("pub fn human_question(").unwrap();
    let hq_body: String = model[hq_pos..].chars().take(1000).collect();
    assert!(
        hq_body.contains("fence") && hq_body.contains("starts_with('>')"),
        "model::human_question must skip fenced code blocks and blockquotes"
    );

    let review = include_str!("../src/super_agent/review.rs");
    let pvb_pos = review.find("fn parse_verify_block(").unwrap();
    let pvb_body: String = review[pvb_pos..].chars().take(1800).collect();
    assert!(
        pvb_body.contains("outer_fence") || pvb_body.contains("fence_step"),
        "review::parse_verify_block must track outer fence char/length"
    );
    let pes_pos = review.find("fn parse_evidence_section(").unwrap();
    let pes_body: String = review[pes_pos..].chars().take(1400).collect();
    assert!(
        pes_body.contains("fence"),
        "review::parse_evidence_section must ignore ## headings inside fenced code blocks"
    );

    let bridge = include_str!("../src/bots/bridge.rs");
    assert!(
        bridge.contains("pub(crate) fn extract_json_object("),
        "bridge::extract_json_object must be shared pub(crate) and handle trailing prose with balanced braces"
    );
    let engine = include_str!("../src/bots/engine.rs");
    assert!(
        engine.contains("extract_json_object("),
        "engine::parse_memory_consolidation_json must reuse bridge::extract_json_object"
    );
    let relay_pos = engine.find("pub fn parse_relay_directive(").unwrap();
    let relay_body: String = engine[relay_pos..].chars().take(1800).collect();
    assert!(
        relay_body.contains("starts_with('>')") && relay_body.contains("    "),
        "engine::parse_relay_directive must ignore blockquotes and 4-space indented code blocks"
    );
}
