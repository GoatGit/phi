//! SSH job protocol v1. The host resolves approved names locally. No client command strings.
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::Semaphore,
    time::timeout,
};

static SLOTS: Semaphore = Semaphore::const_new(4);
const COMMAND: &str = r#"python3 -I "$HOME/.local/share/phi/runtime_jobs.py" _serve"#;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct JobRequest {
    version: u8,
    id: String,
    job: String,
    action: String,
    cursor: u64,
}
#[derive(Deserialize, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JobReply {
    version: u8,
    id: String,
    job: String,
    status: String,
    cancel_requested: bool,
    next_cursor: u64,
    more: bool,
    output_base64: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    base: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
    exit_code: Option<i32>,
}

fn valid(value: &str) -> bool {
    value.len() <= 96
        && value
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

fn decode(data: &[u8], req: &JobRequest) -> Result<JobReply, String> {
    let reply: JobReply = serde_json::from_slice(data).map_err(|_| "invalid-reply")?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&reply.output_base64)
        .map_err(|_| "invalid-log")?;
    if reply.id != req.id
        || reply.job != req.job
        || reply.version != 1
        || !matches!(
            reply.status.as_str(),
            "starting" | "running" | "cancelled" | "failed" | "interrupted" | "limit" | "succeeded"
        )
        || match (&reply.base, &reply.branch) {
            (None, None) => false,
            (Some(oid), Some(branch)) => {
                !matches!(oid.len(), 40 | 64)
                    || !oid.bytes().all(|c| c.is_ascii_hexdigit())
                    || *branch != format!("phi/job-{}", req.id)
            }
            _ => true,
        }
        || bytes.len() > 32768
        || req.cursor.checked_add(bytes.len() as u64) != Some(reply.next_cursor)
        || (reply.more && bytes.is_empty())
    {
        return Err("invalid-reply".into());
    }
    Ok(reply)
}

