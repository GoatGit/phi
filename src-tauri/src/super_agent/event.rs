//! 事件触发（R-EV）：由「发生了什么」建卡，而不是「到点了」。
//!
//! 首版两类来源：
//!
//! - **轮询**：按 `RouterSettings.event_triggers` 读 GitHub 的 PR 检查与评审状态
//!   （`pr-checks` / `pr-review`）；
//! - **webhook**：控制面的 `POST /events/webhook` 收一份通用 JSON（见
//!   [`crate::super_agent::control`]）。
//!
//! 三条硬约定：
//!
//! 1. **去重先于建卡**（R-EV-3）。同一个 PR 的同一类事件在窗口期内只建一张卡，
//!    否则一个 flaky 检查能刷出十张卡。
//! 2. **不匹配只记日志**（R-EV-4）。分支 / 标签不满足时写一条事件日志就结束，
//!    不建卡、也不报错。
//! 3. **建出来的卡走同一条调度链路**（R-EV-5）。它只是仓库里的一张普通卡片，
//!    没有旁路，所以排期、依赖、判官选人全都照旧生效。

use serde::Serialize;

use crate::super_agent::model::EventTrigger;
use crate::super_agent::store::EventOrigin;
use crate::Database;

/// 事件日志的一行（也是 `event_log` 表的读模型）。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventRecord {
    pub root: String,
    pub trigger_id: String,
    pub kind: String,
    pub fingerprint: String,
    pub task_id: Option<String>,
    pub detail: Option<String>,
    pub at: i64,
}

/// 一次事件被处理后的结论。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventOutcome {
    pub trigger_id: String,
    pub kind: String,
    /// `created`（新建了卡）/ `reused`（追加到已有未完成卡）/ `duplicate`（窗口内重复）
    /// / `skipped`（前置条件不匹配）/ `failed`。
    pub action: String,
    pub task_id: Option<String>,
    pub detail: Option<String>,
}

/// 归一化之后的一件事。轮询与 webhook 都先走成这个形状，后面只有一条处理路径。
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct IncomingEvent {
    /// PR 号；webhook 里没有就是 0。
    pub number: u64,
    /// `owner/name`。webhook 里可能给 URL，读进来先归一成同一形状（R-EV-4）。
    pub repo: String,
    pub title: String,
    pub branch: String,
    pub labels: Vec<String>,
    /// 回查链接，写进卡片正文。
    pub url: String,
    /// 一句话说清「发生了什么」，写进卡片描述。
    pub reason: String,
    /// 去重键。同一件事重复上报时它必须一样，所以只能由事件本身决定，
    /// 不能用时间戳。
    pub fingerprint: String,
}

impl IncomingEvent {
    /// 模板占位符的实际取值。
    fn values(&self) -> Vec<(&'static str, String)> {
        vec![
            ("number", self.number.to_string()),
            ("title", self.title.clone()),
            ("branch", self.branch.clone()),
            ("repo", self.repo.clone()),
            ("url", self.url.clone()),
            ("reason", self.reason.clone()),
        ]
    }
}

/// 前置条件是否满足（R-EV-4）。不满足时返回原因，调用方只记日志。
pub(crate) fn precondition(trigger: &EventTrigger, event: &IncomingEvent) -> Result<(), String> {
    // 仓库先比：一条规则配了仓库就只接这个仓库的事，别的仓库来的事件
    // 连分支都不用看（R-EV-4）。事件说不清自己属于哪个仓库时按不匹配处理：
    // 宁可不建卡，也不要把 A 仓库的 PR 建成 B 仓库的卡。
    let repo = normalize_repo(&trigger.repo);
    if !repo.is_empty() {
        let incoming = normalize_repo(&event.repo);
        if incoming.is_empty() {
            return Err("repo-unknown".into());
        }
        if incoming != repo {
            return Err(format!("repo-mismatch:{incoming}"));
        }
    }
    let branch = trigger.branch.trim();
    if !branch.is_empty() {
        // 与仓库前置条件同口径：规则指定了分支，事件说不清自己属于哪条分支时宁可不建卡，
        // 避免无分支信息的外部事件绕过分支门禁。
        let incoming = event.branch.trim();
        if incoming.is_empty() {
            log::debug!(
                "event trigger skipped: branch-unknown trigger={}",
                trigger.id
            );
            return Err("branch-unknown".into());
        }
        let matched = if let Some(prefix) = branch.strip_suffix('*') {
            incoming.starts_with(prefix)
        } else {
            incoming == branch || incoming.starts_with(&format!("{branch}/"))
        };
        if !matched {
            return Err(format!("branch-mismatch:{incoming}"));
        }
    }
    for required in &trigger.require_labels {
        let required = required.trim();
        if required.is_empty() {
            continue;
        }
        if !event
            .labels
            .iter()
            .any(|label| label.eq_ignore_ascii_case(required))
        {
            return Err(format!("label-missing:{required}"));
        }
    }
    Ok(())
}

/// 把各种写法的仓库名归一成 `owner/name` 小写形式。
///
/// webhook 里 `repository.full_name`、`https://github.com/o/n.git`、手填的
/// `o/n` 都会出现；不归一就得让人记住「这里要写成哪种」。
fn normalize_repo(raw: &str) -> String {
    let mut text = raw.trim().to_ascii_lowercase();
    for prefix in [
        "https://github.com/",
        "http://github.com/",
        "git@github.com:",
        "https://gitlab.com/",
        "http://gitlab.com/",
        "git@gitlab.com:",
    ] {
        if let Some(rest) = text.strip_prefix(prefix) {
            text = rest.to_string();
        }
    }
    if let Some(rest) = text.strip_suffix(".git") {
        text = rest.to_string();
    }
    text.trim_matches('/').to_string()
}

/// 用模板渲染标题与正文。
pub(crate) fn render(trigger: &EventTrigger, event: &IncomingEvent) -> (String, String) {
    let title = if trigger.title.trim().is_empty() {
        format!(
            "{}：{}",
            if event.number > 0 {
                format!("PR #{}", event.number)
            } else {
                trigger.kind.clone()
            },
            event.title
        )
    } else {
        apply_template(&trigger.title, event)
    };
    let mut body = apply_template(&trigger.body, event);
    if !event.url.is_empty() && !body.contains(&event.url) {
        if !body.trim().is_empty() {
            body.push_str("\n\n");
        }
        body.push_str(&format!("来源：{}", event.url));
    }
    if !event.reason.is_empty() && !body.contains(&event.reason) {
        if !body.trim().is_empty() {
            body.push_str("\n\n");
        }
        body.push_str(&format!("事件：{}", event.reason));
    }
    (title, body)
}

