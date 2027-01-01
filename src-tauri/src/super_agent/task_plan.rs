//! Lead 任务编排计划（TaskPlan）：
//! 1. **协议解析**：从 Lead Bot 回复中提取 `[[TASK_PLAN]]{...}[[/TASK_PLAN]]` 块（跳过围栏示例与内联提及）。
//! 2. **前置体检（Pre-flight）**：校验工作区、Bot 与引擎白名单、验收标准、DAG 环路、同文件并发冲突、定时表达式。
//! 3. **幂等落盘**：通过 `dedupe_key` 防止同一消息/计划重复建卡（杜绝双胞胎任务并发踩踏）。
//! 4. **上下文接力与群内门禁**：上游 `## 结果` 与 `## 产物` 自动注入下游任务卡；`gate = "group-approval"` 步骤
//!    完工后自动回群发出审批门禁卡，用户点击「同意进入下一步」后才解锁下游卡片。
//! 5. **循环流水线（Cycle）**：带排期的计划在上一轮完成后自动派生新一轮卡片，上轮未完则跳过防堆叠。

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::database::lock_conn;
use crate::error::AppError;
use crate::super_agent::control::AuditEntry;
use crate::super_agent::model::RunState;
use crate::super_agent::store::{self, RunWrite};
use crate::tasks::model::NewTask;
use crate::Database;

pub const MAX_PLAN_STEPS: usize = 12;
pub const MAX_PLAN_TITLE_CHARS: usize = 120;
pub const MAX_PLAN_SUMMARY_CHARS: usize = 600;
pub const MAX_STEP_TEXT_CHARS: usize = 1600;
pub const MAX_ACCEPTANCE_ITEMS: usize = 10;

pub const TASK_PLAN_START: &str = "[[TASK_PLAN]]";
pub const TASK_PLAN_END: &str = "[[/TASK_PLAN]]";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPlanSchedule {
    /// `interval` | `daily` | `once`
    pub kind: String,
    /// e.g. `2h`, `30m`, `09:00`, `2026-12-30 09:00`
    pub expr: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPlanStepDraft {
    pub key: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub assignee_bot_id: Option<String>,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub acceptance: Vec<String>,
    #[serde(default)]
    pub shared_files: Vec<String>,
    /// `auto` | `group-approval`
    #[serde(default = "default_gate")]
    pub gate: String,
}

fn default_gate() -> String {
    "auto".to_string()
}

fn default_mode() -> String {
    "pipeline".to_string()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPlanDraft {
    #[serde(default)]
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub summary: String,
    /// `single` | `parallel` | `pipeline` | `recurring`
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default)]
    pub workspace_root: Option<String>,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub schedule: Option<TaskPlanSchedule>,
    #[serde(default)]
    pub steps: Vec<TaskPlanStepDraft>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreflightIssue {
    /// `error` | `warning`
    pub severity: String,
    pub code: String,
    #[serde(default)]
    pub step_key: Option<String>,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPlanPreflightReport {
    pub ok: bool,
    pub issues: Vec<PreflightIssue>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPlanStepView {
    pub plan_id: String,
    pub step_key: String,
    pub step_order: i64,
    pub title: String,
    pub description: String,
    pub assignee_bot_id: Option<String>,
    pub depends_on: Vec<String>,
    pub acceptance: Vec<String>,
    pub shared_files: Vec<String>,
    pub gate: String,
    pub current_task_id: Option<String>,
    pub current_cycle: i64,
    pub gate_status: String,
    pub gate_note: Option<String>,
    pub run_state: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPlanView {
    pub id: String,
    pub dedupe_key: Option<String>,
    pub title: String,
    pub summary: String,
    pub mode: String,
    pub root: String,
    pub thread_id: Option<String>,
    pub schedule_kind: Option<String>,
    pub schedule_expr: Option<String>,
    pub status: String,
    pub cycle: i64,
    pub last_cycle_at: Option<i64>,
    pub next_cycle_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    pub steps: Vec<TaskPlanStepView>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyTaskPlanResult {
    pub plan: TaskPlanView,
    pub already_applied: bool,
    pub created_task_ids: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct PendingGateNotice {
    pub plan_id: String,
    pub plan_title: String,
    pub root: String,
    pub thread_id: String,
    pub step_key: String,
    pub step_title: String,
    pub task_id: String,
    pub cycle: i64,
    pub next_step_titles: Vec<String>,
}

/// 建表入口（供 `database::schema` v36→v37 迁移与单测直接调用）。
pub(crate) fn create_tables(conn: &rusqlite::Connection) -> Result<(), AppError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS task_plans (
            id TEXT PRIMARY KEY,
            dedupe_key TEXT UNIQUE,
            title TEXT NOT NULL,
            summary TEXT NOT NULL DEFAULT '',
            mode TEXT NOT NULL,
            root TEXT NOT NULL,
            thread_id TEXT,
            schedule_kind TEXT,
            schedule_expr TEXT,
            status TEXT NOT NULL DEFAULT 'active',
            cycle INTEGER NOT NULL DEFAULT 1,
            last_cycle_at INTEGER,
            next_cycle_at INTEGER,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS task_plan_steps (
            plan_id TEXT NOT NULL,
            step_key TEXT NOT NULL,
            step_order INTEGER NOT NULL,
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            assignee_bot_id TEXT,
            depends_on_json TEXT NOT NULL DEFAULT '[]',
            acceptance_json TEXT NOT NULL DEFAULT '[]',
            shared_files_json TEXT NOT NULL DEFAULT '[]',
            gate TEXT NOT NULL DEFAULT 'auto',
            current_task_id TEXT,
            current_cycle INTEGER NOT NULL DEFAULT 1,
            gate_status TEXT NOT NULL DEFAULT 'none',
            gate_note TEXT,
            gate_notified_task_id TEXT,
            PRIMARY KEY (plan_id, step_key)
        );
        CREATE INDEX IF NOT EXISTS idx_task_plans_status
            ON task_plans(status);
        CREATE INDEX IF NOT EXISTS idx_task_plan_steps_task
            ON task_plan_steps(current_task_id);",
    )
    .map_err(|e| AppError::Database(format!("TaskPlan create_tables: {e}")))
}

fn db_err(e: impl std::fmt::Display) -> AppError {
    AppError::Database(format!("TaskPlan: {e}"))
}

fn fenced_code_ranges(text: &str) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    let mut open_start: Option<usize> = None;
    let mut offset = 0usize;
    for raw in text.lines() {
        let line_start = offset;
        offset += raw.len();
        if text[offset..].starts_with("\r\n") {
            offset += 2;
        } else if text[offset..].starts_with('\n') {
            offset += 1;
        }
        let was_in = fence.is_some();
        let _ = crate::super_agent::model::fence_step(raw, &mut fence);
        if !was_in && fence.is_some() {
            open_start = Some(line_start);
        } else if was_in && fence.is_none() {
            if let Some(s) = open_start.take() {
                ranges.push((s, offset));
            }
        }
    }
    if let Some(s) = open_start {
        ranges.push((s, text.len()));
    }
    ranges
}

fn unwrap_fence(raw: &str) -> &str {
    let trimmed = raw.trim();
    for ch in ['`', '~'] {
        let open_len = trimmed.chars().take_while(|&c| c == ch).count();
        if open_len >= 3 {
            let close: String = std::iter::repeat_n(ch, open_len).collect();
            let rest = &trimmed[open_len..];
            let after_lang = rest
                .strip_prefix("json")
                .or_else(|| rest.strip_prefix("JSON"))
                .unwrap_or(rest)
                .trim_start();
            if let Some(inner) = after_lang.trim_end().strip_suffix(&close) {
                return inner.trim();
            }
        }
    }
    trimmed
}

/// 从 Lead Bot 回复文本中提取最后一个合法的 `[[TASK_PLAN]]{...}[[/TASK_PLAN]]` 块。
pub fn parse_task_plan_from_reply(text: &str) -> Option<TaskPlanDraft> {
    let ranges = fenced_code_ranges(text);
    let (mut search_from, mut last_valid) = (0usize, None);
    while search_from < text.len() {
        let Some(rel_start) = text[search_from..].find(TASK_PLAN_START) else {
            break;
        };
        let start = search_from + rel_start;
        if ranges.iter().any(|&(s, e)| start >= s && start < e) {
            search_from = start + TASK_PLAN_START.len();
            continue;
        }
        let body_start = start + TASK_PLAN_START.len();
        let Some(rel_end) = text[body_start..].find(TASK_PLAN_END) else {
            break;
        };
        let end_tag = body_start + rel_end;
        if let Some(rel_nested) = text[body_start..end_tag].find(TASK_PLAN_START) {
            search_from = body_start + rel_nested;
            continue;
        }
        let raw = unwrap_fence(&text[body_start..end_tag]);
        if let Ok(mut plan) = serde_json::from_str::<TaskPlanDraft>(raw) {
            if !plan.title.trim().is_empty() && !plan.steps.is_empty() {
                if plan.id.trim().is_empty() {
                    plan.id = format!("plan-{}", uuid::Uuid::new_v4().simple());
                }
                plan.steps.truncate(MAX_PLAN_STEPS);
                last_valid = Some(plan);
            }
        }
        search_from = end_tag + TASK_PLAN_END.len();
    }
    last_valid
}

fn parse_schedule_spec(
    sched: Option<&TaskPlanSchedule>,
) -> Result<Option<(String, String, crate::tasks::schedule::Spec)>, String> {
    let Some(s) = sched else {
        return Ok(None);
    };
    let kind = s.kind.trim().to_ascii_lowercase();
    let expr = s.expr.trim();
    if kind.is_empty() && expr.is_empty() {
        return Ok(None);
    }
    if expr.is_empty() {
        return Err("定时表达式不能为空".into());
    }
    let parsed = match kind.as_str() {
        "interval" => crate::tasks::schedule::parse(Some(expr), None)?,
        "daily" | "once" => crate::tasks::schedule::parse(None, Some(expr))?,
        other => return Err(format!("不支持的排期类型：{other}")),
    };
    let Some(spec) = parsed else {
        return Err(format!("无法解析排期：{expr}"));
    };
    Ok(Some((
        spec.kind.as_str().to_string(),
        expr.to_string(),
        spec,
    )))
}

fn detect_shared_files_in_text(step: &TaskPlanStepDraft) -> Vec<String> {
    let mut files: HashSet<String> = step
        .shared_files
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let combined = format!(
        "{} {} {}",
        step.title,
        step.description,
        step.acceptance.join(" ")
    );
    // 识别常见的显式相对文件路径（如 docs/IDEAS.md、src/foo.rs），做并写冲突预警。
    for token in combined.split(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '`' | '\'' | '"' | ',' | '，' | '。' | '；' | ';' | '(' | ')' | '（' | '）' | '、'
            )
    }) {
        let cleaned = token.trim_matches(|c: char| matches!(c, ':' | '：' | '[' | ']'));
        if cleaned.contains('/')
            && !cleaned.starts_with("http://")
            && !cleaned.starts_with("https://")
            && !cleaned.contains("..")
            && cleaned
                .rsplit('/')
                .next()
                .is_some_and(|name| name.contains('.') && name.len() >= 3)
        {
            files.insert(cleaned.to_string());
        }
    }
    let mut out: Vec<String> = files.into_iter().collect();
    out.sort();
    out
}

fn build_reachability(steps: &[TaskPlanStepDraft]) -> HashMap<String, HashSet<String>> {
    let deps_map: HashMap<&str, Vec<&str>> = steps
        .iter()
        .map(|s| {
            (
                s.key.trim(),
                s.depends_on.iter().map(|d| d.trim()).collect(),
            )
        })
        .collect();
    let mut reach: HashMap<String, HashSet<String>> = HashMap::new();
    for step in steps {
        let key = step.key.trim();
        let mut visited = HashSet::new();
        let mut stack: Vec<&str> = deps_map.get(key).cloned().unwrap_or_default();
        while let Some(cur) = stack.pop() {
            if visited.insert(cur.to_string()) {
                if let Some(nexts) = deps_map.get(cur) {
                    stack.extend(nexts.iter().copied());
                }
            }
        }
        reach.insert(key.to_string(), visited);
    }
    reach
}

fn topological_order(steps: &[TaskPlanStepDraft]) -> Result<Vec<usize>, String> {
    let key_to_idx: HashMap<&str, usize> = steps
        .iter()
        .enumerate()
        .map(|(i, s)| (s.key.trim(), i))
        .collect();
    let mut indeg = vec![0usize; steps.len()];
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); steps.len()];
    for (i, step) in steps.iter().enumerate() {
        let mut seen_dep = HashSet::new();
        for dep in &step.depends_on {
            let dk = dep.trim();
            if dk.is_empty() || !seen_dep.insert(dk) {
                continue;
            }
            if dk == step.key.trim() {
                return Err(format!("步骤「{}」不能依赖自己", step.title));
            }
            let Some(&di) = key_to_idx.get(dk) else {
                return Err(format!(
                    "步骤「{}」引用了不存在的前置步骤 `{dk}`",
                    step.title
                ));
            };
            adj[di].push(i);
            indeg[i] += 1;
        }
    }
    let mut queue: VecDeque<usize> = indeg
        .iter()
        .enumerate()
        .filter(|&(_, &d)| d == 0)
        .map(|(i, _)| i)
        .collect();
    let mut order = Vec::with_capacity(steps.len());
    while let Some(u) = queue.pop_front() {
        order.push(u);
        for &v in &adj[u] {
            indeg[v] -= 1;
            if indeg[v] == 0 {
                queue.push_back(v);
            }
        }
    }
    if order.len() != steps.len() {
        return Err("任务计划存在循环依赖（DAG 环路），请检查前置步骤设置".into());
    }
    Ok(order)
}

