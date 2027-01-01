use std::fs;
use std::path::Path;
use std::process::Command;

use phi_lib::cli::parse_daemon_command;
use phi_lib::daemon::{
    acquire_lock, inspect_status, stop_daemon, DaemonRecord, DAEMON_LOCK_FILENAME,
    DAEMON_STATE_FILENAME,
};
use phi_lib::super_agent::arena::{pick_winner, start_arena, ArenaCandidateSpec};
use phi_lib::super_agent::review::{deliver_worktree, DeliverInput, DeliverMode};

fn init_temp_repo() -> tempfile::TempDir {
    let dir = tempfile::tempdir().expect("tempdir");
    let p = dir.path();
    run_git(p, &["init", "-b", "main"]);
    run_git(p, &["config", "user.email", "test@phi.local"]);
    run_git(p, &["config", "user.name", "Phi Test"]);
    fs::write(p.join("README.md"), "# demo\n").expect("write readme");
    run_git(p, &["add", "."]);
    run_git(p, &["commit", "-m", "init"]);
    dir
}

fn run_git(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .expect("git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn daemon_does_not_delete_live_initializing_lock_and_heals_corrupt_state() {
    let dir = tempfile::tempdir().expect("tempdir");
    let state_dir = dir.path().join("race-lock");
    fs::create_dir_all(&state_dir).expect("mkdir");

    // Simulate Process A holding daemon.lock before daemon.json is renamed into place
    let lock_path = state_dir.join(DAEMON_LOCK_FILENAME);
    fs::write(&lock_path, format!("{}\n", std::process::id())).expect("write live lock");

    let err = acquire_lock(&state_dir, 41301)
        .err()
        .expect("must not steal live initializing lock");
    assert!(
        err.contains("daemon-lock-busy") || err.contains("daemon-already-running"),
        "unexpected error: {err}"
    );
    assert!(lock_path.exists(), "live lock must not be deleted");

    // Corrupt daemon.json without a live lock must self-heal instead of bricking
    let corrupt_dir = dir.path().join("corrupt-state");
    fs::create_dir_all(&corrupt_dir).expect("mkdir");
    fs::write(corrupt_dir.join(DAEMON_STATE_FILENAME), "{corrupt-json").expect("write corrupt");

    let status = inspect_status(&corrupt_dir).expect("inspect corrupt must self-heal");
    assert!(!status.running);
    assert!(status.stale_cleaned);
    let _lock = acquire_lock(&corrupt_dir, 41302).expect("acquire after corrupt self-heal");
}

#[test]
fn daemon_stop_guards_against_pid_reuse_and_cli_rejects_extra_args() {
    let dir = tempfile::tempdir().expect("tempdir");
    let state_dir = dir.path().join("pid-reuse");
    fs::create_dir_all(&state_dir).expect("mkdir");

    // Record current live PID in daemon.json, but with an obviously mismatched start_time (1) in daemon.lock
    let rec = DaemonRecord {
        pid: std::process::id(),
        port: 41303,
        started_at: 1,
        version: "1.3.0".into(),
        headless: true,
        gateway_port: None,
        gateway_url: None,
        os_start_time: None,
    };
    fs::write(
        state_dir.join(DAEMON_STATE_FILENAME),
        serde_json::to_string(&rec).unwrap(),
    )
    .expect("write state");
    fs::write(
        state_dir.join(DAEMON_LOCK_FILENAME),
        format!("{}:1\n", std::process::id()),
    )
    .expect("write lock with mismatched start_time");

    let stopped =
        stop_daemon(&state_dir).expect("mismatched start_time must self-heal without killing");
    assert!(!stopped.running);
    assert!(!state_dir.join(DAEMON_STATE_FILENAME).exists());

    let s = |items: &[&str]| items.iter().map(|v| v.to_string()).collect::<Vec<_>>();
    assert!(parse_daemon_command(&s(&["status", "--bogus"])).is_err());
    assert!(parse_daemon_command(&s(&["stop", "--bogus"])).is_err());
}

#[test]
fn arena_manifest_does_not_dirty_main_repo_or_block_squash_delivery_and_blocks_duplicate_start() {
    let repo = init_temp_repo();
    let root = repo.path().to_string_lossy().to_string();

    let session = start_arena(
        &root,
        "TASK-55",
        "backlog/tasks/task-55.md",
        &[
            ArenaCandidateSpec {
                candidate_id: "claude".into(),
                agent_id: "claude".into(),
                model: "claude-sonnet-4".into(),
            },
            ArenaCandidateSpec {
                candidate_id: "codex".into(),
                agent_id: "codex".into(),
                model: "gpt-5.3-codex".into(),
            },
        ],
    )
    .expect("start_arena");

    // Second start while active must be rejected rather than orphaning existing candidate worktrees
    let dup = start_arena(
        &root,
        "TASK-55",
        "backlog/tasks/task-55.md",
        &[
            ArenaCandidateSpec {
                candidate_id: "gemini".into(),
                agent_id: "gemini".into(),
                model: "gemini-2.5-pro".into(),
            },
            ArenaCandidateSpec {
                candidate_id: "codex".into(),
                agent_id: "codex".into(),
                model: "gpt-5.3-codex".into(),
            },
        ],
    );
    assert!(dup.is_err(), "active arena must reject duplicate start");

    let winner = &session.candidates[0];
    fs::write(
        Path::new(&winner.worktree).join("feature.txt"),
        "winner code\n",
    )
    .expect("write");

    let picked = pick_winner(&root, "TASK-55", "claude").expect("pick_winner");
    assert_eq!(picked.winner_base, winner.base);

    // Squash delivery into main must NOT fail with main-worktree-dirty due to .phi/arenas
    let delivered = deliver_worktree(&DeliverInput {
        repo_root: &root,
        worktree: &picked.winner_worktree,
        branch: &picked.winner_branch,
        base: Some(&picked.winner_base),
        card_file: "backlog/tasks/task-55.md",
        task_id: "TASK-55",
        title: "feat(task-55): arena winner",
        pr_body: "winner body",
        mode: DeliverMode::Squash,
        commit_message: Some("feat(task-55): arena winner"),
    })
    .expect("deliver_worktree squash after arena pick must succeed");
    assert!(delivered.commit.is_some());
    assert!(repo.path().join("feature.txt").is_file());
}
