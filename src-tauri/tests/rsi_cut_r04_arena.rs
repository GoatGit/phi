use std::fs;
use std::path::Path;
use std::process::Command;

use phi_lib::super_agent::arena::{compare_arena, pick_winner, start_arena, ArenaCandidateSpec};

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
fn arena_rejects_invalid_and_duplicate_candidates() {
    let repo = init_temp_repo();
    let root = repo.path().to_string_lossy().to_string();

    // Fewer than 2 candidates rejected
    let too_few = start_arena(
        &root,
        "TASK-10",
        "backlog/tasks/task-10.md",
        &[ArenaCandidateSpec {
            candidate_id: "claude".into(),
            agent_id: "claude".into(),
            model: "claude-sonnet-4".into(),
        }],
    );
    assert!(too_few.is_err());

    // Unsafe path traversal candidate id rejected
    let unsafe_id = start_arena(
        &root,
        "TASK-10",
        "backlog/tasks/task-10.md",
        &[
            ArenaCandidateSpec {
                candidate_id: "../escape".into(),
                agent_id: "claude".into(),
                model: "claude-sonnet-4".into(),
            },
            ArenaCandidateSpec {
                candidate_id: "codex".into(),
                agent_id: "codex".into(),
                model: "gpt-5".into(),
            },
        ],
    );
    assert!(unsafe_id.is_err());

    // Duplicate candidate ids rejected
    let dup = start_arena(
        &root,
        "TASK-10",
        "backlog/tasks/task-10.md",
        &[
            ArenaCandidateSpec {
                candidate_id: "Claude".into(),
                agent_id: "claude".into(),
                model: "claude-sonnet-4".into(),
            },
            ArenaCandidateSpec {
                candidate_id: "claude".into(),
                agent_id: "claude-2".into(),
                model: "claude-opus-4".into(),
            },
        ],
    );
    assert!(dup.is_err());
}

#[test]
fn arena_creates_isolated_worktrees_compares_diffs_and_cleans_losers_on_pick() {
    let repo = init_temp_repo();
    let root = repo.path().to_string_lossy().to_string();

    let session = start_arena(
        &root,
        "TASK-22",
        "backlog/tasks/task-22.md",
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

    assert_eq!(session.candidates.len(), 2);
    let c0 = &session.candidates[0];
    let c1 = &session.candidates[1];
    assert_ne!(c0.worktree, c1.worktree);
    assert_ne!(c0.branch, c1.branch);
    assert!(Path::new(&c0.worktree).is_dir());
    assert!(Path::new(&c1.worktree).is_dir());

    // Simulate divergent edits in each candidate worktree
    fs::write(
        Path::new(&c0.worktree).join("solution_a.txt"),
        "line1\nline2\n",
    )
    .expect("write a");
    fs::write(
        Path::new(&c1.worktree).join("solution_b.txt"),
        "b1\nb2\nb3\nb4\n",
    )
    .expect("write b");

    let comparison = compare_arena(&root, "TASK-22")
        .expect("compare_arena")
        .expect("some comparison");
    assert_eq!(comparison.candidates.len(), 2);
    let view_a = comparison
        .candidates
        .iter()
        .find(|v| v.candidate.candidate_id == "claude")
        .expect("claude view");
    let view_b = comparison
        .candidates
        .iter()
        .find(|v| v.candidate.candidate_id == "codex")
        .expect("codex view");
    assert_eq!(view_a.diff.added, 2);
    assert_eq!(view_b.diff.added, 4);

    // Pick claude as winner: codex worktree and branch must be cleaned, claude preserved
    let picked = pick_winner(&root, "TASK-22", "claude").expect("pick_winner");
    assert_eq!(picked.winner_id, "claude");
    assert_eq!(picked.cleaned_losers, vec!["codex".to_string()]);
    assert!(
        Path::new(&c0.worktree).is_dir(),
        "winner worktree preserved"
    );
    assert!(!Path::new(&c1.worktree).exists(), "loser worktree cleaned");

    let branch_check = Command::new("git")
        .arg("-C")
        .arg(repo.path())
        .args([
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("refs/heads/{}", c1.branch),
        ])
        .output()
        .expect("git rev-parse");
    assert!(
        !branch_check.status.success(),
        "loser branch should be deleted"
    );
}