/// 前置体检：建卡前一次性校验工作区、Bot 与引擎白名单、验收标准、DAG 环路、同文件并行写入与排期。
pub fn preflight_task_plan(db: &Database, plan: &TaskPlanDraft) -> TaskPlanPreflightReport {
    let mut issues = Vec::new();
    if plan.title.trim().is_empty() {
        issues.push(PreflightIssue {
            severity: "error".into(),
            code: "empty-title".into(),
            step_key: None,
            message: "计划标题不能为空".into(),
        });
    }
    if plan.steps.is_empty() {
        issues.push(PreflightIssue {
            severity: "error".into(),
            code: "empty-steps".into(),
            step_key: None,
            message: "计划至少需要 1 个执行步骤".into(),
        });
    } else if plan.steps.len() > MAX_PLAN_STEPS {
        issues.push(PreflightIssue {
            severity: "error".into(),
            code: "too-many-steps".into(),
            step_key: None,
            message: format!("单份计划最多包含 {MAX_PLAN_STEPS} 个步骤"),
        });
    }

    // 工作区校验
    match plan
        .workspace_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        None => issues.push(PreflightIssue {
            severity: "error".into(),
            code: "missing-workspace".into(),
            step_key: None,
            message: "请先选择要落盘执行的工作区".into(),
        }),
        Some(ws) => {
            if let Err(e) = crate::bots::bridge::validate_registered_workspace(db, ws) {
                issues.push(PreflightIssue {
                    severity: "error".into(),
                    code: "invalid-workspace".into(),
                    step_key: None,
                    message: format!("工作区不可用：{e}"),
                });
            }
        }
    }

    // 排期校验
    if let Err(e) = parse_schedule_spec(plan.schedule.as_ref()) {
        issues.push(PreflightIssue {
            severity: "error".into(),
            code: "invalid-schedule".into(),
            step_key: None,
            message: e,
        });
    } else if plan.mode.eq_ignore_ascii_case("recurring") && plan.schedule.is_none() {
        issues.push(PreflightIssue {
            severity: "error".into(),
            code: "missing-schedule".into(),
            step_key: None,
            message: "周期循环计划必须填写执行排期（如 daily 09:00 或 interval 2h）".into(),
        });
    }

    // Bot & 允许引擎白名单校验（防止把未授权 Bot/引擎直接派发出去连续报错）
    let settings = crate::bots::commands::ensure_lead_bot(db)
        .ok()
        .or_else(|| db.router_settings().ok());
    let allowed_set: HashSet<String> = settings
        .as_ref()
        .map(|s| s.worker_apps.iter().cloned().collect())
        .unwrap_or_default();

    let mut seen_keys = HashSet::new();
    let mut step_files: Vec<(String, Vec<String>)> = Vec::new();
    for step in &plan.steps {
        let key = step.key.trim();
        if key.is_empty() || !seen_keys.insert(key.to_string()) {
            issues.push(PreflightIssue {
                severity: "error".into(),
                code: "duplicate-step-key".into(),
                step_key: Some(key.to_string()),
                message: format!("步骤标识 `{key}` 为空或重复"),
            });
        }
        if step.title.trim().is_empty() {
            issues.push(PreflightIssue {
                severity: "error".into(),
                code: "empty-step-title".into(),
                step_key: Some(key.to_string()),
                message: "步骤标题不能为空".into(),
            });
        }
        if step
            .acceptance
            .iter()
            .filter(|a| !a.trim().is_empty())
            .count()
            == 0
        {
            issues.push(PreflightIssue {
                severity: "warning".into(),
                code: "empty-acceptance".into(),
                step_key: Some(key.to_string()),
                message: format!("步骤「{}」未填写验收标准，建议补充后再启动", step.title),
            });
        }
        if !matches!(step.gate.as_str(), "auto" | "group-approval") {
            issues.push(PreflightIssue {
                severity: "error".into(),
                code: "invalid-gate".into(),
                step_key: Some(key.to_string()),
                message: format!("步骤「{}」的门禁类型无效：{}", step.title, step.gate),
            });
        }
        if let (Some(bot_id), Some(ref st)) = (
            step.assignee_bot_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            &settings,
        ) {
            if let Some(agent) = st.agent(bot_id) {
                if !allowed_set.is_empty() && !allowed_set.contains(&agent.id) {
                    issues.push(PreflightIssue {
                        severity: "error".into(),
                        code: "bot-not-in-allowlist".into(),
                        step_key: Some(key.to_string()),
                        message: format!(
                            "Bot「{}」({bot_id}) 不在当前路由允许派发白名单中，请先启用或更换执行 Bot",
                            agent.name
                        ),
                    });
                }
            } else {
                issues.push(PreflightIssue {
                    severity: "error".into(),
                    code: "unknown-bot".into(),
                    step_key: Some(key.to_string()),
                    message: format!("找不到指定的 Bot：`{bot_id}`"),
                });
            }
        }
        step_files.push((key.to_string(), detect_shared_files_in_text(step)));
    }

    // DAG 校验
    if let Err(e) = topological_order(&plan.steps) {
        issues.push(PreflightIssue {
            severity: "error".into(),
            code: "dag-invalid".into(),
            step_key: None,
            message: e,
        });
    } else {
        // 同文件并行写冲突预警
        let reach = build_reachability(&plan.steps);
        for i in 0..step_files.len() {
            for j in (i + 1)..step_files.len() {
                let (k1, f1) = &step_files[i];
                let (k2, f2) = &step_files[j];
                let ordered = reach.get(k1).is_some_and(|r| r.contains(k2))
                    || reach.get(k2).is_some_and(|r| r.contains(k1));
                if ordered {
                    continue;
                }
                for path in f1 {
                    if f2.contains(path) {
                        issues.push(PreflightIssue {
                            severity: "warning".into(),
                            code: "shared-file-parallel".into(),
                            step_key: Some(k2.clone()),
                            message: format!(
                                "步骤 `{k1}` 与 `{k2}` 可能同时修改 `{path}`，建议加上前置依赖串联执行以避免撞号或覆盖"
                            ),
                        });
                    }
                }
            }
        }
    }

    let ok = !issues.iter().any(|i| i.severity == "error");
    TaskPlanPreflightReport { ok, issues }
}

