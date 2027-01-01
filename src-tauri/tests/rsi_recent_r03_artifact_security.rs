use std::path::PathBuf;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("repo root")
        .to_path_buf()
}

fn read(rel: &str) -> String {
    std::fs::read_to_string(repo_root().join(rel)).expect(rel)
}

#[test]
fn r03_worktree_containment_and_sensitive_artifact_guards() {
    let result_rs = read("src-tauri/src/tasks/result.rs");
    let wt_fn = result_rs
        .split("fn safe_worktree_dir")
        .nth(1)
        .and_then(|s| s.split("fn resolve_file_in_bases").next())
        .expect("safe_worktree_dir");
    assert!(
        wt_fn.contains(".worktrees"),
        "safe_worktree_dir must restrict worktree fallback to <root>/.worktrees/"
    );

    let cmds = read("src-tauri/src/tasks/commands.rs");
    let read_fn = cmds
        .split("pub async fn task_read_artifact")
        .nth(1)
        .and_then(|s| s.split("pub fn task_archive").next())
        .expect("task_read_artifact");
    assert!(
        read_fn.contains(".git") && read_fn.contains(".env"),
        "task_read_artifact must reject sensitive paths like .git and .env*"
    );
    assert!(
        read_fn.contains("8 * 1024 * 1024"),
        "task_read_artifact must enforce 8MB Office cap matching frontend officePreview.ts"
    );
    assert!(
        !read_fn.contains("std::fs::read(&target)"),
        "task_read_artifact must use bounded File::take instead of unbounded std::fs::read"
    );
    assert!(
        read_fn.find("spawn_blocking").unwrap()
            < read_fn.find("within_workspace_or_worktree").unwrap(),
        "task_read_artifact must run DB/FS resolution inside spawn_blocking"
    );
}

#[test]
fn r03_frontend_preview_security_race_a11y_and_remote_isolation() {
    let pane = read("src/components/workspace/FilePreviewPane.tsx");
    assert!(
        pane.contains("Content-Security-Policy") && pane.contains("default-src 'none'"),
        "FilePreviewPane HTML preview iframe must inject CSP meta"
    );

    let dlg = read("src/components/tasks/ArtifactPreviewDialog.tsx");
    assert!(
        dlg.contains("reqSeqRef"),
        "ArtifactPreviewDialog must guard async reads with request sequence ref"
    );
    assert!(
        dlg.contains("copyTimerRef"),
        "ArtifactPreviewDialog must clear copy timeout on unmount/re-click"
    );
    assert!(
        dlg.contains("zIndex=\"alert\""),
        "ArtifactPreviewDialog must sit above SheetContent z-50"
    );

    let sheet = read("src/components/tasks/TaskDetailSheet.tsx");
    assert!(
        sheet.contains("e.target !== e.currentTarget"),
        "TaskDetailSheet artifact row onKeyDown must not hijack nested reveal button"
    );

    let inbox = read("src/components/tasks/TaskInboxPage.tsx");
    assert!(
        inbox.contains("selectedItem?.nodeId ? null"),
        "TaskInboxPage must not pass remote root to local ArtifactPreviewDialog"
    );
    assert!(
        inbox.contains("revealArtifact(") && inbox.contains(".catch("),
        "TaskInboxPage onRevealArtifact must handle rejected promises"
    );

    let board = read("src/components/tasks/TaskBoardPage.tsx");
    assert!(
        board.contains("aria-pressed={showHistoricalOnce}"),
        "TaskBoardPage historical toggle must expose aria-pressed"
    );
}
