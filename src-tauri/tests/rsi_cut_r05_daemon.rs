use std::fs;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

use phi_lib::cli::{parse_daemon_command, DaemonCommand};
use phi_lib::daemon::{
    acquire_lock, inspect_status, spawn_health_server, stop_daemon, DaemonRecord,
    DAEMON_LOCK_FILENAME, DAEMON_STATE_FILENAME, DEFAULT_DAEMON_PORT,
};

#[test]
fn daemon_lock_enforces_single_instance_permissions_and_drop_cleanup() {
    let dir = tempfile::tempdir().expect("tempdir");
    let state_dir = dir.path().join("daemon-state");

    let initial = inspect_status(&state_dir).expect("initial status");
    assert!(!initial.running);
    assert!(!initial.stale_cleaned);

    {
        let _lock = acquire_lock(&state_dir, 41234).expect("acquire_lock");
        let state_file = state_dir.join(DAEMON_STATE_FILENAME);
        let lock_file = state_dir.join(DAEMON_LOCK_FILENAME);
        assert!(state_file.is_file());
        assert!(lock_file.is_file());

        #[cfg(unix)]
        {
            let mode = fs::metadata(&state_file)
                .expect("metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "daemon state file must be 0600");
        }

        let live = inspect_status(&state_dir).expect("live status");
        assert!(live.running);
        assert_eq!(live.pid, Some(std::process::id()));
        assert_eq!(live.port, Some(41234));
        assert_eq!(
            live.health_url.as_deref(),
            Some("http://127.0.0.1:41234/health")
        );

        // Second start while live must fail explicitly
        let err = acquire_lock(&state_dir, 41235)
            .err()
            .expect("second acquire must fail");
        assert!(
            err.contains("daemon-already-running"),
            "unexpected double-start error: {err}"
        );
    }

    // Drop must clean up lock and state files
    assert!(!state_dir.join(DAEMON_STATE_FILENAME).exists());
    assert!(!state_dir.join(DAEMON_LOCK_FILENAME).exists());
    let after = inspect_status(&state_dir).expect("after drop");
    assert!(!after.running);
}

#[test]
fn daemon_self_heals_stale_pid_on_status_stop_and_start() {
    let dir = tempfile::tempdir().expect("tempdir");
    let state_dir = dir.path().join("stale-daemon");
    fs::create_dir_all(&state_dir).expect("mkdir");

    let stale = DaemonRecord {
        pid: 999_999,
        port: 41236,
        started_at: 1,
        version: "1.3.0".into(),
        headless: true,
        gateway_port: None,
        gateway_url: None,
        os_start_time: None,
    };
    fs::write(
        state_dir.join(DAEMON_STATE_FILENAME),
        serde_json::to_string(&stale).unwrap(),
    )
    .expect("write stale json");
    fs::write(state_dir.join(DAEMON_LOCK_FILENAME), "999999").expect("write stale lock");

    let status = inspect_status(&state_dir).expect("inspect stale");
    assert!(!status.running);
    assert!(status.stale_cleaned);
    assert!(!state_dir.join(DAEMON_STATE_FILENAME).exists());
    assert!(!state_dir.join(DAEMON_LOCK_FILENAME).exists());

    // Plant stale again and confirm acquire_lock self-heals and takes ownership
    fs::write(
        state_dir.join(DAEMON_STATE_FILENAME),
        serde_json::to_string(&stale).unwrap(),
    )
    .expect("write stale json 2");
    fs::write(state_dir.join(DAEMON_LOCK_FILENAME), "999999").expect("write stale lock 2");
    {
        let _lock = acquire_lock(&state_dir, 41237).expect("acquire after stale");
        let live = inspect_status(&state_dir).expect("live");
        assert!(live.running);
        assert_eq!(live.port, Some(41237));
    }

    // Stopping when already stopped is idempotent
    let stopped = stop_daemon(&state_dir).expect("stop idempotent");
    assert!(!stopped.running);
}

#[test]
fn daemon_health_server_binds_loopback_and_shuts_down_cleanly() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("rt");
    rt.block_on(async {
        let handle = spawn_health_server(0).await.expect("spawn_health_server");
        assert!(handle.addr.ip().is_loopback());
        let url = format!("http://{}/health", handle.addr);
        let resp = reqwest::get(&url).await.expect("GET /health");
        assert_eq!(resp.status(), 200);
        let body: serde_json::Value = resp.json().await.expect("json");
        assert_eq!(body.get("ok").and_then(|v| v.as_bool()), Some(true));
        assert_eq!(body.get("headless").and_then(|v| v.as_bool()), Some(true));
        assert_eq!(
            body.get("pid").and_then(|v| v.as_u64()),
            Some(std::process::id() as u64)
        );
        handle.shutdown().await;
    });
}

#[test]
fn cli_parses_daemon_subcommands_and_rejects_invalid_args() {
    let s = |items: &[&str]| items.iter().map(|v| v.to_string()).collect::<Vec<_>>();

    assert_eq!(
        parse_daemon_command(&s(&["start"])).expect("start default"),
        DaemonCommand::Start {
            port: DEFAULT_DAEMON_PORT,
            foreground: false,
            with_gateway: false,
            gateway_port: None,
        }
    );
    assert_eq!(
        parse_daemon_command(&s(&["start", "--port", "40123", "--foreground"]))
            .expect("start custom"),
        DaemonCommand::Start {
            port: 40123,
            foreground: true,
            with_gateway: false,
            gateway_port: None,
        }
    );
    assert_eq!(
        parse_daemon_command(&s(&["stop"])).expect("stop"),
        DaemonCommand::Stop
    );
    assert_eq!(
        parse_daemon_command(&s(&["status"])).expect("status"),
        DaemonCommand::Status
    );
    assert!(parse_daemon_command(&s(&["start", "--port", "not-a-port"])).is_err());
    assert!(parse_daemon_command(&s(&["start", "--port", "0"])).is_err());
    assert!(parse_daemon_command(&s(&["unknown"])).is_err());
}