fn compute_dedupe_key(plan: &TaskPlanDraft, root: &str, source_message_id: Option<&str>) -> String {
    if let Some(mid) = source_message_id.map(str::trim).filter(|s| !s.is_empty()) {
        let thread = plan.thread_id.as_deref().unwrap_or("").trim();
        let pid = plan.id.trim();
        return format!("msg:{thread}:{mid}:{pid}");
    }
    if !plan.id.trim().is_empty() && plan.id.trim() != "plan-auto" {
        let thread = plan.thread_id.as_deref().unwrap_or("").trim();
        return format!("plan:{thread}:{root}:{}", plan.id.trim());
    }
    format!("auto:{root}:{}", uuid::Uuid::new_v4().simple())
}

fn normalize_plan_mode(raw: &str, has_schedule: bool, step_count: usize) -> String {
    if has_schedule {
        return "recurring".into();
    }
    match raw.trim().to_ascii_lowercase().as_str() {
        "single" | "parallel" | "pipeline" | "recurring" => raw.trim().to_ascii_lowercase(),
        _ if step_count <= 1 => "single".into(),
        _ => "pipeline".into(),
    }
}

fn next_cycle_due_ms(kind: &str, expr: &str, last_cycle_at: Option<i64>, now: i64) -> Option<i64> {
    let parsed = parse_schedule_spec(Some(&TaskPlanSchedule {
        kind: kind.to_string(),
        expr: expr.to_string(),
    }))
    .ok()??;
    let (_, _, spec) = parsed;
    if spec.spent(last_cycle_at) {
        return None;
    }
    let due = spec.due_at(last_cycle_at)?;
    if spec.kind == crate::tasks::schedule::Kind::Daily && due <= now {
        // 刚跑完今日时刻，推进到明日同一时刻
        return Some(due + 24 * 60 * 60 * 1000);
    }
    Some(due)
}

/// 原子创建一轮任务卡（供首次 apply 与后续周期 cycle 派生共用）。
fn spawn_cycle_cards(
    db: &Database,
    root: &str,
    thread_id: Option<&str>,
    plan_title: &str,
    cycle: i64,
    steps: &[TaskPlanStepDraft],
) -> Result<(HashMap<String, String>, Vec<String>), String> {
    let settings = db.router_settings().map_err(|e| e.to_string())?;
    let trigger_status = settings.trigger_status.clone();
    let workspace = crate::tasks::commands::open_or_init_in(db, root).map_err(|e| e.to_string())?;
    let hold_status = workspace
        .config
        .statuses
        .iter()
        .find(|s| s.eq_ignore_ascii_case("to do"))
        .cloned()
        .unwrap_or_else(|| "To Do".to_string());

    let order = topological_order(steps)?;
    let reach = build_reachability(steps);
    let gate_map: HashMap<&str, &str> = steps
        .iter()
        .map(|s| (s.key.trim(), s.gate.as_str()))
        .collect();

    let mut key_to_task_id: HashMap<String, String> = HashMap::new();
    let mut created_ids = Vec::new();
    let mut labels_base = vec!["from-plan".to_string(), format!("cycle:{cycle}")];
    if let Some(tid) = thread_id.filter(|s| !s.trim().is_empty()) {
        labels_base.push(format!("thread:{tid}"));
    }

    for idx in order {
        let step = &steps[idx];
        let step_key = step.key.trim().to_string();
        let deps: Vec<String> = step
            .depends_on
            .iter()
            .filter_map(|dk| key_to_task_id.get(dk.trim()).cloned())
            .collect();
        // 如果任何上游祖先带 `group-approval` 门禁，先放在 To Do 挂起，直到群内点击「同意进入下一步」才解锁进执行列。
        let gated_by_upstream = reach.get(&step_key).is_some_and(|anc| {
            anc.iter()
                .any(|a| gate_map.get(a.as_str()) == Some(&"group-approval"))
        });
        let status = if gated_by_upstream {
            hold_status.clone()
        } else {
            trigger_status.clone()
        };

        let mut body_parts = Vec::new();
        if cycle > 1 {
            body_parts.push(format!("> 所属计划：{plan_title}（第 {cycle} 轮）"));
        } else {
            body_parts.push(format!("> 所属计划：{plan_title}"));
        }
        if !step.description.trim().is_empty() {
            body_parts.push(step.description.trim().to_string());
        }
        let acceptance: Vec<String> = step
            .acceptance
            .iter()
            .map(|a| a.trim().chars().take(240).collect::<String>())
            .filter(|a| !a.is_empty())
            .take(MAX_ACCEPTANCE_ITEMS)
            .collect();
        let assignees = step
            .assignee_bot_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| vec![s.to_string()]);
        let title_prefix = if cycle > 1 {
            format!("[R{cycle}] ")
        } else {
            String::new()
        };
        let task_title: String = format!("{title_prefix}{}", step.title.trim())
            .chars()
            .take(MAX_PLAN_TITLE_CHARS)
            .collect();

        let created = crate::tasks::repository::create(
            &workspace,
            &NewTask {
                title: task_title,
                description: Some(body_parts.join("\n\n")),
                status: Some(status),
                assignees,
                labels: Some(labels_base.clone()),
                dependencies: (!deps.is_empty()).then_some(deps),
                acceptance: (!acceptance.is_empty()).then_some(acceptance),
                ..Default::default()
            },
        )?;
        let task_id = created.task.id.clone();
        if let Some(tid) = thread_id.map(str::trim).filter(|s| !s.is_empty()) {
            let _ = db.link_task_origin_thread(root, &task_id, tid);
        }
        key_to_task_id.insert(step_key, task_id.clone());
        created_ids.push(task_id);
    }

    Ok((key_to_task_id, created_ids))
}

