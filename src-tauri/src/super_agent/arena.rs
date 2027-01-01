//! 同卡多模型竞技场（Arena / Fan-out）：
//! 为同一张任务卡并行开辟多个隔离候选工作树、实时并排对比改动面与成本，
//! 采纳胜出候选后自动回收所有落选工作树与分支。

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::super_agent::review::{run_diff, RunDiff};
use crate::super_agent::worktree::{
    ensure_candidate, normalize_candidate_id, remove_candidate, slug,
};

pub const MIN_ARENA_CANDIDATES: usize = 2;
pub const MAX_ARENA_CANDIDATES: usize = 4;
const ARENA_DIR: &str = ".phi/arenas";

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArenaCandidateSpec {
    pub candidate_id: String,
    pub agent_id: String,
    pub model: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArenaCandidateRecord {
    pub candidate_id: String,
    pub agent_id: String,
    pub model: String,
    pub worktree: String,
    pub branch: String,
    pub base: String,
    pub status: String,
    pub estimated_cost_usd: Option<f64>,
    pub duration_ms: Option<i64>,
    pub exit_code: Option<i32>,
    pub summary: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArenaSession {
    pub task_id: String,
    pub root: String,
    pub card_file: String,
    pub created_at: i64,
    pub winner_id: Option<String>,
    pub candidates: Vec<ArenaCandidateRecord>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArenaCandidateView {
    pub candidate: ArenaCandidateRecord,
    pub diff: RunDiff,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArenaComparison {
    pub session: ArenaSession,
    pub candidates: Vec<ArenaCandidateView>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArenaPickResult {
    pub winner_id: String,
    pub winner_branch: String,
    pub winner_worktree: String,
    pub winner_base: String,
    pub cleaned_losers: Vec<String>,
}

fn manifest_path(root: &str, task_id: &str) -> PathBuf {
    Path::new(root)
        .join(ARENA_DIR)
        .join(format!("{}.json", slug(task_id)))
}

fn save_session(session: &ArenaSession) -> Result<(), String> {
    let path = manifest_path(&session.root, &session.task_id);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("arena-dir-failed:{e}"))?;
    }
    let json = serde_json::to_string_pretty(session).map_err(|e| format!("arena-serialize:{e}"))?;
    crate::tasks::repository::write_atomic(&path, &json)
}

fn load_session(root: &str, task_id: &str) -> Result<Option<ArenaSession>, String> {
    let path = manifest_path(root, task_id);
    if !path.is_file() {
        return Ok(None);
    }
    let raw = std::fs::read_to_string(&path).map_err(|e| format!("arena-read:{e}"))?;
    let session = serde_json::from_str(&raw).map_err(|e| format!("arena-parse:{e}"))?;
    Ok(Some(session))
}

fn ensure_arena_excluded(root: &str) {
    let repo = Path::new(root);
    let probe = format!("{ARENA_DIR}/.keep");
    if let Ok(output) = crate::super_agent::worktree::git(repo, &["check-ignore", "-q", &probe]) {
        if output.status.success() {
            return;
        }
    }
    let Ok(output) = crate::super_agent::worktree::git(repo, &["rev-parse", "--git-common-dir"])
    else {
        return;
    };
    if !output.status.success() {
        return;
    }
    let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let common = if Path::new(&raw).is_absolute() {
        PathBuf::from(raw)
    } else {
        repo.join(raw)
    };
    let file = common.join("info").join("exclude");
    let line = format!("{ARENA_DIR}/");
    let current = std::fs::read_to_string(&file).unwrap_or_default();
    if current.lines().any(|item| item.trim() == line) {
        return;
    }
    let mut next = current;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    next.push_str(&line);
    next.push('\n');
    if let Some(parent) = file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Err(error) = std::fs::write(&file, next) {
        log::warn!("arena exclude write failed: {error}");
    }
}

/// 为同一张任务卡启动多候选竞技场：开辟隔离工作树并在中途失败时全量回滚。
pub fn start_arena(
    root: &str,
    task_id: &str,
    card_file: &str,
    specs: &[ArenaCandidateSpec],
) -> Result<ArenaSession, String> {
    if specs.len() < MIN_ARENA_CANDIDATES || specs.len() > MAX_ARENA_CANDIDATES {
        return Err(format!(
            "arena-candidate-count-out-of-range:{} (allowed {}..={})",
            specs.len(),
            MIN_ARENA_CANDIDATES,
            MAX_ARENA_CANDIDATES
        ));
    }
    if let Some(existing) = load_session(root, task_id)? {
        let has_active = existing.winner_id.is_none()
            && existing.candidates.iter().any(|c| c.status != "discarded");
        if has_active {
            return Err(format!("arena-already-active:{task_id}"));
        }
    }
    let mut seen = HashSet::new();
    let mut normalized_specs = Vec::with_capacity(specs.len());
    for spec in specs {
        let id = normalize_candidate_id(&spec.candidate_id)?;
        if !seen.insert(id.clone()) {
            return Err(format!("duplicate-candidate-id:{id}"));
        }
        normalized_specs.push((id, spec));
    }

    ensure_arena_excluded(root);
    let mut created: Vec<ArenaCandidateRecord> = Vec::with_capacity(normalized_specs.len());
    for (id, spec) in normalized_specs {
        match ensure_candidate(root, task_id, &id) {
            Ok(Some(tree)) => created.push(ArenaCandidateRecord {
                candidate_id: id,
                agent_id: spec.agent_id.trim().to_string(),
                model: spec.model.trim().to_string(),
                worktree: tree.path,
                branch: tree.branch,
                base: tree.base,
                status: "ready".into(),
                estimated_cost_usd: None,
                duration_ms: None,
                exit_code: None,
                summary: None,
            }),
            Ok(None) => {
                rollback_candidates(root, &created);
                return Err("not-a-git-repo".into());
            }
            Err(error) => {
                rollback_candidates(root, &created);
                return Err(error);
            }
        }
    }

    let session = ArenaSession {
        task_id: task_id.trim().to_string(),
        root: root.to_string(),
        card_file: card_file.to_string(),
        created_at: crate::super_agent::store::now_ms(),
        winner_id: None,
        candidates: created,
    };
    if let Err(error) = save_session(&session) {
        rollback_candidates(root, &session.candidates);
        return Err(error);
    }
    Ok(session)
}

fn rollback_candidates(root: &str, created: &[ArenaCandidateRecord]) {
    for item in created {
        if let Err(error) = remove_candidate(root, &item.worktree, Some(&item.branch)) {
            log::warn!(
                "arena rollback failed candidate={} path={}: {error}",
                item.candidate_id,
                item.worktree
            );
        }
    }
}

/// 读取当前任务的竞技场状态，并为每个候选实时计算相对基线的 `RunDiff`。
pub fn compare_arena(root: &str, task_id: &str) -> Result<Option<ArenaComparison>, String> {
    let Some(session) = load_session(root, task_id)? else {
        return Ok(None);
    };
    let candidates = session
        .candidates
        .iter()
        .map(|candidate| {
            let diff = if candidate.status == "discarded" {
                RunDiff {
                    base: Some(candidate.base.clone()),
                    files: Vec::new(),
                    patch: String::new(),
                    added: 0,
                    deleted: 0,
                    truncated: false,
                    note: Some("discarded".into()),
                }
            } else {
                run_diff(
                    Some(&candidate.worktree),
                    Some(&candidate.base),
                    &session.card_file,
                )
            };
            ArenaCandidateView {
                candidate: candidate.clone(),
                diff,
            }
        })
        .collect();
    Ok(Some(ArenaComparison {
        session,
        candidates,
    }))
}

/// 采纳胜出候选：保留其工作树与分支，并自动清理所有落选候选的工作树和 `phi/*` 分支。
pub fn pick_winner(root: &str, task_id: &str, winner_id: &str) -> Result<ArenaPickResult, String> {
    let normalized = normalize_candidate_id(winner_id)?;
    let mut session = load_session(root, task_id)?.ok_or_else(|| "arena-not-found".to_string())?;
    let winner = session
        .candidates
        .iter()
        .find(|item| item.candidate_id == normalized && item.status != "discarded")
        .cloned()
        .ok_or_else(|| format!("arena-candidate-not-found:{normalized}"))?;

    let mut cleaned_losers = Vec::new();
    let mut first_error: Option<String> = None;
    for item in &mut session.candidates {
        if item.candidate_id == normalized {
            item.status = "picked".into();
        } else if item.status != "discarded" {
            match remove_candidate(root, &item.worktree, Some(&item.branch)) {
                Ok(()) => {
                    item.status = "discarded".into();
                    cleaned_losers.push(item.candidate_id.clone());
                }
                Err(error) => {
                    log::warn!(
                        "arena loser cleanup failed candidate={}: {error}",
                        item.candidate_id
                    );
                    if first_error.is_none() {
                        first_error = Some(error);
                    }
                }
            }
        }
    }
    if first_error.is_none() {
        session.winner_id = Some(normalized.clone());
    }
    save_session(&session)?;
    if let Some(error) = first_error {
        return Err(error);
    }

    Ok(ArenaPickResult {
        winner_id: normalized,
        winner_branch: winner.branch,
        winner_worktree: winner.worktree,
        winner_base: winner.base,
        cleaned_losers,
    })
}
