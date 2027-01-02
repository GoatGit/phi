//! 交付门禁仅在仓库显式开启 phi.requireReviewedPr 后查询。手动审阅复用只读查询。检查结果不落盘、不复用。
use super::worktree::{git, run_bounded};
use serde_json::Value;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{LazyLock, Mutex};

static ACTIVE: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Default::default);

/// 同一桌面进程内，同一仓库只允许一次交付，直至写回卡片和清理结束。
pub(crate) struct DeliveryGuard(PathBuf);
impl DeliveryGuard {
    pub fn acquire(root: &Path) -> Result<Self, String> {
        let path = root.canonicalize().map_err(|_| "invalid-repo")?;
        if !ACTIVE
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(path.clone())
        {
            return Err("delivery-in-progress".into());
        }
        Ok(Self(path))
    }
}
impl Drop for DeliveryGuard {
    fn drop(&mut self) {
        ACTIVE
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.0);
    }
}

pub(crate) fn required(root: &Path) -> Result<bool, String> {
    let output = git(
        root,
        &[
            "config",
            "--local",
            "--bool",
            "--get",
            "phi.requireReviewedPr",
        ],
    )?;
    match (output.status.code(), output.stdout.trim_ascii()) {
        (Some(1), b"") if output.stderr.is_empty() => Ok(false),
        (Some(0), b"false") => Ok(false),
        (Some(0), b"true") => Ok(true),
        _ => Err("invalid-delivery-policy".into()),
    }
}

const QUERY: &str = r#"query($owner:String!,$name:String!,$head:String!,$base:String!){
  repository(owner:$owner,name:$name){
    pullRequests(states:[OPEN],headRefName:$head,baseRefName:$base,first:2){
      nodes{
        headRefOid baseRefOid isDraft isCrossRepository reviewDecision
        latestReviews(first:100){pageInfo{hasNextPage} nodes{state commit{oid}}}
        commits(last:1){nodes{commit{oid statusCheckRollup{state contexts(first:100){
          pageInfo{hasNextPage} nodes{__typename ... on CheckRun{status conclusion} ... on StatusContext{state}}
        }}}}}
      }
    }
  }
}"#;

pub(super) fn verify(
    root: &Path,
    branch: &str,
    head: &str,
    target: &str,
    base: &str,
) -> Result<(), String> {
    let pr = query_pr(root, branch, Some(target), QUERY)?;
    validate(&pr, head, base).map_err(str::to_owned)
}

pub(super) fn query_pr(
    root: &Path,
    branch: &str,
    target: Option<&str>,
    query: &str,
) -> Result<Value, String> {
    let mut cmd = Command::new("gh");
    cmd.current_dir(root)
        .env("GH_PROMPT_DISABLED", "1")
        .env_remove("GH_REPO")
        .env_remove("GH_HOST")
        .env_remove("GH_ENTERPRISE_TOKEN")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .args([
            "api",
            "graphql",
            "-F",
            "owner={owner}",
            "-F",
            "name={repo}",
            "-f",
            &format!("head={branch}"),
            "-f",
            &format!("query={query}"),
        ]);
    if let Some(target) = target {
        cmd.args(["-f", &format!("base={target}")]);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let output = run_bounded(cmd, "gh", 25)?;
    if !output.status.success() {
        return Err("review-query-failed".into());
    }
    let response: Value =
        serde_json::from_slice(&output.stdout).map_err(|_| "review-query-failed")?;
    if response.get("errors").is_some() {
        return Err("review-query-failed".into());
    }
    let pr = match response
        .pointer("/data/repository/pullRequests/nodes")
        .and_then(Value::as_array)
        .ok_or("review-query-failed")?
        .as_slice()
    {
        [] => return Err("review-open-pr-required".into()),
        [pr] => pr,
        _ => return Err("review-ambiguous-pr".into()),
    };
    Ok(pr.clone())
}

fn validate(pr: &Value, head: &str, base: &str) -> Result<(), &'static str> {
    if pr["headRefOid"] != head
        || pr["baseRefOid"] != base
        || pr["isDraft"] != false
        || pr["isCrossRepository"] != false
    {
        return Err("review-commit-mismatch");
    }
    let reviews = &pr["latestReviews"];
    if pr["reviewDecision"] != "APPROVED"
        || reviews["pageInfo"]["hasNextPage"] != false
        || !reviews["nodes"].as_array().is_some_and(|rows| {
            rows.iter()
                .any(|r| r["state"] == "APPROVED" && r["commit"]["oid"] == head)
                && rows.iter().all(|r| {
                    r["state"] != "CHANGES_REQUESTED"
                        && (r["state"] != "APPROVED" || r["commit"]["oid"] == head)
                })
        })
    {
        return Err("review-current-approval-required");
    }
    let commit = &pr["commits"]["nodes"][0]["commit"];
    let rollup = &commit["statusCheckRollup"];
    let checks = &rollup["contexts"];
    if commit["oid"] != head
        || rollup["state"] != "SUCCESS"
        || checks["pageInfo"]["hasNextPage"] != false
        || !checks["nodes"].as_array().is_some_and(|rows| {
            !rows.is_empty()
                && rows.iter().all(|row| match row["__typename"].as_str() {
                    Some("CheckRun") => {
                        row["status"] == "COMPLETED" && row["conclusion"] == "SUCCESS"
                    }
                    Some("StatusContext") => row["state"] == "SUCCESS",
                    _ => false,
                })
        })
    {
        return Err("review-checks-not-passing");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn rejects_stale_reviews_and_failed_or_incomplete_checks() {
        let good = json!({"headRefOid":"a","baseRefOid":"b","isDraft":false,"isCrossRepository":false,
          "reviewDecision":"APPROVED","latestReviews":{"pageInfo":{"hasNextPage":false},"nodes":[{"state":"APPROVED","commit":{"oid":"a"}}]},
          "commits":{"nodes":[{"commit":{"oid":"a","statusCheckRollup":{"state":"SUCCESS","contexts":{"pageInfo":{"hasNextPage":false},"nodes":[{"__typename":"CheckRun","status":"COMPLETED","conclusion":"SUCCESS"},{"__typename":"StatusContext","state":"SUCCESS"}]}}}}]}});
        validate(&good, "a", "b").unwrap();
        for (path, value) in [
            ("/headRefOid", json!("old")),
            ("/baseRefOid", json!("old")),
            ("/isDraft", json!(true)),
            ("/isCrossRepository", json!(true)),
            ("/latestReviews/nodes/0/commit/oid", json!("old")),
            ("/reviewDecision", json!("CHANGES_REQUESTED")),
            (
                "/commits/nodes/0/commit/statusCheckRollup/contexts/nodes/0/conclusion",
                json!("FAILURE"),
            ),
            (
                "/commits/nodes/0/commit/statusCheckRollup/contexts/nodes/1/state",
                json!("PENDING"),
            ),
            (
                "/commits/nodes/0/commit/statusCheckRollup/contexts/nodes",
                json!([]),
            ),
            (
                "/commits/nodes/0/commit/statusCheckRollup/contexts/pageInfo/hasNextPage",
                json!(true),
            ),
        ] {
            let mut bad = good.clone();
            *bad.pointer_mut(path).unwrap() = value;
            assert!(validate(&bad, "a", "b").is_err(), "{path}");
        }
    }
}