/// 幂等应用一份经用户确认的 TaskPlan（L2：仅限确认卡触发）。
pub fn apply_task_plan(
    db: &Database,
    plan: TaskPlanDraft,
    source_message_id: Option<&str>,
) -> Result<ApplyTaskPlanResult, String> {
    let report = preflight_task_plan(db, &plan);
    if !report.ok {
        let errs: Vec<String> = report
            .issues
            .iter()
            .filter(|i| i.severity == "error")
            .map(|i| i.message.clone())
            .collect();
        return Err(errs.join("；"));
    }
    let warnings: Vec<String> = report
        .issues
        .iter()
        .filter(|i| i.severity == "warning")
        .map(|i| i.message.clone())
        .collect();

    let raw_root = plan.workspace_root.as_deref().unwrap_or_default();
    let root = crate::bots::bridge::validate_registered_workspace(db, raw_root)
        .map_err(|e| e.to_string())?;
    let dedupe_key = compute_dedupe_key(&plan, &root, source_message_id);

    // 幂等防重：同一消息/计划已落库时直接返回已有计划，绝不创建双胞胎任务。
    if let Some(existing) = get_plan_by_dedupe_key(db, &dedupe_key).map_err(|e| e.to_string())? {
        return Ok(ApplyTaskPlanResult {
            plan: existing,
            already_applied: true,
            created_task_ids: Vec::new(),
            warnings,
        });
    }

    let now = store::now_ms();
    let sched_parsed = parse_schedule_spec(plan.schedule.as_ref())?;
    let (schedule_kind, schedule_expr) = match &sched_parsed {
        Some((k, e, _)) => (Some(k.clone()), Some(e.clone())),
        None => (None, None),
    };
    let mode = normalize_plan_mode(&plan.mode, schedule_kind.is_some(), plan.steps.len());
    let plan_id = if plan.id.trim().is_empty() || plan.id.trim() == "plan-auto" {
        format!("plan-{}", uuid::Uuid::new_v4().simple())
    } else {
        plan.id.trim().to_string()
    };
    let title: String = plan
        .title
        .trim()
        .chars()
        .take(MAX_PLAN_TITLE_CHARS)
        .collect();
    let summary: String = plan
        .summary
        .trim()
        .chars()
        .take(MAX_PLAN_SUMMARY_CHARS)
        .collect();
    let thread_id = plan
        .thread_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let next_cycle_at = match (&schedule_kind, &schedule_expr) {
        (Some(k), Some(e)) => next_cycle_due_ms(k, e, Some(now), now),
        _ => None,
    };

    // 先在事务内原子预占 dedupe_key 与 plan_id，防止并发或重复 plan.id 先落盘制造孤儿卡片。
    {
        let conn = lock_conn!(db.conn);
        let insert_res = conn.execute(
            "INSERT INTO task_plans
                (id, dedupe_key, title, summary, mode, root, thread_id,
                 schedule_kind, schedule_expr, status, cycle, last_cycle_at,
                 next_cycle_at, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'applying', 1, ?10, ?11, ?12, ?13)",
            params![
                plan_id,
                dedupe_key,
                title,
                summary,
                mode,
                root,
                thread_id,
                schedule_kind,
                schedule_expr,
                now,
                next_cycle_at,
                now,
                now
            ],
        );
        if let Err(e) = insert_res {
            drop(conn);
            if let Ok(Some(existing)) = get_plan_by_dedupe_key(db, &dedupe_key) {
                return Ok(ApplyTaskPlanResult {
                    plan: existing,
                    already_applied: true,
                    created_task_ids: Vec::new(),
                    warnings,
                });
            }
            return Err(format!("TaskPlan reserve: {e}"));
        }
    }

    let (key_to_task_id, created_task_ids) =
        match spawn_cycle_cards(db, &root, thread_id.as_deref(), &title, 1, &plan.steps) {
            Ok(pair) => pair,
            Err(err) => {
                let conn = lock_conn!(db.conn);
                let _ = conn.execute("DELETE FROM task_plans WHERE id = ?1", params![plan_id]);
                return Err(err);
            }
        };

    let finalize_res = (|| -> Result<(), String> {
        let conn = lock_conn!(db.conn);
        let tx = conn
            .unchecked_transaction()
            .map_err(db_err)
            .map_err(|e| e.to_string())?;
        for (idx, step) in plan.steps.iter().enumerate() {
            let sk = step.key.trim().to_string();
            let current_task_id = key_to_task_id.get(&sk).cloned();
            let deps_json = serde_json::to_string(&step.depends_on).unwrap_or_else(|_| "[]".into());
            let acc_json = serde_json::to_string(&step.acceptance).unwrap_or_else(|_| "[]".into());
            let sf_json = serde_json::to_string(&detect_shared_files_in_text(step))
                .unwrap_or_else(|_| "[]".into());
            tx.execute(
                "INSERT INTO task_plan_steps
                    (plan_id, step_key, step_order, title, description, assignee_bot_id,
                     depends_on_json, acceptance_json, shared_files_json, gate,
                     current_task_id, current_cycle, gate_status, gate_note, gate_notified_task_id)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 1, 'none', NULL, NULL)",
                params![
                    plan_id,
                    sk,
                    idx as i64,
                    step.title
                        .trim()
                        .chars()
                        .take(MAX_PLAN_TITLE_CHARS)
                        .collect::<String>(),
                    step.description
                        .trim()
                        .chars()
                        .take(MAX_STEP_TEXT_CHARS)
                        .collect::<String>(),
                    step.assignee_bot_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty()),
                    deps_json,
                    acc_json,
                    sf_json,
                    step.gate.as_str(),
                    current_task_id,
                ],
            )
            .map_err(|e| format!("TaskPlan step insert: {e}"))?;
        }
        tx.execute(
            "UPDATE task_plans SET status = 'active', updated_at = ?1 WHERE id = ?2",
            params![now, plan_id],
        )
        .map_err(|e| format!("TaskPlan activate: {e}"))?;
        tx.commit().map_err(|e| format!("TaskPlan commit: {e}"))?;
        Ok(())
    })();
    if let Err(err) = finalize_res {
        if let Ok(ws) = crate::tasks::document::open(Path::new(&root)) {
            for tid in &created_task_ids {
                if let Ok(detail) = crate::tasks::repository::read(&ws, tid) {
                    let _ = std::fs::remove_file(ws.root.join(&detail.task.file));
                }
            }
        }
        let conn = lock_conn!(db.conn);
        let _ = conn.execute("DELETE FROM task_plans WHERE id = ?1", params![plan_id]);
        return Err(err);
    }

    let _ = db.record_control_audit(&AuditEntry {
        root: Some(root),
        task_id: created_task_ids.first().cloned(),
        caller_kind: "user".into(),
        caller_id: "task-plan-card".into(),
        tool: "plan.apply".into(),
        summary: format!("启动任务计划「{title}」（{} 步，{mode}）", plan.steps.len()),
        ok: true,
        error: None,
        at: now,
    });

    let view = get_plan(db, &plan_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "plan-not-found-after-insert".to_string())?;
    Ok(ApplyTaskPlanResult {
        plan: view,
        already_applied: false,
        created_task_ids,
        warnings,
    })
}

fn load_steps_for_plan(
    conn: &rusqlite::Connection,
    plan_id: &str,
    root: &str,
) -> Result<Vec<TaskPlanStepView>, AppError> {
    let mut stmt = conn
        .prepare(
            "SELECT s.plan_id, s.step_key, s.step_order, s.title, s.description,
                    s.assignee_bot_id, s.depends_on_json, s.acceptance_json,
                    s.shared_files_json, s.gate, s.current_task_id, s.current_cycle,
                    s.gate_status, s.gate_note, r.state
             FROM task_plan_steps s
             LEFT JOIN router_task_runs r
               ON r.root = ?2 AND r.task_id = s.current_task_id
             WHERE s.plan_id = ?1
             ORDER BY s.step_order ASC",
        )
        .map_err(db_err)?;
    let rows = stmt
        .query_map(params![plan_id, root], |row| {
            let deps_raw: String = row.get(6)?;
            let acc_raw: String = row.get(7)?;
            let sf_raw: String = row.get(8)?;
            Ok(TaskPlanStepView {
                plan_id: row.get(0)?,
                step_key: row.get(1)?,
                step_order: row.get(2)?,
                title: row.get(3)?,
                description: row.get(4)?,
                assignee_bot_id: row.get(5)?,
                depends_on: serde_json::from_str(&deps_raw).unwrap_or_default(),
                acceptance: serde_json::from_str(&acc_raw).unwrap_or_default(),
                shared_files: serde_json::from_str(&sf_raw).unwrap_or_default(),
                gate: row.get(9)?,
                current_task_id: row.get(10)?,
                current_cycle: row.get(11)?,
                gate_status: row.get(12)?,
                gate_note: row.get(13)?,
                run_state: row.get(14)?,
            })
        })
        .map_err(db_err)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(db_err)
}

