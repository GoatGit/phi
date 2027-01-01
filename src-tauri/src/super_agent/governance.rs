//! 公司级治理大脑（Company Brain）与 Lead Bot 六大管理职能（AI-Native 扁平治理）。
//!
//! 设计原则：
//! 1. **记忆独立于单个 Lead Bot**：持久化于 `<app_config_dir>/company_brain.json`（Unix `0600`），
//!    换模型、改提示词、升级版本都不会丢失组织经验与制度。
//! 2. **三层分离，防 RSI 自我催眠**：
//!    - L1 事实账本：只读 SQLite 中 `router_task_runs` / `router_dispatches` / `usage` 等客观记录；
//!    - L2 治理经验：`OrgMemoryEntry`（复盘、财务、绩效、路由经验，可检索、可归档、可删除）；
//!    - L3 制度策略：`OrgPolicy`（健康阈值、记分卡样本门槛、预算预警比例）。
//! 3. **确定性优先**：6 项管理职能（巡检/日报/质检/复盘/财务/绩效）全部基于 L1 真实指标零成本计算，
//!    仅将真实高频痛点生成为「待晋升提案」，由用户显式点击晋升进 L2。

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use chrono::Timelike;
use serde::{Deserialize, Serialize};

use crate::super_agent::model::{QuotaUsage, RouterSettings, RunState, TaskRun};
use crate::super_agent::store;
use crate::Database;

