//! 全局 Bot 对话与群组三大协作引擎（`@点名` / `同题竞跑 Arena` / `自动接力调度 Relay`）。

use std::collections::HashSet;
use std::future::Future;
use std::time::Instant;

use tauri::Manager;
use tokio::task::JoinSet;

use crate::bots::commands::{ensure_lead_bot, normalize_group_with_lead_host};
use crate::bots::domain::{local_node_identity, resolve_workspace_ref, LocalNodeIdentity};
use crate::bots::model::{
    ArenaCandidateReply, BotAttachment, BotGroup, BotMessage, GroupMode, MessageSenderKind,
    MessageStatus, SendMessageResult, ThreadTargetKind, MAX_ARENA_MEMBERS, MAX_MESSAGE_CHARS,
};
use crate::bots::store::compose_dual_memory_prompt;
use crate::bots::workspace_ctx::collect_workspace_context;
use crate::error::AppError;
use crate::super_agent::model::RouterAgent;
use crate::super_agent::sidecar::SidecarEpisode;
use crate::super_agent::store::now_ms;
use crate::Database;

/// 线程 id → 正在进行的回复（序号 + 取消信号）。
type ActiveBotRuns = tokio::sync::Mutex<
    std::collections::HashMap<String, Vec<(u64, tokio::sync::oneshot::Sender<()>)>>,
>;

fn active_bot_runs() -> &'static ActiveBotRuns {
    static RUNS: std::sync::OnceLock<ActiveBotRuns> = std::sync::OnceLock::new();
    RUNS.get_or_init(|| tokio::sync::Mutex::new(std::collections::HashMap::new()))
}

fn next_bot_run_id() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    COUNTER.fetch_add(1, Ordering::Relaxed)
}

pub async fn cancel_run(thread_id: &str) -> bool {
    let entries = {
        let mut guard = active_bot_runs().lock().await;
        guard.remove(thread_id.trim())
    };
    if let Some(list) = entries {
        let had = !list.is_empty();
        for (_, tx) in list {
            let _ = tx.send(());
        }
        had
    } else {
        false
    }
}
/// 拼进上下文的历史消息条数上限。
const HISTORY_MESSAGE_LIMIT: usize = 16;

// ------------------------------------------------------------------ @Mention 解析

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MentionRouting {
    pub target_bot_ids: Vec<String>,
    pub routing_note: Option<String>,
    pub mentioned_all: bool,
}

/// 解析群消息里的 `@<id>`、`@<name>` 与 `@all`（大小写不敏感，去重保序）。
///
/// 安全约束：若用户未显式 `@` 任何成员，仅路由给 `lead_bot_id` 或首位成员并给出明确
/// `routing_note`，绝不静默全员回复烧 Token。
pub fn parse_mentions(
    content: &str,
    members: &[RouterAgent],
    lead_bot_id: Option<&str>,
) -> MentionRouting {
    if members.is_empty() {
        return MentionRouting {
            target_bot_ids: Vec::new(),
            routing_note: Some("群内暂无可用 Bot 成员".into()),
            mentioned_all: false,
        };
    }

    let lower = content.to_lowercase();

    // 检查 @all（独立 token，避免误命中 email 如 foo@all.com）
    // 编制上限与直接并发扇出上限分离：大群最多并发唤醒前 MAX_DIRECT_FANOUT 位。
    if contains_at_token(&lower, "all") {
        let cap = crate::bots::model::MAX_DIRECT_FANOUT;
        let all_ids: Vec<String> = members.iter().take(cap).map(|m| m.id.clone()).collect();
        let note = if members.len() > cap {
            format!(
                "已 @all，为防扇出失控仅并发派发前 {cap} 位成员（共 {} 位）",
                members.len()
            )
        } else {
            "已 @all，派发给群内全部成员".into()
        };
        return MentionRouting {
            target_bot_ids: all_ids,
            routing_note: Some(note),
            mentioned_all: true,
        };
    }

    // 收集所有出现位置并按出现顺序去重
    let mut hits: Vec<(usize, String)> = Vec::new();
    for member in members {
        let id_needle = member.id.trim().to_lowercase();
        let name_needle = member.name.trim().to_lowercase();

        let id_pos = (!id_needle.is_empty())
            .then(|| find_at_token_pos(&lower, &id_needle))
            .flatten();
        let name_pos = (!name_needle.is_empty())
            .then(|| find_at_token_pos(&lower, &name_needle))
            .flatten();

        let earliest = match (id_pos, name_pos) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };

        if let Some(pos) = earliest {
            hits.push((pos, member.id.clone()));
        }
    }

    hits.sort_by_key(|(pos, _)| *pos);
    let mut seen = HashSet::new();
    let mut target_bot_ids = Vec::new();
    for (_, id) in hits {
        if seen.insert(id.clone()) {
            target_bot_ids.push(id);
        }
    }

    if !target_bot_ids.is_empty() {
        return MentionRouting {
            target_bot_ids,
            routing_note: None,
            mentioned_all: false,
        };
    }

    // 未显式点名：仅交由主持人或首位成员回复
    let fallback = lead_bot_id
        .and_then(|lead| members.iter().find(|m| m.id == lead))
        .unwrap_or(&members[0]);
    MentionRouting {
        target_bot_ids: vec![fallback.id.clone()],
        routing_note: Some(format!(
            "未显式 @点名，已默认交由「{}」回复（使用 @Bot名 或 @all 可指定其他成员）",
            fallback.name
        )),
        mentioned_all: false,
    }
}

fn contains_at_token(lower_text: &str, token: &str) -> bool {
    find_at_token_pos(lower_text, token).is_some()
}

fn is_token_boundary_before(ch: char) -> bool {
    !ch.is_alphanumeric() && ch != '_' && ch != '-'
}

fn is_token_boundary_after(ch: char) -> bool {
    !ch.is_alphanumeric() && ch != '_' && ch != '-'
}

fn find_at_token_pos(lower_text: &str, lower_token: &str) -> Option<usize> {
    if lower_token.is_empty() {
        return None;
    }
    let needle = format!("@{lower_token}");
    let mut search_from = 0;
    while let Some(rel) = lower_text[search_from..].find(&needle) {
        let start = search_from + rel;
        let end = start + needle.len();

        let prev_ok = lower_text[..start]
            .chars()
            .next_back()
            .map(is_token_boundary_before)
            .unwrap_or(true);
        let next_ok = lower_text[end..]
            .chars()
            .next()
            .map(is_token_boundary_after)
            .unwrap_or(true);

        if prev_ok && next_ok {
            return Some(start);
        }
        search_from = start + 1;
    }
    None
}

// ------------------------------------------------------------------ Relay 协议解析

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RelayDirective {
    /// 交接给指定群成员继续下一跳。
    Handoff { target: String, note: String },
    /// 暂停并交回给用户决策。
    AwaitUser { note: String },
    /// 自然结束本轮接力。
    Done,
}

/// 从 Bot 回复文本中解析接力控制指令，同时返回去掉控制标记后的干净正文（按 CommonMark 规则忽略围栏代码块内的示例指令）。
pub fn parse_relay_directive(raw: &str) -> (String, RelayDirective) {
    let mut cleaned_lines: Vec<&str> = Vec::new();
    let mut directive = RelayDirective::Done;
    let mut fence: Option<(char, usize)> = None;

    for line in raw.lines() {
        let trimmed = line.trim();
        let first_char = trimmed.chars().next();
        if let Some(ch @ ('`' | '~')) = first_char {
            let run_len = trimmed.chars().take_while(|&c| c == ch).count();
            if run_len >= 3 {
                let rest = &trimmed[run_len..];
                match fence {
                    None => {
                        // 反引号围栏若同行包含反引号（如 ```inline```）则视为行内代码，不开启跨行围栏
                        if ch == '~' || !rest.contains('`') {
                            fence = Some((ch, run_len));
                        }
                        cleaned_lines.push(line);
                        continue;
                    }
                    Some((open_ch, open_len)) => {
                        // 仅同字符、长度 >= 开启长度、且行尾无 info string 时才闭合围栏
                        if open_ch == ch && run_len >= open_len && rest.trim().is_empty() {
                            fence = None;
                        }
                        cleaned_lines.push(line);
                        continue;
                    }
                }
            }
        }
        if fence.is_some() {
            cleaned_lines.push(line);
            continue;
        }
        if line.starts_with("    ") || line.starts_with('\t') || trimmed.starts_with('>') {
            cleaned_lines.push(line);
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("[[HANDOFF:") {
            if let Some(end_idx) = rest.find("]]") {
                let target_raw = rest[..end_idx].trim().trim_start_matches('@').trim();
                let note = rest[end_idx + 2..].trim().to_string();
                if !target_raw.is_empty() {
                    directive = RelayDirective::Handoff {
                        target: target_raw.to_string(),
                        note,
                    };
                    continue;
                }
            }
        }
        if let Some(rest) = trimmed.strip_prefix("[[AWAIT_USER]]") {
            directive = RelayDirective::AwaitUser {
                note: rest.trim().to_string(),
            };
            continue;
        }
        if trimmed == "[[DONE]]" {
            directive = RelayDirective::Done;
            continue;
        }
        cleaned_lines.push(line);
    }

    let cleaned = cleaned_lines.join("\n").trim().to_string();
    (cleaned, directive)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelayStepOutcome {
    pub bot_id: String,
    pub bot_name: String,
    pub engine_id: String,
    pub model: Option<String>,
    pub content: String,
    pub status: MessageStatus,
    pub hop_index: u32,
    pub duration_ms: i64,
    pub handoff: Option<BotAttachment>,
}

/// 为 Relay 单跳回复构造完整附件列表（交接卡 + 执行溯源）。
pub fn build_relay_message_attachments(
    step: &RelayStepOutcome,
    node: Option<&LocalNodeIdentity>,
    workspace_key: Option<String>,
) -> Vec<BotAttachment> {
    let mut attachments: Vec<BotAttachment> = step.handoff.iter().cloned().collect();
    if step.status != MessageStatus::Error {
        if let Some(n) = node {
            attachments.push(BotAttachment::ExecutionMeta {
                node_id: n.node_id.clone(),
                node_name: n.display_name.clone(),
                engine_id: step.engine_id.clone(),
                model: step.model.clone().unwrap_or_default(),
                workspace_key,
            });
        }
    }
    attachments
}

/// 可测试的 Relay 自动接力循环核心（兼容不返回 model 的简化 responder）。
pub async fn run_relay_loop<F, Fut>(
    members: &[RouterAgent],
    start_bot_id: &str,
    max_hops: u32,
    initial_prompt: &str,
    mut responder: F,
) -> (Vec<RelayStepOutcome>, bool)
where
    F: FnMut(&RouterAgent, u32, &str) -> Fut,
    Fut: Future<Output = Result<(String, i64), String>>,
{
    run_relay_loop_with_meta(
        members,
        start_bot_id,
        max_hops,
        initial_prompt,
        move |b, h, p| {
            let fut = responder(b, h, p);
            async move { fut.await.map(|(text, ms)| (text, ms, String::new())) }
        },
    )
    .await
}

/// 完整版 Relay 自动接力循环核心：保留每跳实际命中的 `engine_id` 与 `model`，供执行溯源使用。
///
/// 强制执行三大安全闸门：
/// 1. 跳数严格钳位在 `group.clamped_max_hops()`（`1..=5`），到达上限若仍有交接则暂停并 `awaiting_user = true`；
/// 2. `[[AWAIT_USER]]` 立即暂停并交回给人；
/// 3. 禁止接力给自己或非本群成员（直接收敛并记日志）。
pub async fn run_relay_loop_with_meta<F, Fut>(
    members: &[RouterAgent],
    start_bot_id: &str,
    max_hops: u32,
    initial_prompt: &str,
    responder: F,
) -> (Vec<RelayStepOutcome>, bool)
where
    F: FnMut(&RouterAgent, u32, &str) -> Fut,
    Fut: Future<Output = Result<(String, i64, String), String>>,
{
    run_relay_loop_with_meta_and_hook(
        members,
        start_bot_id,
        max_hops,
        initial_prompt,
        responder,
        |_| {},
    )
    .await
}

/// 同 `run_relay_loop_with_meta`，但在每一跳完成时立即触发 `on_step` 回调以支持逐跳即时落库与断点恢复。
pub async fn run_relay_loop_with_meta_and_hook<F, Fut, H>(
    members: &[RouterAgent],
    start_bot_id: &str,
    max_hops: u32,
    initial_prompt: &str,
    responder: F,
    on_step: H,
) -> (Vec<RelayStepOutcome>, bool)
where
    F: FnMut(&RouterAgent, u32, &str) -> Fut,
    Fut: Future<Output = Result<(String, i64, String), String>>,
    H: FnMut(&RelayStepOutcome),
{
    run_relay_loop_with_lead_and_hook(
        members,
        start_bot_id,
        None,
        max_hops,
        initial_prompt,
        responder,
        on_step,
    )
    .await
}

/// 支持显式群 `lead_bot_id` 的 Relay 接力循环。
#[allow(clippy::too_many_arguments)]
pub async fn run_relay_loop_with_lead_and_hook<F, Fut, H>(
    members: &[RouterAgent],
    start_bot_id: &str,
    lead_bot_id: Option<&str>,
    max_hops: u32,
    initial_prompt: &str,
    mut responder: F,
    mut on_step: H,
) -> (Vec<RelayStepOutcome>, bool)
where
    F: FnMut(&RouterAgent, u32, &str) -> Fut,
    Fut: Future<Output = Result<(String, i64, String), String>>,
    H: FnMut(&RelayStepOutcome),
{
    let budget = max_hops.clamp(
        crate::bots::model::MIN_RELAY_HOPS,
        crate::bots::model::MAX_RELAY_HOPS,
    );
    let mut steps = Vec::new();
    let mut current_id = start_bot_id.to_string();
    let mut hop_prompt = initial_prompt.to_string();
    let mut awaiting_user = false;

    for hop in 1..=budget {
        let Some(bot) = members.iter().find(|m| m.id == current_id) else {
            log::warn!("relay target bot '{current_id}' not found in group members, stopping");
            break;
        };

        match responder(bot, hop, &hop_prompt).await {
            Ok((raw_reply, duration_ms, raw_model)) => {
                let model = (!raw_model.trim().is_empty()).then_some(raw_model);
                let (cleaned, directive) = parse_relay_directive(&raw_reply);
                match directive {
                    RelayDirective::Done => {
                        let outcome = RelayStepOutcome {
                            bot_id: bot.id.clone(),
                            bot_name: bot.name.clone(),
                            engine_id: bot.app_id.clone(),
                            model,
                            content: cleaned,
                            status: MessageStatus::Done,
                            hop_index: hop,
                            duration_ms,
                            handoff: None,
                        };
                        on_step(&outcome);
                        steps.push(outcome);
                        break;
                    }
                    RelayDirective::AwaitUser { note } => {
                        // 硬策略拦截：禁止直接打断用户的底层 Bot 在存在 Lead 且跳数未耗尽时，
                        // 自动转交 Lead Bot 汇总裁决，避免百人团队同时弹 Needs You 轰炸用户。
                        let lead_target = if !bot.can_escalate_to_user && hop < budget {
                            let target_lead = lead_bot_id
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .unwrap_or(crate::bots::model::LEAD_BOT_ID);
                            members
                                .iter()
                                .find(|m| m.id != bot.id && m.id == target_lead)
                        } else {
                            None
                        };
                        if let Some(lead) = lead_target {
                            let escal_note = if note.is_empty() {
                                format!("{} 受限不能直接上报用户，请 Lead 汇总裁决", bot.name)
                            } else {
                                format!("{} 上报 Lead 汇总：{note}", bot.name)
                            };
                            let outcome = RelayStepOutcome {
                                bot_id: bot.id.clone(),
                                bot_name: bot.name.clone(),
                                engine_id: bot.app_id.clone(),
                                model,
                                content: if cleaned.is_empty() {
                                    escal_note.clone()
                                } else {
                                    cleaned
                                },
                                status: MessageStatus::Done,
                                hop_index: hop,
                                duration_ms,
                                handoff: Some(BotAttachment::RelayHandoff {
                                    from_bot_id: bot.id.clone(),
                                    to_bot_id: Some(lead.id.clone()),
                                    hop,
                                    max_hops: budget,
                                    note: escal_note.clone(),
                                    awaiting_user: false,
                                }),
                            };
                            on_step(&outcome);
                            steps.push(outcome.clone());
                            current_id = lead.id.clone();
                            hop_prompt = if outcome.content == escal_note {
                                escal_note
                            } else {
                                format!("{}\n\n{escal_note}", outcome.content)
                            };
                            continue;
                        }
                        awaiting_user = true;
                        let outcome = RelayStepOutcome {
                            bot_id: bot.id.clone(),
                            bot_name: bot.name.clone(),
                            engine_id: bot.app_id.clone(),
                            model,
                            content: if cleaned.is_empty() {
                                note.clone()
                            } else {
                                cleaned
                            },
                            status: MessageStatus::AwaitingUser,
                            hop_index: hop,
                            duration_ms,
                            handoff: Some(BotAttachment::RelayHandoff {
                                from_bot_id: bot.id.clone(),
                                to_bot_id: None,
                                hop,
                                max_hops: budget,
                                note: if note.is_empty() {
                                    "需要你的确认后再继续下一跳".into()
                                } else {
                                    note
                                },
                                awaiting_user: true,
                            }),
                        };
                        on_step(&outcome);
                        steps.push(outcome);
                        break;
                    }
                    RelayDirective::Handoff { target, note } => {
                        let resolved = resolve_member(members, &target);
                        match resolved {
                            None => {
                                log::warn!(
                                    "relay handoff from '{}' to unknown member '{}', converging",
                                    bot.id,
                                    target
                                );
                                let outcome = RelayStepOutcome {
                                    bot_id: bot.id.clone(),
                                    bot_name: bot.name.clone(),
                                    engine_id: bot.app_id.clone(),
                                    model,
                                    content: cleaned,
                                    status: MessageStatus::Done,
                                    hop_index: hop,
                                    duration_ms,
                                    handoff: Some(BotAttachment::RoutingNote {
                                        note: format!("忽略无效接力目标 @{target}，已自动结束本轮"),
                                    }),
                                };
                                on_step(&outcome);
                                steps.push(outcome);
                                break;
                            }
                            Some(next_bot) if next_bot.id == bot.id => {
                                log::warn!(
                                    "relay self-handoff blocked for bot '{}', converging",
                                    bot.id
                                );
                                let outcome = RelayStepOutcome {
                                    bot_id: bot.id.clone(),
                                    bot_name: bot.name.clone(),
                                    engine_id: bot.app_id.clone(),
                                    model,
                                    content: cleaned,
                                    status: MessageStatus::Done,
                                    hop_index: hop,
                                    duration_ms,
                                    handoff: Some(BotAttachment::RoutingNote {
                                        note: "已拦截自接力，本轮自动收敛".into(),
                                    }),
                                };
                                on_step(&outcome);
                                steps.push(outcome);
                                break;
                            }
                            Some(next_bot) => {
                                let reached_limit = hop >= budget;
                                if reached_limit {
                                    awaiting_user = true;
                                }
                                let handoff_note = if note.is_empty() {
                                    format!("交接给「{}」继续处理", next_bot.name)
                                } else {
                                    note.clone()
                                };
                                let outcome = RelayStepOutcome {
                                    bot_id: bot.id.clone(),
                                    bot_name: bot.name.clone(),
                                    engine_id: bot.app_id.clone(),
                                    model,
                                    content: cleaned.clone(),
                                    status: if reached_limit {
                                        MessageStatus::AwaitingUser
                                    } else {
                                        MessageStatus::Done
                                    },
                                    hop_index: hop,
                                    duration_ms,
                                    handoff: Some(BotAttachment::RelayHandoff {
                                        from_bot_id: bot.id.clone(),
                                        to_bot_id: Some(next_bot.id.clone()),
                                        hop,
                                        max_hops: budget,
                                        note: handoff_note.clone(),
                                        awaiting_user: reached_limit,
                                    }),
                                };
                                on_step(&outcome);
                                steps.push(outcome);

                                if reached_limit {
                                    break;
                                }

                                current_id = next_bot.id.clone();
                                hop_prompt = format!(
                                    "上一棒「{}」（@{}）的交接内容：\n{}\n\n交接说明：{}\n\n请接续完成你的职责。",
                                    bot.name, bot.id, cleaned, handoff_note
                                );
                            }
                        }
                    }
                }
            }
            Err(err) => {
                let outcome = RelayStepOutcome {
                    bot_id: bot.id.clone(),
                    bot_name: bot.name.clone(),
                    engine_id: bot.app_id.clone(),
                    model: None,
                    content: err,
                    status: MessageStatus::Error,
                    hop_index: hop,
                    duration_ms: 0,
                    handoff: None,
                };
                on_step(&outcome);
                steps.push(outcome);
                break;
            }
        }
    }

    (steps, awaiting_user)
}

fn resolve_member<'a>(members: &'a [RouterAgent], token: &str) -> Option<&'a RouterAgent> {
    let needle = token.trim().to_lowercase();
    members
        .iter()
        .find(|m| m.id.to_lowercase() == needle || m.name.to_lowercase() == needle)
}