pub fn get_plan(db: &Database, plan_id: &str) -> Result<Option<TaskPlanView>, AppError> {
    let conn = lock_conn!(db.conn);
    conn.query_row(
        "SELECT id, dedupe_key, title, summary, mode, root, thread_id,
                schedule_kind, schedule_expr, status, cycle, last_cycle_at,
                next_cycle_at, created_at, updated_at
         FROM task_plans WHERE id = ?1",
        params![plan_id],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, Option<String>>(7)?,
                row.get::<_, Option<String>>(8)?,
                row.get::<_, String>(9)?,
                row.get::<_, i64>(10)?,
                row.get::<_, Option<i64>>(11)?,
                row.get::<_, Option<i64>>(12)?,
                row.get::<_, i64>(13)?,
                row.get::<_, i64>(14)?,
            ))
        },
    )
    .optional()
    .map_err(db_err)?
    .map(|t| {
        let steps = load_steps_for_plan(&conn, &t.0, &t.5)?;
        Ok(TaskPlanView {
            id: t.0,
            dedupe_key: t.1,
            title: t.2,
            summary: t.3,
            mode: t.4,
            root: t.5,
            thread_id: t.6,
            schedule_kind: t.7,
            schedule_expr: t.8,
            status: t.9,
            cycle: t.10,
            last_cycle_at: t.11,
            next_cycle_at: t.12,
            created_at: t.13,
            updated_at: t.14,
            steps,
        })
    })
    .transpose()
}

pub fn get_plan_by_dedupe_key(
    db: &Database,
    dedupe_key: &str,
) -> Result<Option<TaskPlanView>, AppError> {
    let id: Option<String> = {
        let conn = lock_conn!(db.conn);
        conn.query_row(
            "SELECT id FROM task_plans WHERE dedupe_key = ?1",
            params![dedupe_key],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_err)?
    };
    match id {
        Some(id) => get_plan(db, &id),
        None => Ok(None),
    }
}

pub fn list_plans(db: &Database, thread_id: Option<&str>) -> Result<Vec<TaskPlanView>, AppError> {
    let ids: Vec<String> = {
        let conn = lock_conn!(db.conn);
        if let Some(tid) = thread_id.map(str::trim).filter(|s| !s.is_empty()) {
            let mut stmt = conn
                .prepare("SELECT id FROM task_plans WHERE thread_id = ?1 ORDER BY updated_at DESC")
                .map_err(db_err)?;
            let rows = stmt.query_map(params![tid], |r| r.get(0)).map_err(db_err)?;
            rows.collect::<Result<Vec<_>, _>>().map_err(db_err)?
        } else {
            let mut stmt = conn
                .prepare("SELECT id FROM task_plans ORDER BY updated_at DESC LIMIT 100")
                .map_err(db_err)?;
            let rows = stmt.query_map([], |r| r.get(0)).map_err(db_err)?;
            rows.collect::<Result<Vec<_>, _>>().map_err(db_err)?
        }
    };
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        if let Some(p) = get_plan(db, &id)? {
            out.push(p);
        }
    }
    Ok(out)
}

/// 当上游步骤完成时，把它的 `## 结果` 与 `## 产物` 追加到下游步骤卡片正文里。
fn inject_upstream_handoff(
    root: &str,
    upstream_task_id: &str,
    upstream_title: &str,
    downstream_task_id: &str,
    approval_note: Option<&str>,
) {
    let Ok(workspace) = crate::tasks::document::open(Path::new(root)) else {
        return;
    };
    let Ok(up_detail) = crate::tasks::repository::read(&workspace, upstream_task_id) else {
        return;
    };
    let Ok(down_detail) = crate::tasks::repository::read(&workspace, downstream_task_id) else {
        return;
    };
    let marker = format!("来自上游 `{upstream_task_id}`");
    if down_detail.body.contains(&marker) {
        return;
    }
    let mut lines = Vec::new();
    let outcome = up_detail
        .outcome
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("（上游未填写 ## 结果）");
    let clipped_outcome: String = outcome.chars().take(1200).collect();
    lines.push(format!("{marker}（{upstream_title}）：{clipped_outcome}"));
    let arts = crate::tasks::result::artifacts(&up_detail.body);
    if !arts.is_empty() {
        let art_summary: Vec<String> = arts
            .into_iter()
            .take(6)
            .map(|a| format!("`{}`", a.path))
            .collect();
        lines.push(format!("上游产物：{}", art_summary.join("、")));
    }
    let _ = crate::tasks::repository::append_section_notes(
        &workspace,
        downstream_task_id,
        "上游交接摘要",
        &lines,
        None,
    );
    if let Some(note) = approval_note.map(str::trim).filter(|s| !s.is_empty()) {
        let _ = crate::tasks::repository::append_section_notes(
            &workspace,
            downstream_task_id,
            "群内审批意见",
            &[format!("针对 `{upstream_task_id}`：{note}")],
            None,
        );
    }
}

