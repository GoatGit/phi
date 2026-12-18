use phi_lib::super_agent::model::{RunEvidence, VerifyCommand};
use phi_lib::super_agent::review::{
    draft_delivery, DeliveryDraftInput, DiffFile, RunDiff,
};

#[test]
fn draft_delivery_infers_fix_strips_prefix_sanitizes_and_caps_subject() {
    let diff = RunDiff {
        base: Some("abc1234".into()),
        files: vec![
            DiffFile {
                path: "src/super_agent/review.rs".into(),
                added: 42,
                deleted: 7,
                untracked: false,
            },
            DiffFile {
                path: "src/super_agent/new_helper.rs".into(),
                added: 18,
                deleted: 0,
                untracked: true,
            },
        ],
        patch: String::new(),
        added: 60,
        deleted: 7,
        truncated: false,
        note: None,
    };
    let evidence = RunEvidence {
        reported: true,
        commands: vec![
            VerifyCommand {
                command: "cargo test --lib super_agent".into(),
                status: "pass".into(),
                note: "219 passed".into(),
            },
            VerifyCommand {
                command: "npm run lint".into(),
                status: "fail".into(),
                note: "1 warning".into(),
            },
        ],
    };
    let acceptance = vec![
        ("拒绝越界路径".to_string(), true),
        ("补充回归测试".to_string(), false),
    ];

    let long_title =
        "fix: 修复高并发场景下工作树交付路径越界\n与超长中文标题在常规提交规范里需要安全截断的边界问题避免超出七十二字符上限";
    let draft = draft_delivery(&DeliveryDraftInput {
        task_id: "TASK-42",
        title: long_title,
        body: "目标：确保审阅交付前自动生成清晰且可编辑的提交说明与 PR 描述。",
        branch: Some("phi/task-42"),
        acceptance: &acceptance,
        evidence: Some(&evidence),
        diff: &diff,
    });

    assert_eq!(draft.inferred_type, "fix");
    let subject = draft.commit_message.lines().next().unwrap_or_default();
    assert!(
        subject.starts_with("fix(task-42): "),
        "unexpected subject: {subject}"
    );
    assert!(
        !subject.contains("fix: fix:") && !subject.contains("fix(task-42): fix:"),
        "duplicate prefix not stripped: {subject}"
    );
    assert!(
        subject.chars().count() <= 72,
        "subject exceeded 72 chars: {} ({subject})",
        subject.chars().count()
    );
    assert!(!subject.contains('\n') && !subject.contains('\r'));
    assert_eq!(draft.files_changed, 2);
    assert_eq!(draft.added, 60);
    assert_eq!(draft.deleted, 7);

    assert!(draft.pr_title.starts_with("fix(task-42): "));
    assert!(draft.pr_body.contains("## Summary"));
    assert!(draft.pr_body.contains("TASK-42"));
    assert!(draft.pr_body.contains("phi/task-42"));
    assert!(draft.pr_body.contains("## Changes"));
    assert!(draft.pr_body.contains("src/super_agent/new_helper.rs"));
    assert!(draft.pr_body.contains("(new)"));
    assert!(draft.pr_body.contains("## Acceptance Criteria"));
    assert!(draft.pr_body.contains("- [x] 拒绝越界路径"));
    assert!(draft.pr_body.contains("- [ ] 补充回归测试"));
    assert!(draft.pr_body.contains("## Verification"));
    assert!(draft.pr_body.contains("cargo test --lib super_agent"));
    assert!(draft.pr_body.contains("npm run lint"));
}

#[test]
fn draft_delivery_infers_docs_caps_large_file_list_and_reports_missing_evidence() {
    let files: Vec<DiffFile> = (1..=20)
        .map(|i| DiffFile {
            path: format!("docs/guide-{i:02}.md"),
            added: 5,
            deleted: 1,
            untracked: false,
        })
        .collect();
    let diff = RunDiff {
        base: Some("deadbeef".into()),
        files,
        patch: String::new(),
        added: 100,
        deleted: 20,
        truncated: true,
        note: None,
    };

    let draft = draft_delivery(&DeliveryDraftInput {
        task_id: "TASK-7",
        title: "更新工作台架构说明",
        body: "",
        branch: None,
        acceptance: &[],
        evidence: None,
        diff: &diff,
    });

    assert_eq!(draft.inferred_type, "docs");
    assert!(draft.commit_message.starts_with("docs(task-7): "));
    assert!(
        draft.pr_body.contains("docs/guide-01.md") && !draft.pr_body.contains("docs/guide-20.md"),
        "expected file list capping at <= 15 files"
    );
    assert!(
        draft.pr_body.contains("5 more") || draft.pr_body.contains("其余 5"),
        "expected overflow count in PR body: {}",
        draft.pr_body
    );
    assert!(
        draft.pr_body.contains("truncated") || draft.pr_body.contains("截断"),
        "expected truncated diff note in PR body"
    );
    assert!(
        draft.pr_body.contains("Not reported") || draft.pr_body.contains("未报告"),
        "expected honest missing verification notice in PR body"
    );
}