/// 解析 Relay 续跑的下一棒目标与带人工纠偏指令的提示词。
///
/// 仅从最近一条处于 `awaiting_user == true` 的 `RelayHandoff` 附件解析目标：
/// - 若存在 `to_bot_id`，续跑直接交给该目标；
/// - 若 `to_bot_id` 为 `None`（例如 `[[AWAIT_USER]]`），回到发起确认的 `from_bot_id`；
/// - 不跨轮误抓更早已完成轮次的历史交接目标。
pub fn resolve_relay_resume(
    history: &[BotMessage],
    lead_bot_id: Option<&str>,
    fallback_first_id: &str,
    steering_text: &str,
) -> (String, String) {
    let resume_target = history.iter().rev().find_map(|msg| {
        msg.attachments.iter().find_map(|att| match att {
            BotAttachment::RelayHandoff {
                from_bot_id,
                to_bot_id,
                awaiting_user: true,
                ..
            } => Some(to_bot_id.clone().unwrap_or_else(|| from_bot_id.clone())),
            _ => None,
        })
    });

    let start_id = resume_target
        .or_else(|| lead_bot_id.map(str::to_string))
        .unwrap_or_else(|| fallback_first_id.to_string());

    let steering = steering_text.trim();
    let instruction = if steering.is_empty() {
        "用户已授权继续下一跳接力，请承接上文继续完成你的职责。".to_string()
    } else {
        format!("用户已授权继续下一跳接力，并补充纠偏要求：\n{steering}\n\n请按此纠偏要求承接上文继续完成你的职责。")
    };

    (start_id, compose_user_prompt(history, &instruction))
}

/// 生成 Arena 同题竞跑汇总文案：全部失败时明确汇总各候选报错，绝不宣称成功。
pub fn format_arena_summary(candidates: &[ArenaCandidateReply], all_failed: bool) -> String {
    if !all_failed {
        return format!(
            "同题竞跑已完成（{} 位 Bot 参与），请对比并选择要采纳为主线的方案。",
            candidates.len()
        );
    }
    let reasons: Vec<String> = candidates
        .iter()
        .map(|c| {
            let reason = c
                .error
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("未知错误");
            format!("{}：{}", c.bot_name, reason)
        })
        .collect();
    format!("同题竞跑全部候选失败：{}", reasons.join("；"))
}

// ------------------------------------------------------------------ 提示词组装

pub fn compose_bot_system_prompt(
    bot: &RouterAgent,
    workspace_root: Option<&str>,
    workspace_snapshot: Option<&str>,
    memory_block: Option<&str>,
    group: Option<(&BotGroup, &[RouterAgent])>,
) -> String {
    let mut sys = String::new();
    let harness = bot.harness();
    if harness.is_empty() {
        sys.push_str(&format!(
            "你是 PHI 全局 Bot「{}」（id: {}）。请用清晰、务实、结构化的中文（或跟随用户语言）回复。",
            bot.name, bot.id
        ));
    } else {
        sys.push_str(&harness);
    }

    match workspace_root.map(str::trim).filter(|s| !s.is_empty()) {
        Some(root) => {
            sys.push_str(&format!(
                "\n\n[当前上下文作用域]\n你当前挂载在本地工作区：{root}。回答请紧密结合该项目的工程语境，避免臆造未验证的文件内容。"
            ));
            if let Some(snapshot) = workspace_snapshot.filter(|s| !s.trim().is_empty()) {
                sys.push_str(snapshot);
            }
        }
        None => {
            sys.push_str(
                "\n\n[当前上下文作用域]\n当前处于全局对话模式（未挂载任何本地代码工作区）。你只负责分析、规划、问答与草案生成，不要假装自己已经修改了本地文件或执行了终端命令。",
            );
        }
    }

    if let Some(mem) = memory_block.map(str::trim).filter(|s| !s.is_empty()) {
        sys.push('\n');
        sys.push_str(mem);
    }

    if let Some(allowed) = &bot.allowed_connector_ids {
        let cleaned: Vec<&str> = allowed
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect();
        if cleaned.is_empty() {
            sys.push_str(
                "\n\n[连接器权限边界]\n当前岗位未获授权使用任何外部连接器。请勿尝试调用外部 SaaS 连接器工具；若任务确实需要外部数据，请明确提示用户为你开通对应连接器权限。",
            );
        } else {
            sys.push_str(&format!(
                "\n\n[连接器权限边界]\n当前岗位仅被授权使用以下外部连接器：{}\n超出授权范围的连接器严禁调用；如需访问其他外部系统，请向用户说明并申请授权。",
                cleaned.join(", ")
            ));
        }
    }

    if bot.direct_reply_only {
        sys.push_str(
            "\n\n[直答模式已启用]\n当前 Bot 配置为轻量直答模式：请直接在当前对话中给出简洁、完整、可执行的回复，不要派发子任务、不要输出任务卡协议标记（如 `[[PHI_TASK_CARD:...]]`），也不要将普通问答升级为任务追踪流程。",
        );
    }

    if let Some((grp, members)) = group {
        let roster = members
            .iter()
            .map(|m| {
                if m.description.trim().is_empty() {
                    format!("- @{}（{}）", m.id, m.name)
                } else {
                    format!("- @{}（{}）：{}", m.id, m.name, m.description.trim())
                }
            })
            .collect::<Vec<_>>()
            .join("\n");

        sys.push_str(&format!(
            "\n\n[当前群组协作上下文]\n群组名：{}（模式：{}）\n群成员：\n{roster}",
            grp.name,
            grp.mode.as_str()
        ));

        match grp.mode {
            GroupMode::Mention => {
                sys.push_str("\n你是本群被点名回复的成员，请聚焦你的专业职责作答，不必重复其他成员已给出的内容。");
            }
            GroupMode::Arena => {
                sys.push_str("\n当前为同题竞跑（Arena）模式：你需要独立给出高质量、可直接采纳的完整方案，无需客套。");
            }
            GroupMode::Relay => {
                sys.push_str(
                    "\n当前为自动接力调度（Relay）模式。请先输出你的正文结论，然后在最后单独一行按需附带以下控制标记之一：\n\
                     - 需要交给群内另一位成员继续时：`[[HANDOFF:@成员id]] 简短交接说明`\n\
                     - 需要先请人类拍板或补充信息时：`[[AWAIT_USER]] 需要确认的问题`\n\
                     - 本轮已经完成时：`[[DONE]]`（或省略标记）\n\
                     注意：不要接力给自己，也不要编造不在群成员列表中的 id。",
                );
            }
        }
    }

    sys
}

fn compose_user_prompt(history: &[BotMessage], current_input: &str) -> String {
    let mut out = String::new();
    let start = history.len().saturating_sub(HISTORY_MESSAGE_LIMIT);
    for msg in &history[start..] {
        if msg.content.trim().is_empty() {
            continue;
        }
        match msg.sender_kind {
            MessageSenderKind::User => {
                out.push_str(&format!("用户：{}\n\n", msg.content.trim()));
            }
            MessageSenderKind::Bot => {
                let who = if msg.sender_name.trim().is_empty() {
                    "Bot"
                } else {
                    msg.sender_name.trim()
                };
                out.push_str(&format!("{who}：{}\n\n", msg.content.trim()));
            }
            MessageSenderKind::System => {}
        }
    }
    out.push_str(&format!("当前指令：{}", current_input.trim()));
    out
}

// ------------------------------------------------------------------ 运行时调用

fn is_model_routable_in_gateway(db: &Database, model: &str) -> bool {
    let Ok(catalog) = db.gateway_catalog() else {
        return false;
    };
    if catalog.suppliers.is_empty() && catalog.groups.is_empty() {
        return false;
    }
    if let Some(group_name) = model.strip_prefix("group/") {
        return catalog
            .groups
            .iter()
            .any(|g| g.enabled && g.name == group_name);
    }
    catalog
        .suppliers
        .iter()
        .any(|s| s.models.iter().any(|m| m == model))
        || catalog
            .groups
            .iter()
            .any(|g| g.enabled && g.members.iter().any(|m| m.enabled && m.model == model))
}

fn routed_models_for_app(db: &Database, app_id: &str) -> Option<Vec<String>> {
    let catalog = db.gateway_catalog().ok()?;
    crate::gateway::routing::app_routed_group(&catalog, app_id)?;
    let models = crate::gateway::routing::app_routed_models(&catalog, app_id);
    (!models.is_empty()).then_some(models)
}

