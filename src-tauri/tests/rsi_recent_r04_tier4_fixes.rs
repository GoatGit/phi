use std::path::PathBuf;
use std::process::Command;
use std::time::{Duration, Instant};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("repo root")
        .to_path_buf()
}

#[cfg(unix)]
#[test]
fn r04_agy_stream_delivers_sigint_to_child_with_default_handler() {
    // 确认入口 SIGINT 为 SIG_DFL：Python subprocess.Popen 会恢复默认处置，
    // 直接运行 agy_stream.sh 包装一个依赖默认 SIGINT 退出的子进程（sleep 5）。
    let script = repo_root().join("src-tauri/src/terminal/agy_stream.sh");
    let dir = tempfile::tempdir().expect("tempdir");
    let ready = dir.path().join("ready");
    let child_cmd = format!("echo READY > \"{}\" && exec sleep 5", ready.display());
    let mut child = Command::new("/bin/sh")
        .arg(&script)
        .args(["/bin/sh", "-c", &child_cmd])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn wrapper");

    let deadline = Instant::now() + Duration::from_secs(3);
    while !ready.exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(25));
    }
    assert!(ready.exists(), "child did not start");

    let pid = child.id().to_string();
    let _ = Command::new("kill").args(["-INT", &pid]).status();

    let wait_deadline = Instant::now() + Duration::from_secs(2);
    let exited = loop {
        if let Some(st) = child.try_wait().expect("try_wait") {
            break Some(st);
        }
        if Instant::now() >= wait_deadline {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    let st = exited.expect("child ignored SIGINT (POSIX sh background SIG_IGN regression)");
    assert_ne!(st.code(), Some(0), "expected interrupt exit status");
}

#[test]
fn r04_tier4_symlink_sensitive_check_readonly_open_and_panes_in_stderr() {
    let cmds = std::fs::read_to_string(repo_root().join("src-tauri/src/tasks/commands.rs"))
        .expect("read tasks/commands.rs");
    let read_fn = cmds
        .split("pub async fn task_read_artifact")
        .nth(1)
        .and_then(|s| s.split("pub fn task_archive").next())
        .expect("task_read_artifact");
    assert!(
        read_fn.contains("document::open(&ws_root)"),
        "task_read_artifact must use read-only document::open instead of open_or_init"
    );
    let resolve_pos = read_fn
        .find("within_workspace_or_worktree")
        .expect("resolve");
    let target_check_pos = read_fn[resolve_pos..]
        .find(".git")
        .expect("post-canonicalize sensitive check on target");
    assert!(
        target_check_pos > 0,
        "task_read_artifact must re-check sensitive segments after canonicalizing target"
    );

    let zellij =
        std::fs::read_to_string(repo_root().join("src-tauri/src/super_agent/worker/zellij.rs"))
            .expect("read zellij.rs");
    let panes_fn = zellij
        .split("fn panes_in(")
        .nth(1)
        .and_then(|s| s.split("fn ensure_session_in(").next())
        .expect("panes_in");
    assert!(
        panes_fn.contains("zellij-list-panes-failed"),
        "panes_in must distinguish missing session from other non-zero errors"
    );

    let pane =
        std::fs::read_to_string(repo_root().join("src/components/workspace/FilePreviewPane.tsx"))
            .expect("read FilePreviewPane.tsx");
    assert!(
        pane.to_ascii_lowercase().contains("doctype"),
        "FilePreviewPane HTML CSP injection must preserve leading DOCTYPE"
    );
}
