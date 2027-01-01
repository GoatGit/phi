use std::path::PathBuf;
use std::process::Command;
use std::time::{Duration, Instant};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("repo root")
        .to_path_buf()
}

fn agy_stream_script() -> PathBuf {
    repo_root().join("src-tauri/src/terminal/agy_stream.sh")
}

fn zellij_src() -> String {
    std::fs::read_to_string(repo_root().join("src-tauri/src/super_agent/worker/zellij.rs"))
        .expect("read zellij.rs")
}

#[cfg(unix)]
#[test]
fn r01_agy_stream_survives_non_utf8_and_malformed_json_fields() {
    let emitter = r#"
printf '\xff\xfe\n'
printf '%s\n' '{"event":"init","init":"not-a-dict","conversation_id":123}'
printf '%s\n' '{"event":"step_update","step_update":"oops"}'
printf '%s\n' '{"event":"step_update","step_update":{"step_type":"tool","state":"ACTIVE","tool_info":"bad"}}'
printf '%s\n' '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":123}}'
printf '%s\n' '{"event":"result","result":{"status":"SUCCESS","usage":"bad"}}'
exit 0
"#;
    let output = Command::new("/bin/sh")
        .arg(agy_stream_script())
        .args(["/bin/sh", "-c", emitter])
        .output()
        .expect("run agy_stream.sh");
    assert_eq!(
        output.status.code(),
        Some(0),
        "agy_stream.sh crashed on malformed input; stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[cfg(unix)]
#[test]
fn r01_agy_stream_forwards_sigterm_and_preserves_exit_code() {
    let dir = tempfile::tempdir().expect("tempdir");
    let ready = dir.path().join("ready");
    let got_term = dir.path().join("got_term");
    let child_script = format!(
        "trap 'echo GOT_TERM > \"{got}\"; exit 42' TERM\necho READY > \"{ready}\"\nwhile :; do sleep 0.05; done\n",
        got = got_term.display(),
        ready = ready.display(),
    );
    let mut child = Command::new("/bin/sh")
        .arg(agy_stream_script())
        .args(["/bin/sh", "-c", &child_script])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn wrapper");

    let deadline = Instant::now() + Duration::from_secs(3);
    while !ready.exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(25));
    }
    assert!(ready.exists(), "child did not reach ready state");

    let pid = child.id().to_string();
    let _ = Command::new("kill").args(["-TERM", &pid]).status();

    let wait_deadline = Instant::now() + Duration::from_secs(3);
    let status = loop {
        if let Some(st) = child.try_wait().expect("try_wait") {
            break Some(st);
        }
        if Instant::now() >= wait_deadline {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    .expect("wrapper did not exit after SIGTERM");

    assert!(
        got_term.exists(),
        "SIGTERM was swallowed instead of forwarded to child"
    );
    assert_eq!(
        status.code(),
        Some(42),
        "expected child exit code 42 after SIGTERM, got {:?}",
        status.code()
    );
}

#[cfg(unix)]
#[test]
fn r01_agy_stream_tool_exit_code_parsing_is_anchored() {
    let emitter = r#"
printf '%s\n' '{"event":"step_update","step_update":{"step_type":"tool","state":"DONE","tool_name":"t1","duration_seconds":0.1,"tool_info":{"output":"Command exited with code 0\nCommand exited with code 2.\nreal failure"}}}'
printf '%s\n' '{"event":"step_update","step_update":{"step_type":"tool","state":"DONE","tool_name":"t2","duration_seconds":0.1,"tool_info":{"exit_code":2,"output":"failed"}}}'
printf '%s\n' '{"event":"step_update","step_update":{"step_type":"tool","state":"DONE","tool_name":"t3","duration_seconds":0.1,"tool_info":{"output":"Command exited with code 0.\n\nCommand output:\nlog said Command exited with code 1 inside test"}}}'
"#;
    let output = Command::new("/bin/sh")
        .arg(agy_stream_script())
        .args(["/bin/sh", "-c", emitter])
        .output()
        .expect("run agy_stream.sh");
    let text = String::from_utf8_lossy(&output.stdout);
    let marks: Vec<&str> = text
        .lines()
        .filter_map(|l| {
            if l.contains('✗') {
                Some("fail")
            } else if l.contains('✓') {
                Some("ok")
            } else {
                None
            }
        })
        .collect();
    assert_eq!(marks, vec!["fail", "fail", "ok"], "output was:\n{text}");
}

#[test]
fn r01_zellij_prune_kill_cache_and_viewer_invariants() {
    let src = zellij_src();
    let prune_fn = src
        .split("fn prune_finished_sessions")
        .nth(1)
        .and_then(|s| s.split("fn close_tab").next())
        .expect("prune_finished_sessions");
    assert!(
        !prune_fn.contains("Err(_) => {\n                    // 已退出待复活的元数据"),
        "prune_finished_sessions must not kill sessions on arbitrary Err(_)"
    );
    assert!(
        prune_fn.contains("zellij-session-missing"),
        "prune_finished_sessions must only mark missing sessions as finished"
    );
    assert!(
        !prune_fn.contains("panes.is_empty() ||"),
        "prune_finished_sessions must not kill newly-created empty sessions"
    );

    let kill_fn = src
        .split("fn kill_worker_session")
        .nth(1)
        .and_then(|s| s.split("fn record(").next())
        .expect("kill_worker_session");
    assert!(
        !kill_fn.contains("if self.session_active_in(session)"),
        "kill_worker_session must invoke kill-session directly instead of short-circuiting on session_active_in"
    );

    assert!(
        src.contains("XDG_CACHE_HOME") && src.contains("ZELLIJ_CACHE_DIR"),
        "zellij client() must isolate cache dirs"
    );

    let viewer_fn = src
        .split("fn viewer(")
        .nth(1)
        .and_then(|s| s.split("fn dispatch_in_isolated_session").next())
        .expect("viewer");
    assert!(
        !viewer_fn.contains("self.panes_in(session).unwrap_or_default();"),
        "viewer() must propagate non-missing panes_in errors"
    );

    let tab_fs_fn = src
        .split("fn tab_is_fullscreen")
        .nth(1)
        .and_then(|s| s.split("fn kill_worker_session").next())
        .expect("tab_is_fullscreen");
    assert!(
        tab_fs_fn.contains("\"-a\"") || tab_fs_fn.contains("\"-s\""),
        "tab_is_fullscreen must pass -a or -s to list-tabs -j"
    );
}