fn apply_template(template: &str, event: &IncomingEvent) -> String {
    let mut out = template.to_string();
    for (key, value) in event.values() {
        out = out.replace(&format!("{{{{{key}}}}}"), &value);
    }
    out
}

/// 处理一件事：去重 → 前置条件 → 复用或建卡 → 记日志。
///
/// 所有写操作都走 `tasks::repository` 那条既有路径（R-EV-5）：没有第二套建卡逻辑。
pub(crate) fn handle(
    db: &Database,
    trigger: &EventTrigger,
    event: &IncomingEvent,
    now: i64,
) -> EventOutcome {
    let outcome = |action: &str, task_id: Option<String>, detail: Option<String>| EventOutcome {
        trigger_id: trigger.id.clone(),
        kind: trigger.kind.clone(),
        action: action.into(),
        task_id,
        detail,
    };
    // 同一进程内按规范化工作区路径串行执行查重、工作树写入和记账。固定锁表避免随事件数量增长。
    use std::hash::{DefaultHasher, Hash, Hasher};
    use std::sync::Mutex;
    let canonical_root = std::path::Path::new(&trigger.root)
        .canonicalize()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| trigger.root.trim().to_string());
    static LOCKS: [Mutex<()>; 64] = [const { Mutex::new(()) }; 64];
    let mut hasher = DefaultHasher::new();
    canonical_root.hash(&mut hasher);
    let _guard = match LOCKS[hasher.finish() as usize % LOCKS.len()].lock() {
        Ok(guard) => guard,
        Err(_) => return outcome("failed", None, Some("delivery-lock-unavailable".into())),
    };
    let window = trigger.dedupe_minutes.max(0).saturating_mul(60 * 1000);
    match db.event_seen(
        &canonical_root,
        &trigger.id,
        &event.fingerprint,
        now.saturating_sub(window),
    ) {
        Ok(true) => {
            log::info!(
                "event duplicated trigger={} fingerprint={}",
                trigger.id,
                event.fingerprint
            );
            return outcome("duplicate", None, None);
        }
        Ok(false) => {}
        Err(error) => {
            log::warn!("event dedupe lookup failed trigger={}: {error}", trigger.id);
            return outcome("failed", None, Some("dedupe-unavailable".into()));
        }
    }
    let origin = EventOrigin {
        root: &canonical_root,
        trigger_id: &trigger.id,
        kind: &trigger.kind,
        fingerprint: &event.fingerprint,
    };
    if let Err(reason) = precondition(trigger, event) {
        let _ = db.record_event(origin, None, Some(&format!("skipped:{reason}")), now);
        log::info!("event skipped trigger={} reason={reason}", trigger.id);
        return outcome("skipped", None, Some(reason));
    }

    // 规则没配仓库就没有落点：建到哪个看板上都是猜。记一条而不是静默成功。
    if trigger.root.trim().is_empty() {
        let _ = db.record_event(origin, None, Some("skipped:no-root"), now);
        return outcome("skipped", None, Some("no-root".into()));
    }
    let workspace = match crate::tasks::document::open(std::path::Path::new(&trigger.root)) {
        Ok(workspace) => workspace,
        Err(error) => {
            let detail = format!("no-backlog:{error}");
            let _ = db.record_event(origin, None, Some(&detail), now);
            return outcome("failed", None, Some(detail));
        }
    };

    // 已经有同一来源的未完成卡：追加一句而不是再建一张（R-EV-2）。
    // 只有「找到了那张卡」不够——新事件说了什么必须落在卡上，否则人会以为
    // 第二次失败被吞掉了。
    if let Some(task_id) = reuse_open_card(&workspace, event) {
        let line = format!(
            "{} · {}（{}）",
            crate::tasks::document::timestamp(),
            event.reason.trim(),
            event.url.trim()
        );
        if let Err(error) = crate::tasks::repository::append_section_notes(
            &workspace,
            &task_id,
            "事件",
            &[line],
            None,
        ) {
            log::warn!("event append to open card failed task={task_id}: {error}");
            let _ = db.record_event(origin, Some(&task_id), Some("append-failed"), now);
            return outcome("failed", Some(task_id), Some(error));
        }
        let _ = db.record_event(origin, Some(&task_id), Some("reused"), now);
        return outcome("reused", Some(task_id), None);
    }

    // 列名写错时不要建出一张落在虚空里的卡：看板只认自己的列。
    let status = trigger.status.trim();
    if !status.is_empty() && !workspace.config.statuses.iter().any(|item| item == status) {
        let detail = format!(
            "skipped:unknown-status:{status}（看板上的列：{}）",
            workspace.config.statuses.join(" / ")
        );
        let _ = db.record_event(origin, None, Some(&detail), now);
        log::info!("event skipped trigger={} reason={detail}", trigger.id);
        return outcome("skipped", None, Some(detail));
    }

    let (title, body) = render(trigger, event);
    let input = crate::tasks::model::NewTask {
        title,
        description: Some(body),
        status: (!trigger.status.trim().is_empty()).then(|| trigger.status.clone()),
        assignees: (!trigger.agent.trim().is_empty())
            .then(|| vec![trigger.agent.trim().to_string()]),
        labels: (!trigger.labels.is_empty()).then(|| trigger.labels.clone()),
        ..Default::default()
    };
    match crate::tasks::repository::create(&workspace, &input) {
        Ok(detail) => {
            let _ = db.record_event(origin, Some(&detail.task.id), Some("created"), now);
            outcome("created", Some(detail.task.id), None)
        }
        Err(error) => {
            let _ = db.record_event(origin, None, Some(&format!("create-failed:{error}")), now);
            log::warn!("event card create failed trigger={}: {error}", trigger.id);
            outcome("failed", None, Some(error))
        }
    }
}

/// 找一张「同来源且没完成」的卡。判据是正文里有同一个来源链接：
/// 标题模板是可以改的，链接才是这张卡的来处。
fn reuse_open_card(
    workspace: &crate::tasks::document::Workspace,
    event: &IncomingEvent,
) -> Option<String> {
    let key = event.url.trim();
    if key.is_empty() {
        return None;
    }
    let tasks = crate::tasks::repository::list(workspace).ok()?;
    for task in tasks {
        if crate::tasks::repository::is_done_status(&task.status) {
            continue;
        }
        let Ok(detail) = crate::tasks::repository::read(workspace, &task.id) else {
            continue;
        };
        if body_mentions_link(&detail.body, key) {
            return Some(task.id);
        }
    }
    None
}