const BRAIN_FILE_NAME: &str = "company_brain.json";
const MAX_MEMORY_ENTRIES: usize = 200;
const MAX_DIGEST_DAYS: usize = 30;
const MAX_DISMISSED_IDS: usize = 200;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryCategory {
    Policy,
    Postmortem,
    Finops,
    Hr,
    Routing,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryStatus {
    Active,
    Archived,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrgMemoryEntry {
    pub id: String,
    pub category: MemoryCategory,
    pub title: String,
    pub content: String,
    pub source: String,
    pub confidence: f32,
    pub status: MemoryStatus,
    pub created_at: i64,
    pub updated_at: i64,
}

fn default_digest_hour() -> u32 {
    18
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrgPolicy {
    pub daily_budget_warn_pct: u32,
    pub min_sample_for_scorecard: usize,
    pub high_rework_threshold_pct: u32,
    pub high_failure_threshold_pct: u32,
    #[serde(default)]
    pub auto_digest_enabled: bool,
    #[serde(default = "default_digest_hour")]
    pub digest_hour: u32,
    #[serde(default)]
    pub digest_minute: u32,
    #[serde(default)]
    pub digest_push_mobile: bool,
}

impl Default for OrgPolicy {
    fn default() -> Self {
        Self {
            daily_budget_warn_pct: 80,
            min_sample_for_scorecard: 3,
            high_rework_threshold_pct: 50,
            high_failure_threshold_pct: 40,
            auto_digest_enabled: false,
            digest_hour: default_digest_hour(),
            digest_minute: 0,
            digest_push_mobile: false,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyDigestRecord {
    pub date: String,
    pub generated_at: i64,
    pub completed: usize,
    pub failed: usize,
    pub needs_you: usize,
    pub running: usize,
    pub cost_usd: f64,
    pub tldr: String,
    pub exceptions: Vec<String>,
    pub budget_note: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanyBrain {
    #[serde(default)]
    pub policy: OrgPolicy,
    #[serde(default)]
    pub memories: Vec<OrgMemoryEntry>,
    #[serde(default)]
    pub digests: Vec<DailyDigestRecord>,
    #[serde(default)]
    pub dismissed_proposal_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PatrolSummary {
    pub health_score: u32,
    pub total_runs: usize,
    pub running: usize,
    pub queued: usize,
    pub needs_you: usize,
    pub failed: usize,
    pub done: usize,
    pub paused: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditSummary {
    pub done_total: usize,
    pub verified_pass: usize,
    pub verification_failed: usize,
    pub missing_evidence: usize,
    pub high_rework_runs: usize,
    pub verified_done_rate_pct: u32,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinopsSummary {
    pub today_cost_usd: f64,
    pub daily_cost_budget_usd: Option<f64>,
    pub budget_usage_pct: Option<u32>,
    pub today_dispatches: usize,
    pub dispatches_per_day: usize,
    pub today_judge_calls: usize,
    pub judge_calls_per_day: usize,
    pub wasted_attempts: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BotRating {
    Star,
    Healthy,
    Watch,
    RetireCandidate,
    InsufficientData,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotScorecardRow {
    pub agent_id: String,
    pub agent_name: String,
    pub app_id: Option<String>,
    pub model: Option<String>,
    pub total_runs: usize,
    pub done_count: usize,
    pub failed_count: usize,
    pub needs_you_count: usize,
    pub first_pass_rate_pct: u32,
    pub rework_rate_pct: u32,
    pub failure_rate_pct: u32,
    pub avg_duration_ms: Option<i64>,
    pub rating: BotRating,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GovernanceProposal {
    pub id: String,
    pub category: MemoryCategory,
    pub title: String,
    pub evidence: String,
    pub suggested_content: String,
    pub severity: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GovernanceSnapshot {
    pub generated_at: i64,
    pub patrol: PatrolSummary,
    pub audit: AuditSummary,
    pub finops: FinopsSummary,
    pub scorecard: Vec<BotScorecardRow>,
    pub proposals: Vec<GovernanceProposal>,
    pub brain: CompanyBrain,
}

fn brain_path_in(config_dir: &Path) -> PathBuf {
    config_dir.join(BRAIN_FILE_NAME)
}

fn brain_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

/// 读取公司大脑（只读场景：损坏时记告警并返回默认值，不修改磁盘）。
pub fn load_brain_in(config_dir: &Path) -> CompanyBrain {
    match read_brain_strict(config_dir) {
        Ok(brain) => brain,
        Err(err) => {
            log::warn!("company brain read failed (readonly fallback): {err}");
            CompanyBrain::default()
        }
    }
}

/// 严格读取公司大脑（写路径专用：区分 NotFound 与损坏/IO 错误，拒绝静默清库）。
fn read_brain_strict(config_dir: &Path) -> Result<CompanyBrain, String> {
    let path = brain_path_in(config_dir);
    let raw = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(CompanyBrain::default());
        }
        Err(err) => return Err(format!("读取公司治理记忆失败：{err}")),
    };
    match serde_json::from_str::<CompanyBrain>(&raw) {
        Ok(brain) => Ok(brain),
        Err(err) => {
            let backup = config_dir.join(format!("{BRAIN_FILE_NAME}.corrupt.{}", store::now_ms()));
            let _ = fs::copy(&path, &backup);
            Err(format!(
                "公司治理记忆格式损坏（已备份至 {}）：{err}",
                backup.display()
            ))
        }
    }
}

pub fn save_brain_in(config_dir: &Path, brain: &CompanyBrain) -> Result<(), String> {
    use std::io::Write;
    fs::create_dir_all(config_dir).map_err(|e| format!("创建配置目录失败：{e}"))?;
    let path = brain_path_in(config_dir);
    let tmp = config_dir.join(format!(
        "{BRAIN_FILE_NAME}.{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    let json =
        serde_json::to_string_pretty(brain).map_err(|e| format!("序列化公司治理记忆失败：{e}"))?;
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let write_res = opts
        .open(&tmp)
        .and_then(|mut f| f.write_all(json.as_bytes()).and_then(|()| f.sync_all()));
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(format!("写入公司治理记忆失败：{err}"));
    }
    if let Err(err) = fs::rename(&tmp, &path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("提交公司治理记忆失败：{err}"));
    }
    Ok(())
}

fn prune_memories(memories: &mut Vec<OrgMemoryEntry>) {
    while memories.len() > MAX_MEMORY_ENTRIES {
        // 优先裁剪最旧的非 Policy 条目，避免人工沉淀的制度门禁被自动挤压丢失。
        if let Some(pos) = memories
            .iter()
            .rposition(|m| m.category != MemoryCategory::Policy)
        {
            memories.remove(pos);
        } else {
            memories.pop();
        }
    }
}

fn normalize_failure_bucket(detail: &str) -> String {
    let lower = detail.to_lowercase();
    if lower.contains("quota")
        || lower.contains("rate limit")
        || lower.contains("rate_limit")
        || lower.contains("429")
        || lower.contains("限流")
        || lower.contains("额度")
    {
        "quota-or-rate-limit".into()
    } else if lower.contains("context") || lower.contains("上下文") {
        "context-overflow".into()
    } else if lower.contains("provider") || lower.contains("供应商") || lower.contains("5xx") {
        "provider-fluctuation".into()
    } else if lower.contains("stalled") || lower.contains("卡住") || lower.contains("超时") {
        "stalled-or-timeout".into()
    } else if lower.contains("退出码") || lower.contains("exit") {
        "nonzero-exit".into()
    } else {
        "other-blocker".into()
    }
}

fn failure_bucket_advice(bucket: &str) -> (&'static str, &'static str) {
    match bucket {
        "quota-or-rate-limit" => (
            "为高频任务配置备用模型链路并降低单轮并发",
            "检测到多次配额/限流中断：优先将低风险任务分流到备用廉价模型，避免原地重试烧光额度。",
        ),
        "context-overflow" => (
            "上下文超限任务默认开新会话交接",
            "检测到多次上下文超限：超过窗口限制的任务必须拆分输入或切换 FreshSession，而非原地续跑。",
        ),
        "provider-fluctuation" => (
            "增强上游供应商故障退避与切换策略",
            "检测到多次上游供应商波动：保持指数退避，连续失败超过 2 次时切换至健康供应商。",
        ),
        "stalled-or-timeout" => (
            "收紧卡住看门狗阈值并拆小任务粒度",
            "检测到多次卡住/超时：任务单次目标过大时应先拆成可独立验证的子任务。",
        ),
        "nonzero-exit" => (
            "要求 worker 收尾前自跑构建与测试",
            "检测到多次非零退出：请在任务卡模板中固定前置自检命令，减少盲目交卡导致的返工。",
        ),
        _ => (
            "将高频阻塞原因沉淀为项目规范",
            "检测到同类人工介入原因反复出现：建议将排查结论写入公司级记忆库，减少重复确认。",
        ),
    }
}

/// 从 L1 客观运行记录与配置快照计算六大治理职能视图（纯函数，易于单测）。
pub fn build_snapshot(
    runs: &[TaskRun],
    settings: &RouterSettings,
    quota: &QuotaUsage,
    today_cost_usd: f64,
    brain: CompanyBrain,
    now: i64,
) -> GovernanceSnapshot {
    // 1. 巡检调度官（Patrol）
    let (mut running, mut queued, mut needs_you, mut failed, mut done, mut paused) =
        (0usize, 0usize, 0usize, 0usize, 0usize, 0usize);
    for run in runs {
        match run.state {
            RunState::Working | RunState::Dispatched => running += 1,
            RunState::Queued => queued += 1,
            RunState::NeedsYou => needs_you += 1,
            RunState::Failed => failed += 1,
            RunState::Done => done += 1,
            RunState::Paused => paused += 1,
            RunState::Idle => {}
        }
    }
    let penalty = (failed as u32)
        .saturating_mul(15)
        .saturating_add((needs_you as u32).saturating_mul(6));
    let health_score = 100u32.saturating_sub(penalty.min(100));
    let patrol = PatrolSummary {
        health_score,
        total_runs: runs.len(),
        running,
        queued,
        needs_you,
        failed,
        done,
        paused,
    };

    // 2. 质检审计官（Quality Audit）
    let mut verified_pass = 0usize;
    let mut verification_failed = 0usize;
    let mut missing_evidence = 0usize;
    let mut high_rework_runs = 0usize;
    for run in runs {
        if run.attempts >= 2 {
            high_rework_runs += 1;
        }
        if run.state == RunState::Done {
            match run.evidence.as_ref().filter(|e| !e.commands.is_empty()) {
                Some(ev) => {
                    if ev.commands.iter().any(|c| c.status == "fail") {
                        verification_failed += 1;
                    } else if ev.commands.iter().all(|c| c.status == "pass") {
                        verified_pass += 1;
                    } else {
                        missing_evidence += 1;
                    }
                }
                None => missing_evidence += 1,
            }
        }
    }
    let verified_done_rate_pct = if done == 0 {
        0
    } else {
        ((verified_pass as f64 / done as f64) * 100.0).round() as u32
    };
    let audit = AuditSummary {
        done_total: done,
        verified_pass,
        verification_failed,
        missing_evidence,
        high_rework_runs,
        verified_done_rate_pct,
    };

    // 3. 财务预算官（FinOps）
    let budget_usage_pct = settings
        .daily_cost_budget_usd
        .filter(|b| *b > 0.0)
        .map(|b| ((today_cost_usd / b) * 100.0).floor().min(999.0) as u32);
    let wasted_attempts: usize = runs
        .iter()
        .map(|r| r.attempts.saturating_sub(1) as usize)
        .sum();
    let finops = FinopsSummary {
        today_cost_usd,
        daily_cost_budget_usd: settings.daily_cost_budget_usd,
        budget_usage_pct,
        today_dispatches: quota.dispatches,
        dispatches_per_day: settings.dispatches_per_day,
        today_judge_calls: quota.judge_calls,
        judge_calls_per_day: settings.judge_calls_per_day,
        wasted_attempts,
    };

    // 4. 绩效编制官（HR Scorecard）
    struct Acc {
        name: String,
        app_id: Option<String>,
        model: Option<String>,
        latest_updated_at: i64,
        total: usize,
        done: usize,
        first_pass: usize,
        rework: usize,
        failed: usize,
        needs_you: usize,
        dur_sum: i64,
        dur_count: i64,
    }
    let mut by_agent: BTreeMap<String, Acc> = BTreeMap::new();
    for run in runs {
        let key = run
            .agent_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .or_else(|| run.worker_app.as_deref().filter(|s| !s.is_empty()))
            .unwrap_or("unassigned")
            .to_string();
        let entry = by_agent.entry(key.clone()).or_insert_with(|| Acc {
            name: run.agent_name.clone().unwrap_or_else(|| key.clone()),
            app_id: run.worker_app.clone(),
            model: run.agent_model.clone(),
            latest_updated_at: run.updated_at,
            total: 0,
            done: 0,
            first_pass: 0,
            rework: 0,
            failed: 0,
            needs_you: 0,
            dur_sum: 0,
            dur_count: 0,
        });
        if run.updated_at >= entry.latest_updated_at {
            entry.latest_updated_at = run.updated_at;
            if let Some(ref n) = run.agent_name {
                if !n.trim().is_empty() {
                    entry.name = n.clone();
                }
            }
            if run.worker_app.is_some() {
                entry.app_id = run.worker_app.clone();
            }
            if run.agent_model.is_some() {
                entry.model = run.agent_model.clone();
            }
        }
        entry.total += 1;
        if run.attempts >= 2 {
            entry.rework += 1;
        }
        match run.state {
            RunState::Done => {
                entry.done += 1;
                if run.attempts <= 1 {
                    entry.first_pass += 1;
                }
            }
            RunState::Failed => entry.failed += 1,
            RunState::NeedsYou => entry.needs_you += 1,
            _ => {}
        }
        if let (Some(s), Some(e)) = (run.started_at, run.ended_at) {
            if e >= s {
                entry.dur_sum += e - s;
                entry.dur_count += 1;
            }
        }
    }

    let min_sample = brain.policy.min_sample_for_scorecard.max(1);
    let mut scorecard: Vec<BotScorecardRow> = by_agent
        .into_iter()
        .map(|(agent_id, a)| {
            let pct = |n: usize, d: usize| -> u32 {
                if d == 0 {
                    0
                } else {
                    ((n as f64 / d as f64) * 100.0).round() as u32
                }
            };
            let first_pass_rate_pct = pct(a.first_pass, a.total);
            let rework_rate_pct = pct(a.rework, a.total);
            let failure_rate_pct = pct(a.failed, a.total);
            let rating = if a.total < min_sample {
                BotRating::InsufficientData
            } else if failure_rate_pct >= brain.policy.high_failure_threshold_pct {
                BotRating::RetireCandidate
            } else if rework_rate_pct >= brain.policy.high_rework_threshold_pct {
                BotRating::Watch
            } else if first_pass_rate_pct >= 80 && failure_rate_pct == 0 {
                BotRating::Star
            } else {
                BotRating::Healthy
            };
            BotScorecardRow {
                agent_id,
                agent_name: a.name,
                app_id: a.app_id,
                model: a.model,
                total_runs: a.total,
                done_count: a.done,
                failed_count: a.failed,
                needs_you_count: a.needs_you,
                first_pass_rate_pct,
                rework_rate_pct,
                failure_rate_pct,
                avg_duration_ms: (a.dur_count > 0).then(|| a.dur_sum / a.dur_count),
                rating,
            }
        })
        .collect();
    scorecard.sort_by(|a, b| {
        b.failed_count
            .cmp(&a.failed_count)
            .then_with(|| b.total_runs.cmp(&a.total_runs))
    });

    // 5. 复盘制度官 & 财务/绩效 RSI 提案生成
    let mut proposals: Vec<GovernanceProposal> = Vec::new();
    let dismissed = &brain.dismissed_proposal_ids;
    let active_titles: Vec<&str> = brain
        .memories
        .iter()
        .filter(|m| m.status == MemoryStatus::Active)
        .map(|m| m.title.as_str())
        .collect();

    let mut push_proposal = |p: GovernanceProposal| {
        if !dismissed.iter().any(|id| id == &p.id) && !active_titles.iter().any(|t| *t == p.title) {
            proposals.push(p);
        }
    };

    // 高频失败复盘提案
    let mut failure_buckets: BTreeMap<String, usize> = BTreeMap::new();
    for run in runs {
        if matches!(run.state, RunState::Failed | RunState::NeedsYou) {
            if let Some(ref detail) = run.detail {
                let bucket = normalize_failure_bucket(detail);
                *failure_buckets.entry(bucket).or_default() += 1;
            }
        }
    }
    for (bucket, count) in failure_buckets {
        if count >= 2 {
            let (title, advice) = failure_bucket_advice(&bucket);
            push_proposal(GovernanceProposal {
                id: format!("postmortem:{bucket}"),
                category: MemoryCategory::Postmortem,
                title: title.to_string(),
                evidence: format!("近期出现 {count} 次同类阻塞/失败（{bucket}）"),
                suggested_content: advice.to_string(),
                severity: if count >= 4 { "high" } else { "medium" }.into(),
            });
        }
    }

    // 财务预算预警提案
    if let Some(pct) = budget_usage_pct {
        if pct >= brain.policy.daily_budget_warn_pct {
            push_proposal(GovernanceProposal {
                id: "finops:budget-warn".into(),
                category: MemoryCategory::Finops,
                title: "启用低成本模型降档策略".into(),
                evidence: format!("今日花费已达日预算的 {pct}%（${today_cost_usd:.2}）"),
                suggested_content:
                    "日预算接近或超过预警线：建议将文档、简单修复及初次排查任务降档至轻量模型，仅复杂任务使用顶配模型。"
                        .into(),
                severity: if pct >= 100 { "high" } else { "medium" }.into(),
            });
        }
    }
    if wasted_attempts >= 5 {
        push_proposal(GovernanceProposal {
            id: "finops:rework-waste".into(),
            category: MemoryCategory::Finops,
            title: "收紧高返工任务的前置验收清单".into(),
            evidence: format!("累计产生 {wasted_attempts} 次额外重试/返工"),
            suggested_content:
                "高返工正在显著推高算力成本：派发前补充明确验收标准与自检命令，连续失败 2 次自动转交评审而非盲目重跑。"
                    .into(),
            severity: "medium".into(),
        });
    }

    // 绩效淘汰/调优提案
    for row in &scorecard {
        if row.rating == BotRating::RetireCandidate {
            push_proposal(GovernanceProposal {
                id: format!("hr:retire:{}", row.agent_id),
                category: MemoryCategory::Hr,
                title: format!("复核并调整「{}」岗位或模型", row.agent_name),
                evidence: format!(
                    "共 {} 次运行，失败率 {}%（{} 次失败）",
                    row.total_runs, row.failure_rate_pct, row.failed_count
                ),
                suggested_content: format!(
                    "「{}」近期失败率过高（{}%）：建议检查提示词边界、切换更强模型，或将其职责合并至表现更好的同岗位 Bot。",
                    row.agent_name, row.failure_rate_pct
                ),
                severity: "high".into(),
            });
        }
    }

    GovernanceSnapshot {
        generated_at: now,
        patrol,
        audit,
        finops,
        scorecard,
        proposals,
        brain,
    }
}

pub fn collect_snapshot(
    db: &Database,
    config_dir: &Path,
    now: i64,
) -> Result<GovernanceSnapshot, String> {
    let settings = db.router_settings().map_err(|e| e.to_string())?;
    let runs = db.router_runs().map_err(|e| e.to_string())?;
    let quota = db.router_quota_usage(now).map_err(|e| e.to_string())?;
    let today_cost_usd = db.router_today_cost_usd(now).unwrap_or(0.0);
    let brain = load_brain_in(config_dir);
    Ok(build_snapshot(
        &runs,
        &settings,
        &quota,
        today_cost_usd,
        brain,
        now,
    ))
}

/// 生成并存档 1 页纸日报（保留最近 30 天，按自然日覆盖更新）。
pub fn generate_daily_digest(
    db: &Database,
    config_dir: &Path,
    now: i64,
) -> Result<DailyDigestRecord, String> {
    let _guard = brain_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut brain = read_brain_strict(config_dir)?;
    let record = generate_daily_digest_locked(db, config_dir, &mut brain, now)?;
    Ok(record)
}

fn generate_daily_digest_locked(
    db: &Database,
    config_dir: &Path,
    brain: &mut CompanyBrain,
    now: i64,
) -> Result<DailyDigestRecord, String> {
    let settings = db.router_settings().map_err(|e| e.to_string())?;
    let runs = db.router_runs().map_err(|e| e.to_string())?;
    let quota = db.router_quota_usage(now).map_err(|e| e.to_string())?;
    let today_cost_usd = db.router_today_cost_usd(now).unwrap_or(0.0);
    let snap = build_snapshot(&runs, &settings, &quota, today_cost_usd, brain.clone(), now);
    let date = chrono::DateTime::from_timestamp_millis(now)
        .map(|dt| {
            dt.with_timezone(&chrono::Local)
                .format("%Y-%m-%d")
                .to_string()
        })
        .unwrap_or_else(|| "today".into());

    let exceptions: Vec<String> = runs
        .iter()
        .filter(|r| matches!(r.state, RunState::Failed | RunState::NeedsYou))
        .take(5)
        .map(|r| {
            let reason = r
                .detail
                .as_deref()
                .unwrap_or("无详细原因")
                .chars()
                .take(80)
                .collect::<String>();
            format!("[{}] {} — {}", r.state.as_str(), r.task_id, reason)
        })
        .collect();

    let budget_note = match (
        snap.finops.daily_cost_budget_usd,
        snap.finops.budget_usage_pct,
    ) {
        (Some(b), Some(pct)) => format!(
            "今日花费 ${:.2} / 预算 ${:.2}（{}%），派发 {}/{} 次",
            snap.finops.today_cost_usd,
            b,
            pct,
            snap.finops.today_dispatches,
            snap.finops.dispatches_per_day
        ),
        _ => format!(
            "今日花费 ${:.2}（未设预算上限），派发 {}/{} 次",
            snap.finops.today_cost_usd,
            snap.finops.today_dispatches,
            snap.finops.dispatches_per_day
        ),
    };

    let tldr = if snap.patrol.done == 0 {
        format!(
            "健康分 {} · 累计完成 0 · 失败 {} · 待拍板 {} · 执行中 {}",
            snap.patrol.health_score,
            snap.patrol.failed,
            snap.patrol.needs_you,
            snap.patrol.running,
        )
    } else {
        format!(
            "健康分 {} · 累计完成 {}（验证全绿 {}%）· 失败 {} · 待拍板 {} · 执行中 {}",
            snap.patrol.health_score,
            snap.patrol.done,
            snap.audit.verified_done_rate_pct,
            snap.patrol.failed,
            snap.patrol.needs_you,
            snap.patrol.running,
        )
    };

    let record = DailyDigestRecord {
        date: date.clone(),
        generated_at: now,
        completed: snap.patrol.done,
        failed: snap.patrol.failed,
        needs_you: snap.patrol.needs_you,
        running: snap.patrol.running,
        cost_usd: snap.finops.today_cost_usd,
        tldr,
        exceptions,
        budget_note,
    };

    brain.digests.retain(|d| d.date != date);
    brain.digests.insert(0, record.clone());
    brain.digests.truncate(MAX_DIGEST_DAYS);
    save_brain_in(config_dir, brain)?;
    Ok(record)
}

/// 判断在给定本地时间下是否应自动生成当日日报（纯函数，保证按自然日幂等）。
pub fn is_digest_due(brain: &CompanyBrain, date_str: &str, hour: u32, minute: u32) -> bool {
    if !brain.policy.auto_digest_enabled {
        return false;
    }
    if brain.digests.iter().any(|d| d.date == date_str) {
        return false;
    }
    hour > brain.policy.digest_hour
        || (hour == brain.policy.digest_hour && minute >= brain.policy.digest_minute)
}

/// 供调度器定时器调用：到达设定时间且今日尚未生成日报时自动落盘，返回 `(日报, 是否推送移动端唤醒)`。
pub fn maybe_run_scheduled_digest(
    db: &Database,
    config_dir: &Path,
    now: i64,
) -> Result<Option<(DailyDigestRecord, bool)>, String> {
    let Some(dt) = chrono::DateTime::from_timestamp_millis(now) else {
        return Ok(None);
    };
    let local = dt.with_timezone(&chrono::Local);
    let date_str = local.format("%Y-%m-%d").to_string();
    let _guard = brain_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut brain = read_brain_strict(config_dir)?;
    if !is_digest_due(&brain, &date_str, local.hour(), local.minute()) {
        return Ok(None);
    }
    let push_mobile = brain.policy.digest_push_mobile;
    let record = generate_daily_digest_locked(db, config_dir, &mut brain, now)?;
    Ok(Some((record, push_mobile)))
}

/// 更新并持久化 L3 制度策略，对阈值与定时时间做安全边界钳制。
pub fn update_policy(config_dir: &Path, mut policy: OrgPolicy) -> Result<OrgPolicy, String> {
    policy.daily_budget_warn_pct = policy.daily_budget_warn_pct.clamp(1, 200);
    policy.min_sample_for_scorecard = policy.min_sample_for_scorecard.clamp(1, 100);
    policy.high_rework_threshold_pct = policy.high_rework_threshold_pct.clamp(1, 100);
    policy.high_failure_threshold_pct = policy.high_failure_threshold_pct.clamp(1, 100);
    policy.digest_hour = policy.digest_hour.min(23);
    policy.digest_minute = policy.digest_minute.min(59);
    let _guard = brain_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut brain = read_brain_strict(config_dir)?;
    brain.policy = policy.clone();
    save_brain_in(config_dir, &brain)?;
    Ok(policy)
}

pub fn add_memory_entry(
    config_dir: &Path,
    category: MemoryCategory,
    title: String,
    content: String,
    source: String,
    now: i64,
) -> Result<OrgMemoryEntry, String> {
    let clean_title = title.trim().chars().take(120).collect::<String>();
    let clean_content = content.trim().chars().take(2000).collect::<String>();
    if clean_title.is_empty() || clean_content.is_empty() {
        return Err("记忆标题与正文不能为空".into());
    }
    let _guard = brain_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut brain = read_brain_strict(config_dir)?;
    let entry = OrgMemoryEntry {
        id: format!("mem-{}", uuid::Uuid::new_v4().simple()),
        category,
        title: clean_title,
        content: clean_content,
        source,
        confidence: 1.0,
        status: MemoryStatus::Active,
        created_at: now,
        updated_at: now,
    };
    brain.memories.insert(0, entry.clone());
    prune_memories(&mut brain.memories);
    save_brain_in(config_dir, &brain)?;
    Ok(entry)
}

pub fn delete_memory_entry(config_dir: &Path, id: &str) -> Result<bool, String> {
    let _guard = brain_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut brain = read_brain_strict(config_dir)?;
    let before = brain.memories.len();
    brain.memories.retain(|m| m.id != id.trim());
    let removed = brain.memories.len() != before;
    if removed {
        save_brain_in(config_dir, &brain)?;
    }
    Ok(removed)
}

pub fn dismiss_proposal(config_dir: &Path, proposal_id: &str) -> Result<(), String> {
    let id = proposal_id.trim().to_string();
    if id.is_empty() {
        return Ok(());
    }
    let _guard = brain_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut brain = read_brain_strict(config_dir)?;
    if !brain.dismissed_proposal_ids.contains(&id) {
        brain.dismissed_proposal_ids.push(id);
        if brain.dismissed_proposal_ids.len() > MAX_DISMISSED_IDS {
            let overflow = brain.dismissed_proposal_ids.len() - MAX_DISMISSED_IDS;
            brain.dismissed_proposal_ids.drain(0..overflow);
        }
        save_brain_in(config_dir, &brain)?;
    }
    Ok(())
}

pub fn promote_proposal(
    db: &Database,
    config_dir: &Path,
    proposal_id: &str,
) -> Result<OrgMemoryEntry, String> {
    let now = store::now_ms();
    let settings = db.router_settings().map_err(|e| e.to_string())?;
    let runs = db.router_runs().map_err(|e| e.to_string())?;
    let quota = db.router_quota_usage(now).map_err(|e| e.to_string())?;
    let today_cost_usd = db.router_today_cost_usd(now).unwrap_or(0.0);
    let _guard = brain_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut brain = read_brain_strict(config_dir)?;
    let source = format!("rsi-proposal:{}", proposal_id.trim());
    if let Some(existing) = brain
        .memories
        .iter()
        .find(|m| m.status == MemoryStatus::Active && m.source == source)
    {
        return Ok(existing.clone());
    }
    let snap = build_snapshot(&runs, &settings, &quota, today_cost_usd, brain.clone(), now);
    let prop = snap
        .proposals
        .into_iter()
        .find(|p| p.id == proposal_id.trim())
        .ok_or_else(|| "未找到对应的治理提案或已处理".to_string())?;
    let entry = OrgMemoryEntry {
        id: format!("mem-{}", uuid::Uuid::new_v4().simple()),
        category: prop.category,
        title: prop.title,
        content: prop.suggested_content,
        source,
        confidence: 1.0,
        status: MemoryStatus::Active,
        created_at: now,
        updated_at: now,
    };
    brain.memories.insert(0, entry.clone());
    prune_memories(&mut brain.memories);
    save_brain_in(config_dir, &brain)?;
    Ok(entry)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_run(
        task_id: &str,
        agent_id: &str,
        state: RunState,
        attempts: u32,
        detail: Option<&str>,
    ) -> TaskRun {
        TaskRun {
            task_id: task_id.into(),
            root: "/repo".into(),
            state,
            worker_app: Some("claude".into()),
            agent_id: Some(agent_id.into()),
            agent_name: Some(agent_id.into()),
            agent_model: Some("sonnet".into()),
            session_id: None,
            attempts,
            detail: detail.map(str::to_string),
            card_fingerprint: None,
            shadow: false,
            backend: None,
            started_at: Some(1_000),
            ended_at: Some(6_000),
            exit_code: Some(if state == RunState::Done { 0 } else { 1 }),
            evidence: None,
            updated_at: 6_000,
        }
    }

    #[test]
    fn budget_warning_does_not_round_up_before_threshold() {
        let settings = RouterSettings {
            daily_cost_budget_usd: Some(100.0),
            ..Default::default()
        };
        for (cost, expected) in [(79.99, 79), (80.0, 80), (99.99, 99), (100.0, 100)] {
            let snap = build_snapshot(
                &[],
                &settings,
                &QuotaUsage {
                    dispatches: 0,
                    judge_calls: 0,
                },
                cost,
                CompanyBrain::default(),
                10_000,
            );
            assert_eq!(snap.finops.budget_usage_pct, Some(expected));
        }
    }

    #[test]
    fn scorecard_and_proposals_detect_retire_candidate_and_postmortem_patterns() {
        let mut settings = RouterSettings::default();
        settings.daily_cost_budget_usd = Some(10.0);
        let runs = vec![
            mk_run("T-1", "flaky", RunState::Failed, 2, Some("quota exceeded")),
            mk_run("T-2", "flaky", RunState::Failed, 2, Some("rate limit")),
            mk_run("T-3", "flaky", RunState::Done, 1, None),
            mk_run("T-4", "star", RunState::Done, 1, None),
            mk_run("T-5", "star", RunState::Done, 1, None),
            mk_run("T-6", "star", RunState::Done, 1, None),
        ];
        let snap = build_snapshot(
            &runs,
            &settings,
            &QuotaUsage {
                dispatches: 6,
                judge_calls: 2,
            },
            8.5,
            CompanyBrain::default(),
            10_000,
        );
        assert_eq!(snap.patrol.failed, 2);
        assert_eq!(snap.patrol.done, 4);
        assert_eq!(snap.finops.budget_usage_pct, Some(85));
        let flaky = snap
            .scorecard
            .iter()
            .find(|r| r.agent_id == "flaky")
            .unwrap();
        assert_eq!(flaky.rating, BotRating::RetireCandidate);
        let star = snap
            .scorecard
            .iter()
            .find(|r| r.agent_id == "star")
            .unwrap();
        assert_eq!(star.rating, BotRating::Star);
        assert!(snap
            .proposals
            .iter()
            .any(|p| p.id == "postmortem:quota-or-rate-limit"));
        assert!(snap.proposals.iter().any(|p| p.id == "finops:budget-warn"));
        assert!(snap.proposals.iter().any(|p| p.id == "hr:retire:flaky"));
    }

    #[test]
    fn company_brain_persists_independently_of_lead_bot() {
        let dir = tempfile::tempdir().unwrap();
        let entry = add_memory_entry(
            dir.path(),
            MemoryCategory::Policy,
            "修改核心模块必须跑测试".into(),
            "涉及 src-tauri/src/super_agent 改动须通过 cargo test".into(),
            "human".into(),
            1_000,
        )
        .unwrap();
        let loaded = load_brain_in(dir.path());
        assert_eq!(loaded.memories.len(), 1);
        assert_eq!(loaded.memories[0].id, entry.id);
        dismiss_proposal(dir.path(), "finops:budget-warn").unwrap();
        assert!(load_brain_in(dir.path())
            .dismissed_proposal_ids
            .contains(&"finops:budget-warn".to_string()));
        assert!(delete_memory_entry(dir.path(), &entry.id).unwrap());
        assert!(load_brain_in(dir.path()).memories.is_empty());
    }

    #[test]
    fn is_digest_due_respects_enabled_schedule_and_idempotency() {
        let mut brain = CompanyBrain::default();
        // 默认关闭
        assert!(!is_digest_due(&brain, "2026-12-26", 19, 0));

        brain.policy.auto_digest_enabled = true;
        brain.policy.digest_hour = 18;
        brain.policy.digest_minute = 30;
        // 未到时间
        assert!(!is_digest_due(&brain, "2026-12-26", 17, 59));
        assert!(!is_digest_due(&brain, "2026-12-26", 18, 29));
        // 正好到时间 / 超过时间
        assert!(is_digest_due(&brain, "2026-12-26", 18, 30));
        assert!(is_digest_due(&brain, "2026-12-26", 20, 0));
        // 今日已生成 -> 幂等跳过；次日仍会触发
        brain.digests.push(DailyDigestRecord {
            date: "2026-12-26".into(),
            generated_at: 1_000,
            completed: 1,
            failed: 0,
            needs_you: 0,
            running: 0,
            cost_usd: 0.0,
            tldr: "ok".into(),
            exceptions: vec![],
            budget_note: "".into(),
        });
        assert!(!is_digest_due(&brain, "2026-12-26", 20, 0));
        assert!(is_digest_due(&brain, "2026-12-27", 18, 30));
    }

    #[test]
    fn update_policy_clamps_bounds_and_supports_legacy_json() {
        let dir = tempfile::tempdir().unwrap();
        // 模拟不含新字段的历史 company_brain.json
        let legacy = r#"{
            "policy": {
                "dailyBudgetWarnPct": 75,
                "minSampleForScorecard": 4,
                "highReworkThresholdPct": 45,
                "highFailureThresholdPct": 35
            }
        }"#;
        fs::write(brain_path_in(dir.path()), legacy).unwrap();
        let loaded = load_brain_in(dir.path());
        assert_eq!(loaded.policy.daily_budget_warn_pct, 75);
        assert!(!loaded.policy.auto_digest_enabled);
        assert_eq!(loaded.policy.digest_hour, 18);
        assert_eq!(loaded.policy.digest_minute, 0);
        assert!(!loaded.policy.digest_push_mobile);

        let saved = update_policy(
            dir.path(),
            OrgPolicy {
                daily_budget_warn_pct: 0,
                min_sample_for_scorecard: 0,
                high_rework_threshold_pct: 150,
                high_failure_threshold_pct: 120,
                auto_digest_enabled: true,
                digest_hour: 25,
                digest_minute: 99,
                digest_push_mobile: true,
            },
        )
        .unwrap();
        assert_eq!(saved.daily_budget_warn_pct, 1);
        assert_eq!(saved.min_sample_for_scorecard, 1);
        assert_eq!(saved.high_rework_threshold_pct, 100);
        assert_eq!(saved.high_failure_threshold_pct, 100);
        assert_eq!(saved.digest_hour, 23);
        assert_eq!(saved.digest_minute, 59);
        assert!(saved.auto_digest_enabled);
        assert!(saved.digest_push_mobile);

        let reloaded = load_brain_in(dir.path());
        assert_eq!(reloaded.policy.digest_hour, 23);
        assert_eq!(reloaded.policy.digest_minute, 59);
        assert!(reloaded.policy.auto_digest_enabled);
        assert!(reloaded.policy.digest_push_mobile);
    }

    #[test]
    fn corrupt_company_brain_is_backed_up_and_never_silently_wiped() {
        let dir = tempfile::tempdir().unwrap();
        let path = brain_path_in(dir.path());
        fs::write(&path, "{not-valid-json").unwrap();
        let err = update_policy(dir.path(), OrgPolicy::default()).unwrap_err();
        assert!(err.contains("格式损坏"), "unexpected err: {err}");
        // 原损坏文件未被空默认覆盖
        assert_eq!(fs::read_to_string(&path).unwrap(), "{not-valid-json");
        // 已生成 .corrupt.* 备份
        let has_backup = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| e.file_name().to_string_lossy().contains(".corrupt."));
        assert!(has_backup);
    }

    #[test]
    fn zero_done_verified_rate_is_zero_and_policy_survives_pruning() {
        let snap = build_snapshot(
            &[],
            &RouterSettings::default(),
            &QuotaUsage {
                dispatches: 0,
                judge_calls: 0,
            },
            0.0,
            CompanyBrain::default(),
            1_000,
        );
        assert_eq!(snap.audit.verified_done_rate_pct, 0);

        let dir = tempfile::tempdir().unwrap();
        add_memory_entry(
            dir.path(),
            MemoryCategory::Policy,
            "核心门禁规则".into(),
            "禁止跳过测试".into(),
            "human".into(),
            1,
        )
        .unwrap();
        for i in 0..MAX_MEMORY_ENTRIES {
            add_memory_entry(
                dir.path(),
                MemoryCategory::Postmortem,
                format!("复盘-{i}"),
                "详情".into(),
                "auto".into(),
                i as i64 + 2,
            )
            .unwrap();
        }
        let loaded = load_brain_in(dir.path());
        assert_eq!(loaded.memories.len(), MAX_MEMORY_ENTRIES);
        assert!(loaded
            .memories
            .iter()
            .any(|m| m.category == MemoryCategory::Policy && m.title == "核心门禁规则"));
    }
}