/// 严格按 Bot 所选底层引擎（`app_id`）解析当前生效模型（SSOT）：
/// 忽略历史陈旧的 `bot.model` 字段，避免界面展示模型与实际执行模型分裂。
/// 若该引擎已在「路由」里配置了启用的路由组/订阅，则统一使用路由模型，绝不回落到本机直连模型。
pub fn resolve_bot_model_for_db(db: &Database, bot: &RouterAgent) -> Result<String, String> {
    let episode_fallback = db
        .router_settings()
        .ok()
        .map(|s| s.episode_model.trim().to_string())
        .filter(|m| !m.is_empty());

    if let Ok(engine_app) = bot.app_id.trim().parse::<crate::app_config::AppType>() {
        if let Some(routed_models) = routed_models_for_app(db, engine_app.as_str()) {
            if let Some(chat_model) = bot
                .chat_model
                .as_deref()
                .map(str::trim)
                .filter(|m| !m.is_empty())
            {
                if routed_models
                    .iter()
                    .any(|m| m.eq_ignore_ascii_case(chat_model))
                    || chat_model.starts_with("group/")
                        && is_model_routable_in_gateway(db, chat_model)
                {
                    return Ok(chat_model.to_string());
                }
            }
            return Ok(routed_models[0].clone());
        }
        let models = crate::bots::domain::engine_models_in_db(db, &engine_app);
        if let Some(chat_model) = bot
            .chat_model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
        {
            if matches!(engine_app, crate::app_config::AppType::Antigravity) {
                let normalized = normalize_agy_model_name(chat_model);
                if models.is_empty()
                    || models
                        .iter()
                        .any(|m| m == chat_model || normalize_agy_model_name(m) == normalized)
                {
                    return Ok(normalized);
                }
            } else if models.iter().any(|m| m == chat_model)
                || is_model_routable_in_gateway(db, chat_model)
            {
                return Ok(chat_model.to_string());
            }
        }
        if let Some(routable) = models
            .iter()
            .find(|m| is_model_routable_in_gateway(db, m))
            .cloned()
        {
            return Ok(routable);
        }
        // Antigravity 使用原生 agy CLI 订阅模型，绝不偷偷回退到无关的全局路由组（如 group/路由2）
        if matches!(engine_app, crate::app_config::AppType::Antigravity) {
            if let Some(first) = models.into_iter().next() {
                return Ok(normalize_agy_model_name(&first));
            }
        } else if let Some(first) = models.into_iter().next() {
            if episode_fallback.is_none() {
                return Ok(first);
            }
        }
    }
    episode_fallback.ok_or_else(|| {
        "bot-model-missing: 当前底层引擎尚未配置可用模型，请先为该引擎配置模型或在路由设置中指定默认模型".to_string()
    })
}

/// 为同题竞跑（Arena）筛选参战 Bot 列表：
/// - 若调用方显式指定了 `requested_ids`（非空），仅保留属于该群组且被勾选的成员（保持群成员顺序并上限 `MAX_ARENA_MEMBERS`）；
/// - 否则默认取前 `MAX_ARENA_MEMBERS` 位群成员；
/// - 有效参战 Bot 不足 2 位时拒绝执行。
pub fn select_arena_contenders(
    members: &[RouterAgent],
    requested_ids: Option<&[String]>,
) -> Result<Vec<RouterAgent>, AppError> {
    let contenders: Vec<RouterAgent> = match requested_ids {
        Some(ids) if !ids.is_empty() => {
            let wanted: HashSet<&str> = ids
                .iter()
                .map(|id| id.trim())
                .filter(|id| !id.is_empty())
                .collect();
            if wanted.is_empty() {
                members.iter().take(MAX_ARENA_MEMBERS).cloned().collect()
            } else {
                members
                    .iter()
                    .filter(|m| wanted.contains(m.id.as_str()))
                    .take(MAX_ARENA_MEMBERS)
                    .cloned()
                    .collect()
            }
        }
        _ => members.iter().take(MAX_ARENA_MEMBERS).cloned().collect(),
    };

    if contenders.len() < 2 {
        return Err(AppError::InvalidInput(
            "arena-group-requires-two-bots".into(),
        ));
    }
    Ok(contenders)
}

fn resolve_bot_model(app: &tauri::AppHandle, bot: &RouterAgent) -> Result<String, String> {
    if let Some(state) = app.try_state::<crate::store::AppState>() {
        return resolve_bot_model_for_db(&state.db, bot);
    }
    crate::super_agent::runtime::episode_model(app).ok_or_else(|| {
        "bot-model-missing: 当前底层引擎尚未配置可用模型，请先为该引擎配置模型或在路由设置中指定默认模型".to_string()
    })
}

pub(crate) fn enforce_remote_connector_policy(bot: &mut RouterAgent, allow_connectors: bool) {
    if !allow_connectors {
        bot.allowed_connector_ids = Some(Vec::new());
    }
}