/// 当任务进入 `done` 时同步所属计划状态：
/// - 若为 `auto` 步骤：自动将 `## 结果` 注入直接下游卡片；
/// - 若为 `group-approval` 步骤：标记 `awaiting` 并返回待发到群内的审批门禁卡；
/// - 若非周期计划的所有步骤已 `Done`：把计划标为 `completed`。
pub fn sync_plan_on_task_done(
    db: &Database,
    root: &str,
    task_id: &str,
) -> Option<PendingGateNotice> {
    let plan_step: Option<(String, String, String, i64)> = {
        let conn = db.conn.lock().ok()?;
        conn.query_row(
            "SELECT s.plan_id, s.step_key, s.gate, s.current_cycle
             FROM task_plan_steps s
             JOIN task_plans p ON p.id = s.plan_id
             WHERE p.root = ?1 AND s.current_task_id = ?2 AND p.status = 'active'",
            params![root, task_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .ok()
        .flatten()
    };
    let (plan_id, step_key, gate, cycle) = plan_step?;
    let plan = get_plan(db, &plan_id).ok().flatten()?;
    let cur_step = plan.steps.iter().find(|s| s.step_key == step_key)?;

    // 找出直接依赖本步骤的下游步骤
    let direct_downstreams: Vec<&TaskPlanStepView> = plan
        .steps
        .iter()
        .filter(|s| s.depends_on.iter().any(|d| d.trim() == step_key))
        .collect();

    // 非周期计划：检查是否全部完成
    let all_done = plan.steps.iter().all(|s| {
        s.current_task_id.as_deref() == Some(task_id) || s.run_state.as_deref() == Some("done")
    });
    if all_done && plan.schedule_kind.is_none() {
        if let Ok(conn) = db.conn.lock() {
            let _ = conn.execute(
                "UPDATE task_plans SET status = 'completed', updated_at = ?2 WHERE id = ?1",
                params![plan_id, store::now_ms()],
            );
        }
    }

    if gate == "group-approval" && !direct_downstreams.is_empty() {
        let should_notify = {
            let conn = db.conn.lock().ok()?;
            let notified: Option<String> = conn
                .query_row(
                    "SELECT gate_notified_task_id FROM task_plan_steps WHERE plan_id = ?1 AND step_key = ?2",
                    params![plan_id, step_key],
                    |r| r.get(0),
                )
                .optional()
                .ok()
                .flatten()
                .flatten();
            if notified.as_deref() == Some(task_id) {
                false
            } else {
                let _ = conn.execute(
                    "UPDATE task_plan_steps
                     SET gate_status = 'awaiting', gate_notified_task_id = ?3
                     WHERE plan_id = ?1 AND step_key = ?2",
                    params![plan_id, step_key, task_id],
                );
                true
            }
        };
        if should_notify {
            if let Some(tid) = plan.thread_id.clone() {
                return Some(PendingGateNotice {
                    plan_id,
                    plan_title: plan.title,
                    root: plan.root,
                    thread_id: tid,
                    step_key,
                    step_title: cur_step.title.clone(),
                    task_id: task_id.to_string(),
                    cycle,
                    next_step_titles: direct_downstreams.iter().map(|s| s.title.clone()).collect(),
                });
            }
        }
        return None;
    }

    // auto 模式：把本步结果自动注入直接下游任务卡正文
    for ds in direct_downstreams {
        if let Some(down_tid) = ds.current_task_id.as_deref() {
            inject_upstream_handoff(&plan.root, task_id, &cur_step.title, down_tid, None);
        }
    }
    None
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum GateAction {
    Approve,
    Reject,
    CancelCycle,
}

/// 解决群内人工门禁：`approve` 解锁下游、`reject` 带意见返工本步、`cancel-cycle` 终止本轮。
pub fn resolve_gate(
    db: &Database,
    plan_id: &str,
    step_key: &str,
    action: GateAction,
    note: Option<&str>,
) -> Result<TaskPlanView, String> {
    let plan = get_plan(db, plan_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "plan-not-found".to_string())?;
    let cur_step = plan
        .steps
        .iter()
        .find(|s| s.step_key == step_key)
        .ok_or_else(|| "step-not-found".to_string())?;
    let task_id = cur_step
        .current_task_id
        .as_deref()
        .ok_or_else(|| "step-has-no-active-task".to_string())?;
    let now = store::now_ms();
    let clean_note = note.map(str::trim).filter(|s| !s.is_empty());
    let settings = db.router_settings().map_err(|e| e.to_string())?;
    let workspace = crate::tasks::document::open(Path::new(&plan.root))?;

    match action {
        GateAction::Approve => {
            {
                let conn = lock_conn!(db.conn);
                conn.execute(
                    "UPDATE task_plan_steps
                     SET gate_status = 'approved', gate_note = ?3
                     WHERE plan_id = ?1 AND step_key = ?2",
                    params![plan_id, step_key, clean_note],
                )
                .map_err(|e| e.to_string())?;
                conn.execute(
                    "UPDATE task_plans SET updated_at = ?2 WHERE id = ?1",
                    params![plan_id, now],
                )
                .map_err(|e| e.to_string())?;
            }
            // 解锁直接下游：注入交接摘要与群内审批意见，并把卡片移入执行列。
            for ds in plan
                .steps
                .iter()
                .filter(|s| s.depends_on.iter().any(|d| d.trim() == step_key))
            {
                let Some(down_tid) = ds.current_task_id.as_deref() else {
                    continue;
                };
                inject_upstream_handoff(&plan.root, task_id, &cur_step.title, down_tid, clean_note);
                // 仅当该下游所有前置的 group-approval 门禁都已通过时才挪进执行列。
                let updated_plan = get_plan(db, plan_id).map_err(|e| e.to_string())?;
                let all_gates_ok = updated_plan.as_ref().is_some_and(|p| {
                    ds.depends_on.iter().all(|dep_key| {
                        p.steps
                            .iter()
                            .find(|s| &s.step_key == dep_key)
                            .is_some_and(|up| {
                                up.gate != "group-approval" || up.gate_status == "approved"
                            })
                    })
                });
                if all_gates_ok {
                    if let Ok(detail) = crate::tasks::repository::read(&workspace, down_tid) {
                        if detail.task.status != settings.trigger_status
                            && !crate::super_agent::prefilter::done_status(&detail.task.status)
                        {
                            let _ = crate::tasks::repository::set_status(
                                &workspace,
                                down_tid,
                                &settings.trigger_status,
                                &detail.task.fingerprint,
                            );
                        }
                    }
                }
            }
        }
        GateAction::Reject => {
            {
                let conn = lock_conn!(db.conn);
                conn.execute(
                    "UPDATE task_plan_steps
                     SET gate_status = 'rejected', gate_note = ?3, gate_notified_task_id = NULL
                     WHERE plan_id = ?1 AND step_key = ?2",
                    params![plan_id, step_key, clean_note],
                )
                .map_err(|e| e.to_string())?;
                conn.execute(
                    "UPDATE task_plans SET updated_at = ?2 WHERE id = ?1",
                    params![plan_id, now],
                )
                .map_err(|e| e.to_string())?;
            }
            if let Some(feedback) = clean_note {
                let _ = crate::tasks::repository::append_section_notes(
                    &workspace,
                    task_id,
                    "返工意见",
                    &[feedback.to_string()],
                    None,
                );
            }
            if let Ok(detail) = crate::tasks::repository::read(&workspace, task_id) {
                let _ = crate::tasks::repository::set_status(
                    &workspace,
                    task_id,
                    &settings.trigger_status,
                    &detail.task.fingerprint,
                );
            }
            let existing_run = db.router_run(&plan.root, task_id).ok().flatten();
            let _ = db.put_router_run(
                &plan.root,
                task_id,
                RunWrite {
                    state: RunState::Queued,
                    worker_app: existing_run.as_ref().and_then(|r| r.worker_app.as_deref()),
                    session_id: None,
                    attempts: 0,
                    detail: Some("群内门禁驳回，按意见返工"),
                    card_fingerprint: None,
                    shadow: false,
                },
                now,
            );
            let _ = db.release_router_lease(&plan.root, task_id);
        }
        GateAction::CancelCycle => {
            let conn = lock_conn!(db.conn);
            conn.execute(
                "UPDATE task_plan_steps
                 SET gate_status = 'rejected', gate_note = ?3
                 WHERE plan_id = ?1 AND step_key = ?2",
                params![plan_id, step_key, clean_note.or(Some("已终止本轮"))],
            )
            .map_err(|e| e.to_string())?;
            if plan.schedule_kind.is_none() {
                conn.execute(
                    "UPDATE task_plans SET status = 'cancelled', updated_at = ?2 WHERE id = ?1",
                    params![plan_id, now],
                )
                .map_err(|e| e.to_string())?;
            } else {
                conn.execute(
                    "UPDATE task_plans SET updated_at = ?2 WHERE id = ?1",
                    params![plan_id, now],
                )
                .map_err(|e| e.to_string())?;
            }
        }
    }

    let _ = db.record_control_audit(&AuditEntry {
        root: Some(plan.root),
        task_id: Some(task_id.to_string()),
        caller_kind: "user".into(),
        caller_id: "plan-gate-card".into(),
        tool: "plan.resolve_gate".into(),
        summary: format!(
            "计划「{}」步骤「{}」门禁：{:?}",
            plan.title, cur_step.title, action
        ),
        ok: true,
        error: None,
        at: now,
    });

    get_plan(db, plan_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "plan-not-found".to_string())
}

pub fn set_plan_status(db: &Database, plan_id: &str, status: &str) -> Result<TaskPlanView, String> {
    if !matches!(status, "active" | "paused" | "cancelled" | "completed") {
        return Err(format!("无效计划状态：{status}"));
    }
    let now = store::now_ms();
    let changed = {
        let conn = lock_conn!(db.conn);
        conn.execute(
            "UPDATE task_plans SET status = ?2, updated_at = ?3 WHERE id = ?1",
            params![plan_id, status, now],
        )
        .map_err(|e| e.to_string())?
    };
    if changed == 0 {
        return Err("plan-not-found".into());
    }
    get_plan(db, plan_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "plan-not-found".to_string())
}

pub fn update_plan_schedule(
    db: &Database,
    plan_id: &str,
    schedule: Option<TaskPlanSchedule>,
) -> Result<TaskPlanView, String> {
    let parsed = parse_schedule_spec(schedule.as_ref())?;
    let now = store::now_ms();
    let (sk, se, next_at) = match parsed {
        Some((k, e, _)) => {
            let due = next_cycle_due_ms(&k, &e, Some(now), now);
            (Some(k), Some(e), due)
        }
        None => (None, None, None),
    };
    let mode = if sk.is_some() {
        "recurring"
    } else {
        "pipeline"
    };
    let changed = {
        let conn = lock_conn!(db.conn);
        conn.execute(
            "UPDATE task_plans
             SET schedule_kind = ?2, schedule_expr = ?3, next_cycle_at = ?4, mode = ?5, updated_at = ?6
             WHERE id = ?1",
            params![plan_id, sk, se, next_at, mode, now],
        )
        .map_err(|e| e.to_string())?
    };
    if changed == 0 {
        return Err("plan-not-found".into());
    }
    get_plan(db, plan_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "plan-not-found".to_string())
}

/// 派生新一轮循环任务卡（供定时器 `advance_task_plans` 与手动「立即跑一轮」共用）。
pub fn trigger_next_cycle(db: &Database, plan_id: &str, now: i64) -> Result<TaskPlanView, String> {
    let plan = get_plan(db, plan_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "plan-not-found".to_string())?;
    let drafts: Vec<TaskPlanStepDraft> = plan
        .steps
        .iter()
        .map(|s| TaskPlanStepDraft {
            key: s.step_key.clone(),
            title: s.title.clone(),
            description: s.description.clone(),
            assignee_bot_id: s.assignee_bot_id.clone(),
            depends_on: s.depends_on.clone(),
            acceptance: s.acceptance.clone(),
            shared_files: s.shared_files.clone(),
            gate: s.gate.clone(),
        })
        .collect();
    let next_cycle = plan.cycle + 1;
    let (key_to_task_id, _) = spawn_cycle_cards(
        db,
        &plan.root,
        plan.thread_id.as_deref(),
        &plan.title,
        next_cycle,
        &drafts,
    )?;

    let (next_status, next_due) = match (&plan.schedule_kind, &plan.schedule_expr) {
        (Some(k), Some(e)) => {
            if k == "once" {
                ("completed", None)
            } else {
                ("active", next_cycle_due_ms(k, e, Some(now), now))
            }
        }
        _ => (plan.status.as_str(), None),
    };

    {
        let conn = lock_conn!(db.conn);
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE task_plans
             SET cycle = ?2, last_cycle_at = ?3, next_cycle_at = ?4, status = ?5, updated_at = ?3
             WHERE id = ?1",
            params![plan_id, next_cycle, now, next_due, next_status],
        )
        .map_err(|e| e.to_string())?;
        for (sk, tid) in key_to_task_id {
            tx.execute(
                "UPDATE task_plan_steps
                 SET current_task_id = ?3, current_cycle = ?4, gate_status = 'none',
                     gate_note = NULL, gate_notified_task_id = NULL
                 WHERE plan_id = ?1 AND step_key = ?2",
                params![plan_id, sk, tid, next_cycle],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
    }

    get_plan(db, plan_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "plan-not-found".to_string())
}

/// 巡检周期循环推进（含「上轮未完不堆叠」护栏）。
pub(crate) fn advance_task_plans(db: &Database, now: i64, degraded: &mut Vec<String>) -> bool {
    let Ok(plans) = list_plans(db, None) else {
        return false;
    };
    let mut spawned = false;
    for plan in plans {
        if plan.status != "active" {
            continue;
        }
        let (Some(sk), Some(se)) = (plan.schedule_kind.as_deref(), plan.schedule_expr.as_deref())
        else {
            continue;
        };
        let due = match plan.next_cycle_at {
            Some(at) => at,
            None => match next_cycle_due_ms(sk, se, plan.last_cycle_at, now) {
                Some(at) => {
                    if let Ok(conn) = db.conn.lock() {
                        let _ = conn.execute(
                            "UPDATE task_plans SET next_cycle_at = ?2 WHERE id = ?1",
                            params![plan.id, at],
                        );
                    }
                    at
                }
                None => continue,
            },
        };
        if due > now {
            continue;
        }
        // 上轮未完不堆叠：任何步骤仍在排队/运行/等你确认/等待门禁审批时，本轮延后。
        let busy = plan.steps.iter().any(|s| {
            s.gate_status == "awaiting"
                || matches!(
                    s.run_state.as_deref(),
                    Some("queued" | "dispatched" | "working" | "needs-you")
                )
        });
        if busy {
            degraded.push(format!("plan-cycle-busy:{}", plan.id));
            continue;
        }
        match trigger_next_cycle(db, &plan.id, now) {
            Ok(_) => {
                spawned = true;
                degraded.push(format!("plan-cycle-started:{}:{}", plan.id, plan.cycle + 1));
            }
            Err(err) => {
                log::warn!("task plan cycle trigger failed plan={}: {err}", plan.id);
                degraded.push(format!("plan-cycle-failed:{}", plan.id));
            }
        }
    }
    spawned
}

/// 构造注入给 Lead Bot 的 `[[TASK_PLAN]]` 协议提示段（单聊与群聊共用）。
pub(crate) fn compose_task_plan_lead_prompt(
    db: &Database,
    workspace_root: Option<&str>,
    thread_id: Option<&str>,
) -> String {
    let settings = crate::bots::commands::ensure_lead_bot(db)
        .ok()
        .or_else(|| db.router_settings().ok());
    let bots_desc: Vec<String> = settings
        .as_ref()
        .map(|s| {
            s.agents
                .iter()
                .map(|a| {
                    let allowed = if s.worker_apps.is_empty() || s.worker_apps.contains(&a.id) {
                        "可派发"
                    } else {
                        "未在白名单"
                    };
                    format!("{}（id: {}，{}）", a.name, a.id, allowed)
                })
                .collect()
        })
        .unwrap_or_default();
    let bot_block = if bots_desc.is_empty() {
        "- lead".to_string()
    } else {
        bots_desc.join("、")
    };
    let ws_val = workspace_root
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("\"{s}\""))
        .unwrap_or_else(|| "null".to_string());
    let tid_val = thread_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("\"{s}\""))
        .unwrap_or_else(|| "null".to_string());

    format!(
        "\n\n[PHI 任务编排计划协议（TaskPlan）]\n\
收到用户问题时，**先用 2~3 句直接回答问题**；只有当问题确实需要派发执行（单任务、并行任务、多步接力、或定时/周期循环监控）时，\
才在回复末尾附带一个合法的 `[[TASK_PLAN]]...[[/TASK_PLAN]]` JSON 块。\
纯问答/闲聊/概念解释**不要**输出 `[[TASK_PLAN]]`。\n\
客户端会自动将其渲染为可编辑的「任务计划确认卡」；用户点确认前不会建卡偷跑。\n\
\n\
当前可选执行 Bot（优先选「可派发」成员）：{bot_block}\n\
当前挂载工作区：`{ws_val}`，当前会话 ID：`{tid_val}`\n\
\n\
JSON 格式示例（支持 `single` / `parallel` / `pipeline` / `recurring`）：\n\
[[TASK_PLAN]]\n\
{{\"id\":\"plan-auto\",\"title\":\"每日社区洞察与需求入池\",\"summary\":\"定时调研 → 群内评估拍板 → 写入 docs/IDEAS.md\",\"mode\":\"recurring\",\"workspaceRoot\":{ws_val},\"threadId\":{tid_val},\"schedule\":{{\"kind\":\"daily\",\"expr\":\"09:00\"}},\"steps\":[{{\"key\":\"s1\",\"title\":\"采集社区最新动态\",\"description\":\"整理新增功能点与高频诉求，附来源链接\",\"assigneeBotId\":\"lead\",\"dependsOn\":[],\"acceptance\":[\"输出增量摘要与来源\",\"去重跳过已记录条目\"],\"sharedFiles\":[],\"gate\":\"auto\"}},{{\"key\":\"s2\",\"title\":\"评估筛选并回群确认\",\"description\":\"对照当前项目筛选 ≤5 条候选需求\",\"assigneeBotId\":\"lead\",\"dependsOn\":[\"s1\"],\"acceptance\":[\"每条含价值与优先级\"],\"sharedFiles\":[],\"gate\":\"group-approval\"}},{{\"key\":\"s3\",\"title\":\"写入 docs/IDEAS.md\",\"description\":\"按项目规范追加已确认条目并更新统计\",\"assigneeBotId\":\"lead\",\"dependsOn\":[\"s2\"],\"acceptance\":[\"docs/IDEAS.md 更新完整\"],\"sharedFiles\":[\"docs/IDEAS.md\"],\"gate\":\"auto\"}}]}}\n\
[[/TASK_PLAN]]\n\
规则：\n\
- 每个步骤必须提供清晰的 `acceptance`（验收标准）；\n\
- 如果多个步骤都会改动同一个文件（如 `docs/IDEAS.md`），必须用 `dependsOn` 串联，避免并发冲突；\n\
- 需要人类在中间拍板/审核的节点把 `gate` 设为 `\"group-approval\"`，其余设为 `\"auto\"`；\n\
- `schedule` 支持 `interval`（如 `2h` / `30m`）、`daily`（如 `09:00`）、`once`（如 `2026-12-30 09:00`），非定时任务填 `null`；\n\
- 绝不要编造不存在的 Bot id。"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup_workspace() -> (tempfile::TempDir, String, Database) {
        let dir = tempfile::tempdir().unwrap();
        let ws = crate::tasks::document::initialize(dir.path(), "phi").unwrap();
        let root = ws.root.to_string_lossy().into_owned();
        let db = Database::memory().unwrap();
        db.add_task_workspace(&root).unwrap();
        let mut settings = crate::bots::commands::ensure_lead_bot(&db).unwrap();
        settings.worker_apps = settings.agents.iter().map(|a| a.id.clone()).collect();
        db.save_router_settings(&settings).unwrap();
        (dir, root, db)
    }

    fn sample_pipeline(root: &str) -> TaskPlanDraft {
        TaskPlanDraft {
            id: "plan-test-1".into(),
            title: "每日社区洞察".into(),
            summary: "采集 → 群内确认 → 写入 IDEAS".into(),
            mode: "recurring".into(),
            workspace_root: Some(root.to_string()),
            thread_id: Some("thread-1".into()),
            schedule: Some(TaskPlanSchedule {
                kind: "interval".into(),
                expr: "1h".into(),
            }),
            steps: vec![
                TaskPlanStepDraft {
                    key: "s1".into(),
                    title: "采集动态".into(),
                    description: "抓取最新动态".into(),
                    assignee_bot_id: Some("lead".into()),
                    depends_on: vec![],
                    acceptance: vec!["输出增量摘要".into()],
                    shared_files: vec![],
                    gate: "auto".into(),
                },
                TaskPlanStepDraft {
                    key: "s2".into(),
                    title: "群内评估拍板".into(),
                    description: "筛选高价值需求".into(),
                    assignee_bot_id: Some("lead".into()),
                    depends_on: vec!["s1".into()],
                    acceptance: vec!["列出≤5条建议".into()],
                    shared_files: vec![],
                    gate: "group-approval".into(),
                },
                TaskPlanStepDraft {
                    key: "s3".into(),
                    title: "写入 docs/IDEAS.md".into(),
                    description: "追加已确认条目".into(),
                    assignee_bot_id: Some("lead".into()),
                    depends_on: vec!["s2".into()],
                    acceptance: vec!["更新 docs/IDEAS.md".into()],
                    shared_files: vec!["docs/IDEAS.md".into()],
                    gate: "auto".into(),
                },
            ],
        }
    }

    #[test]
    fn parse_task_plan_ignores_fenced_examples_and_extracts_valid_block() {
        let reply = "先回答：建议拆成 2 步执行。\n\n```md\n[[TASK_PLAN]]{\"title\":\"示例\",\"steps\":[{\"key\":\"a\",\"title\":\"不要解析\"}]}[[/TASK_PLAN]]\n```\n\n[[TASK_PLAN]]\n```json\n{\"id\":\"p1\",\"title\":\"真实计划\",\"mode\":\"single\",\"steps\":[{\"key\":\"s1\",\"title\":\"执行一步\",\"acceptance\":[\"完成\"]}]}\n```\n[[/TASK_PLAN]]";
        let plan = parse_task_plan_from_reply(reply).expect("should parse");
        assert_eq!(plan.id, "p1");
        assert_eq!(plan.title, "真实计划");
        assert_eq!(plan.steps.len(), 1);
        assert!(parse_task_plan_from_reply("普通问答没有计划").is_none());
    }

    #[test]
    fn preflight_catches_cycle_allowlist_and_shared_file_conflict() {
        let (_dir, root, db) = setup_workspace();
        let mut settings = db.router_settings().unwrap();
        settings.worker_apps = vec!["other-bot".into()];
        db.save_router_settings(&settings).unwrap();

        let bad = TaskPlanDraft {
            id: "p-bad".into(),
            title: "冲突测试".into(),
            summary: String::new(),
            mode: "parallel".into(),
            workspace_root: Some(root),
            thread_id: None,
            schedule: None,
            steps: vec![
                TaskPlanStepDraft {
                    key: "s1".into(),
                    title: "写 docs/IDEAS.md A".into(),
                    description: String::new(),
                    assignee_bot_id: Some("lead".into()),
                    depends_on: vec!["s2".into()],
                    acceptance: vec![],
                    shared_files: vec![],
                    gate: "auto".into(),
                },
                TaskPlanStepDraft {
                    key: "s2".into(),
                    title: "写 docs/IDEAS.md B".into(),
                    description: String::new(),
                    assignee_bot_id: Some("lead".into()),
                    depends_on: vec!["s1".into()],
                    acceptance: vec!["ok".into()],
                    shared_files: vec![],
                    gate: "auto".into(),
                },
            ],
        };
        let report = preflight_task_plan(&db, &bad);
        assert!(!report.ok);
        assert!(report
            .issues
            .iter()
            .any(|i| i.code == "bot-not-in-allowlist"));
        assert!(report.issues.iter().any(|i| i.code == "dag-invalid"));
        assert!(report.issues.iter().any(|i| i.code == "empty-acceptance"));

        // 去掉环后应报同文件并行冲突警告
        let mut parallel = bad;
        parallel.steps[0].depends_on.clear();
        parallel.steps[1].depends_on.clear();
        let r2 = preflight_task_plan(&db, &parallel);
        assert!(r2.issues.iter().any(|i| i.code == "shared-file-parallel"));
    }

    #[test]
    fn apply_is_idempotent_and_gate_unlocks_downstream_with_handoff() {
        let (_dir, root, db) = setup_workspace();
        let plan = sample_pipeline(&root);

        let first = apply_task_plan(&db, plan.clone(), Some("msg-1")).expect("apply");
        assert!(!first.already_applied);
        assert_eq!(first.created_task_ids.len(), 3);

        // 同一消息二次确认绝不创建双胞胎卡
        let second = apply_task_plan(&db, plan, Some("msg-1")).expect("idempotent apply");
        assert!(second.already_applied);
        assert!(second.created_task_ids.is_empty());

        let ws = crate::tasks::document::open(Path::new(&root)).unwrap();
        let t1 = &first.created_task_ids[0];
        let t2 = &first.created_task_ids[1];
        let t3 = &first.created_task_ids[2];
        let d3_before = crate::tasks::repository::read(&ws, t3).unwrap();
        assert_eq!(
            d3_before.task.status, "To Do",
            "被 group-approval 门禁阻塞的下游卡初始必须挂在 To Do"
        );
        assert!(d3_before.task.dependencies.contains(t2));

        // 模拟 s1 Done -> 结果自动注入 s2
        let _ = crate::tasks::repository::append_section_notes(
            &ws,
            t1,
            "结果",
            &["发现 3 条新功能需求".into()],
            None,
        );
        assert!(sync_plan_on_task_done(&db, &root, t1).is_none());
        let d2 = crate::tasks::repository::read(&ws, t2).unwrap();
        assert!(d2.body.contains("发现 3 条新功能需求"));

        // 模拟 s2 Done -> 发出门禁卡
        let _ = crate::tasks::repository::append_section_notes(
            &ws,
            t2,
            "结果",
            &["建议纳入 I-093 和 I-094".into()],
            None,
        );
        let gate = sync_plan_on_task_done(&db, &root, t2).expect("must emit gate notice");
        assert_eq!(gate.step_key, "s2");
        assert_eq!(gate.next_step_titles, vec!["写入 docs/IDEAS.md"]);
        // 幂等：重复调用不再发第二次门禁
        assert!(sync_plan_on_task_done(&db, &root, t2).is_none());

        // 用户点击「同意进入下一步」并附补充意见
        let approved = resolve_gate(
            &db,
            &first.plan.id,
            "s2",
            GateAction::Approve,
            Some("只保留 I-093"),
        )
        .expect("approve");
        assert_eq!(
            approved
                .steps
                .iter()
                .find(|s| s.step_key == "s2")
                .unwrap()
                .gate_status,
            "approved"
        );
        let d3_after = crate::tasks::repository::read(&ws, t3).unwrap();
        assert_eq!(d3_after.task.status, "In Progress");
        assert!(d3_after.body.contains("只保留 I-093"));
        assert!(d3_after.body.contains("建议纳入 I-093 和 I-094"));
    }

    #[test]
    fn resolve_gate_reject_requeues_and_cycles_respect_busy_guard() {
        let (_dir, root, db) = setup_workspace();
        let plan = sample_pipeline(&root);
        let applied = apply_task_plan(&db, plan, Some("msg-cycle")).expect("apply");
        let t2 = applied.created_task_ids[1].clone();

        // 驳回门禁 -> 当前步回到 queued 且带返工意见
        let rejected = resolve_gate(
            &db,
            &applied.plan.id,
            "s2",
            GateAction::Reject,
            Some("请补充优先级"),
        )
        .expect("reject");
        assert_eq!(
            rejected
                .steps
                .iter()
                .find(|s| s.step_key == "s2")
                .unwrap()
                .gate_status,
            "rejected"
        );
        let run = db.router_run(&root, &t2).unwrap().expect("run");
        assert_eq!(run.state, RunState::Queued);

        // 到期但上一轮仍在排队 -> 跳过不堆叠
        let future = store::now_ms() + 2 * 60 * 60 * 1000;
        let mut degraded = Vec::new();
        assert!(!advance_task_plans(&db, future, &mut degraded));
        assert!(degraded
            .iter()
            .any(|d| d == &format!("plan-cycle-busy:{}", applied.plan.id)));

        // 清空阻塞状态 -> 到期自动派生第 2 轮
        db.set_router_state(&root, &t2, RunState::Done, Some("done"), future)
            .unwrap();
        degraded.clear();
        assert!(advance_task_plans(&db, future, &mut degraded));
        let after = get_plan(&db, &applied.plan.id).unwrap().unwrap();
        assert_eq!(after.cycle, 2);
        assert_ne!(after.steps[1].current_task_id.as_deref(), Some(t2.as_str()));
    }

    #[test]
    fn apply_with_duplicate_plan_id_leaves_no_orphan_cards() {
        let (_dir, root, db) = setup_workspace();
        let mut plan = sample_pipeline(&root);
        plan.id = "plan-shared-id".into();

        let first = apply_task_plan(&db, plan.clone(), Some("msg-1")).expect("first apply");
        assert_eq!(first.created_task_ids.len(), 3);

        let ws = crate::tasks::document::open(Path::new(&root)).unwrap();
        let count_before = crate::tasks::repository::list(&ws).unwrap().len();
        assert_eq!(count_before, 3);

        let err = apply_task_plan(&db, plan, Some("msg-2"))
            .expect_err("different message reusing same plan.id must fail");
        assert!(!err.is_empty());

        let count_after = crate::tasks::repository::list(&ws).unwrap().len();
        assert_eq!(
            count_after, count_before,
            "failed apply_task_plan must not leave orphan disk task cards"
        );
    }
}
