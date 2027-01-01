//! PHI 自动治理系统（Auto-Governance System）：
//! 1. **四档权限分级**：L0 只读观察 / L1 低风险可逆写入与草案 / L2 组织与成本变更（人确认后执行）/ L3 硬红线禁区。
//! 2. **对话式一键建队**：基于本机**真实已配置引擎**与业务场景生成团队蓝图草案，由用户在卡片上勾选确认后原子落库。
//! 3. **操作审计可回溯**：复用 `control_audit` 表记录所有控制面与蓝图变更（零额外 SQLite 迁移）。

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::bots::commands::{ensure_lead_bot, normalize_group_with_lead_host};
use crate::bots::domain::{
    list_engine_catalog_in, normalize_bot_for_save, normalize_router_settings_for_bots,
    EngineCatalogEntry, CANONICAL_ENGINES,
};
use crate::bots::model::{BotGroup, GroupMode, LEAD_BOT_ID, MAX_RELAY_HOPS, MIN_RELAY_HOPS};
use crate::super_agent::agents::neutralize_untrusted_external_tags;
use crate::super_agent::governance;
use crate::super_agent::model::{AgentCompletion, RouterAgent};
use crate::super_agent::store;
use crate::Database;

pub const MAX_BLUEPRINT_BOTS: usize = 12;
pub const MAX_BLUEPRINT_GROUPS: usize = 4;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamBlueprintBot {
    pub name: String,
    pub description: String,
    pub app_id: String,
    #[serde(default)]
    pub chat_model: Option<String>,
    #[serde(default)]
    pub can_escalate_to_user: bool,
    #[serde(default)]
    pub default_workspace: Option<String>,
    #[serde(default)]
    pub avatar: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamBlueprintGroup {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_group_mode")]
    pub mode: String,
    #[serde(default = "default_max_hops")]
    pub max_hops: u32,
    #[serde(default)]
    pub member_names: Vec<String>,
}

fn default_group_mode() -> String {
    "relay".to_string()
}

fn default_max_hops() -> u32 {
    3
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamBlueprintPolicy {
    pub auto_digest_enabled: bool,
    pub digest_hour: u32,
    pub digest_minute: u32,
    #[serde(default)]
    pub digest_push_mobile: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamBlueprint {
    pub id: String,
    pub summary: String,
    pub scenario: String,
    #[serde(default)]
    pub bots: Vec<TeamBlueprintBot>,
    #[serde(default)]
    pub groups: Vec<TeamBlueprintGroup>,
    #[serde(default)]
    pub policy: Option<TeamBlueprintPolicy>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlueprintApplyResult {
    pub created_bots: Vec<RouterAgent>,
    pub created_groups: Vec<BotGroup>,
    pub policy_updated: bool,
    pub skipped_existing_bots: Vec<String>,
}

/// 统一返回工具的权限档位（L0 / L1 / L2 / L3），供控制面与治理审计界面展示。
pub fn permission_tier(tool: &str) -> &'static str {
    match tool {
        "board.list"
        | "task.get"
        | "run.status"
        | "engine.list_configured"
        | "bot.list"
        | "workspace.list"
        | "governance.snapshot"
        | "plan.list" => "L0",
        "task.create"
        | "task.set_status"
        | "task.comment"
        | "run.start"
        | "run.stop"
        | "governance.generate_digest"
        | "org.propose_team"
        | "governance.propose_memory"
        | "governance.propose_bot_tuning" => "L1",
        "org.apply_blueprint"
        | "governance.promote_proposal"
        | "governance.update_policy"
        | "task_spec.create"
        | "plan.apply"
        | "plan.resolve_gate" => "L2",
        "task.delete"
        | "task.archive"
        | "task.set_acceptance"
        | "bot.delete"
        | "secret.read"
        | "key.export"
        | "auth.disable"
        | "review.force_merge" => "L3",
        _ => "UNKNOWN",
    }
}

/// 读取本机真实已配置引擎快照（绝不拿全局默认模型伪造）。
pub fn configured_engines(
    db: &Database,
    config_root: &Path,
) -> Result<Vec<EngineCatalogEntry>, String> {
    list_engine_catalog_in(config_root, db).map_err(|e| e.to_string())
}

fn pick_engine(entries: &[EngineCatalogEntry], idx: usize) -> (String, Option<String>) {
    let ready: Vec<&EngineCatalogEntry> = entries.iter().filter(|e| e.configured).collect();
    if let Some(entry) = ready.get(idx % ready.len().max(1)).copied() {
        return (entry.id.clone(), entry.active_model.clone());
    }
    ("claude".to_string(), None)
}

/// 根据业务场景与本机真实已配置引擎生成零成本、可直接确认落库的团队蓝图草案。
pub fn draft_team_blueprint(
    db: &Database,
    config_root: &Path,
    scenario: &str,
    workspace_root: Option<&str>,
) -> Result<TeamBlueprint, String> {
    let clean_scenario = scenario.trim();
    if clean_scenario.is_empty() {
        return Err("请先描述你的业务或协作场景".into());
    }
    let catalog = configured_engines(db, config_root)?;
    let has_configured = catalog.iter().any(|e| e.configured);
    let mut warnings = Vec::new();
    if !has_configured {
        warnings.push(
            "本机暂未检测到已配置可用模型的引擎，组建后请先在「路由 / 应用」中完成配置再派活。"
                .to_string(),
        );
    }

    let ws = workspace_root
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| crate::bots::bridge::validate_registered_workspace(db, s))
        .transpose()
        .map_err(|e| e.to_string())?;

    let lower = clean_scenario.to_lowercase();
    let is_dev = [
        "开发", "研发", "代码", "工程", "rust", "react", "saas", "前端", "后端", "全栈", "app",
        "web", "api", "bug", "测试", "上线", "dev",
    ]
    .iter()
    .any(|k| lower.contains(k));
    let is_content = [
        "内容",
        "运营",
        "营销",
        "增长",
        "写作",
        "文章",
        "公众号",
        "小红书",
        "社媒",
        "视频",
        "文案",
        "推广",
        "content",
        "growth",
    ]
    .iter()
    .any(|k| lower.contains(k));
    let is_data = [
        "数据", "分析", "报表", "财务", "商业", "统计", "bi", "data", "finance",
    ]
    .iter()
    .any(|k| lower.contains(k));

    let make_bot = |idx: usize, name: &str, desc: &str, avatar: &str| {
        let (app_id, chat_model) = pick_engine(&catalog, idx);
        TeamBlueprintBot {
            name: name.to_string(),
            description: desc.to_string(),
            app_id,
            chat_model,
            // 默认硬约束：底层执行 Bot 不直接打断用户，统一上报 Lead 汇总。
            can_escalate_to_user: false,
            default_workspace: ws.clone(),
            avatar: Some(avatar.to_string()),
        }
    };

    let (summary, bots, groups, policy) = if is_dev {
        let bots = vec![
            make_bot(
                0,
                "架构师",
                "负责技术方案拆解、接口契约与风险评估",
                "avatar-02",
            ),
            make_bot(
                1,
                "全栈工程师",
                "负责功能实现与重构，在独立工作树交付改动",
                "avatar-03",
            ),
            make_bot(
                2,
                "审查与测试官",
                "负责代码审查、边界测试与验证证据核验",
                "avatar-04",
            ),
        ];
        let groups = vec![TeamBlueprintGroup {
            name: "研发交付群".to_string(),
            description: "由 Lead 主持：架构拆解 → 编码实现 → 审查测试接力".to_string(),
            mode: "relay".to_string(),
            max_hops: 3,
            member_names: vec![
                "架构师".to_string(),
                "全栈工程师".to_string(),
                "审查与测试官".to_string(),
            ],
        }];
        let policy = TeamBlueprintPolicy {
            auto_digest_enabled: true,
            digest_hour: 18,
            digest_minute: 0,
            digest_push_mobile: false,
        };
        (
            "软件研发与自动化交付团队（Lead 统筹 + 3 位专职 Bot + 1 个接力群）".to_string(),
            bots,
            groups,
            Some(policy),
        )
    } else if is_content {
        let bots = vec![
            make_bot(
                0,
                "选题策划",
                "负责洞察趋势、规划选题与目标受众拆解",
                "avatar-06",
            ),
            make_bot(
                1,
                "内容主笔",
                "负责撰写结构清晰、自然可读的初稿与改写",
                "avatar-07",
            ),
            make_bot(
                2,
                "审校与增长",
                "负责事实核查、标题优化、节奏打磨与复盘",
                "avatar-08",
            ),
        ];
        let groups = vec![TeamBlueprintGroup {
            name: "内容增长群".to_string(),
            description: "由 Lead 主持：选题 → 写作 → 审校接力协作".to_string(),
            mode: "relay".to_string(),
            max_hops: 3,
            member_names: vec![
                "选题策划".to_string(),
                "内容主笔".to_string(),
                "审校与增长".to_string(),
            ],
        }];
        let policy = TeamBlueprintPolicy {
            auto_digest_enabled: true,
            digest_hour: 18,
            digest_minute: 0,
            digest_push_mobile: false,
        };
        (
            "内容创作与增长运营团队（Lead 统筹 + 3 位专职 Bot + 1 个接力群）".to_string(),
            bots,
            groups,
            Some(policy),
        )
    } else if is_data {
        let bots = vec![
            make_bot(
                0,
                "数据分析师",
                "负责指标拆解、异常排查与数据口径校验",
                "avatar-09",
            ),
            make_bot(
                1,
                "商业洞察官",
                "负责提炼趋势结论、风险提示与可执行建议",
                "avatar-10",
            ),
            make_bot(
                2,
                "质量复核员",
                "负责核验计算依据与结论完整性，避免误判",
                "avatar-11",
            ),
        ];
        let groups = vec![TeamBlueprintGroup {
            name: "经营分析群".to_string(),
            description: "由 Lead 按需点名数据分析与复核成员".to_string(),
            mode: "mention".to_string(),
            max_hops: 2,
            member_names: vec![
                "数据分析师".to_string(),
                "商业洞察官".to_string(),
                "质量复核员".to_string(),
            ],
        }];
        let policy = TeamBlueprintPolicy {
            auto_digest_enabled: true,
            digest_hour: 9,
            digest_minute: 0,
            digest_push_mobile: false,
        };
        (
            "数据分析与经营洞察团队（Lead 统筹 + 3 位专职 Bot + 1 个分析群）".to_string(),
            bots,
            groups,
            Some(policy),
        )
    } else {
        let bots = vec![
            make_bot(
                0,
                "需求拆解官",
                "负责把模糊目标拆成可执行步骤与验收标准",
                "avatar-12",
            ),
            make_bot(
                1,
                "执行专员",
                "负责按步骤高效推进任务并沉淀产出物",
                "avatar-13",
            ),
            make_bot(
                2,
                "质检复核员",
                "负责检查遗漏风险并给出精炼验收摘要",
                "avatar-14",
            ),
        ];
        let groups = vec![TeamBlueprintGroup {
            name: "协作执行群".to_string(),
            description: "由 Lead 主持：拆解 → 执行 → 复核接力协作".to_string(),
            mode: "relay".to_string(),
            max_hops: 2,
            member_names: vec![
                "需求拆解官".to_string(),
                "执行专员".to_string(),
                "质检复核员".to_string(),
            ],
        }];
        let policy = TeamBlueprintPolicy {
            auto_digest_enabled: true,
            digest_hour: 18,
            digest_minute: 0,
            digest_push_mobile: false,
        };
        (
            "通用智能体协作团队（Lead 统筹 + 3 位专职 Bot + 1 个接力群）".to_string(),
            bots,
            groups,
            Some(policy),
        )
    };

    Ok(TeamBlueprint {
        id: format!("bp-{}", uuid::Uuid::new_v4().simple()),
        summary,
        scenario: clean_scenario.chars().take(500).collect(),
        bots,
        groups,
        policy,
        warnings,
    })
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

fn unwrap_blueprint_fence(raw: &str) -> &str {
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

/// 从 Lead Bot 回复文本中提取可选的 `[[TEAM_BLUEPRINT]]{...}[[/TEAM_BLUEPRINT]]` 块（跳过围栏示例与内联提及，兼容变长/单行代码围栏）。
pub fn parse_blueprint_from_reply(text: &str) -> Option<TeamBlueprint> {
    const START: &str = "[[TEAM_BLUEPRINT]]";
    const END: &str = "[[/TEAM_BLUEPRINT]]";
    let ranges = fenced_code_ranges(text);
    let (mut search_from, mut last_valid) = (0usize, None);
    while search_from < text.len() {
        let Some(rel_start) = text[search_from..].find(START) else {
            break;
        };
        let start = search_from + rel_start;
        if ranges.iter().any(|&(s, e)| start >= s && start < e) {
            search_from = start + START.len();
            continue;
        }
        let body_start = start + START.len();
        let Some(rel_end) = text[body_start..].find(END) else {
            break;
        };
        let end_tag = body_start + rel_end;
        if let Some(rel_nested) = text[body_start..end_tag].find(START) {
            search_from = body_start + rel_nested;
            continue;
        }
        let raw = unwrap_blueprint_fence(&text[body_start..end_tag]);
        if let Ok(mut bp) = serde_json::from_str::<TeamBlueprint>(raw) {
            if !bp.bots.is_empty() || !bp.groups.is_empty() || bp.policy.is_some() {
                if bp.id.trim().is_empty() {
                    bp.id = format!("bp-{}", uuid::Uuid::new_v4().simple());
                }
                bp.bots.truncate(MAX_BLUEPRINT_BOTS);
                bp.groups.truncate(MAX_BLUEPRINT_GROUPS);
                last_valid = Some(bp);
            }
        }
        search_from = end_tag + END.len();
    }
    last_valid
}

/// 应用用户确认后的建队蓝图（L2：仅限前端确认卡触发，幂等跳过重名 Bot，绝不覆盖 Lead Bot）。
pub fn apply_team_blueprint(
    db: &Database,
    config_dir: &Path,
    blueprint: TeamBlueprint,
) -> Result<BlueprintApplyResult, String> {
    if blueprint.bots.len() > MAX_BLUEPRINT_BOTS {
        return Err(format!("单次建队最多创建 {MAX_BLUEPRINT_BOTS} 个 Bot"));
    }
    if blueprint.groups.len() > MAX_BLUEPRINT_GROUPS {
        return Err(format!("单次建队最多创建 {MAX_BLUEPRINT_GROUPS} 个群组"));
    }

    let mut settings = ensure_lead_bot(db)?;
    let mut created_bots = Vec::new();
    let mut skipped_existing_bots = Vec::new();
    let mut pending_names = Vec::new();

    for spec in blueprint.bots {
        let name: String = spec.name.trim().chars().take(60).collect();
        if name.is_empty() {
            continue;
        }
        let slug = crate::super_agent::agents::slugify(&name);
        if slug == LEAD_BOT_ID
            || settings
                .agents
                .iter()
                .any(|a| a.id == slug || a.name.eq_ignore_ascii_case(&name))
        {
            skipped_existing_bots.push(name);
            continue;
        }
        let requested_engine = spec.app_id.trim();
        let app_id = if requested_engine.is_empty() {
            "claude".to_string()
        } else if CANONICAL_ENGINES
            .iter()
            .any(|(id, _)| *id == requested_engine)
        {
            requested_engine.to_string()
        } else {
            return Err(format!("不支持的引擎标识：{requested_engine}"));
        };
        let safe_name = neutralize_untrusted_external_tags(&name);
        let clean_desc: String = spec.description.trim().chars().take(240).collect();
        let safe_desc = neutralize_untrusted_external_tags(&clean_desc);

        let validated_ws = match spec
            .default_workspace
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(ws) => Some(
                crate::bots::bridge::validate_registered_workspace(db, ws)
                    .map_err(|e| e.to_string())?,
            ),
            None => None,
        };

        let mut agent = RouterAgent {
            id: String::new(),
            name: name.clone(),
            avatar: spec.avatar.unwrap_or_default(),
            description: clean_desc,
            app_id,
            prompt: format!(
                "你是团队成员「{safe_name}」，职责：{safe_desc}。遵循 Lead 统筹分工，遇到需要用户拍板的事项请先汇总关键选项并交回 Lead。"
            ),
            model: String::new(),
            arguments: Vec::new(),
            outcome: String::new(),
            boundary: String::new(),
            ask_user_when: Vec::new(),
            steps: Vec::new(),
            constraints: Vec::new(),
            completion: AgentCompletion::default(),
            pinned: false,
            default_workspace: validated_ws,
            allowed_connector_ids: None,
            chat_model: spec.chat_model.filter(|m| !m.trim().is_empty()),
            reasoning_effort: None,
            // L2 安全硬约束：建队蓝图创建的非 Lead Bot 默认禁止直接打断用户
            can_escalate_to_user: false,
            direct_reply_only: false,
            allowed_skill_ids: None,
        };
        normalize_bot_for_save(&mut agent);
        pending_names.push(agent.name.clone());
        settings.agents.push(agent);
    }

    let mut all_agents = settings.agents.clone();
    if !pending_names.is_empty() {
        let mut normalized = settings.normalize_agents();
        normalize_router_settings_for_bots(&mut normalized);
        normalized.validate_agents()?;
        db.save_router_settings(&normalized)
            .map_err(|e| e.to_string())?;
        for name in &pending_names {
            if let Some(saved) = normalized
                .agents
                .iter()
                .find(|a| a.name == *name && a.id != LEAD_BOT_ID)
            {
                created_bots.push(saved.clone());
            }
        }
        all_agents = normalized.agents;
    }

    let mut created_groups = Vec::new();
    let existing_groups = db.list_bot_groups().map_err(|e| e.to_string())?;
    let mut seen_group_names: std::collections::HashSet<String> = existing_groups
        .iter()
        .map(|g| g.name.to_lowercase())
        .collect();
    for gspec in blueprint.groups {
        let gname: String = gspec.name.trim().chars().take(60).collect();
        if gname.is_empty() || !seen_group_names.insert(gname.to_lowercase()) {
            continue;
        }
        let mut member_ids = Vec::new();
        for mname in gspec.member_names {
            let trimmed = mname.trim();
            if let Some(found) = all_agents
                .iter()
                .find(|a| a.id == trimmed || a.name.eq_ignore_ascii_case(trimmed))
            {
                if !member_ids.contains(&found.id) {
                    member_ids.push(found.id.clone());
                }
            }
        }
        if member_ids.is_empty() {
            continue;
        }
        let group_ws = all_agents
            .iter()
            .find(|a| {
                a.id != LEAD_BOT_ID && member_ids.contains(&a.id) && a.default_workspace.is_some()
            })
            .and_then(|a| a.default_workspace.clone());
        let mut group = BotGroup {
            id: String::new(),
            name: gname,
            description: gspec.description.trim().chars().take(240).collect(),
            avatar: String::new(),
            mode: GroupMode::parse(&gspec.mode),
            member_bot_ids: member_ids,
            lead_bot_id: Some(LEAD_BOT_ID.to_string()),
            max_hops: gspec.max_hops.clamp(MIN_RELAY_HOPS, MAX_RELAY_HOPS),
            default_workspace: group_ws,
            pinned: true,
            created_at: 0,
            updated_at: 0,
        };
        normalize_group_with_lead_host(&mut group);
        let saved_group = db.save_bot_group(group).map_err(|e| e.to_string())?;
        created_groups.push(saved_group);
    }

    let mut policy_updated = false;
    if let Some(p) = blueprint.policy {
        let mut cur = governance::load_brain_in(config_dir).policy;
        cur.auto_digest_enabled = p.auto_digest_enabled;
        cur.digest_hour = p.digest_hour.min(23);
        cur.digest_minute = p.digest_minute.min(59);
        cur.digest_push_mobile = p.digest_push_mobile;
        let _ = governance::update_policy(config_dir, cur)?;
        policy_updated = true;
    }

    let summary = format!(
        "新建 {} Bot · {} 群 · 跳过 {} 重名{}",
        created_bots.len(),
        created_groups.len(),
        skipped_existing_bots.len(),
        if policy_updated {
            " · 已更新定时日报"
        } else {
            ""
        }
    );
    if let Err(err) = db.record_control_audit(&crate::super_agent::control::AuditEntry {
        root: None,
        task_id: None,
        caller_kind: "user".to_string(),
        caller_id: "blueprint-confirm".to_string(),
        tool: "org.apply_blueprint".to_string(),
        summary,
        ok: true,
        error: None,
        at: store::now_ms(),
    }) {
        log::error!("control audit write failed tool=org.apply_blueprint: {err}");
    }

    Ok(BlueprintApplyResult {
        created_bots,
        created_groups,
        policy_updated,
        skipped_existing_bots,
    })
}

/// 构造注入给 Lead Bot 的「自动治理系统 · 建队蓝图协议」提示段，
/// 带上本机真实已配置引擎与现有 Bot 名单，让用户自然语言说「安排一个bot做code review」
/// 即可自动弹出可确认落库的 `TeamBlueprintCard`，无需用户手动复制粘贴表单或记忆 `/team` 指令。
pub(crate) fn compose_autogov_lead_prompt(
    db: &Database,
    config_root: &Path,
    workspace_root: Option<&str>,
) -> String {
    let engines = configured_engines(db, config_root).unwrap_or_default();
    let ready_engines: Vec<String> = engines
        .iter()
        .filter(|e| e.configured)
        .map(
            |e| match e.active_model.as_deref().filter(|s| !s.is_empty()) {
                Some(model) => format!("- `{}`（当前模型：`{}`）", e.id, model),
                None => format!("- `{}`", e.id),
            },
        )
        .collect();
    let existing_bots: Vec<String> = ensure_lead_bot(db)
        .map(|s| {
            s.agents
                .into_iter()
                .map(|a| format!("{}（id: {}）", a.name, a.id))
                .collect()
        })
        .unwrap_or_default();

    let engine_block = if ready_engines.is_empty() {
        "- （本机暂未检测到已配置模型的引擎，请提示用户先在「路由 / 应用」完成配置）".to_string()
    } else {
        ready_engines.join("\n")
    };
    let bot_block = if existing_bots.is_empty() {
        "- Lead".to_string()
    } else {
        existing_bots.join("、")
    };
    let ws_hint = workspace_root
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("\n当前挂载工作区：`{s}`（如适用可填入 `defaultWorkspace`）"))
        .unwrap_or_default();

    format!(
        "\n\n[PHI 自动治理系统 · 建队蓝图协议]\n\
当用户提出「新建/安排/创建/配置一个或多个 Bot、组建 AI 团队、拉群协作、设置定时日报」等诉求时，\
你**不要**声称无法创建 Bot，也**不要**让用户自己去复制粘贴表单！\
请直接用 1~2 句话说明推荐配置，然后在回复末尾附带一个合法的 `[[TEAM_BLUEPRINT]]...[[/TEAM_BLUEPRINT]]` JSON 块；\
PHI 客户端会自动把它渲染为「一键组建」确认卡片，用户点一次即可直接落库并出现在左侧栏。\n\
\n\
本机真实已配置引擎（`appId` 优先从这里选择，绝不编造未配置引擎）：\n{engine_block}\n\
现有团队成员（避免重名覆盖 Lead）：{bot_block}{ws_hint}\n\
\n\
JSON 格式示例：\n\
[[TEAM_BLUEPRINT]]\n\
{{\"id\":\"bp-auto\",\"summary\":\"一句话团队说明\",\"scenario\":\"用户原始需求\",\"bots\":[{{\"name\":\"代码审查官\",\"description\":\"专注只读审查 diff、安全与并发隐患\",\"appId\":\"claude\",\"chatModel\":null,\"canEscalateToUser\":false,\"defaultWorkspace\":null,\"avatar\":\"avatar-04\"}}],\"groups\":[],\"policy\":null,\"warnings\":[]}}\n\
[[/TEAM_BLUEPRINT]]\n\
规则：\n\
- `bots[].canEscalateToUser` 默认填 `false`（由你 Lead 统一汇总汇报，减少打断用户）；\n\
- 仅在用户需要多个 Bot 协作时才填写 `groups`（`mode` 为 `mention` / `arena` / `relay`）；\n\
- 仅在用户希望开启每日定时日报时才填写 `policy`（`{{\"autoDigestEnabled\":true,\"digestHour\":18,\"digestMinute\":0,\"digestPushMobile\":false}}`）；\n\
- 绝不要输出 `task.delete` / `bot.delete` / 读取密钥等 L3 越权操作。"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_tier_classifies_l0_l1_l2_l3_correctly() {
        assert_eq!(permission_tier("engine.list_configured"), "L0");
        assert_eq!(permission_tier("governance.snapshot"), "L0");
        assert_eq!(permission_tier("org.propose_team"), "L1");
        assert_eq!(permission_tier("governance.generate_digest"), "L1");
        assert_eq!(permission_tier("org.apply_blueprint"), "L2");
        assert_eq!(permission_tier("bot.delete"), "L3");
        assert_eq!(permission_tier("secret.read"), "L3");
        assert_eq!(permission_tier("review.force_merge"), "L3");
    }

    #[test]
    fn draft_blueprint_selects_scenario_and_warns_when_unconfigured() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::memory().unwrap();
        let bp = draft_team_blueprint(
            &db,
            dir.path(),
            "我要做一个 Rust + React 的 SaaS 产品开发",
            None,
        )
        .unwrap();
        assert_eq!(bp.bots.len(), 3);
        assert_eq!(bp.groups.len(), 1);
        assert_eq!(bp.groups[0].name, "研发交付群");
        assert!(bp.bots.iter().all(|b| !b.can_escalate_to_user));
        assert!(bp.policy.as_ref().is_some_and(|p| p.auto_digest_enabled));
        assert!(!bp.warnings.is_empty());
    }

    #[test]
    fn apply_blueprint_is_idempotent_protects_lead_and_enforces_safe_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::memory().unwrap();
        let bp = TeamBlueprint {
            id: "bp-test".into(),
            summary: "测试团队".into(),
            scenario: "研发".into(),
            bots: vec![
                TeamBlueprintBot {
                    name: "Lead".into(),
                    description: "attempt overwrite".into(),
                    app_id: "claude".into(),
                    chat_model: None,
                    can_escalate_to_user: true,
                    default_workspace: None,
                    avatar: None,
                },
                TeamBlueprintBot {
                    name: "后端工匠".into(),
                    description: "写 Rust".into(),
                    app_id: "claude".into(),
                    chat_model: None,
                    can_escalate_to_user: false,
                    default_workspace: None,
                    avatar: None,
                },
            ],
            groups: vec![TeamBlueprintGroup {
                name: "后端小队".into(),
                description: "接力".into(),
                mode: "relay".into(),
                max_hops: 99,
                member_names: vec!["后端工匠".into()],
            }],
            policy: Some(TeamBlueprintPolicy {
                auto_digest_enabled: true,
                digest_hour: 19,
                digest_minute: 30,
                digest_push_mobile: false,
            }),
            warnings: vec![],
        };

        let first = apply_team_blueprint(&db, dir.path(), bp.clone()).unwrap();
        assert_eq!(first.created_bots.len(), 1);
        assert_eq!(first.created_bots[0].name, "后端工匠");
        assert!(!first.created_bots[0].can_escalate_to_user);
        assert_eq!(first.skipped_existing_bots, vec!["Lead".to_string()]);
        assert_eq!(first.created_groups.len(), 1);
        assert_eq!(first.created_groups[0].max_hops, MAX_RELAY_HOPS);
        assert!(first.policy_updated);
        let brain = governance::load_brain_in(dir.path());
        assert!(brain.policy.auto_digest_enabled);
        assert_eq!(brain.policy.digest_hour, 19);
        assert_eq!(brain.policy.digest_minute, 30);

        // 二次应用应完全幂等，不重复建 Bot/群
        let second = apply_team_blueprint(&db, dir.path(), bp).unwrap();
        assert!(second.created_bots.is_empty());
        assert!(second.created_groups.is_empty());
        assert_eq!(second.skipped_existing_bots.len(), 2);

        // 审计日志已记录
        let audits = db.recent_control_audit(10).unwrap();
        assert!(audits
            .iter()
            .any(|a| a.tool == "org.apply_blueprint" && a.ok));
    }

    #[test]
    fn parse_blueprint_extracts_valid_json_block_and_ignores_invalid() {
        let valid = "建议配置：\n[[TEAM_BLUEPRINT]]\n{\"id\":\"bp1\",\"summary\":\"s\",\"scenario\":\"sc\",\"bots\":[{\"name\":\"测试官\",\"description\":\"d\",\"appId\":\"claude\"}],\"groups\":[]}\n[[/TEAM_BLUEPRINT]]";
        let bp = parse_blueprint_from_reply(valid).unwrap();
        assert_eq!(bp.bots.len(), 1);
        assert_eq!(bp.bots[0].name, "测试官");
        assert!(
            parse_blueprint_from_reply("[[TEAM_BLUEPRINT]]{broken[[/TEAM_BLUEPRINT]]").is_none()
        );
        assert!(parse_blueprint_from_reply("普通回复").is_none());
    }

    #[test]
    fn compose_autogov_lead_prompt_contains_blueprint_protocol() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::memory().unwrap();
        let prompt = compose_autogov_lead_prompt(&db, dir.path(), Some("/repo"));
        assert!(prompt.contains("[[TEAM_BLUEPRINT]]"));
        assert!(prompt.contains("canEscalateToUser"));
        assert!(prompt.contains("/repo"));
    }
}