pub(crate) fn resolve_authorized_mcp_servers_from_db(
    db: &Database,
    bot: &RouterAgent,
) -> Vec<serde_json::Value> {
    if matches!(bot.allowed_connector_ids.as_deref(), Some([])) {
        return Vec::new();
    }
    let Ok(all_servers) = db.get_all_mcp_servers() else {
        return Vec::new();
    };
    let allow_filter: Option<std::collections::HashSet<String>> =
        bot.allowed_connector_ids.as_ref().map(|ids| {
            ids.iter()
                .map(|s| {
                    s.trim()
                        .trim_start_matches("connector-")
                        .to_ascii_lowercase()
                })
                .filter(|s| !s.is_empty())
                .collect()
        });

    let mut out = Vec::new();
    for srv in all_servers.values() {
        let is_connector =
            srv.id.starts_with("connector-") || srv.tags.iter().any(|t| t == "connector");
        if !is_connector {
            continue;
        }
        // 跳过未启动的旧版占坑 OpenConnector 地址，避免无谓超时
        if srv.id == "connector-openconnector" {
            continue;
        }
        let slug = srv
            .id
            .strip_prefix("connector-")
            .unwrap_or(&srv.id)
            .to_ascii_lowercase();
        if let Some(ref allowed) = allow_filter {
            if !allowed.contains(&slug) && !allowed.contains(&srv.id.to_ascii_lowercase()) {
                continue;
            }
        }
        let url = srv
            .server
            .get("url")
            .or_else(|| srv.server.get("serverUrl"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| s.starts_with("http://") || s.starts_with("https://"));
        let Some(url) = url else {
            continue;
        };
        let mut entry = serde_json::json!({
            "id": srv.id,
            "name": srv.name,
            "url": url,
        });
        let mut headers = srv
            .server
            .get("headers")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        // 内嵌 OpenConnector 的 Bearer Token 仅在内存注入给 sidecar，避免落盘泄漏到 SQLite 或外部 CLI 配置
        let is_embedded = srv.tags.iter().any(|t| t == "embedded");
        if is_embedded {
            if let Some((port, tok)) = crate::connectors::embedded_runtime_credentials() {
                if should_inject_embedded_token(url, port) {
                    headers
                        .entry("Authorization".to_string())
                        .or_insert_with(|| serde_json::Value::String(format!("Bearer {tok}")));
                }
            }
        }
        if !headers.is_empty() {
            entry["headers"] = serde_json::Value::Object(headers);
        }
        out.push(entry);
    }
    out
}

/// 严格校验 URL 是否指向当前内嵌运行时 loopback `/mcp` 端点。
fn should_inject_embedded_token(url: &str, expected_port: u16) -> bool {
    let Ok(parsed) = url::Url::parse(url) else {
        return false;
    };
    parsed.scheme() == "http"
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && matches!(parsed.host_str(), Some("127.0.0.1") | Some("localhost"))
        && parsed.port() == Some(expected_port)
        && parsed.path() == "/mcp"
        && parsed.query().is_none()
        && parsed.fragment().is_none()
}

fn resolve_mcp_servers_for_invocation_from_db(
    db: &Database,
    bot: &RouterAgent,
    allow_connectors: bool,
) -> Vec<serde_json::Value> {
    if !allow_connectors {
        return Vec::new();
    }
    resolve_authorized_mcp_servers_from_db(db, bot)
}

fn normalize_agy_model_name(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("Gemini 4 ") {
        return format!("Gemini {rest}");
    }
    trimmed.to_string()
}

/// 当模型名已内嵌 `(Low)` / `(Medium)` / `(High)` 等推理档位后缀时，
/// `agy` 会拒绝同时传入 `--effort`（报 exit 1: `--effort is not supported`）。
fn agy_model_has_effort_suffix(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    ["(none)", "(low)", "(medium)", "(high)", "(xhigh)", "(max)"]
        .iter()
        .any(|suffix| lower.ends_with(suffix))
}

pub(crate) fn find_agy_binary() -> Option<std::path::PathBuf> {
    let names: &[&str] = if cfg!(windows) {
        &["agy.exe", "agy.cmd", "agy.bat", "agy"]
    } else {
        &["agy"]
    };
    let mut dirs: Vec<std::path::PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    for env_key in ["HOME", "USERPROFILE"] {
        if let Some(h) = std::env::var_os(env_key) {
            dirs.push(std::path::PathBuf::from(h).join(".local/bin"));
        }
    }
    dirs.extend(
        ["/opt/homebrew/bin", "/usr/local/bin"]
            .into_iter()
            .map(std::path::PathBuf::from),
    );
    dirs.into_iter()
        .flat_map(|d| names.iter().map(move |n| d.join(n)))
        .find(|p| p.is_file())
}

const MAX_ATTACHED_READ_PATHS: usize = 16;

fn strip_windows_verbatim_prefix(path: &std::path::Path) -> String {
    let s = path.to_string_lossy();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

fn has_forbidden_agy_rule_chars(raw: &str) -> bool {
    raw.contains(')') || raw.chars().any(|c| c.is_control())
}

fn is_sensitive_attached_path(path: &std::path::Path) -> bool {
    let lower = strip_windows_verbatim_prefix(path)
        .replace('\\', "/")
        .to_ascii_lowercase();
    const DIRS: &[&str] = &[
        "/.ssh/",
        "/.aws/",
        "/.gnupg/",
        "/.docker/config.json",
        "/.kube/config",
        "/.config/gcloud/",
        "/.azure/",
        "/.codex/auth.json",
        "/.claude/.credentials.json",
        "/.phi/net_identity.key",
        "/.phi/local-tokens.json",
        "/.phi/codex-login-stash.json",
        "/.phi/phi.db",
        "/.phi/backups/",
    ];
    if DIRS.iter().any(|d| lower.contains(d)) {
        return true;
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if name == ".env"
        || name.starts_with(".env.")
        || [
            "id_rsa",
            "id_ed25519",
            "id_ecdsa",
            "id_dsa",
            ".netrc",
            ".npmrc",
            ".pypirc",
            ".git-credentials",
        ]
        .contains(&name.as_str())
    {
        return true;
    }
    let raw_str = strip_windows_verbatim_prefix(path);
    if has_forbidden_agy_rule_chars(&raw_str) {
        return true;
    }
    [
        ".pem",
        ".key",
        ".p12",
        ".pfx",
        ".jks",
        ".keystore",
        ".kdbx",
        ".ppk",
        ".ovpn",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

/// 仅接受前端结构化透传的 `attached_paths`（绝不扫描自由文本 prompt，防提示词注入越权读取）。
fn filter_explicit_attached_read_paths(attached_paths: &[String]) -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    for raw in attached_paths {
        let p = std::path::Path::new(raw.trim());
        if !raw.trim().is_empty() && p.is_file() {
            if let Ok(canon) = std::fs::canonicalize(p) {
                if !is_sensitive_attached_path(&canon) && !out.contains(&canon) {
                    out.push(canon);
                    if out.len() >= MAX_ATTACHED_READ_PATHS {
                        break;
                    }
                }
            }
        }
    }
    out
}

/// 为 `agy` 非交互 `--print` 模式生成会话授权 JSON。
fn build_agy_allow_settings(
    workspace_root: Option<&str>,
    attached_paths: &[String],
    allow_writes: bool,
) -> (Option<std::path::PathBuf>, Option<String>) {
    let mut canonical_ws = None;
    let mut allow = Vec::new();
    if let Some(raw) = workspace_root.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(canon) = std::fs::canonicalize(raw) {
            if canon.is_dir() {
                let cs = strip_windows_verbatim_prefix(&canon);
                if !has_forbidden_agy_rule_chars(&cs) {
                    if allow_writes {
                        for tool in [
                            "write_file",
                            "edit_file",
                            "Write",
                            "Edit",
                            "write_to_file",
                            "replace_file_content",
                            "multi_replace_file_content",
                            "sed_file",
                            "notebook_edit",
                        ] {
                            allow.push(format!("{tool}({cs})"));
                        }
                    }
                    canonical_ws = Some(canon);
                }
            }
        }
    }
    for attached in filter_explicit_attached_read_paths(attached_paths) {
        let p = strip_windows_verbatim_prefix(&attached);
        allow.push(format!("read_file({p})"));
        allow.push(format!("Read({p})"));
    }
    let json = (!allow.is_empty())
        .then(|| serde_json::json!({ "permissions": { "allow": allow } }).to_string());
    (canonical_ws, json)
}

#[cfg(test)]
fn build_agy_write_allow_settings(
    workspace_root: Option<&str>,
) -> Option<(std::path::PathBuf, String)> {
    let (ws, json) = build_agy_allow_settings(workspace_root, &[], true);
    Some((ws?, json?))
}

enum AgyStreamEvent {
    Delta(String),
    Tool {
        step_index: u64,
        state: String,
        tool_name: String,
        summary: String,
        output: Option<String>,
        duration_ms: Option<i64>,
    },
    Result {
        response: String,
        status: Option<String>,
        error: Option<String>,
        finished_reason: Option<String>,
        denied_actions: Vec<String>,
    },
}

fn summarize_tool_params(params: Option<&serde_json::Value>) -> String {
    let Some(obj) = params.and_then(serde_json::Value::as_object) else {
        return String::new();
    };
    for key in [
        "CommandLine",
        "Path",
        "AbsolutePath",
        "TargetFile",
        "SearchPath",
        "query",
        "Query",
        "Url",
        "url",
        "toolSummary",
    ] {
        if let Some(s) = obj.get(key).and_then(serde_json::Value::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return trimmed.chars().take(120).collect();
            }
        }
    }
    String::new()
}

/// 从 `agy --output-format stream-json` 的单行 NDJSON 中解析文本增量、工具过程事件或最终结果。
fn parse_agy_stream_event(line: &str) -> Option<AgyStreamEvent> {
    let val: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    let event = val.get("event").and_then(serde_json::Value::as_str)?;
    if event == "result" {
        let r = val.get("result")?;
        let resp = r
            .get("response")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string();
        let status = r
            .get("status")
            .and_then(serde_json::Value::as_str)
            .map(ToString::to_string);
        let error = r
            .get("error")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let finished_reason = r
            .get("finished_reason")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let denied_actions = r
            .get("denied_actions")
            .and_then(serde_json::Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        item.get("display_name")
                            .or_else(|| item.get("action"))
                            .and_then(serde_json::Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string)
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        return Some(AgyStreamEvent::Result {
            response: resp,
            status,
            error,
            finished_reason,
            denied_actions,
        });
    }
    if event == "error" {
        let error = val
            .get("error")
            .and_then(serde_json::Value::as_str)
            .or_else(|| val.get("message").and_then(serde_json::Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)?;
        return Some(AgyStreamEvent::Result {
            response: String::new(),
            status: Some("ERROR".to_string()),
            error: Some(error),
            finished_reason: None,
            denied_actions: Vec::new(),
        });
    }
    if event != "step_update" {
        return None;
    }
    let su = val.get("step_update")?;
    let step_type = su.get("step_type").and_then(serde_json::Value::as_str)?;
    match step_type {
        "agent_response" => {
            let delta = su
                .get("text_delta")
                .and_then(serde_json::Value::as_str)
                .filter(|s| !s.is_empty())?;
            Some(AgyStreamEvent::Delta(delta.to_string()))
        }
        "tool" => {
            let step_index = su
                .get("step_index")
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0);
            let state = su
                .get("state")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("ACTIVE")
                .to_string();
            let tool_name = su
                .get("tool_name")
                .and_then(serde_json::Value::as_str)
                .or_else(|| {
                    su.get("tool_info")
                        .and_then(|ti| ti.get("name"))
                        .and_then(serde_json::Value::as_str)
                })
                .unwrap_or("tool")
                .to_string();
            let tool_info = su.get("tool_info");
            let summary = summarize_tool_params(tool_info.and_then(|ti| ti.get("parameters")));
            let output = tool_info
                .and_then(|ti| ti.get("output"))
                .and_then(serde_json::Value::as_str)
                .map(|s| s.trim().chars().take(600).collect::<String>())
                .filter(|s| !s.is_empty());
            let duration_ms = su
                .get("duration_seconds")
                .and_then(serde_json::Value::as_f64)
                .map(|s| (s * 1000.0) as i64);
            Some(AgyStreamEvent::Tool {
                step_index,
                state,
                tool_name,
                summary,
                output,
                duration_ms,
            })
        }
        _ => None,
    }
}

/// 从 `agy --output-format stream-json` 的单行 NDJSON 中提取 `agent_response` 文本增量。
#[cfg(test)]
fn parse_agy_stream_delta(line: &str) -> Option<String> {
    match parse_agy_stream_event(line) {
        Some(AgyStreamEvent::Delta(d)) => Some(d),
        _ => None,
    }
}

async fn invoke_antigravity_cli(
    model: &str,
    system: &str,
    prompt: &str,
    workspace_root: Option<&str>,
    attached_paths: &[String],
    allow_writes: bool,
    stream_ctx: Option<(&tauri::AppHandle, &str, &RouterAgent)>,
) -> Result<(String, i64, String), String> {
    use tauri::Emitter;
    use tokio::io::{AsyncBufReadExt, BufReader};

    let agy_bin = find_agy_binary().ok_or_else(|| {
        "agy-not-found: 未在本机检测到 Antigravity CLI（agy），请先安装并登录 agy 或切换 Bot 引擎".to_string()
    })?;
    let normalized_model = normalize_agy_model_name(model);
    let full_prompt = if system.trim().is_empty() {
        prompt.to_string()
    } else {
        format!("[系统设定]\n{}\n\n[当前请求]\n{}", system.trim(), prompt)
    };
    let started = Instant::now();
    let effort_arg = stream_ctx
        .as_ref()
        .and_then(|(_, _, bot)| bot.reasoning_effort.as_deref())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| matches!(s.as_str(), "low" | "medium" | "high" | "xhigh" | "max"));
    let mut cmd = tokio::process::Command::new(&agy_bin);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    cmd.arg("--output-format")
        .arg("stream-json")
        .arg("--model")
        .arg(&normalized_model);
    let (canonical_ws, settings_json) =
        build_agy_allow_settings(workspace_root, attached_paths, allow_writes);
    if let Some(ref ws) = canonical_ws {
        cmd.current_dir(ws);
        cmd.arg("--add-dir").arg(ws);
    }
    if allow_writes && canonical_ws.is_some() {
        cmd.arg("--mode").arg("accept-edits");
    }
    if let Some(settings) = settings_json {
        cmd.arg("--settings").arg(settings);
    }
    if let Some(effort) = effort_arg.as_deref() {
        if !agy_model_has_effort_suffix(&normalized_model) {
            cmd.arg("--effort").arg(effort);
        }
    }
    const ANTIGRAVITY_CLI_TIMEOUT_SECS: u64 = 600;
    let mut child = cmd
        .arg("--print-timeout")
        .arg(format!("{ANTIGRAVITY_CLI_TIMEOUT_SECS}s"))
        .arg(format!("--print={full_prompt}"))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("agy-spawn-failed: 启动 agy 失败：{e}"))?;

    let mut stderr_handle = child.stderr.take().map(|err| {
        tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut buf = Vec::new();
            let _ = err.take(64 * 1024).read_to_end(&mut buf).await;
            String::from_utf8_lossy(&buf).into_owned()
        })
    });
    struct AbortOnDrop(Option<tokio::task::AbortHandle>);
    impl Drop for AbortOnDrop {
        fn drop(&mut self) {
            if let Some(h) = self.0.take() {
                h.abort();
            }
        }
    }
    let _stderr_guard = AbortOnDrop(stderr_handle.as_ref().map(|h| h.abort_handle()));

    let mut accumulated = String::new();
    let mut fallback_response = String::new();
    let mut result_error: Option<String> = None;
    let mut result_status: Option<String> = None;
    let mut finished_reason: Option<String> = None;
    let mut denied_actions: Vec<String> = Vec::new();
    let mut tool_steps_seen: usize = 0;
    let mut last_tool_name = String::new();
    let stdout_pipe = child.stdout.take();
    let deadline = tokio::time::Instant::now()
        + std::time::Duration::from_secs(ANTIGRAVITY_CLI_TIMEOUT_SECS + 15);
    let mut timed_out = false;
    if let Some(stdout) = stdout_pipe {
        let mut lines = BufReader::new(stdout).lines();
        loop {
            match tokio::time::timeout_at(deadline, lines.next_line()).await {
                Ok(Ok(Some(line))) => match parse_agy_stream_event(&line) {
                    Some(AgyStreamEvent::Delta(delta)) => {
                        accumulated.push_str(&delta);
                        if let Some((app, thread_id, bot)) = stream_ctx {
                            let _ = app.emit(
                                "bot:stream-delta",
                                serde_json::json!({
                                    "threadId": thread_id,
                                    "botId": bot.id,
                                    "botName": bot.name,
                                    "delta": delta,
                                    "fullText": accumulated,
                                }),
                            );
                        }
                    }
                    Some(AgyStreamEvent::Tool {
                        step_index,
                        state,
                        tool_name,
                        summary,
                        output,
                        duration_ms,
                    }) => {
                        tool_steps_seen += 1;
                        last_tool_name = tool_name.clone();
                        if let Some((app, thread_id, bot)) = stream_ctx {
                            let _ = app.emit(
                                "bot:stream-step",
                                serde_json::json!({
                                    "threadId": thread_id,
                                    "botId": bot.id,
                                    "botName": bot.name,
                                    "stepIndex": step_index,
                                    "state": state,
                                    "toolName": tool_name,
                                    "summary": summary,
                                    "output": output,
                                    "durationMs": duration_ms,
                                }),
                            );
                        }
                    }
                    Some(AgyStreamEvent::Result {
                        response,
                        status,
                        error,
                        finished_reason: reason,
                        denied_actions: denied,
                    }) => {
                        if !response.is_empty() {
                            fallback_response = response;
                        }
                        if status.is_some() {
                            result_status = status;
                        }
                        if error.is_some() {
                            result_error = error;
                        }
                        if reason.is_some() {
                            finished_reason = reason;
                        }
                        if !denied.is_empty() {
                            denied_actions = denied;
                        }
                    }
                    None => {}
                },
                Ok(Ok(None)) | Ok(Err(_)) => break,
                Err(_) => {
                    timed_out = true;
                    let _ = child.start_kill();
                    break;
                }
            }
        }
    }
    if timed_out {
        return Err(format!(
            "agy-timeout: 超过 {ANTIGRAVITY_CLI_TIMEOUT_SECS}s 未返回"
        ));
    }
    let status = tokio::time::timeout_at(deadline, child.wait())
        .await
        .map_err(|_| {
            let _ = child.start_kill();
            if let Some(h) = stderr_handle.take() {
                h.abort();
            }
            format!("agy-timeout: 超过 {ANTIGRAVITY_CLI_TIMEOUT_SECS}s 未返回")
        })?
        .map_err(|e| format!("agy-wait-failed: {e}"))?;
    let stderr = match stderr_handle.take() {
        Some(mut h) => {
            match tokio::time::timeout(std::time::Duration::from_secs(2), &mut h).await {
                Ok(Ok(s)) => s.trim().to_string(),
                Ok(Err(_)) => String::new(),
                Err(_) => {
                    h.abort();
                    String::new()
                }
            }
        }
        None => String::new(),
    };
    let elapsed_ms = started.elapsed().as_millis() as i64;
    let final_text = if !accumulated.trim().is_empty() {
        accumulated.trim().to_string()
    } else {
        fallback_response.trim().to_string()
    };

    if !status.success() {
        // exit 3 (print_timeout) 且已收到部分输出时，保留已流出的正文而不是整段丢弃报错
        if status.code() == Some(3) && !final_text.is_empty() {
            return Ok((
                format!("{final_text}\n\n（已达到单轮超时上限，以上为已生成内容）"),
                elapsed_ms,
                normalized_model,
            ));
        }
        let detail = if let Some(err) = result_error.as_deref() {
            err
        } else if !stderr.is_empty() {
            stderr.as_str()
        } else {
            final_text.as_str()
        };
        return Err(format!(
            "agy-failed (exit {:?}): {}",
            status.code(),
            detail.chars().take(400).collect::<String>()
        ));
    }
    let allow_retry_on_empty = !prompt.contains("[PHI_AGY_EMPTY_RETRY]");
    if final_text.is_empty() {
        if allow_retry_on_empty
            && result_error.is_none()
            && (!denied_actions.is_empty()
                || tool_steps_seen > 0
                || result_status
                    .as_deref()
                    .is_some_and(|s| s.eq_ignore_ascii_case("SUCCESS")))
        {
            let reason = if !denied_actions.is_empty() {
                format!("未授权 {} 工具", denied_actions.join("、"))
            } else if tool_steps_seen > 0 {
                format!("执行 {tool_steps_seen} 步工具后未返回正文")
            } else {
                "返回了空正文".to_string()
            };
            let retry_prompt = format!(
                "{prompt}\n\n[PHI_AGY_EMPTY_RETRY]\n系统提示：上一轮因非交互模式{reason}而未输出回复。请勿再次调用需要写盘或交互确认的工具，直接用文字给出完整答复、分析结果或可直接落地的方案草稿。"
            );
            return Box::pin(invoke_antigravity_cli(
                model,
                system,
                &retry_prompt,
                workspace_root,
                attached_paths,
                false,
                stream_ctx,
            ))
            .await;
        }
        if let Some(err) = result_error.as_deref() {
            return Err(format!(
                "agy-failed: {}",
                err.chars().take(400).collect::<String>()
            ));
        }
        if !denied_actions.is_empty() {
            return Err(format!(
                "agy-empty-reply: Antigravity CLI 因非交互模式未授权 {} 工具而中止了本轮回复",
                denied_actions.join("、")
            ));
        }
        if !stderr.is_empty() {
            let tail: String = stderr.chars().take(320).collect();
            return Err(format!(
                "agy-empty-reply: Antigravity CLI 返回了空内容（{tail}）"
            ));
        }
        if tool_steps_seen > 0 {
            let tool_hint = if last_tool_name.is_empty() {
                String::new()
            } else {
                format!("，最后工具：{last_tool_name}")
            };
            return Err(format!(
                "agy-empty-reply: Antigravity CLI 在执行 {tool_steps_seen} 步工具后未返回正文（非交互 --print 模式下写文件/需确认工具会被自动拒绝并中止本轮{tool_hint}；可在会话中要求先只读分析）"
            ));
        }
        if let Some(reason) = finished_reason.as_deref() {
            return Err(format!(
                "agy-empty-reply: Antigravity CLI 返回了空内容（finished_reason={reason}）"
            ));
        }
        let status_hint = result_status
            .as_deref()
            .filter(|s| !s.eq_ignore_ascii_case("SUCCESS"))
            .map(|s| format!("（status={s}）"))
            .unwrap_or_default();
        return Err(format!(
            "agy-empty-reply: Antigravity CLI 返回了空内容{status_hint}"
        ));
    }
    if result_status
        .as_deref()
        .is_some_and(|s| s.eq_ignore_ascii_case("ERROR"))
    {
        if let Some(err) = result_error.as_deref() {
            return Ok((
                format!("{final_text}\n\n（本轮中途出错：{err}）"),
                elapsed_ms,
                normalized_model,
            ));
        }
    }
    Ok((final_text, elapsed_ms, normalized_model))
}

#[allow(dead_code)]
pub(crate) async fn invoke_bot_chat(
    app: &tauri::AppHandle,
    bot: &RouterAgent,
    system: &str,
    prompt: &str,
) -> Result<(String, i64, String), String> {
    invoke_bot_chat_with_stream(app, bot, system, prompt, None).await
}

#[allow(dead_code)]
pub(crate) async fn invoke_bot_chat_with_stream(
    app: &tauri::AppHandle,
    bot: &RouterAgent,
    system: &str,
    prompt: &str,
    thread_id: Option<&str>,
) -> Result<(String, i64, String), String> {
    invoke_bot_chat_with_stream_and_workspace(app, bot, system, prompt, thread_id, None).await
}

pub(crate) async fn invoke_bot_chat_readonly(
    app: &tauri::AppHandle,
    bot: &RouterAgent,
    system: &str,
    prompt: &str,
) -> Result<(String, i64, String), String> {
    invoke_bot_chat_inner_ext(app, bot, system, prompt, None, None, &[], false, false).await
}