#[tauri::command]
pub async fn remote_job(alias: String, request: JobRequest) -> Result<JobReply, String> {
    if !valid(&alias)
        || !valid(&request.job)
        || !valid(&request.id)
        || request.version != 1
        || !matches!(request.action.as_str(), "start" | "status" | "cancel")
        || request.cursor > 9007199254740991
    {
        return Err("invalid-job".into());
    }
    let payload = serde_json::to_vec(&request).map_err(|_| "invalid-job")?;
    decode(&exchange(&alias, COMMAND, payload).await?, &request)
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct JobCatalog {
    version: u8,
    jobs: Vec<String>,
}

fn read_catalog(data: &[u8]) -> Result<Vec<String>, String> {
    let reply: JobCatalog = serde_json::from_slice(data).map_err(|_| "invalid-catalog")?;
    if reply.version != 1 || reply.jobs.len() > 256 || !reply.jobs.iter().all(|job| valid(job)) {
        return Err("invalid-catalog".into());
    }
    Ok(reply.jobs)
}

#[tauri::command]
pub async fn remote_job_catalog(alias: String) -> Result<Vec<String>, String> {
    if !valid(&alias) {
        return Err("invalid-host".into());
    }
    let data = exchange(
        &alias,
        COMMAND,
        br#"{"version":1,"action":"catalog"}"#.to_vec(),
    )
    .await?;
    read_catalog(&data)
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct InstallResult {
    installed: bool,
    configured: bool,
}

/// Only the two bundled files may supply code. No user-provided script or path.
#[tauri::command]
pub async fn remote_job_install(
    alias: String,
    upgrade: Option<bool>,
    rollback: Option<bool>,
) -> Result<InstallResult, String> {
    if !valid(&alias) {
        return Err("invalid-host".into());
    }
    let source = include_bytes!("../../../scripts/runtime_jobs.py");
    let installer = include_str!("../../../scripts/runtime_install.py");
    let encoded = base64::engine::general_purpose::STANDARD.encode(source);
    let rollback = if rollback.unwrap_or(false) {
        "True"
    } else {
        "False"
    };
    let upgrade = if upgrade.unwrap_or(false) {
        "True"
    } else {
        "False"
    };
    let payload = format!(
        "{installer}\nimport base64\ninstall(base64.b64decode('{encoded}'), upgrade={upgrade}, rollback={rollback})\n"
    );
    let raw = exchange(&alias, "python3 -I -", payload.into_bytes()).await?;
    let reply: serde_json::Value =
        serde_json::from_slice(&raw).map_err(|_| "invalid-install-response")?;
    match reply.get("error").and_then(|e| e.as_str()) {
        Some("runtime-conflict") => Err("runtime-conflict".into()),
        Some("unsafe-path") => Err("unsafe-path".into()),
        Some(_) => Err("install-failed".into()),
        None => serde_json::from_value(reply).map_err(|_| "invalid-install-response".into()),
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct FlowStep {
    job: String,
    id: String,
    status: String,
    exit_code: Option<i32>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FlowReply {
    version: u8,
    id: String,
    status: String,
    #[serde(default)]
    cancel_requested: bool,
    steps: Vec<FlowStep>,
}

fn decode_flow(data: &[u8], id: &str, jobs: &[String]) -> Result<FlowReply, String> {
    let reply: FlowReply = serde_json::from_slice(data).map_err(|_| "invalid-flow")?;
    let mut ids = std::collections::HashSet::new();
    if reply.version != 1
        || reply.id != id
        || !(1..=16).contains(&reply.steps.len())
        || !matches!(
            reply.status.as_str(),
            "running" | "interrupted" | "succeeded" | "cancelled" | "failed" | "limit"
        )
        || (!jobs.is_empty() && !reply.steps.iter().map(|step| &step.job).eq(jobs.iter()))
        || reply.steps.iter().any(|step| {
            !valid(&step.job)
                || !valid(&step.id)
                || !ids.insert(&step.id)
                || !matches!(
                    step.status.as_str(),
                    "pending"
                        | "dispatching"
                        | "starting"
                        | "running"
                        | "interrupted"
                        | "succeeded"
                        | "cancelled"
                        | "failed"
                        | "limit"
                )
                || (step.status == "succeeded" && step.exit_code != Some(0))
                || (reply.status == "succeeded" && step.status != "succeeded")
        })
    {
        return Err("invalid-flow".into());
    }
    Ok(reply)
}

/// Only a fixed helper and data travel over SSH. Job commands stay on the host.
#[tauri::command]
pub async fn remote_flow(
    alias: String,
    action: String,
    id: String,
    jobs: Vec<String>,
) -> Result<FlowReply, String> {
    if !valid(&alias)
        || !valid(&id)
        || !matches!(action.as_str(), "start" | "status" | "resume" | "cancel")
        || (action == "start") == jobs.is_empty()
        || jobs.len() > 16
        || !jobs.iter().all(|job| valid(job))
    {
        return Err("invalid-flow".into());
    }
    let source = include_str!("../../../scripts/runtime_flow.py");
    let request = serde_json::to_vec(&(&action, &id, &jobs)).map_err(|_| "invalid-flow")?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(request);
    let payload = format!("{source}\nimport base64\nprint(json.dumps(serve(*json.loads(base64.b64decode('{encoded}')))))\n");
    let data = exchange(&alias, "python3 -I -", payload.into_bytes()).await?;
    decode_flow(&data, &id, &jobs)
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
pub enum CloudRequest {
    Project {
        id: String,
        model: String,
        turn: u8,
        prompt: String,
        target: String,
        repair: bool,
    },
    Deliver {
        id: String,
        digest: String,
    },
    Propose {
        id: String,
        model: String,
        turn: u8,
        prompt: String,
        target: String,
    },
    Apply {
        id: String,
        digest: String,
    },
    Undo {
        id: String,
        digest: String,
    },
    Catalog,
    Status {
        id: String,
    },
    Send {
        id: String,
        turn: u8,
        model: String,
        prompt: String,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TokenUsage {
    input: u64,
    output: u64,
    total: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CodeReview {
    target: String,
    digest: String,
    passed: bool,
    applied: bool,
    reverted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    base: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    attempts: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CloudResult {
    review: Option<CodeReview>,
    id: String,
    model: String,
    turn: u8,
    status: String,
    usage: Option<TokenUsage>,
    #[serde(rename = "knownUsage")]
    known_usage: Option<TokenUsage>,
    #[serde(rename = "unknownAttempts")]
    unknown_attempts: Option<u8>,
    answer: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum CloudReply {
    Models {
        models: Vec<String>,
        #[serde(default)]
        targets: Vec<String>,
        #[serde(default)]
        projects: Vec<String>,
    },
    Result(CloudResult),
}

fn cloud_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn decode_cloud(data: &[u8], request: &CloudRequest) -> Result<CloudReply, String> {
    let reply: CloudReply = serde_json::from_slice(data).map_err(|_| "invalid-model-reply")?;
    let correct = match (&reply, request) {
        (
            CloudReply::Models {
                models,
                targets,
                projects,
            },
            CloudRequest::Catalog,
        ) => {
            targets.len() + projects.len() <= 64
                && projects.iter().all(|s| valid(s) && !targets.contains(s))
                && targets.iter().all(|s| valid(s))
                && models.len() <= 256
                && models.iter().all(|s| valid(s))
        }
        (CloudReply::Result(r), req) => {
            let matches_request = match req {
                CloudRequest::Status { id } => r.id == *id,
                CloudRequest::Propose {
                    id, model, target, ..
                }
                | CloudRequest::Project {
                    id, model, target, ..
                } => {
                    r.id == *id
                        && r.model == *model
                        && r.turn == 1
                        && (if r.status == "succeeded" {
                            r.review.as_ref().is_some_and(|v| {
                                v.target == *target
                                    && v.base.is_some()
                                        == matches!(req, CloudRequest::Project { .. })
                            })
                        } else {
                            r.review.is_none()
                        })
                }
                CloudRequest::Deliver { id, digest } => {
                    r.id == *id
                        && r.review
                            .as_ref()
                            .is_some_and(|v| v.applied && v.branch.is_some() && v.digest == *digest)
                }
                CloudRequest::Apply { id, digest } | CloudRequest::Undo { id, digest } => {
                    r.id == *id
                        && r.review.as_ref().is_some_and(|v| {
                            v.passed
                                && v.base.is_none()
                                && v.digest == *digest
                                && v.applied == matches!(req, CloudRequest::Apply { .. })
                                && v.reverted == matches!(req, CloudRequest::Undo { .. })
                        })
                }
                CloudRequest::Send {
                    id, turn, model, ..
                } => r.id == *id && r.turn == *turn && r.model == *model && r.review.is_none(),
                _ => false,
            };
            matches_request
                && r.review.as_ref().is_none_or(|v| {
                    r.status == "succeeded"
                        && r.turn == 1
                        && valid(&v.target)
                        && valid_digest(&v.digest)
                        && match &v.base {
                            None => v.branch.is_none() && v.attempts.is_none(),
                            Some(base) => {
                                matches!(base.len(), 40 | 64)
                                    && base.bytes().all(|c| c.is_ascii_hexdigit())
                                    && matches!(v.attempts, Some(1 | 2))
                                    && !v.reverted
                                    && if v.applied {
                                        v.branch.as_deref()
                                            == Some(format!("phi/review-{}", r.id).as_str())
                                    } else {
                                        v.branch.is_none()
                                    }
                            }
                        }
                        && !(v.applied && v.reverted)
                        && (!(v.applied || v.reverted) || v.passed)
                })
                && valid(&r.model)
                && (1..=16).contains(&r.turn)
                && matches!(
                    r.status.as_str(),
                    "running" | "succeeded" | "failed" | "interrupted"
                )
                && (if r.status == "succeeded" {
                    r.answer
                        .as_ref()
                        .is_some_and(|a| !a.trim().is_empty() && a.len() <= 24576)
                } else {
                    r.answer.is_none() && r.usage.is_none()
                })
                && r.unknown_attempts
                    .is_none_or(|n| (1..=16).contains(&n) && r.usage.is_none())
                && r.usage.iter().chain(r.known_usage.iter()).all(|u| {
                    u.total <= 16_000_000_000 && u.input.checked_add(u.output) == Some(u.total)
                })
        }
        _ => false,
    };
    if !correct {
        return Err("invalid-model-reply".into());
    }
    Ok(reply)
}

#[tauri::command]
pub async fn remote_model(alias: String, request: CloudRequest) -> Result<CloudReply, String> {
    let allowed = match &request {
        CloudRequest::Catalog => true,
        CloudRequest::Deliver { id, digest }
        | CloudRequest::Apply { id, digest }
        | CloudRequest::Undo { id, digest } => cloud_id(id) && valid_digest(digest),
        CloudRequest::Project {
            id,
            model,
            target,
            turn,
            prompt,
            ..
        }
        | CloudRequest::Propose {
            id,
            model,
            target,
            turn,
            prompt,
        } => {
            cloud_id(id)
                && valid(model)
                && valid(target)
                && *turn == 1
                && !prompt.trim().is_empty()
                && prompt.len() <= 8192
        }
        CloudRequest::Status { id } => cloud_id(id),
        CloudRequest::Send {
            id,
            model,
            turn,
            prompt,
        } => {
            cloud_id(id)
                && valid(model)
                && (1..=16).contains(turn)
                && !prompt.trim().is_empty()
                && prompt.len() <= 8192
        }
    };
    if !valid(&alias) || !allowed {
        return Err("invalid-model-request".into());
    }
    let source = include_str!("../../../scripts/runtime_cloud.py");
    let encoded = base64::engine::general_purpose::STANDARD
        .encode(serde_json::to_vec(&request).map_err(|_| "invalid-model-request")?);
    let worker = base64::engine::general_purpose::STANDARD.encode(source);
    let payload = format!(
        "{source}\nimport base64\nWORKER_SOURCE=base64.b64decode('{worker}')\nos.umask(0o077)\n\
         print(json.dumps(serve(json.loads(base64.b64decode('{encoded}'))),ensure_ascii=False))\n"
    );
    let raw = exchange(&alias, "python3 -I -", payload.into_bytes()).await?;
    decode_cloud(&raw, &request)
}

// Expose only stable codes. SSH diagnostics may contain local paths or account names.
fn ssh_failure(stderr: &[u8]) -> &'static str {
    let text = String::from_utf8_lossy(stderr).to_ascii_lowercase();
    if text.contains("host key verification failed")
        || text.contains("remote host identification has changed")
    {
        "ssh-host-key"
    } else if text.contains("could not resolve hostname")
        || text.contains("connection refused")
        || text.contains("no route to host")
    {
        "ssh-host"
    } else if text.contains("connection timed out") {
        "ssh-timeout"
    } else if text.contains("runtime_jobs.py")
        && (text.contains("no such file") || text.contains("can't open file"))
    {
        "ssh-runtime"
    } else if text.contains("python3: command not found")
        || text.contains("python3: not found")
        || text.contains("command not found: python3")
    {
        "ssh-python"
    } else if text.contains("permission denied (") || text.contains("authentication failed") {
        "ssh-auth"
    } else {
        "ssh-failed"
    }
}

async fn exchange(alias: &str, command: &'static str, payload: Vec<u8>) -> Result<Vec<u8>, String> {
    let _slot = SLOTS.try_acquire().map_err(|_| "busy")?;
    let mut cmd = Command::new("ssh");
    cmd.args([
        "-T",
        "-oBatchMode=yes",
        "-oStrictHostKeyChecking=yes",
        "-oForwardAgent=no",
        "-oForwardX11=no",
        "-oClearAllForwardings=yes",
        "-oConnectTimeout=5",
        "--",
        alias,
        command,
    ])
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    timeout(Duration::from_secs(15), async {
        let mut child = cmd.spawn().map_err(|_| "ssh-unavailable")?;
        let mut input = child.stdin.take().ok_or("ssh-unavailable")?;
        let output = child.stdout.take().ok_or("ssh-unavailable")?;
        let mut stderr = child.stderr.take().ok_or("ssh-unavailable")?;
        let mut diagnostics = Vec::new();
        let drain = async {
            let mut chunk = [0u8; 2048];
            loop {
                let n = stderr.read(&mut chunk).await.map_err(|_| "ssh-read")?;
                if n == 0 {
                    break;
                }
                let keep = n.min(8192usize.saturating_sub(diagnostics.len()));
                diagnostics.extend_from_slice(&chunk[..keep]);
            }
            Ok::<(), String>(())
        };
        let mut data = Vec::new();
        let write_fut = async {
            input.write_all(&payload).await.map_err(|_| "ssh-write")?;
            drop(input);
            Ok::<(), String>(())
        };
        let read_fut = async {
            output
                .take(131_072)
                .read_to_end(&mut data)
                .await
                .map_err(|_| "ssh-read")?;
            Ok::<(), String>(())
        };
        let (written, read, drained) = tokio::join!(write_fut, read_fut, drain);
        read?;
        drained?;
        if data.len() >= 131_072 {
            return Err("ssh-failed".into());
        }
        if !child.wait().await.map_err(|_| "ssh-failed")?.success() {
            return Err(ssh_failure(&diagnostics).into());
        }
        written?;
        Ok(data)
    })
    .await
    .map_err(|_| "ssh-timeout")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ssh_classification_never_forwards_raw_text() {
        for (text, code) in [
            ("alice@private: Permission denied (publickey).", "ssh-auth"),
            ("Host key verification failed.", "ssh-host-key"),
            ("Could not resolve hostname private", "ssh-host"),
            (
                "python3: can't open file '/home/user/runtime_jobs.py': No such file",
                "ssh-runtime",
            ),
            ("zsh: command not found: python3", "ssh-python"),
            ("Permission denied: /private/job", "ssh-failed"),
        ] {
            assert_eq!(ssh_failure(text.as_bytes()), code)
        }
    }
    #[test]
    fn project_delivery_binds_the_branch_and_approval() {
        let digest = "b".repeat(64);
        let request = CloudRequest::Deliver {
            id: "demo".into(),
            digest: digest.clone(),
        };
        let mut data = serde_json::json!({"id":"demo","model":"example","status":"succeeded","turn":1,"answer":"diff",
            "review":{"target":"name","passed":true,"applied":true,"reverted":false,"digest":digest,"attempts":2,"base":"a".repeat(40),"branch":"phi/review-demo"}});
        assert!(decode_cloud(&serde_json::to_vec(&data).unwrap(), &request).is_ok());
        data["review"]["branch"] = serde_json::json!("main");
        assert!(decode_cloud(&serde_json::to_vec(&data).unwrap(), &request).is_err());
    }

    #[test]
    fn review_checks_digest_and_applied_state() {
        let digest = "a".repeat(64);
        let raw=serde_json::to_vec(&serde_json::json!({"id":"case","model":"demo","turn":1,"status":"succeeded",
            "answer":"diff","review":{"target":"price","passed":true,"applied":true,"reverted":false,"digest":digest}})).unwrap();
        assert!(decode_cloud(
            &raw,
            &CloudRequest::Apply {
                id: "case".into(),
                digest: digest.clone()
            }
        )
        .is_ok());
        assert!(decode_cloud(
            &raw,
            &CloudRequest::Undo {
                id: "case".into(),
                digest
            }
        )
        .is_err());
        assert!(decode_cloud(
            &raw,
            &CloudRequest::Apply {
                id: "case".into(),
                digest: "b".repeat(64)
            }
        )
        .is_err());
    }

    #[test]
    fn cloud_checks_identity_usage_and_no_credential_fields() {
        let request = CloudRequest::Status { id: "test".into() };
        let raw = r#"{"id":"test","status":"succeeded","model":"demo","turn":1,"answer":"ok","usage":{"input":10,"output":2,"total":12}}"#;
        assert!(decode_cloud(raw.as_bytes(), &request).is_ok());
        for changed in [
            raw.replace("test", "else"),
            raw.replace("12", "13"),
            raw.replace("answer", "token"),
            raw.replace("succeeded", "interrupted"),
        ] {
            assert!(decode_cloud(changed.as_bytes(), &request).is_err());
        }
        assert!(decode_cloud(
            br#"{"models":["demo"],"secret":"x"}"#,
            &CloudRequest::Catalog
        )
        .is_err());
    }

    #[tokio::test]
    #[ignore = "requires explicitly authorized Aliyun inference on PHI_QA_SSH_HOST"]
    async fn ssh_cloud_recall() {
        let host = std::env::var("PHI_QA_SSH_HOST").unwrap();
        let model = std::env::var("PHI_QA_CHAT_MODEL").unwrap();
        let CloudReply::Models { models, .. } = remote_model(host.clone(), CloudRequest::Catalog)
            .await
            .unwrap()
        else {
            panic!()
        };
        assert!(models.contains(&model));
        let id = uuid::Uuid::new_v4().simple().to_string();
        let code = &id[..10];
        for (i, prompt) in [
            format!("Remember this reference code: {code}. Reply only OK."),
            "Repeat the reference code from my previous message. Only the code.".to_owned(),
        ]
        .into_iter()
        .enumerate()
        {
            let turn = (i + 1) as u8;
            let req = || CloudRequest::Send {
                id: id.clone(),
                model: model.clone(),
                turn,
                prompt: prompt.clone(),
            };
            remote_model(host.clone(), req()).await.unwrap();
            let mut done = false;
            for _ in 0..80 {
                tokio::time::sleep(Duration::from_millis(1500)).await;
                let CloudReply::Result(row) =
                    remote_model(host.clone(), CloudRequest::Status { id: id.clone() })
                        .await
                        .unwrap()
                else {
                    panic!()
                };
                if row.status == "running" {
                    continue;
                }
                assert_eq!(row.status, "succeeded");
                assert_eq!(row.turn, turn);
                assert_eq!(row.model, model);
                assert_eq!(
                    row.answer.as_deref().unwrap().trim(),
                    if i == 0 { "OK" } else { code }
                );
                let CloudReply::Result(replay) = remote_model(host.clone(), req()).await.unwrap()
                else {
                    panic!()
                };
                assert_eq!(row.answer, replay.answer);
                let usage = row.usage.unwrap();
                assert_eq!(replay.usage.unwrap().total, usage.total);
                println!(
                    "turn {turn} replay matched, cumulative input {} output {} total {}",
                    usage.input, usage.output, usage.total
                );
                done = true;
                break;
            }
            assert!(done);
        }
    }

    #[test]
    fn flow_rejects_wrong_identity_mismatched_plan_and_false_success() {
        let raw = br#"{"version":1,"id":"one","status":"succeeded","steps":[{"job":"check","id":"a","status":"succeeded","exitCode":0}]}"#;
        assert!(decode_flow(raw, "one", &["check".into()]).is_ok());
        assert!(decode_flow(raw, "two", &[]).is_err());
        assert!(decode_flow(raw, "one", &["deploy".into()]).is_err());
        let bad = String::from_utf8_lossy(raw).replace("Code\":0", "Code\":1");
        assert!(decode_flow(bad.as_bytes(), "one", &[]).is_err());
    }

    #[tokio::test]
    #[ignore = "requires an approved self-check job on PHI_QA_SSH_HOST"]
    async fn ssh_flow_smoke() {
        let host = std::env::var("PHI_QA_SSH_HOST").unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let jobs = vec!["self-check".to_string(); 2];
        let first = remote_flow(host.clone(), "start".into(), id.clone(), jobs.clone())
            .await
            .unwrap();
        for _ in 0..15 {
            tokio::time::sleep(Duration::from_millis(300)).await;
            let reply = remote_flow(host.clone(), "status".into(), id.clone(), vec![])
                .await
                .unwrap();
            if reply.status == "succeeded" {
                let again = remote_flow(host, "start".into(), id, jobs).await.unwrap();
                assert_eq!(again.status, "succeeded");
                assert!(again
                    .steps
                    .iter()
                    .map(|s| &s.id)
                    .eq(first.steps.iter().map(|s| &s.id)));
                return;
            }
        }
        panic!("flow did not complete");
    }

    #[tokio::test]
    #[ignore = "requires PHI_QA_SSH_HOST and explicit host installation permission"]
    async fn ssh_installed_runtime_smoke() {
        let host = std::env::var("PHI_QA_SSH_HOST").expect("explicitly authorized host");
        let setup = remote_job_install(host.clone(), None, None).await.unwrap();
        println!("setup {setup:?}");
        let repeat = remote_job_install(host.clone(), None, None).await.unwrap();
        assert!(!repeat.installed && !repeat.configured);
        let catalog = remote_job_catalog(host.clone()).await.unwrap();
        assert!(catalog.contains(&"self-check".to_string()));
        // Never start a pre-existing, potentially customized job.
        if !setup.configured {
            return;
        }
        let id = uuid::Uuid::new_v4().to_string();
        let mut output = Vec::new();
        for n in 0..15 {
            let req = JobRequest {
                version: 1,
                id: id.clone(),
                job: "self-check".into(),
                action: if n == 0 { "start" } else { "status" }.into(),
                cursor: output.len() as u64,
            };
            let reply = remote_job(host.clone(), req).await.unwrap();
            output.extend(
                base64::engine::general_purpose::STANDARD
                    .decode(reply.output_base64)
                    .unwrap(),
            );
            if reply.status == "succeeded" && !reply.more {
                assert_eq!(reply.exit_code, Some(0));
                assert!(output.starts_with(b"PHI runtime v1 OK"));
                println!("remote self-check passed");
                return;
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        panic!("self-check did not finish");
    }

    #[test]
    fn ssh_catalog_rejects_commands_or_metadata() {
        assert_eq!(
            read_catalog(br#"{"version":1,"jobs":["test"]}"#).unwrap(),
            ["test"]
        );
        assert!(read_catalog(br#"{"version":1,"jobs":["invalid command"]}"#).is_err());
        assert!(read_catalog(br#"{"version":1,"jobs":[],"cwd":"hidden"}"#).is_err());
    }

    #[test]
    fn ssh_job_validates_host_identity_and_log_cursor() {
        for bad in ["", "-o", "x y", "../pc", "pc;echo", "a@pc"] {
            assert!(!valid(bad));
        }
        assert!(valid("dev-box"));
        let mut request = JobRequest {
            version: 1,
            id: "abc".into(),
            job: "check".into(),
            action: "status".into(),
            cursor: 2,
        };
        let raw=br#"{"version":1,"id":"abc","job":"check","status":"running","nextCursor":4,"cancelRequested":false,"more":false,"outputBase64":"b2s="}"#;
        assert!(decode(raw, &request).is_ok());
        request.cursor = 1;
        assert!(decode(raw, &request).is_err());
        request.cursor = 2;
        request.id = "other".into();
        assert!(decode(raw, &request).is_err());
    }
}
