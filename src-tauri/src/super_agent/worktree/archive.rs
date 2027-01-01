use super::*;
use crate::super_agent::model::{RunState, TaskRun};
use crate::super_agent::worker::{WorkerRuntime, WorkerState};

#[derive(serde::Deserialize, serde::Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Entry {
    task: String,
    name: String,
    branch: String,
    path: String,
    commit: String,
    instance: String,
    updated: i64,
    bytes: u64,
    archived: bool,
    skip: Option<String>,
}

fn run(dir: &Path, args: &[&str]) -> Result<String, String> {
    let result = git(dir, args)?;
    if !result.status.success() {
        return Err("git".into());
    }
    String::from_utf8(result.stdout)
        .map(|s| s.trim_end().to_owned())
        .map_err(|_| "git".into())
}
fn marker(name: &str) -> String {
    format!("refs/phi-archives/{name}")
}
pub(super) fn pinned(repo: &Path, name: &str) -> Result<Option<String>, String> {
    let key = marker(name);
    let refs = run(
        repo,
        &["for-each-ref", "--format=%(refname) %(objectname)", &key],
    )?;
    Ok(refs.lines().find_map(|line| {
        let (k, v) = line.split_once(' ')?;
        (k == key).then(|| v.to_string())
    }))
}
fn owner(base: &Path, name: &str) -> Result<String, String> {
    let f = base.join(format!("{name}.owner"));
    if !f
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() <= 1024)
    {
        return Err("owner".into());
    }
    std::fs::read_to_string(f).map_err(|_| "owner".into())
}
fn clean(dir: &Path) -> Result<(), String> {
    if !run(
        dir,
        &[
            "status",
            "--porcelain=v1",
            "--untracked-files=all",
            "--ignored",
            "--ignore-submodules=none",
        ],
    )?
    .is_empty()
    {
        return Err("dirty".into());
    }
    // Git status alone hides skip-worktree and assume-unchanged paths.
    if run(dir, &["ls-files", "-v"])?
        .lines()
        .any(|s| !s.starts_with("H "))
    {
        return Err("unknown".into());
    }
    Ok(())
}
fn inspect(repo: &Path, name: &str, task: &str, updated: i64) -> Result<Entry, String> {
    let base = repo.join(WORKTREES_DIR);
    if !base.symlink_metadata().is_ok_and(|m| m.is_dir())
        || slug(task) != name
        || owner(&base, name)?.trim() != task
    {
        return Err("owner".into());
    }
    let dir = base.join(name);
    let branch = branch_for(task);
    let commit = run(
        repo,
        &[
            "rev-parse",
            "--verify",
            &format!("refs/heads/{branch}^{{commit}}"),
        ],
    )?;
    let mut entry = Entry {
        task: task.into(),
        name: name.into(),
        branch,
        path: dir.to_string_lossy().into_owned(),
        commit,
        instance: String::new(),
        updated,
        bytes: 0,
        archived: false,
        skip: None,
    };
    if let Some(pin) = pinned(repo, name)? {
        entry.archived = true;
        if entry.commit != pin {
            entry.skip = Some("moved".into())
        }
        entry.commit = pin;
        if !matches!(dir.symlink_metadata(),Err(e) if e.kind()==std::io::ErrorKind::NotFound)
            || registered(repo, &dir)
        {
            entry.skip = Some("occupied".into())
        }
    } else {
        let meta = dir.join(".git").symlink_metadata().map_err(|_| "unknown")?;
        if !dir.symlink_metadata().is_ok_and(|m| m.is_dir())
            || !meta.is_file()
            || !registered(repo, &dir)
            || worktree_current_branch(&dir).as_ref() != Some(&entry.branch)
            || head_commit(&dir) != entry.commit
        {
            return Err("unknown".into());
        }
        entry.instance = format!(
            "{:?}-{:?}",
            meta.created().map_err(|_| "unknown")?,
            meta.modified().map_err(|_| "unknown")?
        );
        entry.bytes = dir_size_bytes(&dir);
        entry.skip = clean(&dir).err();
    }
    Ok(entry)
}
fn apply(repo: &Path, expected: &Entry) -> Result<(), String> {
    let e = inspect(repo, &expected.name, &expected.task, expected.updated)?;
    if e.skip.is_some() || e != *expected {
        return Err("changed".into());
    }
    let key = marker(&e.name);
    if e.archived {
        run(
            repo,
            &[
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.fsmonitor=false",
                "worktree",
                "add",
                "--quiet",
                "--",
                &e.path,
                &e.branch,
            ],
        )?;
        let path = Path::new(&e.path);
        if head_commit(path) != e.commit
            || worktree_current_branch(path).as_ref() != Some(&e.branch)
        {
            if let Err(err) = run(repo, &["worktree", "remove", "--force", "--", &e.path]) {
                log::warn!("[worktree::archive] orphan cleanup failed: {err}");
            }
            return Err("moved".into());
        }
        run(repo, &["update-ref", "-d", &key, &e.commit])?;
    } else {
        run(repo, &["update-ref", &key, &e.commit, ""])?;
        let path = Path::new(&e.path);
        let result = clean(path).and_then(|_| {
            if head_commit(path) != e.commit
                || worktree_current_branch(path).as_ref() != Some(&e.branch)
            {
                return Err("changed".into());
            }
            run(repo, &["worktree", "remove", "--", &e.path])
        });
        if result.is_err() && (path.symlink_metadata().is_ok() || registered(repo, path)) {
            if let Err(err) = run(repo, &["update-ref", "-d", &key, &e.commit]) {
                log::warn!("[worktree::archive] pin rollback failed: {err}");
            }
        }
        result?;
    }
    Ok(())
}
fn inactive(r: &TaskRun, workers: &impl WorkerRuntime) -> bool {
    matches!(r.state, RunState::Done | RunState::Failed)
        && !r.shadow
        && r.ended_at.is_some()
        && match r.session_id.as_deref() {
            Some(id) => matches!(workers.probe(id), WorkerState::Exited(_)),
            None => r.exit_code.is_some(),
        }
}
pub(crate) fn manage(
    root: &str,
    db: &crate::Database,
    workers: &impl WorkerRuntime,
    action: Option<Entry>,
) -> Result<Vec<Entry>, String> {
    let repo = repository_root(root)?
        .ok_or("git")?
        .canonicalize()
        .map_err(|_| "git")?;
    if Path::new(root).canonicalize().map_err(|_| "git")? != repo {
        return Err("owner".into());
    }
    let list = || -> Result<Vec<Entry>, String> {
        let mut entries = vec![];
        for r in db.router_runs().map_err(|_| "unknown")? {
            if r.root != root {
                continue;
            }
            let name = slug(&r.task_id);
            if let Ok(mut e) = inspect(&repo, &name, &r.task_id, r.updated_at) {
                if !inactive(&r, workers) {
                    e.skip = Some("active".into())
                }
                entries.push(e);
            }
        }
        Ok(entries)
    };
    if let Some(ref expected) = action {
        let entries = list()?;
        let current = entries
            .iter()
            .find(|v| v.name == expected.name)
            .ok_or("changed")?;
        if current.archived != expected.archived
            && current.task == expected.task
            && current.commit == expected.commit
            && current.updated == expected.updated
        {
            return Ok(entries);
        }
        if current != expected || current.skip.is_some() {
            return Err("changed".into());
        }
        apply(&repo, current)?;
    }
    list()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn setup() -> (tempfile::TempDir, PathBuf, Entry) {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().canonicalize().unwrap();
        run(&repo, &["init", "-q"]).unwrap();
        std::fs::write(repo.join(".gitignore"), ".env\n").unwrap();
        run(&repo, &["add", ".gitignore"]).unwrap();
        run(
            &repo,
            &[
                "-c",
                "user.name=Tester",
                "-c",
                "user.email=t@example.com",
                "commit",
                "-qm",
                "init",
            ],
        )
        .unwrap();
        ensure(repo.to_str().unwrap(), "TASK-9").unwrap().unwrap();
        let entry = inspect(&repo, "task-9", "TASK-9", 1).unwrap();
        (tmp, repo, entry)
    }
    #[test]
    fn pins_and_restores_clean_tree_without_switching_main() {
        let (_tmp, repo, e) = setup();
        let original = worktree_current_branch(&repo);
        assert_eq!(e.skip, None);
        apply(&repo, &e).unwrap();
        assert!(!Path::new(&e.path).exists());
        assert!(ensure(repo.to_str().unwrap(), "TASK-9").is_err());
        let archived = inspect(&repo, "task-9", "TASK-9", 1).unwrap();
        assert!(archived.archived);
        apply(&repo, &archived).unwrap();
        assert_eq!(head_commit(Path::new(&e.path)), e.commit);
        assert_eq!(worktree_current_branch(&repo), original);
        assert!(apply(&repo, &e).is_err());
    }
    #[test]
    fn ignored_secret_and_moved_branch_cannot_be_removed_or_reset() {
        let (_tmp, repo, e) = setup();
        let secret = Path::new(&e.path).join(".env");
        std::fs::write(&secret, "local").unwrap();
        assert!(apply(&repo, &e).is_err());
        assert!(secret.exists());
        std::fs::remove_file(secret).unwrap();
        apply(&repo, &e).unwrap();
        let a = inspect(&repo, "task-9", "TASK-9", 1).unwrap();
        run(
            &repo,
            &[
                "-c",
                "user.name=Tester",
                "-c",
                "user.email=t@example.com",
                "commit",
                "--allow-empty",
                "-qm",
                "other",
            ],
        )
        .unwrap();
        run(&repo, &["branch", "-f", &e.branch, "HEAD"]).unwrap();
        assert!(apply(&repo, &a).is_err());
        assert_eq!(pinned(&repo, &e.name).unwrap(), Some(e.commit));
    }
}