pub(crate) async fn invoke_bot_chat_with_stream_and_workspace(
    app: &tauri::AppHandle,
    bot: &RouterAgent,
    system: &str,
    prompt: &str,
    thread_id: Option<&str>,
    workspace_root: Option<&str>,
) -> Result<(String, i64, String), String> {
    invoke_bot_chat_inner(
        app,
        bot,
        system,
        prompt,
        thread_id,
        workspace_root,
        &[],
        true,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn invoke_bot_chat_for_remote(
    app: &tauri::AppHandle,
    bot: &RouterAgent,
    system: &str,
    prompt: &str,
    thread_id: Option<&str>,
    workspace_root: Option<&str>,
    allow_writes: bool,
) -> Result<(String, i64, String), String> {
    invoke_bot_chat_inner(
        app,
        bot,
        system,
        prompt,
        thread_id,
        workspace_root,
        &[],
        allow_writes,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn invoke_bot_chat_inner(
    app: &tauri::AppHandle,
    bot: &RouterAgent,
    system: &str,
    prompt: &str,
    thread_id: Option<&str>,
    workspace_root: Option<&str>,
    attached_paths: &[String],
    allow_writes: bool,
) -> Result<(String, i64, String), String> {
    invoke_bot_chat_inner_ext(
        app,
        bot,
        system,
        prompt,
        thread_id,
        workspace_root,
        attached_paths,
        allow_writes,
        true,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn invoke_bot_chat_inner_ext(
    app: &tauri::AppHandle,
    bot: &RouterAgent,
    system: &str,
    prompt: &str,
    thread_id: Option<&str>,
    workspace_root: Option<&str>,
    attached_paths: &[String],
    allow_writes: bool,
    allow_connectors: bool,
) -> Result<(String, i64, String), String> {
    let model = resolve_bot_model(app, bot)?;
    let is_antigravity = bot.app_id.trim().eq_ignore_ascii_case("antigravity");
    let (app_routed, routable_in_gateway) = app
        .try_state::<crate::store::AppState>()
        .map(|s| {
            let routed = routed_models_for_app(&s.db, bot.app_id.trim()).is_some();
            (routed, is_model_routable_in_gateway(&s.db, &model))
        })
        .unwrap_or((false, false));
    if is_antigravity && !app_routed && !routable_in_gateway {
        let ctx = thread_id.map(|tid| (app, tid, bot));
        return invoke_antigravity_cli(
            &model,
            system,
            prompt,
            workspace_root,
            attached_paths,
            allow_writes,
            ctx,
        )
        .await;
    }
    let mcp_servers = if allow_connectors {
        app.try_state::<crate::store::AppState>()
            .map(|s| resolve_mcp_servers_for_invocation_from_db(&s.db, bot, true))
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    let sidecar = SidecarEpisode::bundled(app)
        .ok_or_else(|| {
            "router-sidecar-missing: 未检测到随包 sidecar，请检查 PHI 路由环境".to_string()
        })?
        .with_model(model.clone())
        .with_bot(&bot.id)
        .with_reasoning_effort(bot.reasoning_effort.clone())
        .with_mcp_servers(mcp_servers)
        .with_deadline(std::time::Duration::from_secs(600));
    let started = Instant::now();
    let text = if let Some(tid) = thread_id {
        use tauri::Emitter;
        let app_emit = app.clone();
        let tid_owned = tid.to_string();
        let bot_id = bot.id.clone();
        let bot_name = bot.name.clone();
        sidecar
            .chat_with_events(system, prompt, move |kind, mut payload| {
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("threadId".into(), serde_json::json!(tid_owned));
                    obj.insert("botId".into(), serde_json::json!(bot_id));
                    obj.insert("botName".into(), serde_json::json!(bot_name));
                }
                let ev_name = if kind == "step" {
                    "bot:stream-step"
                } else {
                    "bot:stream-delta"
                };
                let _ = app_emit.emit(ev_name, payload);
            })
            .await?
    } else {
        sidecar.chat(system, prompt).await?
    };
    let elapsed_ms = started.elapsed().as_millis() as i64;
    Ok((text, elapsed_ms, model))
}

/// 统一发送入口：驱动单 Bot 对话与群组 `@mention` / `arena` / `relay` 三种协作模式。
///
/// 协作模式与接力跳数支持按单次发送动态指定（`mode_override` / `max_hops_override`），
/// 同一个群组可在同一对话流中随时切换 `@点名`、同题竞跑或自动接力；
/// `continue_relay == true` 时固定按 `GroupMode::Relay` 续跑。
#[allow(clippy::too_many_arguments)]
pub async fn send_message(
    app: &tauri::AppHandle,
    db: &Database,
    thread_id: &str,
    content: Option<String>,
    continue_relay: bool,
    mode_override: Option<GroupMode>,
    max_hops_override: Option<u32>,
    contender_bot_ids: Option<&[String]>,
) -> Result<SendMessageResult, AppError> {
    send_message_with_attachments_impl(
        app,
        db,
        thread_id,
        content,
        continue_relay,
        mode_override,
        max_hops_override,
        contender_bot_ids,
        &[],
        true,
        true,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn send_message_for_remote(
    app: &tauri::AppHandle,
    db: &Database,
    thread_id: &str,
    content: Option<String>,
    continue_relay: bool,
    mode_override: Option<GroupMode>,
    max_hops_override: Option<u32>,
    contender_bot_ids: Option<&[String]>,
    allow_connectors: bool,
    allow_writes: bool,
) -> Result<SendMessageResult, AppError> {
    send_message_with_attachments_impl(
        app,
        db,
        thread_id,
        content,
        continue_relay,
        mode_override,
        max_hops_override,
        contender_bot_ids,
        &[],
        allow_connectors,
        allow_writes,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn send_message_with_attachments(
    app: &tauri::AppHandle,
    db: &Database,
    thread_id: &str,
    content: Option<String>,
    continue_relay: bool,
    mode_override: Option<GroupMode>,
    max_hops_override: Option<u32>,
    contender_bot_ids: Option<&[String]>,
    attached_paths: &[String],
) -> Result<SendMessageResult, AppError> {
    send_message_with_attachments_impl(
        app,
        db,
        thread_id,
        content,
        continue_relay,
        mode_override,
        max_hops_override,
        contender_bot_ids,
        attached_paths,
        true,
        true,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn send_message_with_attachments_impl(
    app: &tauri::AppHandle,
    db: &Database,
    thread_id: &str,
    content: Option<String>,
    continue_relay: bool,
    mode_override: Option<GroupMode>,
    max_hops_override: Option<u32>,
    contender_bot_ids: Option<&[String]>,
    attached_paths: &[String],
    allow_connectors: bool,
    allow_writes: bool,
) -> Result<SendMessageResult, AppError> {
    let thread = db
        .get_bot_thread(thread_id)?
        .ok_or_else(|| AppError::InvalidInput("thread-not-found".into()))?;

    let history_before = db.list_bot_messages(thread_id)?;

    let user_text = content.unwrap_or_default().trim().to_string();
    if user_text.chars().count() > MAX_MESSAGE_CHARS {
        return Err(AppError::InvalidInput("message-content-too-long".into()));
    }
    if !continue_relay && user_text.is_empty() {
        return Err(AppError::InvalidInput("message-content-empty".into()));
    }
    if continue_relay && thread.target_kind != ThreadTargetKind::Group && user_text.is_empty() {
        return Err(AppError::InvalidInput("message-content-empty".into()));
    }

    // 一次性在阻塞线程池采样工作区快照、节点身份与跨机工作区指纹，避免阻塞 Tokio worker
    let workspace_root_owned = thread.workspace_root.clone();
    let (workspace_snapshot, node_ident, workspace_key) = tokio::task::spawn_blocking(move || {
        let snap = workspace_root_owned
            .as_deref()
            .and_then(|r| collect_workspace_context(Some(r)));
        let node = local_node_identity().ok();
        let ws_key = workspace_root_owned.as_deref().and_then(|r| {
            node.as_ref()
                .map(|n| resolve_workspace_ref(&n.node_id, std::path::Path::new(r)).portable_key)
        });
        (snap, node, ws_key)
    })
    .await
    .unwrap_or((None, None, None));

    let mut settings =
        ensure_lead_bot(db).unwrap_or_else(|_| db.router_settings().unwrap_or_default());
    if !allow_connectors {
        for agent in &mut settings.agents {
            enforce_remote_connector_policy(agent, false);
        }
    }
    // 落库用户消息与改写标题前先校验目标存在性与 Arena 人数，避免失败后留下孤儿消息。
    if thread.target_kind == ThreadTargetKind::Group {
        let pre_group = db
            .get_bot_group(&thread.target_id)?
            .ok_or_else(|| AppError::InvalidInput("group-not-found".into()))?;
        let pre_members: Vec<RouterAgent> = pre_group
            .member_bot_ids
            .iter()
            .filter_map(|id| settings.agents.iter().find(|a| &a.id == id).cloned())
            .collect();
        if mode_override.unwrap_or(pre_group.mode) == GroupMode::Arena {
            let _ = select_arena_contenders(&pre_members, contender_bot_ids)?;
        }
    } else if !settings.agents.iter().any(|a| a.id == thread.target_id) {
        return Err(AppError::InvalidInput("bot-not-found".into()));
    }

    let user_message = if !user_text.is_empty() {
        db.update_bot_thread_title_if_empty(thread_id, &user_text)?;
        Some(db.insert_bot_message(BotMessage {
            id: String::new(),
            thread_id: thread.id.clone(),
            sender_kind: MessageSenderKind::User,
            sender_bot_id: None,
            sender_name: "你".into(),
            content: user_text.clone(),
            attachments: Vec::new(),
            status: MessageStatus::Done,
            hop_index: 0,
            duration_ms: None,
            created_at: now_ms(),
        })?)
    } else {
        None
    };

    let workspace_root = thread.workspace_root.as_deref();

    let thread_key = thread_id.trim().to_string();
    let run_id = next_bot_run_id();
    let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel();
    {
        let mut runs = active_bot_runs().lock().await;
        runs.entry(thread_key.clone())
            .or_default()
            .push((run_id, cancel_tx));
    }
    {
        use tauri::Emitter;
        let _ = app.emit(
            "bot:status-changed",
            serde_json::json!({
                "threadId": thread.id,
                "targetKind": thread.target_kind.as_str(),
                "targetId": thread.target_id,
                "state": "running",
            }),
        );
    }
    struct ActiveBotRunGuard {
        thread_key: String,
        run_id: u64,
    }
    impl Drop for ActiveBotRunGuard {
        fn drop(&mut self) {
            let remove = |runs: &mut std::collections::HashMap<
                String,
                Vec<(u64, tokio::sync::oneshot::Sender<()>)>,
            >,
                          key: &str,
                          rid: u64| {
                if let Some(list) = runs.get_mut(key) {
                    list.retain(|(id, _)| *id != rid);
                    if list.is_empty() {
                        runs.remove(key);
                    }
                }
            };
            if let Ok(mut runs) = active_bot_runs().try_lock() {
                remove(&mut runs, &self.thread_key, self.run_id);
            } else {
                let key = self.thread_key.clone();
                let rid = self.run_id;
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    handle.spawn(async move {
                        let mut runs = active_bot_runs().lock().await;
                        remove(&mut runs, &key, rid);
                    });
                }
            }
        }
    }
    let _active_run_guard = ActiveBotRunGuard {
        thread_key: thread_key.clone(),
        run_id,
    };
    let work_fut = async {
        Ok::<_, AppError>(match thread.target_kind {
            ThreadTargetKind::Bot => {
                let bot = settings
                    .agent(&thread.target_id)
                    .ok_or_else(|| AppError::InvalidInput("bot-not-found".into()))?;
                let mem = compose_dual_memory_prompt(&bot.id, workspace_root);
                let mut sys = compose_bot_system_prompt(
                    &bot,
                    workspace_root,
                    workspace_snapshot.as_deref(),
                    mem.as_deref(),
                    None,
                );
                if bot.id == crate::bots::model::LEAD_BOT_ID && !bot.direct_reply_only {
                    let config_dir = crate::config::get_app_config_dir();
                    sys.push_str(&crate::super_agent::autogov::compose_autogov_lead_prompt(
                        db,
                        &config_dir,
                        workspace_root,
                    ));
                    sys.push_str(
                        &crate::super_agent::task_plan::compose_task_plan_lead_prompt(
                            db,
                            workspace_root,
                            Some(thread_id),
                        ),
                    );
                }
                let prompt = compose_user_prompt(&history_before, &user_text);

                let reply_msg = match invoke_bot_chat_inner(
                    app,
                    &bot,
                    &sys,
                    &prompt,
                    Some(thread_id),
                    workspace_root,
                    attached_paths,
                    allow_writes,
                )
                .await
                {
                    Ok((text, duration_ms, model)) => {
                        let mut attachments = Vec::new();
                        if let Some(node) = &node_ident {
                            attachments.push(BotAttachment::ExecutionMeta {
                                node_id: node.node_id.clone(),
                                node_name: node.display_name.clone(),
                                engine_id: bot.app_id.clone(),
                                model,
                                workspace_key: workspace_key.clone(),
                            });
                        }
                        BotMessage {
                            id: String::new(),
                            thread_id: thread.id.clone(),
                            sender_kind: MessageSenderKind::Bot,
                            sender_bot_id: Some(bot.id.clone()),
                            sender_name: bot.name.clone(),
                            content: text,
                            attachments,
                            status: MessageStatus::Done,
                            hop_index: 0,
                            duration_ms: Some(duration_ms),
                            created_at: now_ms(),
                        }
                    }
                    Err(err) => BotMessage {
                        id: String::new(),
                        thread_id: thread.id.clone(),
                        sender_kind: MessageSenderKind::Bot,
                        sender_bot_id: Some(bot.id.clone()),
                        sender_name: bot.name.clone(),
                        content: err,
                        attachments: Vec::new(),
                        status: MessageStatus::Error,
                        hop_index: 0,
                        duration_ms: None,
                        created_at: now_ms(),
                    },
                };
                let saved = db.insert_bot_message(reply_msg)?;
                if saved.status == MessageStatus::Done {
                    let bot_turns = history_before
                        .iter()
                        .filter(|m| m.sender_kind == MessageSenderKind::Bot)
                        .count()
                        + 1;
                    if should_auto_consolidate_memory(&user_text, bot_turns) {
                        let app_bg = app.clone();
                        let bot_bg = bot.clone();
                        let ws_bg = thread.workspace_root.clone();
                        let user_bg = user_text.clone();
                        let reply_bg = saved.content.clone();
                        tauri::async_runtime::spawn(async move {
                            consolidate_memory_in_background(
                                app_bg, bot_bg, ws_bg, user_bg, reply_bg,
                            )
                            .await;
                        });
                    }
                }
                (vec![saved], false)
            }
            ThreadTargetKind::Group => {
                let mut group = db
                    .get_bot_group(&thread.target_id)?
                    .ok_or_else(|| AppError::InvalidInput("group-not-found".into()))?;
                normalize_group_with_lead_host(&mut group);
                let members: Vec<RouterAgent> = group
                    .member_bot_ids
                    .iter()
                    .filter_map(|id| settings.agent(id))
                    .collect();
                if members.is_empty() {
                    return Err(AppError::InvalidInput("group-has-no-valid-members".into()));
                }

                let effective_mode = if continue_relay {
                    GroupMode::Relay
                } else {
                    mode_override.unwrap_or(group.mode)
                };
                let effective_max_hops = max_hops_override.unwrap_or(group.max_hops).clamp(
                    crate::bots::model::MIN_RELAY_HOPS,
                    crate::bots::model::MAX_RELAY_HOPS,
                );

                let mut effective_group = group.clone();
                effective_group.mode = effective_mode;
                effective_group.max_hops = effective_max_hops;

                match effective_mode {
                    GroupMode::Mention => {
                        let routing = parse_mentions(
                            &user_text,
                            &members,
                            effective_group.lead_bot_id.as_deref(),
                        );
                        let prompt = compose_user_prompt(&history_before, &user_text);
                        let targets: Vec<RouterAgent> = routing
                            .target_bot_ids
                            .iter()
                            .filter_map(|id| members.iter().find(|m| &m.id == id).cloned())
                            .collect();
                        let allow_stream = targets.len() == 1;
                        let lead_protocol_prompt = if targets.iter().any(|b| {
                            b.id == crate::bots::model::LEAD_BOT_ID && !b.direct_reply_only
                        }) {
                            let config_dir = crate::config::get_app_config_dir();
                            let mut extra =
                                crate::super_agent::autogov::compose_autogov_lead_prompt(
                                    db,
                                    &config_dir,
                                    workspace_root,
                                );
                            extra.push_str(
                                &crate::super_agent::task_plan::compose_task_plan_lead_prompt(
                                    db,
                                    workspace_root,
                                    Some(&thread.id),
                                ),
                            );
                            Some(extra)
                        } else {
                            None
                        };

                        let mut set = JoinSet::new();
                        for (idx, bot) in targets.into_iter().enumerate() {
                            let app_clone = app.clone();
                            let thread_id_owned = allow_stream.then(|| thread.id.clone());
                            let ws_owned = workspace_root.map(str::to_string);
                            let snap_owned = workspace_snapshot.clone();
                            let group_clone = effective_group.clone();
                            let members_clone = members.clone();
                            let prompt_clone = prompt.clone();
                            let attached_owned = attached_paths.to_vec();
                            let lead_extra = if bot.id == crate::bots::model::LEAD_BOT_ID
                                && !bot.direct_reply_only
                            {
                                lead_protocol_prompt.clone()
                            } else {
                                None
                            };
                            set.spawn(async move {
                                let mem = compose_dual_memory_prompt(&bot.id, ws_owned.as_deref());
                                let mut sys = compose_bot_system_prompt(
                                    &bot,
                                    ws_owned.as_deref(),
                                    snap_owned.as_deref(),
                                    mem.as_deref(),
                                    Some((&group_clone, &members_clone)),
                                );
                                if let Some(extra) = lead_extra {
                                    sys.push_str(&extra);
                                }
                                // 多 Bot 并发扇出时不传 thread_id，避免共用单槽 streamingReply/streamSteps 互相覆盖；仍透传 workspace_root 与 attached_paths。
                                let res = invoke_bot_chat_inner(
                                    &app_clone,
                                    &bot,
                                    &sys,
                                    &prompt_clone,
                                    thread_id_owned.as_deref(),
                                    ws_owned.as_deref(),
                                    &attached_owned,
                                    allow_writes,
                                )
                                .await;
                                (idx, bot, res)
                            });
                        }

                        let mut ordered = Vec::new();
                        while let Some(joined) = set.join_next().await {
                            match joined {
                                Ok(item) => ordered.push(item),
                                Err(err) => log::warn!("group mention task join error: {err}"),
                            }
                        }
                        ordered.sort_by_key(|(idx, _, _)| *idx);

                        let mut saved_replies = Vec::new();
                        for (i, (_, bot, res)) in ordered.into_iter().enumerate() {
                            let mut attachments = Vec::new();
                            if i == 0 {
                                if let Some(note) = &routing.routing_note {
                                    attachments
                                        .push(BotAttachment::RoutingNote { note: note.clone() });
                                }
                            }
                            let msg = match res {
                                Ok((text, duration_ms, model)) if !text.trim().is_empty() => {
                                    if let Some(node) = &node_ident {
                                        attachments.push(BotAttachment::ExecutionMeta {
                                            node_id: node.node_id.clone(),
                                            node_name: node.display_name.clone(),
                                            engine_id: bot.app_id.clone(),
                                            model,
                                            workspace_key: workspace_key.clone(),
                                        });
                                    }
                                    BotMessage {
                                        id: String::new(),
                                        thread_id: thread.id.clone(),
                                        sender_kind: MessageSenderKind::Bot,
                                        sender_bot_id: Some(bot.id.clone()),
                                        sender_name: bot.name.clone(),
                                        content: text,
                                        attachments,
                                        status: MessageStatus::Done,
                                        hop_index: 0,
                                        duration_ms: Some(duration_ms),
                                        created_at: now_ms(),
                                    }
                                }
                                Ok((_, duration_ms, _)) => BotMessage {
                                    id: String::new(),
                                    thread_id: thread.id.clone(),
                                    sender_kind: MessageSenderKind::Bot,
                                    sender_bot_id: Some(bot.id.clone()),
                                    sender_name: bot.name.clone(),
                                    content: "empty-bot-reply".into(),
                                    attachments,
                                    status: MessageStatus::Error,
                                    hop_index: 0,
                                    duration_ms: Some(duration_ms),
                                    created_at: now_ms(),
                                },
                                Err(err) => BotMessage {
                                    id: String::new(),
                                    thread_id: thread.id.clone(),
                                    sender_kind: MessageSenderKind::Bot,
                                    sender_bot_id: Some(bot.id.clone()),
                                    sender_name: bot.name.clone(),
                                    content: err,
                                    attachments,
                                    status: MessageStatus::Error,
                                    hop_index: 0,
                                    duration_ms: None,
                                    created_at: now_ms(),
                                },
                            };
                            saved_replies.push(db.insert_bot_message(msg)?);
                        }
                        (saved_replies, false)
                    }
                    GroupMode::Arena => {
                        let contenders = select_arena_contenders(&members, contender_bot_ids)?;
                        let prompt = compose_user_prompt(&history_before, &user_text);

                        let mut set = JoinSet::new();
                        for (idx, bot) in contenders.into_iter().enumerate() {
                            let app_clone = app.clone();
                            let ws_owned = workspace_root.map(str::to_string);
                            let snap_owned = workspace_snapshot.clone();
                            let group_clone = effective_group.clone();
                            let members_clone = members.clone();
                            let prompt_clone = prompt.clone();
                            let attached_owned = attached_paths.to_vec();
                            set.spawn(async move {
                                let mem = compose_dual_memory_prompt(&bot.id, ws_owned.as_deref());
                                let sys = compose_bot_system_prompt(
                                    &bot,
                                    ws_owned.as_deref(),
                                    snap_owned.as_deref(),
                                    mem.as_deref(),
                                    Some((&group_clone, &members_clone)),
                                );
                                // Arena 并发竞跑不传 thread_id，防止多个候选流式输出互相覆盖；保留 workspace_root 与 attached_paths 权限。
                                let res = invoke_bot_chat_inner(
                                    &app_clone,
                                    &bot,
                                    &sys,
                                    &prompt_clone,
                                    None,
                                    ws_owned.as_deref(),
                                    &attached_owned,
                                    allow_writes,
                                )
                                .await;
                                (idx, bot, res)
                            });
                        }

                        let mut ordered = Vec::new();
                        while let Some(joined) = set.join_next().await {
                            match joined {
                                Ok(item) => ordered.push(item),
                                Err(err) => log::warn!("group arena task join error: {err}"),
                            }
                        }
                        ordered.sort_by_key(|(idx, _, _)| *idx);

                        let mut candidates = Vec::new();
                        let mut all_failed = true;
                        let mut first_meta: Option<(String, String)> = None;
                        for (_, bot, res) in ordered {
                            let engine_id = bot.app_id.clone();
                            match res {
                                Ok((text, duration_ms, model)) if !text.trim().is_empty() => {
                                    all_failed = false;
                                    if first_meta.is_none() {
                                        first_meta = Some((engine_id, model.clone()));
                                    }
                                    candidates.push(ArenaCandidateReply {
                                        bot_id: bot.id,
                                        bot_name: bot.name,
                                        bot_avatar: bot.avatar,
                                        model,
                                        content: text,
                                        duration_ms,
                                        error: None,
                                    });
                                }
                                Ok((_, duration_ms, model)) => {
                                    candidates.push(ArenaCandidateReply {
                                        bot_id: bot.id,
                                        bot_name: bot.name,
                                        bot_avatar: bot.avatar,
                                        model,
                                        content: String::new(),
                                        duration_ms,
                                        error: Some("empty-bot-reply".into()),
                                    });
                                }
                                Err(err) => {
                                    let resolved_model =
                                        resolve_bot_model_for_db(db, &bot).unwrap_or_default();
                                    candidates.push(ArenaCandidateReply {
                                        bot_id: bot.id,
                                        bot_name: bot.name,
                                        bot_avatar: bot.avatar,
                                        model: resolved_model,
                                        content: String::new(),
                                        duration_ms: 0,
                                        error: Some(err),
                                    });
                                }
                            }
                        }

                        let summary = format_arena_summary(&candidates, all_failed);
                        let mut arena_attachments = vec![BotAttachment::ArenaCompare {
                            candidates,
                            winner_bot_id: None,
                            worktree_arena_task_id: None,
                        }];
                        if let (Some(node), Some((engine_id, model))) = (&node_ident, first_meta) {
                            arena_attachments.push(BotAttachment::ExecutionMeta {
                                node_id: node.node_id.clone(),
                                node_name: node.display_name.clone(),
                                engine_id,
                                model,
                                workspace_key: workspace_key.clone(),
                            });
                        }
                        let arena_msg = db.insert_bot_message(BotMessage {
                            id: String::new(),
                            thread_id: thread.id.clone(),
                            sender_kind: MessageSenderKind::Bot,
                            sender_bot_id: None,
                            sender_name: format!("{} · Arena", effective_group.name),
                            content: summary,
                            attachments: arena_attachments,
                            status: if all_failed {
                                MessageStatus::Error
                            } else {
                                MessageStatus::Done
                            },
                            hop_index: 0,
                            duration_ms: None,
                            created_at: now_ms(),
                        })?;
                        (vec![arena_msg], false)
                    }
                    GroupMode::Relay => {
                        let valid_lead = effective_group
                            .lead_bot_id
                            .as_deref()
                            .filter(|id| members.iter().any(|m| m.id == *id));

                        let (start_bot_id, initial_prompt) = if continue_relay {
                            let (candidate, prompt) = resolve_relay_resume(
                                &history_before,
                                valid_lead,
                                &members[0].id,
                                &user_text,
                            );
                            let valid_target = if members.iter().any(|m| m.id == candidate) {
                                candidate
                            } else {
                                valid_lead.unwrap_or(&members[0].id).to_string()
                            };
                            (valid_target, prompt)
                        } else {
                            let start_id = valid_lead.unwrap_or(&members[0].id).to_string();
                            (start_id, compose_user_prompt(&history_before, &user_text))
                        };

                        let app_ref = app;
                        let ws_ref = workspace_root;
                        let snap_ref = workspace_snapshot.as_deref();
                        let group_ref = &effective_group;
                        let members_ref = &members;
                        let mut saved_replies: Vec<BotMessage> = Vec::new();
                        let mut cleared_awaiting = false;
                        let relay_lead_protocol_prompt = if members_ref.iter().any(|b| {
                            b.id == crate::bots::model::LEAD_BOT_ID && !b.direct_reply_only
                        }) {
                            let config_dir = crate::config::get_app_config_dir();
                            let mut extra =
                                crate::super_agent::autogov::compose_autogov_lead_prompt(
                                    db,
                                    &config_dir,
                                    workspace_root,
                                );
                            extra.push_str(
                                &crate::super_agent::task_plan::compose_task_plan_lead_prompt(
                                    db,
                                    workspace_root,
                                    Some(&thread.id),
                                ),
                            );
                            Some(extra)
                        } else {
                            None
                        };
                        let (_outcomes, awaiting) = run_relay_loop_with_lead_and_hook(
                            members_ref,
                            &start_bot_id,
                            group_ref.lead_bot_id.as_deref(),
                            effective_max_hops,
                            &initial_prompt,
                            |bot, _hop, hop_prompt| {
                                let bot_clone = bot.clone();
                                let prompt_owned = hop_prompt.to_string();
                                let ws_owned = ws_ref.map(str::to_string);
                                let snap_owned = snap_ref.map(str::to_string);
                                let group_clone = group_ref.clone();
                                let members_owned = members_ref.to_vec();
                                let app_clone = app_ref.clone();
                                let thread_id_owned = thread.id.clone();
                                let attached_owned = attached_paths.to_vec();
                                let lead_extra = if bot_clone.id == crate::bots::model::LEAD_BOT_ID
                                    && !bot_clone.direct_reply_only
                                {
                                    relay_lead_protocol_prompt.clone()
                                } else {
                                    None
                                };
                                async move {
                                    let mem = compose_dual_memory_prompt(
                                        &bot_clone.id,
                                        ws_owned.as_deref(),
                                    );
                                    let mut sys = compose_bot_system_prompt(
                                        &bot_clone,
                                        ws_owned.as_deref(),
                                        snap_owned.as_deref(),
                                        mem.as_deref(),
                                        Some((&group_clone, &members_owned)),
                                    );
                                    if let Some(extra) = lead_extra {
                                        sys.push_str(&extra);
                                    }
                                    invoke_bot_chat_inner(
                                        &app_clone,
                                        &bot_clone,
                                        &sys,
                                        &prompt_owned,
                                        Some(&thread_id_owned),
                                        ws_owned.as_deref(),
                                        &attached_owned,
                                        allow_writes,
                                    )
                                    .await
                                }
                            },
                            |step| {
                                // 逐跳即时落库：即使后续跳崩溃、取消或超时，已完成跳的成果仍完整保留
                                if !cleared_awaiting && step.status != MessageStatus::Error {
                                    cleared_awaiting = true;
                                    if let Err(err) = db.dismiss_relay_awaiting(&thread.id) {
                                        log::warn!("dismiss relay awaiting failed: {err}");
                                    }
                                }
                                let attachments = build_relay_message_attachments(
                                    step,
                                    node_ident.as_ref(),
                                    workspace_key.clone(),
                                );
                                match db.insert_bot_message(BotMessage {
                                    id: String::new(),
                                    thread_id: thread.id.clone(),
                                    sender_kind: MessageSenderKind::Bot,
                                    sender_bot_id: Some(step.bot_id.clone()),
                                    sender_name: step.bot_name.clone(),
                                    content: step.content.clone(),
                                    attachments,
                                    status: step.status,
                                    hop_index: step.hop_index,
                                    duration_ms: Some(step.duration_ms),
                                    created_at: now_ms(),
                                }) {
                                    Ok(msg) => {
                                        saved_replies.push(msg);
                                        use tauri::Emitter;
                                        let _ = app_ref.emit(
                                            "bot:thread-updated",
                                            serde_json::json!({
                                                "threadId": thread.id,
                                                "targetKind": thread.target_kind.as_str(),
                                                "targetId": thread.target_id,
                                            }),
                                        );
                                    }
                                    Err(err) => {
                                        log::warn!("incremental relay hop persist failed: {err}");
                                    }
                                }
                            },
                        )
                        .await;

                        (saved_replies, awaiting)
                    }
                }
            }
        })
    };
    let work_outcome = tokio::select! {
        res = work_fut => Some(res),
        Ok(()) = cancel_rx => None,
    };
    {
        let mut runs = active_bot_runs().lock().await;
        if let Some(list) = runs.get_mut(&thread_key) {
            list.retain(|(id, _)| *id != run_id);
            if list.is_empty() {
                runs.remove(&thread_key);
            }
        }
    }
    let Some(work_res) = work_outcome else {
        use tauri::Emitter;
        let payload = serde_json::json!({
            "threadId": thread.id,
            "targetKind": thread.target_kind.as_str(),
            "targetId": thread.target_id,
            "state": "cancelled",
        });
        let _ = app.emit("bot:status-changed", payload.clone());
        let _ = app.emit("bot:thread-updated", payload);
        return Err(AppError::InvalidInput("cancelled".into()));
    };
    let (replies, awaiting_user) = match work_res {
        Ok(val) => val,
        Err(err) => {
            use tauri::Emitter;
            let payload = serde_json::json!({
                "threadId": thread.id,
                "targetKind": thread.target_kind.as_str(),
                "targetId": thread.target_id,
                "state": "error",
            });
            let _ = app.emit("bot:status-changed", payload.clone());
            let _ = app.emit("bot:thread-updated", payload);
            return Err(err);
        }
    };
    {
        use tauri::Emitter;
        let has_error = replies.iter().any(|r| r.status == MessageStatus::Error);
        let final_state = if has_error {
            "error"
        } else if awaiting_user {
            "awaiting_user"
        } else {
            "done"
        };
        let payload = serde_json::json!({
            "threadId": thread.id,
            "targetKind": thread.target_kind.as_str(),
            "targetId": thread.target_id,
            "state": final_state,
        });
        let _ = app.emit("bot:status-changed", payload.clone());
        let _ = app.emit("bot:thread-updated", payload);
        // 末跳如果是禁止直连用户的受限 Bot，不直接推 AwaitUser 手机唤醒。
        let final_bot_restricted = awaiting_user
            && replies
                .iter()
                .rev()
                .find(|r| r.status == MessageStatus::AwaitingUser)
                .and_then(|r| r.sender_bot_id.as_deref())
                .and_then(|aid| db.router_settings().ok().and_then(|s| s.agent(aid)))
                .is_some_and(|a| !a.can_escalate_to_user);
        if awaiting_user && !final_bot_restricted {
            crate::super_agent::runtime::emit_wake_debounced(
                app,
                db,
                crate::net::protocol::WakeEventKind::AwaitUser,
            );
        }
    }

    let updated_thread = db.get_bot_thread(thread_id)?.unwrap_or(thread);
    Ok(SendMessageResult {
        thread: updated_thread,
        user_message,
        replies,
        awaiting_user,
    })
}

/// 判定本轮是否需要触发后台记忆合并压缩（避免每轮无意义多调一次模型）。
pub(crate) fn should_auto_consolidate_memory(user_text: &str, bot_turn_count: usize) -> bool {
    let lower = user_text.to_lowercase();
    let explicit_cue = [
        "记住",
        "以后",
        "不要再",
        "别再",
        "默认",
        "习惯",
        "remember",
        "from now on",
        "always ",
        "never ",
    ]
    .iter()
    .any(|kw| lower.contains(kw));
    explicit_cue || (bot_turn_count > 0 && bot_turn_count % 6 == 0)
}

/// 解析后台记忆合并压缩返回的 JSON：`{ "globalMemory": string|null, "workspaceMemory": string|null }`。
pub(crate) fn parse_memory_consolidation_json(
    raw: &str,
    has_workspace: bool,
) -> Option<(Option<String>, Option<String>)> {
    let json_slice = crate::bots::bridge::extract_json_object(raw)?;
    let val: serde_json::Value = serde_json::from_str(json_slice).ok()?;
    let normalize = |key: &str| -> Option<String> {
        val.get(key)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| {
                s.chars()
                    .take(crate::bots::model::BOT_MEMORY_INJECT_LIMIT)
                    .collect()
            })
    };
    let global = normalize("globalMemory");
    let workspace = if has_workspace {
        normalize("workspaceMemory")
    } else {
        None
    };
    if global.is_none() && workspace.is_none() {
        return None;
    }
    Some((global, workspace))
}

const MEMORY_CONSOLIDATE_PROMPT: &str = r#"你是 PHI 的长期记忆维护助手。请结合现有记忆与本轮对话，提炼可长期复用的事实并做去重与压缩合并。
仅输出一个 JSON 对象，不要附加解释：
{
  "globalMemory": "合并压缩后的全局记忆 Markdown 列表；若无新增或无需修改则为 null",
  "workspaceMemory": "合并压缩后的当前工作区记忆 Markdown 列表；若无新增或未挂载工作区则为 null"
}
规则：
- 全局记忆只留跨项目通用偏好（沟通风格、语言、代码/测试习惯）。
- 工作区记忆只留当前仓库专属事实（目录约定、构建/测试命令、环境变量、历史坑点）。
- 合并同类项、淘汰过时或冲突条目，严禁写入临时对话过程、客套话或一次性分析。
- 若本轮没有值得长期记住的新内容，两项均返回 null。"#;

static MEMORY_CONSOLIDATE_LOCKS: std::sync::OnceLock<
    tokio::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>,
> = std::sync::OnceLock::new();

async fn bot_memory_lock(bot_id: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    let map = MEMORY_CONSOLIDATE_LOCKS
        .get_or_init(|| tokio::sync::Mutex::new(std::collections::HashMap::new()));
    let mut guard = map.lock().await;
    guard
        .entry(bot_id.to_string())
        .or_insert_with(|| std::sync::Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

async fn consolidate_memory_in_background(
    app: tauri::AppHandle,
    bot: RouterAgent,
    workspace_root: Option<String>,
    user_text: String,
    assistant_text: String,
) {
    let bot_lock = bot_memory_lock(&bot.id).await;
    let Ok(_guard) = bot_lock.try_lock() else {
        // 同一 Bot 已有后台合并进行中，跳过本次重复触发避免互相覆盖
        return;
    };
    let existing = crate::bots::store::read_dual_memory(&bot.id, workspace_root.as_deref());
    let has_ws = workspace_root.is_some();
    let user_clip: String = user_text.chars().take(2000).collect();
    let reply_clip: String = assistant_text.chars().take(4000).collect();
    let prompt = format!(
        "[现有全局记忆]\n{}\n\n[现有工作区记忆]\n{}\n\n[本轮用户]\n{}\n\n[本轮助手]\n{}\n\n请按 JSON 输出合并压缩结果（无需更新则返回 null）。",
        if existing.global_memory.trim().is_empty() {
            "(空)"
        } else {
            existing.global_memory.trim()
        },
        if existing.workspace_memory.trim().is_empty() {
            "(空)"
        } else {
            existing.workspace_memory.trim()
        },
        user_clip,
        reply_clip,
    );

    let Ok(Ok((raw, _, _))) = tokio::time::timeout(
        std::time::Duration::from_secs(60),
        invoke_bot_chat_readonly(&app, &bot, MEMORY_CONSOLIDATE_PROMPT, &prompt),
    )
    .await
    else {
        return;
    };
    let Some((global_next, workspace_next)) = parse_memory_consolidation_json(&raw, has_ws) else {
        return;
    };
    // 写入前重读最新文件：保留最新 persona，若期间用户手改过 memory 则放弃覆盖
    let latest = crate::bots::store::read_dual_memory(&bot.id, workspace_root.as_deref());
    if let Some(mem) = global_next {
        if latest.global_memory == existing.global_memory {
            if let Err(err) = crate::bots::store::save_dual_memory(
                &bot.id,
                "global",
                workspace_root.as_deref(),
                &latest.global_persona,
                &mem,
            ) {
                log::warn!(
                    "auto-consolidate global memory failed bot={}: {err}",
                    bot.id
                );
            }
        } else {
            log::debug!("skip stale auto-consolidate global memory bot={}", bot.id);
        }
    }
    if let Some(mem) = workspace_next {
        if latest.workspace_memory == existing.workspace_memory {
            if let Err(err) = crate::bots::store::save_dual_memory(
                &bot.id,
                "workspace",
                workspace_root.as_deref(),
                &latest.workspace_persona,
                &mem,
            ) {
                log::warn!(
                    "auto-consolidate workspace memory failed bot={}: {err}",
                    bot.id
                );
            }
        } else {
            log::debug!(
                "skip stale auto-consolidate workspace memory bot={}",
                bot.id
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bots::store::{compose_dual_memory_prompt_in, save_dual_memory_in};
    use crate::Database;

    fn sample_bot(id: &str, name: &str) -> RouterAgent {
        RouterAgent {
            id: id.into(),
            name: name.into(),
            app_id: "claude".into(),
            ..Default::default()
        }
    }

    #[test]
    fn mention_routes_explicit_targets_in_order_and_deduplicates() {
        let members = vec![
            sample_bot("pm", "产品经理"),
            sample_bot("eng", "工程师"),
            sample_bot("qa", "测试"),
        ];
        let r = parse_mentions(
            "请 @工程师 和 @pm 一起看看，顺便再问 @eng",
            &members,
            Some("pm"),
        );
        assert_eq!(r.target_bot_ids, vec!["eng", "pm"]);
        assert!(!r.mentioned_all);
        assert!(r.routing_note.is_none());
    }

    #[test]
    fn mention_without_at_defaults_to_lead_only_never_fans_out() {
        let members = vec![sample_bot("pm", "产品经理"), sample_bot("eng", "工程师")];
        let r = parse_mentions("帮我分析这个需求", &members, Some("eng"));
        assert_eq!(r.target_bot_ids, vec!["eng"]);
        assert!(r.routing_note.is_some());
    }

    #[test]
    fn direct_reply_only_injects_lightweight_guidance_into_system_prompt() {
        let mut bot = sample_bot("qa", "快问快答");
        let off = compose_bot_system_prompt(&bot, None, None, None, None);
        assert!(!off.contains("[直答模式已启用]"));
        bot.direct_reply_only = true;
        let on = compose_bot_system_prompt(&bot, None, None, None, None);
        assert!(on.contains("[直答模式已启用]"));
        assert!(on.contains("不要派发子任务"));
    }

    #[test]
    fn mention_all_ignores_email_addresses() {
        let members = vec![sample_bot("pm", "产品经理"), sample_bot("eng", "工程师")];
        let email = parse_mentions("发邮件给 team@all.com 确认一下", &members, Some("pm"));
        assert!(!email.mentioned_all);
        assert_eq!(email.target_bot_ids, vec!["pm"]);

        let real = parse_mentions("@all 请各自给出意见", &members, Some("pm"));
        assert!(real.mentioned_all);
        assert_eq!(real.target_bot_ids, vec!["pm", "eng"]);
    }

    #[test]
    fn relay_directive_parser_extracts_handoff_and_await_user() {
        let (clean, dir) = parse_relay_directive("方案已拆解完毕。\n[[HANDOFF:@eng]] 请落地实现");
        assert_eq!(clean, "方案已拆解完毕。");
        assert_eq!(
            dir,
            RelayDirective::Handoff {
                target: "eng".into(),
                note: "请落地实现".into()
            }
        );

        let (clean2, dir2) =
            parse_relay_directive("需要确认预算上限。\n[[AWAIT_USER]] 请选 A 或 B");
        assert_eq!(clean2, "需要确认预算上限。");
        assert_eq!(
            dir2,
            RelayDirective::AwaitUser {
                note: "请选 A 或 B".into()
            }
        );
    }

    #[tokio::test]
    async fn relay_loop_stops_at_max_hops_and_sets_awaiting_user() {
        let members = vec![
            sample_bot("pm", "产品经理"),
            sample_bot("eng", "工程师"),
            sample_bot("qa", "测试"),
        ];

        let (steps, awaiting) = run_relay_loop(&members, "pm", 2, "需求", |bot, hop, _prompt| {
            let reply = match bot.id.as_str() {
                "pm" => format!("PM 结论(hop {hop})\n[[HANDOFF:@eng]] 交开发"),
                "eng" => format!("ENG 结论(hop {hop})\n[[HANDOFF:@qa]] 交测试"),
                _ => "QA 结论\n[[DONE]]".into(),
            };
            async move { Ok((reply, 12)) }
        })
        .await;

        assert_eq!(steps.len(), 2);
        assert_eq!(steps[0].bot_id, "pm");
        assert_eq!(steps[0].status, MessageStatus::Done);
        assert_eq!(steps[1].bot_id, "eng");
        assert_eq!(steps[1].status, MessageStatus::AwaitingUser);
        assert!(awaiting);
    }

    #[tokio::test]
    async fn relay_loop_blocks_self_handoff_and_unknown_member() {
        let members = vec![sample_bot("pm", "产品经理"), sample_bot("eng", "工程师")];

        let (self_steps, self_await) =
            run_relay_loop(&members, "pm", 4, "hi", |_bot, _hop, _p| async {
                Ok(("我要自接力\n[[HANDOFF:@pm]] 循环".into(), 5))
            })
            .await;
        assert_eq!(self_steps.len(), 1);
        assert!(!self_await);

        let (unknown_steps, unknown_await) =
            run_relay_loop(&members, "pm", 4, "hi", |_bot, _hop, _p| async {
                Ok(("交给外人\n[[HANDOFF:@ghost]] 接一下".into(), 5))
            })
            .await;
        assert_eq!(unknown_steps.len(), 1);
        assert!(!unknown_await);
    }

    #[test]
    fn dual_memory_isolates_workspace_overlay_when_unmounted() {
        let cfg = tempfile::tempdir().expect("cfg");
        let ws_a = tempfile::tempdir().expect("ws_a");
        let ws_b = tempfile::tempdir().expect("ws_b");

        save_dual_memory_in(cfg.path(), "eng", "global", None, "全局人设", "全局经验")
            .expect("save global");
        save_dual_memory_in(
            cfg.path(),
            "eng",
            "workspace",
            Some(ws_a.path().to_str().unwrap()),
            "A项目规范",
            "A项目坑",
        )
        .expect("save ws_a");

        // 未挂载工作区：只能看到全局记忆，严禁泄露 A 项目记忆
        let global_only = compose_dual_memory_prompt_in(cfg.path(), "eng", None).unwrap();
        assert!(global_only.contains("全局人设"));
        assert!(!global_only.contains("A项目规范"));

        // 挂载 A 工作区：双层叠加
        let with_a =
            compose_dual_memory_prompt_in(cfg.path(), "eng", ws_a.path().to_str()).unwrap();
        assert!(with_a.contains("全局人设"));
        assert!(with_a.contains("A项目规范"));

        // 切换到 B 工作区：A 项目记忆立即消失
        let with_b =
            compose_dual_memory_prompt_in(cfg.path(), "eng", ws_b.path().to_str()).unwrap();
        assert!(with_b.contains("全局人设"));
        assert!(!with_b.contains("A项目规范"));
    }

    #[test]
    fn store_crud_and_arena_winner_selection_roundtrip() {
        let db = Database::memory().expect("mem db");
        let group = db
            .save_bot_group(BotGroup {
                name: "评审团".into(),
                mode: GroupMode::Arena,
                member_bot_ids: vec!["pm".into(), "eng".into()],
                max_hops: 99, // 应被自动钳位到 5
                ..Default::default()
            })
            .expect("save group");
        assert_eq!(group.max_hops, crate::bots::model::MAX_RELAY_HOPS);

        let thread = db
            .create_bot_thread(
                ThreadTargetKind::Group,
                &group.id,
                Some("架构评审".into()),
                None,
            )
            .expect("create thread");
        assert!(thread.workspace_root.is_none());

        let mounted = db
            .mount_bot_thread_workspace(&thread.id, Some("/tmp/demo-repo".into()))
            .expect("mount");
        assert_eq!(mounted.workspace_root.as_deref(), Some("/tmp/demo-repo"));

        let arena_msg = db
            .insert_bot_message(BotMessage {
                id: String::new(),
                thread_id: thread.id.clone(),
                sender_kind: MessageSenderKind::Bot,
                sender_bot_id: None,
                sender_name: "评审团 · Arena".into(),
                content: "对比中".into(),
                attachments: vec![BotAttachment::ArenaCompare {
                    candidates: vec![
                        ArenaCandidateReply {
                            bot_id: "pm".into(),
                            bot_name: "产品经理".into(),
                            bot_avatar: "avatar-09".into(),
                            model: "claude".into(),
                            content: "方案 A".into(),
                            duration_ms: 100,
                            error: None,
                        },
                        ArenaCandidateReply {
                            bot_id: "eng".into(),
                            bot_name: "工程师".into(),
                            bot_avatar: "avatar-13".into(),
                            model: "codex".into(),
                            content: "方案 B".into(),
                            duration_ms: 90,
                            error: None,
                        },
                    ],
                    winner_bot_id: None,
                    worktree_arena_task_id: None,
                }],
                status: MessageStatus::Done,
                hop_index: 0,
                duration_ms: None,
                created_at: now_ms(),
            })
            .expect("insert arena");

        let picked = db
            .select_arena_winner(&arena_msg.id, "eng")
            .expect("pick winner");
        assert_eq!(picked.sender_bot_id.as_deref(), Some("eng"));
        assert_eq!(picked.content, "方案 B");
    }

    #[test]
    fn empty_gateway_catalog_marks_model_not_routable() {
        let db = Database::memory().expect("memory db");
        assert!(!is_model_routable_in_gateway(&db, "Gemini 4 Neon (High)"));
        assert!(!is_model_routable_in_gateway(&db, "group/default"));
    }

    #[test]
    fn routed_antigravity_bot_prefers_route_group_over_native_agy_model() {
        let db = Database::memory().expect("memory db");
        let tmp = tempfile::tempdir().expect("tempdir");

        // Create a subscription supplier (stored as openai_chat) and bind antigravity to it.
        let catalog = db
            .create_gateway_supplier(crate::gateway::SupplierUpsert {
                name: Some("Antigravity Sub".into()),
                endpoint: Some(crate::gateway::Endpoint {
                    protocol: "openai_chat".into(),
                    base_url: format!("{}antigravity", crate::gateway::subscriptions::BASE),
                }),
                models: Some(vec!["gemini-2.5-pro".into()]),
                revision: Some(0),
                api_key: Some("managed-subscription".into()),
                auth_field: Some("OPENAI_API_KEY".into()),
            })
            .expect("create sub supplier");
        let sup_id = catalog.suppliers[0].id.clone();
        let group_id = format!("phi-subdirect.antigravity.{sup_id}");
        let mut next = catalog;
        next.groups.push(crate::gateway::routing::RouteGroup {
            id: group_id.clone(),
            name: "Antigravity Sub".into(),
            enabled: true,
            app_ids: vec!["antigravity".into()],
            strategy: crate::gateway::routing::Strategy::Ordered,
            members: vec![crate::gateway::routing::GroupMember {
                id: format!("{group_id}.m1"),
                supplier_id: Some(sup_id),
                group_id: None,
                model: "gemini-2.5-pro".into(),
                enabled: true,
                weight: 100,
            }],
            manual_member_id: None,
            session_affinity: false,
            affinity_ttl_seconds: 600,
            failover: false,
            max_attempts: 1,
            streaming_first_byte_timeout: 60,
            streaming_idle_timeout: 120,
            non_streaming_timeout: 120,
            classifier: None,
            rules: vec![],
        });
        next.policies.push(crate::gateway::RoutePolicy {
            id: crate::gateway::routing::connection_id("antigravity"),
            name: "Antigravity".into(),
            app_id: "antigravity".into(),
            match_model: String::new(),
            priority: 0,
            enabled: true,
            failover: true,
            group_id: Some(group_id),
            candidates: vec![],
            request_model: String::new(),
        });
        db.save_gateway_catalog(next).expect("save routed catalog");

        let bot = RouterAgent {
            id: "lead".into(),
            app_id: "antigravity".into(),
            chat_model: Some("Gemini Neon (High)".into()),
            ..Default::default()
        };
        assert_eq!(
            resolve_bot_model_for_db(&db, &bot).expect("resolve routed model"),
            "gemini-2.5-pro"
        );
        assert_eq!(
            routed_models_for_app(&db, "antigravity"),
            Some(vec!["gemini-2.5-pro".to_string()])
        );

        let entries =
            crate::bots::domain::list_engine_catalog_in(tmp.path(), &db).expect("catalog");
        let agy = entries
            .into_iter()
            .find(|e| e.id == "antigravity")
            .expect("antigravity entry");
        assert!(agy.configured);
        assert!(agy.is_routed);
        assert_eq!(agy.label, "Antigravity CLI");
        assert_eq!(agy.route_label.as_deref(), Some("Antigravity Sub"));
        assert_eq!(agy.active_model.as_deref(), Some("gemini-2.5-pro"));
        assert_eq!(agy.available_models, vec!["gemini-2.5-pro".to_string()]);
    }

    #[test]
    fn parse_agy_stream_delta_extracts_agent_response_only() {
        let init_line = r#"{"event":"init","conversation_id":"c1"}"#;
        assert_eq!(parse_agy_stream_delta(init_line), None);
        let user_line =
            r#"{"event":"step_update","step_update":{"step_type":"user_input","text_delta":"hi"}}"#;
        assert_eq!(parse_agy_stream_delta(user_line), None);
        let resp_line = r#"{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"你好"}}"#;
        assert_eq!(parse_agy_stream_delta(resp_line).as_deref(), Some("你好"));
        let tool_line = r#"{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"tool","tool_name":"run_command","duration_seconds":0.5,"tool_info":{"name":"run_command","parameters":{"CommandLine":"ls -la"},"output":"ok"}}}"#;
        match parse_agy_stream_event(tool_line) {
            Some(AgyStreamEvent::Tool {
                step_index,
                state,
                tool_name,
                summary,
                output,
                duration_ms,
            }) => {
                assert_eq!(step_index, 2);
                assert_eq!(state, "DONE");
                assert_eq!(tool_name, "run_command");
                assert_eq!(summary, "ls -la");
                assert_eq!(output.as_deref(), Some("ok"));
                assert_eq!(duration_ms, Some(500));
            }
            _ => panic!("expected tool event"),
        }
        let err_result_line = r#"{"event":"result","result":{"status":"ERROR","response":"","error":"print timeout","finished_reason":"print_timeout","denied_actions":[{"action":"write_file","display_name":"Edit"}]}}"#;
        match parse_agy_stream_event(err_result_line) {
            Some(AgyStreamEvent::Result {
                response,
                status,
                error,
                finished_reason,
                denied_actions,
            }) => {
                assert_eq!(response, "");
                assert_eq!(status.as_deref(), Some("ERROR"));
                assert_eq!(error.as_deref(), Some("print timeout"));
                assert_eq!(finished_reason.as_deref(), Some("print_timeout"));
                assert_eq!(denied_actions, vec!["Edit".to_string()]);
            }
            _ => panic!("expected result error event"),
        }
        assert!(agy_model_has_effort_suffix("Gemini Helium (Medium)"));
        assert!(agy_model_has_effort_suffix("Gemini Neon (high)"));
        assert!(!agy_model_has_effort_suffix("Gemini Helium"));
        assert!(build_agy_write_allow_settings(None).is_none());
        let dir = std::env::temp_dir();
        let (_, json_str) =
            build_agy_write_allow_settings(dir.to_str()).expect("temp dir settings");
        let parsed: serde_json::Value = serde_json::from_str(&json_str).expect("valid json");
        let allow = parsed["permissions"]["allow"]
            .as_array()
            .expect("allow array");
        assert!(!allow.is_empty());
        assert!(allow[0].as_str().unwrap().starts_with("write_file("));
        for expected in [
            "write_file(",
            "edit_file(",
            "Write(",
            "Edit(",
            "write_to_file(",
            "replace_file_content(",
            "multi_replace_file_content(",
            "sed_file(",
            "notebook_edit(",
        ] {
            assert!(
                allow
                    .iter()
                    .any(|v| v.as_str().is_some_and(|s| s.starts_with(expected))),
                "missing agy allow rule for {expected}"
            );
        }
    }

    #[test]
    fn auto_memory_trigger_and_json_parser_respect_scope_and_budget() {
        assert!(should_auto_consolidate_memory("记住以后都用中文回答", 1));
        assert!(should_auto_consolidate_memory("随便问一句", 6));
        assert!(!should_auto_consolidate_memory("随便问一句", 2));

        let raw = r#"```json
{"globalMemory": "- 始终使用中文回复", "workspaceMemory": "- cargo 需要 llhttp"}
```"#;
        let (g, w) = parse_memory_consolidation_json(raw, true).expect("parsed with ws");
        assert_eq!(g.as_deref(), Some("- 始终使用中文回复"));
        assert_eq!(w.as_deref(), Some("- cargo 需要 llhttp"));

        let (g2, w2) = parse_memory_consolidation_json(raw, false).expect("parsed without ws");
        assert!(g2.is_some());
        assert!(
            w2.is_none(),
            "workspaceMemory must be ignored when unmounted"
        );

        assert!(parse_memory_consolidation_json(
            r#"{"globalMemory": null, "workspaceMemory": null}"#,
            true
        )
        .is_none());
    }

    #[test]
    fn build_agy_allow_settings_rejects_bad_chars_and_raw_alias() {
        let tmp = tempfile::tempdir().expect("tempdir");

        let bad_dir = tmp.path().join("ws)inject");
        std::fs::create_dir_all(&bad_dir).expect("mkdir bad");
        let (ws, json) = build_agy_allow_settings(bad_dir.to_str(), &[], true);
        assert!(
            ws.is_none(),
            "workspace with ')' must not enable accept-edits"
        );
        assert!(
            json.is_none(),
            "workspace with ')' must not emit allow rules"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            let ctrl_dir = tmp.path().join("ws\ninject");
            std::fs::create_dir_all(&ctrl_dir).expect("mkdir ctrl");
            let (ws_ctrl, json_ctrl) = build_agy_allow_settings(ctrl_dir.to_str(), &[], true);
            assert!(
                ws_ctrl.is_none(),
                "workspace with control char must not enable accept-edits"
            );
            assert!(
                json_ctrl.is_none(),
                "workspace with control char must not emit allow rules"
            );

            let real_dir = tmp.path().join("real_ws");
            std::fs::create_dir_all(&real_dir).expect("mkdir real");
            let alias = tmp.path().join("alias_ws");
            symlink(&real_dir, &alias).expect("symlink alias");
            let alias_str = alias.to_str().expect("alias str");
            let (ws_sym, json_sym) = build_agy_allow_settings(Some(alias_str), &[], true);
            assert!(ws_sym.is_some(), "valid symlinked workspace should resolve");
            let parsed: serde_json::Value =
                serde_json::from_str(&json_sym.expect("json")).expect("valid json");
            let allow = parsed["permissions"]["allow"].as_array().expect("allow");
            let canon = std::fs::canonicalize(&real_dir).expect("canon");
            let cs = strip_windows_verbatim_prefix(&canon);
            assert!(allow
                .iter()
                .any(|v| v.as_str() == Some(&format!("write_file({cs})"))));
            assert!(
                !allow
                    .iter()
                    .any(|v| v.as_str().is_some_and(|s| s.contains(alias_str))),
                "uncanonicalized raw alias must not be emitted in allow rules"
            );
        }
    }

    #[test]
    fn embedded_token_injection_rejects_spoofed_urls_and_wrong_port() {
        let port = 18765;
        assert!(should_inject_embedded_token(
            "http://127.0.0.1:18765/mcp",
            port
        ));
        assert!(should_inject_embedded_token(
            "http://localhost:18765/mcp",
            port
        ));
        assert!(!should_inject_embedded_token(
            "http://127.0.0.1:18765@evil.example/mcp",
            port
        ));
        assert!(!should_inject_embedded_token(
            "http://localhost:18765.evil.example/mcp",
            port
        ));
        assert!(!should_inject_embedded_token(
            "http://user:pass@127.0.0.1:18765/mcp",
            port
        ));
        assert!(!should_inject_embedded_token(
            "https://127.0.0.1:18765/mcp",
            port
        ));
        assert!(!should_inject_embedded_token(
            "http://127.0.0.1:9999/mcp",
            port
        ));
        assert!(!should_inject_embedded_token(
            "http://127.0.0.1:18765/other",
            port
        ));
    }

    #[test]
    fn readonly_invocation_suppresses_authorized_mcp_connectors() {
        let db = Database::memory().expect("mem db");
        db.save_mcp_server(&crate::app_config::McpServer {
            id: "connector-test".into(),
            name: "Test Connector".into(),
            server: serde_json::json!({
                "type": "http",
                "url": "https://connector.example/mcp"
            }),
            description: None,
            homepage: None,
            docs: None,
            tags: Vec::new(),
            apps: crate::app_config::McpApps {
                claude: true,
                codex: false,
                gemini: false,
                antigravity: false,
                opencode: false,
                hermes: false,
                grokbuild: false,
                mcode: false,
                ..Default::default()
            },
        })
        .expect("save mcp server");

        let bot = RouterAgent {
            id: "lead".into(),
            name: "Lead".into(),
            app_id: "claude".into(),
            model: "test-model".into(),
            prompt: String::new(),
            allowed_connector_ids: Some(vec!["connector-test".into()]),
            default_workspace: None,
            reasoning_effort: None,
            ..Default::default()
        };

        assert!(
            resolve_mcp_servers_for_invocation_from_db(&db, &bot, false).is_empty(),
            "readonly invocation (allow_connectors=false) must not expose MCP connectors"
        );
    }
}