/// 正文里是否真的引用了这条链接。
///
/// 不能直接 `body.contains(link)`：`/pull/7` 是 `/pull/71` 的前缀，PR 7 的事件
/// 会因此加进 PR 71 的卡，把原因和链接写到毫不相干的卡上。所以命中之后再看
/// 紧接的那一个字符——还是数字就说明正文讲的是更长的编号，不算引用本条。
pub(crate) fn body_mentions_link(body: &str, link: &str) -> bool {
    let mut from = 0;
    while let Some(offset) = body[from..].find(link) {
        let end = from + offset + link.len();
        let next_is_number = body[end..]
            .chars()
            .next()
            .is_some_and(|value| value.is_ascii_digit());
        if !next_is_number {
            return true;
        }
        from = end;
    }
    false
}

// ------------------------------------------------------------ GitHub 轮询

/// 检查项里算「挂了」的结论。`skipped` 不算：一个被跳过的检查不该叫人去修。
const FAILED_CONCLUSIONS: &[&str] = &["failure", "timed_out", "cancelled", "action_required"];

/// 一次 PR 检查失败。
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct CheckFailure {
    pub name: String,
    pub conclusion: String,
    pub url: String,
}

/// 从 `/commits/{sha}/check-runs` 的响应里挑出失败的检查。
pub(crate) fn failed_checks(payload: &serde_json::Value) -> Vec<CheckFailure> {
    let mut out = Vec::new();
    let Some(runs) = payload
        .get("check_runs")
        .and_then(serde_json::Value::as_array)
    else {
        return out;
    };
    for run in runs {
        let conclusion = run
            .get("conclusion")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_lowercase();
        if !FAILED_CONCLUSIONS.contains(&conclusion.as_str()) {
            continue;
        }
        let name = run
            .get("name")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("检查")
            .to_string();
        let url = run
            .get("html_url")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string();
        out.push(CheckFailure {
            name,
            conclusion,
            url,
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// 一条「要求修改」的评审。
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ReviewRequest {
    pub id: u64,
    pub author: String,
    pub body: String,
}

/// 最新那条要求修改的评审。按 id 取最大，**不看数组顺序**：接口返回顺序不归我们管，
/// 靠 `last()` 碰巧对，一旦变成新的在前，就会把最旧那次当成新事件。
pub(crate) fn latest_change_request(requests: &[ReviewRequest]) -> Option<&ReviewRequest> {
    requests.iter().max_by_key(|request| request.id)
}

/// 从 `/pulls/{n}/reviews` 的响应里挑出要求修改的评审。
pub(crate) fn change_requests(payload: &serde_json::Value) -> Vec<ReviewRequest> {
    let mut out = Vec::new();
    let Some(reviews) = payload.as_array() else {
        return out;
    };
    for review in reviews {
        let state = review
            .get("state")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_uppercase();
        if state != "CHANGES_REQUESTED" {
            continue;
        }
        let id = review
            .get("id")
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(0);
        if id == 0 {
            continue;
        }
        let author = review
            .get("user")
            .and_then(|user| user.get("login"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("reviewer")
            .to_string();
        let body = review
            .get("body")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .trim()
            .chars()
            .take(400)
            .collect();
        out.push(ReviewRequest { id, author, body });
    }
    out
}

/// 一个打开的 PR。
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct PullRequest {
    pub number: u64,
    pub title: String,
    pub branch: String,
    pub sha: String,
    pub labels: Vec<String>,
    pub url: String,
}

pub(crate) fn pull_requests(payload: &serde_json::Value) -> Vec<PullRequest> {
    let mut out = Vec::new();
    let Some(items) = payload.as_array() else {
        return out;
    };
    for item in items {
        let number = item
            .get("number")
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(0);
        if number == 0 {
            continue;
        }
        let branch = item
            .get("head")
            .and_then(|head| head.get("ref"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string();
        let sha = item
            .get("head")
            .and_then(|head| head.get("sha"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string();
        let labels = item
            .get("labels")
            .and_then(serde_json::Value::as_array)
            .map(|labels| {
                labels
                    .iter()
                    .filter_map(|label| label.get("name"))
                    .filter_map(serde_json::Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        out.push(PullRequest {
            number,
            title: item
                .get("title")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string(),
            branch,
            sha,
            labels,
            url: item
                .get("html_url")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string(),
        });
    }
    out
}

fn validate_repo_slug(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let mut parts = trimmed.split('/');
    let owner = parts.next()?;
    let name = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let is_valid = |s: &str| {
        !s.is_empty()
            && s != "."
            && s != ".."
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    };
    if !is_valid(owner) || !is_valid(name) {
        return None;
    }
    Some(format!("{owner}/{name}"))
}

fn validate_github_api_base(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = url::Url::parse(trimmed).map_err(|_| "invalid-github-api-url".to_string())?;
    let host = parsed.host_str().unwrap_or_default();
    let is_loopback = host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1";
    if parsed.scheme() != "https" && !(parsed.scheme() == "http" && is_loopback) {
        return Err("insecure-github-api-url".into());
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("invalid-github-api-url".into());
    }
    Ok(trimmed.to_string())
}

/// 仓库的 `owner/name`：先看配置（严格校验防路径/查询注入），再问 git remote。
pub(crate) fn repository_slug(root: &str, configured: &str) -> Option<String> {
    let configured = configured.trim();
    if !configured.is_empty() {
        return validate_repo_slug(configured);
    }
    let dir = std::path::Path::new(root);
    let mut cmd = std::process::Command::new("git");
    cmd.arg("-C")
        .arg(dir)
        .args(["remote", "get-url", "origin"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let output = crate::super_agent::worktree::run_bounded(cmd, "git", 10).ok()?;
    if !output.status.success() {
        return None;
    }
    let url = String::from_utf8_lossy(&output.stdout).trim().to_string();
    parse_remote(&url)
}

/// `git@github.com:o/n.git` / `https://github.com/o/n.git` / `ssh://git@github.com:22/o/n.git` → `o/n`。
pub(crate) fn parse_remote(url: &str) -> Option<String> {
    let cleaned = url.trim().trim_end_matches(".git");
    let path = if let Ok(parsed) = url::Url::parse(cleaned) {
        let host = parsed.host_str()?;
        if !host.eq_ignore_ascii_case("github.com") {
            return None;
        }
        parsed.path().to_string()
    } else if let Some(rest) = cleaned.strip_prefix("git@") {
        let (host, path) = rest.split_once(':')?;
        if !host.eq_ignore_ascii_case("github.com") {
            return None;
        }
        path.to_string()
    } else {
        return None;
    };
    let parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    if parts.len() < 2 {
        return None;
    }
    let is_valid_slug_part = |s: &str| {
        !s.is_empty()
            && s != "."
            && s != ".."
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    };
    if !is_valid_slug_part(parts[0]) || !is_valid_slug_part(parts[1]) {
        return None;
    }
    Some(format!("{}/{}", parts[0], parts[1]))
}

/// GitHub 令牌：先看环境变量，再问 `gh auth token`。
///
/// 不把令牌存进设置：phi 的数据库会被备份与导出，一个能改仓库的令牌不该跟着走。
fn github_token() -> Option<String> {
    for key in ["PHI_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"] {
        if let Ok(value) = std::env::var(key) {
            if !value.trim().is_empty() {
                return Some(value.trim().to_string());
            }
        }
    }
    let mut cmd = std::process::Command::new("gh");
    cmd.env("GH_PROMPT_DISABLED", "1")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .args(["auth", "token"]);
    let output = crate::super_agent::worktree::run_bounded(cmd, "gh", 10).ok()?;
    if !output.status.success() {
        return None;
    }
    let token = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!token.is_empty()).then_some(token)
}

async fn get(
    client: &reqwest::Client,
    url: &str,
    token: &str,
) -> Result<serde_json::Value, String> {
    let response = client
        .get(url)
        .header("accept", "application/vnd.github+json")
        .header("authorization", format!("Bearer {token}"))
        .header("user-agent", "phi")
        .send()
        .await
        .map_err(|error| format!("github-request:{error}"))?;
    if !response.status().is_success() {
        return Err(format!("github-status:{}", response.status()));
    }
    response
        .json::<serde_json::Value>()
        .await
        .map_err(|error| format!("github-json:{error}"))
}

/// 轮询一轮：把每个启用的轮询触发器问一遍，命中的事件交给 [`handle`]。
///
/// 返回值是这一轮的处理结论，交给命令层展示与排障。建出来的卡不需要在这里
/// 做任何“推一把”的动作：它就是仓库里的一张普通卡片，下一轮 tick 自然会把
/// 它当候选（R-EV-5）。
pub(crate) async fn poll(
    db: &Database,
    settings: &crate::super_agent::model::RouterSettings,
) -> Vec<EventOutcome> {
    let triggers: Vec<EventTrigger> = settings
        .event_triggers
        .iter()
        .filter(|trigger| trigger.enabled && trigger.kind != "webhook")
        .cloned()
        .collect();
    if triggers.is_empty() {
        return Vec::new();
    }
    let Some(token) = github_token() else {
        log::debug!("event poll skipped: no github token");
        return Vec::new();
    };
    // 超时必须设：轮询是挂在调度节拍上的串行 await，一个挂住的连接就会让
    // 整轮 tick（包括 reconcile 与派发）一起停住，而不是少一次事件。
    let client = crate::proxy::http_client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    let mut outcomes = Vec::new();
    for trigger in triggers {
        let Some(slug) = repository_slug(&trigger.root, &trigger.repo) else {
            log::info!("event poll skipped trigger={}: no repository", trigger.id);
            continue;
        };
        if let Err(error) = poll_trigger(db, &client, &token, &slug, &trigger, &mut outcomes).await
        {
            log::warn!("event poll failed trigger={}: {error}", trigger.id);
        }
    }
    outcomes
}

async fn poll_trigger(
    db: &Database,
    client: &reqwest::Client,
    token: &str,
    slug: &str,
    trigger: &EventTrigger,
    outcomes: &mut Vec<EventOutcome>,
) -> Result<(), String> {
    let base_raw =
        std::env::var("PHI_GITHUB_API").unwrap_or_else(|_| "https://api.github.com".into());
    let base = validate_github_api_base(&base_raw)?;
    let pulls_url = format!("{base}/repos/{slug}/pulls?state=open&per_page=100");
    let open_pulls = get(client, &pulls_url, token).await?;
    for pull in pull_requests(&open_pulls) {
        let event = match trigger.kind.as_str() {
            "pr-checks" => {
                if pull.sha.is_empty() {
                    continue;
                }
                let url = format!(
                    "{base}/repos/{slug}/commits/{}/check-runs?per_page=100",
                    pull.sha
                );
                let payload = get(client, &url, token).await?;
                let failures = failed_checks(&payload);
                if failures.is_empty() {
                    continue;
                }
                // 去重键带上提交哈希：同一个提交的同一批检查重复上报算同一件事，
                // 而新推一次提交就是新的一件事。
                let names: Vec<String> = failures.iter().map(|f| f.name.clone()).collect();
                IncomingEvent {
                    number: pull.number,
                    repo: trigger.repo.clone(),
                    title: pull.title.clone(),
                    branch: pull.branch.clone(),
                    labels: pull.labels.clone(),
                    url: pull.url.clone(),
                    reason: format!(
                        "这些检查挂了：{}",
                        failures
                            .iter()
                            .map(|f| format!("{}（{}）", f.name, f.conclusion))
                            .collect::<Vec<_>>()
                            .join("、")
                    ),
                    fingerprint: format!(
                        "pr:{}:checks:{}:{}",
                        pull.number,
                        pull.sha.chars().take(12).collect::<String>(),
                        names.join(",")
                    ),
                }
            }
            "pr-review" => {
                let url = format!(
                    "{base}/repos/{slug}/pulls/{}/reviews?per_page=100",
                    pull.number
                );
                let payload = get(client, &url, token).await?;
                let requests = change_requests(&payload);
                let Some(latest) = latest_change_request(&requests) else {
                    continue;
                };
                IncomingEvent {
                    number: pull.number,
                    repo: trigger.repo.clone(),
                    title: pull.title.clone(),
                    branch: pull.branch.clone(),
                    labels: pull.labels.clone(),
                    url: pull.url.clone(),
                    reason: if latest.body.is_empty() {
                        format!("{} 要求修改", latest.author)
                    } else {
                        format!("{} 要求修改：{}", latest.author, latest.body)
                    },
                    fingerprint: format!("pr:{}:review:{}", pull.number, latest.id),
                }
            }
            other => {
                log::debug!("unknown event trigger kind={other}");
                continue;
            }
        };
        let now = crate::super_agent::store::now_ms();
        outcomes.push(handle(db, trigger, &event, now));
    }
    Ok(())
}

// ------------------------------------------------------------------ webhook

/// 把一份通用 JSON 映射成事件（R-EV-1 的第三类来源）。
///
/// 约定的字段名（都可用默认值）：`title` / `branch` / `labels` / `url` /
/// `reason` / `number` / `fingerprint`。顶层找不到时读 `data` 对象一层，
/// 这样直接把 GitHub 的 webhook 原样转过来也能用。
/// 把外部 JSON 载荷归一为 [`IncomingEvent`]，兼容 GitHub、GitLab、Linear、Sentry
/// 原生 Webhook 与通用自定义 JSON，全部汇入同一条去重与建卡链路。
pub(crate) fn from_webhook(payload: &serde_json::Value) -> Option<IncomingEvent> {
    if let Some(event) = from_gitlab_webhook(payload) {
        return Some(event);
    }
    if let Some(event) = from_linear_webhook(payload) {
        return Some(event);
    }
    if let Some(event) = from_sentry_webhook(payload) {
        return Some(event);
    }
    let object = payload
        .get("data")
        .filter(|value| value.is_object())
        .unwrap_or(payload);
    let text = |key: &str| {
        object
            .get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::to_string)
    };
    let nested = |outer: &str, inner: &str| {
        object
            .get(outer)
            .and_then(|value| value.get(inner))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string)
    };
    // 原生 GitHub 载荷把标题放在事件体里（`pull_request.title` / `issue.title`），
    // 只看顶层 `title` 会把真实的 PR 事件当成无效请求直接丢掉。
    let title = text("title")
        .or_else(|| nested("pull_request", "title"))
        .or_else(|| nested("issue", "title"))?;
    let labels = object
        .get("labels")
        .and_then(serde_json::Value::as_array)
        .map(|labels| {
            labels
                .iter()
                .filter_map(|label| {
                    label
                        .as_str()
                        .map(str::to_string)
                        .or_else(|| label.get("name")?.as_str().map(str::to_string))
                })
                .collect()
        })
        .unwrap_or_default();
    let number = object
        .get("number")
        .and_then(|value| {
            value
                .as_u64()
                .or_else(|| value.as_str().and_then(|text| text.parse().ok()))
        })
        .unwrap_or(0);
    let reason = text("reason").unwrap_or_default();
    let url = text("url")
        .or_else(|| text("html_url"))
        .or_else(|| nested("pull_request", "html_url"))
        .unwrap_or_default();
    // GitHub 把仓库放在 `repository.full_name`，也常见直接把 `repo` 塞进 payload。
    let repo = text("repo")
        .or_else(|| {
            object
                .get("repository")
                .and_then(|value| value.get("full_name"))
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default();
    let branch = text("branch")
        .or_else(|| {
            // GitHub 的 `pull_request` 事件把分支放在 `pull_request.head.ref`。
            object
                .get("pull_request")
                .and_then(|value| value.get("head"))
                .and_then(|value| value.get("ref"))
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        })
        .or_else(|| text("ref").map(|raw| short_ref(&raw)))
        .unwrap_or_default();
    // 没给指纹时按内容派生：同一个 webhook 重发两次算同一件事。
    // 派生的键里必须带上仓库与分支：通用 JSON 入口不保证有 number，两个分支上
    // 同名的事件（例如都叫「部署失败」）否则会折叠成同一条，后到的那件被当成重复
    // 直接丢掉。仓库与分支排在 number 之后，保留既有的编号前缀形态。
    let fingerprint = text("fingerprint").unwrap_or_else(|| {
        format!(
            "webhook:{}:{}:{}:{}:{}",
            number,
            repo,
            branch,
            title,
            reason.chars().take(80).collect::<String>()
        )
    });
    Some(IncomingEvent {
        number,
        repo,
        title,
        branch,
        labels,
        url,
        reason,
        fingerprint,
    })
}

/// 把 `refs/heads/dev` 这类全名缩成分支名。
///
/// GitHub 的 `push` 事件就是这么给的：直接拿去和触发器的分支前缀比、或者拼进
/// 去重指纹，`dev` 与 `refs/heads/dev` 会被当成两个分支。
fn short_ref(raw: &str) -> String {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix("refs/heads/")
        .unwrap_or(trimmed)
        .to_string()
}

/// 截断外部 webhook 的长摘要，避免单次事件正文过长污染卡片与指纹。
const WEBHOOK_REASON_LIMIT: usize = 200;

fn truncate_reason(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().count() <= WEBHOOK_REASON_LIMIT {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(WEBHOOK_REASON_LIMIT).collect();
    out.push('…');
    out
}

/// GitLab 原生 Webhook（Merge Request / Pipeline / Issue）。
fn from_gitlab_webhook(payload: &serde_json::Value) -> Option<IncomingEvent> {
    let kind = payload
        .get("object_kind")
        .and_then(serde_json::Value::as_str)?;
    let attrs = payload.get("object_attributes")?;
    let repo = payload
        .get("project")
        .and_then(|p| p.get("path_with_namespace"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_string();
    let labels: Vec<String> = payload
        .get("labels")
        .and_then(serde_json::Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    item.get("title")
                        .or_else(|| item.get("name"))
                        .and_then(serde_json::Value::as_str)
                        .or_else(|| item.as_str())
                        .map(str::to_string)
                })
                .collect()
        })
        .unwrap_or_default();

    let explicit_fp = payload
        .get("fingerprint")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);

    match kind {
        "merge_request" => {
            let title = attrs
                .get("title")
                .and_then(serde_json::Value::as_str)?
                .to_string();
            let number = attrs
                .get("iid")
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0);
            let branch = attrs
                .get("source_branch")
                .and_then(serde_json::Value::as_str)
                .map(short_ref)
                .unwrap_or_default();
            let url = attrs
                .get("url")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string();
            let action = attrs
                .get("action")
                .or_else(|| attrs.get("state"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or("merge_request");
            let reason = format!("gitlab merge_request ({action})");
            let fingerprint = explicit_fp
                .unwrap_or_else(|| format!("gitlab:mr:{repo}:{number}:{branch}:{action}"));
            Some(IncomingEvent {
                number,
                repo,
                title,
                branch,
                labels,
                url,
                reason,
                fingerprint,
            })
        }
        "pipeline" => {
            let number = attrs
                .get("id")
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0);
            let status = attrs
                .get("status")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("unknown");
            let branch = attrs
                .get("ref")
                .and_then(serde_json::Value::as_str)
                .map(short_ref)
                .unwrap_or_default();
            let url = attrs
                .get("url")
                .and_then(serde_json::Value::as_str)
                .or_else(|| {
                    payload
                        .get("project")
                        .and_then(|p| p.get("web_url"))
                        .and_then(serde_json::Value::as_str)
                })
                .unwrap_or_default()
                .to_string();
            let title = format!("Pipeline #{number} ({status})");
            let reason = format!("gitlab pipeline {status} on {branch}");
            let fingerprint = explicit_fp
                .unwrap_or_else(|| format!("gitlab:pipeline:{repo}:{branch}:{status}:{number}"));
            Some(IncomingEvent {
                number,
                repo,
                title,
                branch,
                labels,
                url,
                reason,
                fingerprint,
            })
        }
        "issue" => {
            let title = attrs
                .get("title")
                .and_then(serde_json::Value::as_str)?
                .to_string();
            let number = attrs
                .get("iid")
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0);
            let url = attrs
                .get("url")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string();
            let action = attrs
                .get("action")
                .or_else(|| attrs.get("state"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or("issue");
            let reason = format!("gitlab issue ({action})");
            let fingerprint =
                explicit_fp.unwrap_or_else(|| format!("gitlab:issue:{repo}:{number}:{action}"));
            Some(IncomingEvent {
                number,
                repo,
                title,
                branch: String::new(),
                labels,
                url,
                reason,
                fingerprint,
            })
        }
        _ => None,
    }
}

/// Linear 原生 Webhook（Issue / Comment）。
fn from_linear_webhook(payload: &serde_json::Value) -> Option<IncomingEvent> {
    let kind = payload.get("type").and_then(serde_json::Value::as_str)?;
    if !matches!(kind, "Issue" | "Comment") {
        return None;
    }
    let data = payload.get("data").filter(|v| v.is_object())?;
    let action = payload
        .get("action")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("update");
    let url = payload
        .get("url")
        .or_else(|| data.get("url"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_string();
    let repo = payload
        .get("repo")
        .or_else(|| data.get("repo"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_string();
    let explicit_fp = payload
        .get("fingerprint")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);

    match kind {
        "Issue" => {
            let raw_title = data.get("title").and_then(serde_json::Value::as_str)?;
            let identifier = data
                .get("identifier")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            let title = if identifier.is_empty() {
                raw_title.to_string()
            } else {
                format!("{identifier} {raw_title}")
            };
            let number = data
                .get("number")
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0);
            let branch = data
                .get("branchName")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string();
            let labels = data
                .get("labels")
                .and_then(serde_json::Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| {
                            item.get("name")
                                .and_then(serde_json::Value::as_str)
                                .or_else(|| item.as_str())
                                .map(str::to_string)
                        })
                        .collect()
                })
                .unwrap_or_default();
            let state = data
                .get("state")
                .and_then(|s| s.get("name"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            let reason = if state.is_empty() {
                format!("linear issue {action}")
            } else {
                format!("linear issue {action} ({state})")
            };
            let id = data
                .get("id")
                .and_then(serde_json::Value::as_str)
                .unwrap_or(identifier);
            let fingerprint =
                explicit_fp.unwrap_or_else(|| format!("linear:issue:{id}:{action}:{state}"));
            Some(IncomingEvent {
                number,
                repo,
                title,
                branch,
                labels,
                url,
                reason,
                fingerprint,
            })
        }
        "Comment" => {
            let issue = data.get("issue");
            let issue_title = issue
                .and_then(|v| v.get("title"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or("Linear Comment");
            let identifier = issue
                .and_then(|v| v.get("identifier"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            let title = if identifier.is_empty() {
                issue_title.to_string()
            } else {
                format!("{identifier} {issue_title}")
            };
            let body = data
                .get("body")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            let id = data
                .get("id")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            let reason = truncate_reason(body);
            let fingerprint =
                explicit_fp.unwrap_or_else(|| format!("linear:comment:{id}:{action}"));
            Some(IncomingEvent {
                number: 0,
                repo,
                title,
                branch: String::new(),
                labels: Vec::new(),
                url,
                reason,
                fingerprint,
            })
        }
        _ => None,
    }
}

/// Sentry 原生 Webhook（Issue Alert / Error Event）。
fn from_sentry_webhook(payload: &serde_json::Value) -> Option<IncomingEvent> {
    let issue = payload
        .get("data")
        .and_then(|d| d.get("issue"))
        .filter(|v| v.is_object());
    let event = payload.get("event").filter(|v| v.is_object());
    // 至少要有 Sentry 特征字段（data.issue.permalink 或 culprit / project_slug），避免误伤普通 JSON。
    let looks_like_sentry = issue
        .map(|i| {
            i.get("permalink").is_some() || i.get("culprit").is_some() || i.get("shortId").is_some()
        })
        .unwrap_or(false)
        || (event.is_some()
            && (payload.get("project_slug").is_some()
                || payload.get("culprit").is_some()
                || event.and_then(|e| e.get("event_id")).is_some()));
    if !looks_like_sentry {
        return None;
    }

    let title = issue
        .and_then(|i| i.get("title"))
        .or_else(|| event.and_then(|e| e.get("title")))
        .and_then(serde_json::Value::as_str)?
        .to_string();
    let url = issue
        .and_then(|i| i.get("permalink").or_else(|| i.get("web_url")))
        .or_else(|| payload.get("url"))
        .or_else(|| event.and_then(|e| e.get("web_url")))
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_string();
    let repo = payload
        .get("repo")
        .and_then(serde_json::Value::as_str)
        .or_else(|| {
            payload
                .get("project_slug")
                .and_then(serde_json::Value::as_str)
        })
        .or_else(|| {
            issue
                .and_then(|i| i.get("project"))
                .and_then(|p| p.get("slug"))
                .and_then(serde_json::Value::as_str)
        })
        .unwrap_or_default()
        .to_string();
    let level = issue
        .and_then(|i| i.get("level"))
        .or_else(|| payload.get("level"))
        .or_else(|| event.and_then(|e| e.get("level")))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("error");
    let culprit = issue
        .and_then(|i| i.get("culprit"))
        .or_else(|| payload.get("culprit"))
        .or_else(|| event.and_then(|e| e.get("culprit")))
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let reason = if culprit.is_empty() {
        format!("sentry {level}")
    } else {
        truncate_reason(&format!("sentry {level}: {culprit}"))
    };
    let mut labels = vec![level.to_string()];
    if let Some(short_id) = issue
        .and_then(|i| i.get("shortId"))
        .and_then(serde_json::Value::as_str)
    {
        labels.push(short_id.to_string());
    }
    let issue_id = issue
        .and_then(|i| i.get("id"))
        .and_then(|v| {
            v.as_str()
                .map(str::to_string)
                .or_else(|| v.as_u64().map(|n| n.to_string()))
        })
        .or_else(|| {
            event
                .and_then(|e| e.get("event_id"))
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| title.clone());
    let fingerprint = payload
        .get("fingerprint")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("sentry:{repo}:{issue_id}"));

    Some(IncomingEvent {
        number: 0,
        repo,
        title,
        branch: String::new(),
        labels,
        url,
        reason,
        fingerprint,
    })
}

/// 交付给控制面的一次处理结果。保留独立的返回类型，免得命令层去构造内部结构。
pub(crate) fn handle_for_root(
    db: &Database,
    trigger_id: &str,
    payload: &serde_json::Value,
    now: i64,
) -> Result<EventOutcome, String> {
    let settings = db.router_settings().map_err(|error| error.to_string())?;
    let trigger = settings
        .event_triggers
        .iter()
        .find(|trigger| trigger.id == trigger_id)
        .cloned()
        .ok_or_else(|| format!("unknown-trigger:{trigger_id}"))?;
    if !trigger.enabled {
        return Err("trigger-disabled".into());
    }
    let event = from_webhook(payload).ok_or_else(|| "event-invalid".to_string())?;
    Ok(handle(db, &trigger, &event, now))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn trigger() -> EventTrigger {
        EventTrigger {
            id: "t1".into(),
            root: String::new(),
            kind: "pr-checks".into(),
            enabled: true,
            repo: "o/n".into(),
            branch: "feature/*".into(),
            labels: vec!["bug".into()],
            status: String::new(),
            agent: String::new(),
            title: "修 PR #{{number}}：{{title}}".into(),
            body: "{{reason}}\n\n{{url}}".into(),
            dedupe_minutes: 60,
            require_labels: vec!["backend".into()],
        }
    }

    fn event() -> IncomingEvent {
        IncomingEvent {
            number: 12,
            repo: "o/n".into(),
            title: "坏了".into(),
            branch: "feature/login".into(),
            labels: vec!["backend".into(), "bug".into()],
            url: "https://github.com/o/n/pull/12".into(),
            reason: "ci 挂了".into(),
            fingerprint: "pr:12:checks:abc".into(),
        }
    }

    #[test]
    fn repo_gates_the_trigger_and_normalizes_urls() {
        let mut trigger = trigger();
        trigger.repo = "o/n".into();
        // 事件给的仓库写成 URL、大小写不同，都该认成同一个。
        let mut event = event();
        event.repo = "https://github.com/O/N.git".into();
        assert!(precondition(&trigger, &event).is_ok());
        // 别的仓库：连分支都不用看。
        event.repo = "other/repo".into();
        assert_eq!(
            precondition(&trigger, &event).unwrap_err(),
            "repo-mismatch:other/repo"
        );
        // 说不清自己是哪个仓库：宁可不建卡。
        event.repo = String::new();
        assert_eq!(precondition(&trigger, &event).unwrap_err(), "repo-unknown");
        // 规则没配仓库时不需要事件自报家门。
        trigger.repo = String::new();
        assert!(precondition(&trigger, &event).is_ok());
    }

    #[test]
    fn branch_prefix_and_labels_gate_the_trigger() {
        let trigger = trigger();
        assert!(precondition(&trigger, &event()).is_ok());

        let mut wrong_branch = event();
        wrong_branch.branch = "main".into();
        assert!(precondition(&trigger, &wrong_branch)
            .unwrap_err()
            .starts_with("branch-mismatch"));

        let mut missing_label = event();
        missing_label.labels = vec!["bug".into()];
        assert!(precondition(&trigger, &missing_label)
            .unwrap_err()
            .starts_with("label-missing"));

        let mut missing_branch = event();
        missing_branch.branch = String::new();
        assert_eq!(
            precondition(&trigger, &missing_branch).unwrap_err(),
            "branch-unknown"
        );
    }

    #[test]
    fn rendering_fills_the_template_and_keeps_the_source() {
        let (title, body) = render(&trigger(), &event());
        assert_eq!(title, "修 PR #12：坏了");
        assert!(body.contains("ci 挂了"));
        assert!(body.contains("https://github.com/o/n/pull/12"));
    }

    #[test]
    fn failed_checks_ignore_skipped_ones() {
        let payload = serde_json::json!({
            "check_runs": [
                {"name": "lint", "conclusion": "failure", "html_url": "u1"},
                {"name": "docs", "conclusion": "skipped"},
                {"name": "test", "conclusion": "timed_out"}
            ]
        });
        let failures = failed_checks(&payload);
        assert_eq!(failures.len(), 2);
        assert_eq!(failures[0].name, "lint");
        assert_eq!(failures[1].conclusion, "timed_out");
    }

    #[test]
    fn only_change_requests_become_events() {
        let payload = serde_json::json!([
            {"id": 1, "state": "APPROVED", "user": {"login": "a"}},
            {"id": 2, "state": "CHANGES_REQUESTED", "body": " 改一下 ", "user": {"login": "b"}}
        ]);
        let requests = change_requests(&payload);
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].author, "b");
        assert_eq!(requests[0].body, "改一下");
    }

    #[test]
    fn remotes_are_normalised_to_owner_name() {
        assert_eq!(
            parse_remote("git@github.com:o/n.git").as_deref(),
            Some("o/n")
        );
        assert_eq!(
            parse_remote("https://github.com/o/n.git").as_deref(),
            Some("o/n")
        );
        assert_eq!(parse_remote("https://gitlab.com/o/n.git"), None);
    }

    #[test]
    fn webhook_mapping_accepts_flat_and_nested_payloads() {
        let flat = serde_json::json!({"title": "挂了", "number": 3, "reason": "ci"});
        let event = from_webhook(&flat).expect("event");
        assert_eq!(event.number, 3);
        assert!(event.fingerprint.starts_with("webhook:3"));

        let nested = serde_json::json!({"data": {"title": "挂了", "branch": "dev"}});
        let event = from_webhook(&nested).expect("event");
        assert_eq!(event.branch, "dev");
        assert!(from_webhook(&serde_json::json!({"number": 1})).is_none());
    }

    /// 通用 JSON 入口不保证带 `number`：派生指纹要能区分不同分支上的同名事件，
    /// 同时同一份载荷重发仍算同一件事（R-EV-1 / R-EV-3）。
    #[test]
    fn webhook_fingerprint_separates_repo_and_branch() {
        let main = serde_json::json!({"title": "部署失败", "repo": "o/n", "branch": "main"});
        let dev = serde_json::json!({"title": "部署失败", "repo": "o/n", "branch": "dev"});
        let a = from_webhook(&main).expect("event");
        let b = from_webhook(&dev).expect("event");
        assert_ne!(a.fingerprint, b.fingerprint, "不同分支不该折叠成一条");

        let repeat = from_webhook(&main).expect("event");
        assert_eq!(
            a.fingerprint, repeat.fingerprint,
            "同一份载荷重发仍是同一件事"
        );

        let other_repo = serde_json::json!({"title": "部署失败", "repo": "o/m", "branch": "main"});
        assert_ne!(
            a.fingerprint,
            from_webhook(&other_repo).expect("event").fingerprint,
            "不同仓库不该折叠成一条"
        );
        // 显式给了指纹就原样用，不再派生。
        let explicit = serde_json::json!({"title": "部署失败", "fingerprint": "given"});
        assert_eq!(from_webhook(&explicit).expect("event").fingerprint, "given");
    }

    /// 真发过来的 GitHub 载荷分支不在顶层 `branch` 里：`push` 放 `ref`（带
    /// `refs/heads/` 前缀），`pull_request` 放 `pull_request.head.ref`。
    /// 不认这两个位置，分支就是空的——前缀门禁放过所有分支，两个分支上同名
    /// 的事件又会折叠成一条。
    #[test]
    fn github_payloads_supply_the_branch_in_their_own_shape() {
        let push = serde_json::json!({
            "title": "部署失败",
            "ref": "refs/heads/dev",
            "repository": {"full_name": "o/n"}
        });
        let event = from_webhook(&push).expect("event");
        assert_eq!(event.branch, "dev", "`refs/heads/` 前缀要去掉");

        let pull = serde_json::json!({
            "title": "检查挂了",
            "number": 7,
            "pull_request": {"head": {"ref": "feature/x"}}
        });
        assert_eq!(from_webhook(&pull).expect("event").branch, "feature/x");

        // 同一标题在两条分支上仍是两件事，且标签前缀能认出分支。
        let dev = serde_json::json!({"title": "部署失败", "ref": "refs/heads/dev"});
        let main = serde_json::json!({"title": "部署失败", "ref": "refs/heads/main"});
        let dev = from_webhook(&dev).expect("event");
        let main = from_webhook(&main).expect("event");
        assert_ne!(dev.fingerprint, main.fingerprint, "不同分支不该折叠成一条");

        // 顶层 `branch` 仍然优先，旧的平铺载荷不受影响。
        let flat =
            serde_json::json!({"title": "部署失败", "branch": "release", "ref": "refs/heads/dev"});
        assert_eq!(from_webhook(&flat).expect("event").branch, "release");
    }

    /// 真实 GitHub `pull_request` 事件：标题、分支、链接全在 `pull_request` 里。
    /// 只认顶层字段的话，它会以 `event-invalid` 被丢掉——面板上就是「什么都没发生」。
    #[test]
    fn a_native_github_pull_request_payload_is_accepted() {
        let payload = serde_json::json!({
            "action": "opened",
            "number": 42,
            "pull_request": {
                "title": "把登录改成两步",
                "html_url": "https://github.com/o/n/pull/42",
                "head": {"ref": "feature/login"}
            },
            "repository": {"full_name": "o/n"}
        });
        let event = from_webhook(&payload).expect("原生载荷要能收下");
        assert_eq!(event.title, "把登录改成两步");
        assert_eq!(event.branch, "feature/login");
        assert_eq!(event.number, 42);
        assert_eq!(event.repo, "o/n");
        assert_eq!(event.url, "https://github.com/o/n/pull/42");
    }

    #[test]
    fn gitlab_mr_and_pipeline_webhooks_are_normalized() {
        let mr = serde_json::json!({
            "object_kind": "merge_request",
            "project": {"path_with_namespace": "team/core"},
            "labels": [{"title": "backend"}],
            "object_attributes": {
                "iid": 19,
                "title": "修并发锁",
                "source_branch": "feature/lock",
                "action": "open",
                "url": "https://gitlab.com/team/core/-/merge_requests/19"
            }
        });
        let ev = from_webhook(&mr).expect("gitlab mr");
        assert_eq!(ev.repo, "team/core");
        assert_eq!(ev.number, 19);
        assert_eq!(ev.title, "修并发锁");
        assert_eq!(ev.branch, "feature/lock");
        assert_eq!(ev.labels, vec!["backend"]);
        assert!(ev.fingerprint.starts_with("gitlab:mr:team/core:19"));

        let pipe = serde_json::json!({
            "object_kind": "pipeline",
            "project": {"path_with_namespace": "team/core", "web_url": "https://gitlab.com/team/core"},
            "object_attributes": {
                "id": 88,
                "ref": "refs/heads/main",
                "status": "failed"
            }
        });
        let ev = from_webhook(&pipe).expect("gitlab pipeline");
        assert_eq!(ev.branch, "main");
        assert_eq!(ev.title, "Pipeline #88 (failed)");
        assert!(ev
            .fingerprint
            .starts_with("gitlab:pipeline:team/core:main:failed:88"));

        // GitLab URL 归一化应与 owner/name 匹配。
        let mut trig = trigger();
        trig.repo = "https://gitlab.com/team/core.git".into();
        trig.branch = "main".into();
        trig.require_labels.clear();
        assert!(precondition(&trig, &ev).is_ok());
    }

    #[test]
    fn linear_and_sentry_webhooks_are_normalized() {
        let linear = serde_json::json!({
            "action": "create",
            "type": "Issue",
            "url": "https://linear.app/acme/issue/ENG-42",
            "data": {
                "id": "lin-1",
                "identifier": "ENG-42",
                "number": 42,
                "title": "补全审阅交付",
                "branchName": "eng-42-deliver",
                "state": {"name": "Todo"},
                "labels": [{"name": "backend"}]
            }
        });
        let ev = from_webhook(&linear).expect("linear issue");
        assert_eq!(ev.title, "ENG-42 补全审阅交付");
        assert_eq!(ev.branch, "eng-42-deliver");
        assert_eq!(ev.labels, vec!["backend"]);
        assert_eq!(ev.url, "https://linear.app/acme/issue/ENG-42");
        assert!(ev.fingerprint.starts_with("linear:issue:lin-1:create"));

        let sentry = serde_json::json!({
            "action": "triggered",
            "data": {
                "issue": {
                    "id": "9912",
                    "shortId": "PHI-9A",
                    "title": "Panic in forwarder",
                    "culprit": "proxy/forwarder.rs",
                    "level": "error",
                    "permalink": "https://sentry.io/issues/9912/",
                    "project": {"slug": "phi-desktop"}
                }
            }
        });
        let ev = from_webhook(&sentry).expect("sentry issue");
        assert_eq!(ev.title, "Panic in forwarder");
        assert_eq!(ev.repo, "phi-desktop");
        assert_eq!(ev.url, "https://sentry.io/issues/9912/");
        assert!(ev.reason.contains("proxy/forwarder.rs"));
        assert!(ev.labels.contains(&"error".to_string()));
        assert_eq!(ev.fingerprint, "sentry:phi-desktop:9912");
    }
}
