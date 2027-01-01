//! 全局 Bots 与群组协作 Tauri 命令层。
//!
//! Bot 实体与 `router_settings.agents` 共享同一份事实来源（SSOT），所有修改自动同步。

use tauri::{AppHandle, Emitter, State};

use crate::bots::bridge::{
    create_structured_task, create_structured_task_batch, fallback_distill_batch,
    fallback_distill_draft, parse_distill_batch_response, parse_distill_response,
    promote_message_to_task, validate_registered_workspace, PromoteTaskBatchInput,
    PromoteTaskBatchItemResult, PromoteTaskBatchResult, PromoteTaskInput, PromoteTaskResult,
    TaskDistillBatchDraft, TaskDistillDraft,
};
use crate::bots::domain::{
    list_engine_catalog, local_node_identity, normalize_bot_for_save,
    normalize_router_settings_for_bots, EngineCatalogEntry, LocalNodeIdentity,
};
use crate::bots::engine;
use crate::bots::model::{
    BotDualMemory, BotGroup, BotMessage, BotThread, GroupMode, SendMessageResult, ThreadTargetKind,
    WorkspaceLiveStatus, LEAD_BOT_DEFAULT_AVATAR, LEAD_BOT_ID, MAX_GROUP_MEMBERS,
};
use crate::bots::store::{append_dual_memory, read_dual_memory, save_dual_memory};
use crate::bots::workspace_ctx::inspect_workspace_status;
use crate::store::AppState;
use crate::super_agent::model::{AgentCompletion, RouterAgent, RouterSettings};
use crate::tasks::model::TaskDetail;
use crate::Database;

/// 构造系统默认的置顶 Lead Bot（所有群组的统一群主/主持人）。
pub fn default_lead_bot() -> RouterAgent {
    RouterAgent {
        id: LEAD_BOT_ID.to_string(),
        name: "Lead".to_string(),
        avatar: LEAD_BOT_DEFAULT_AVATAR.to_string(),
        description: "默认统筹协调与所有群组的群主（主持人）".to_string(),
        app_id: "claude".to_string(),
        prompt: "你是 PHI 的默认 Lead Bot，同时也是所有群组的群主（主持人）。负责统筹理解目标、拆解任务、调度群内专家成员协作，并在需要时直接给出清晰可执行的结论。".to_string(),
        model: String::new(),
        arguments: Vec::new(),
        outcome: String::new(),
        boundary: String::new(),
        ask_user_when: Vec::new(),
        steps: Vec::new(),
        constraints: Vec::new(),
        completion: AgentCompletion::default(),
        pinned: true,
        default_workspace: None,
        allowed_connector_ids: None,
        chat_model: None,
        reasoning_effort: None,
        can_escalate_to_user: true,
        direct_reply_only: false,
        allowed_skill_ids: None,
    }
}

/// 确保全局 Lead Bot 存在于 `router_settings.agents` 且始终排在首位。
pub fn ensure_lead_bot(db: &Database) -> Result<RouterSettings, String> {
    let mut settings = db.router_settings().map_err(|e| e.to_string())?;
    let mut changed = false;

    if let Some(pos) = settings.agents.iter().position(|a| a.id == LEAD_BOT_ID) {
        if !settings.agents[pos].pinned {
            settings.agents[pos].pinned = true;
            changed = true;
        }
        if pos != 0 {
            let lead = settings.agents.remove(pos);
            settings.agents.insert(0, lead);
            changed = true;
        }
    } else {
        settings.agents.insert(0, default_lead_bot());
        if !settings.worker_apps.iter().any(|w| w == LEAD_BOT_ID) {
            settings.worker_apps.insert(0, LEAD_BOT_ID.to_string());
        }
        changed = true;
    }

    if changed {
        db.save_router_settings(&settings)
            .map_err(|e| e.to_string())?;
    }
    Ok(settings)
}

/// 强制将群组的群主（主持人）设为 Lead Bot，并确保 Lead Bot 位于成员列表首位。
pub fn normalize_group_with_lead_host(group: &mut BotGroup) -> bool {
    let mut changed = false;
    if group.lead_bot_id.as_deref() != Some(LEAD_BOT_ID) {
        group.lead_bot_id = Some(LEAD_BOT_ID.to_string());
        changed = true;
    }

    let mut next_members: Vec<String> = Vec::with_capacity(MAX_GROUP_MEMBERS);
    next_members.push(LEAD_BOT_ID.to_string());
    for raw in &group.member_bot_ids {
        let trimmed = raw.trim();
        if !trimmed.is_empty()
            && trimmed != LEAD_BOT_ID
            && !next_members.iter().any(|existing| existing == trimmed)
            && next_members.len() < MAX_GROUP_MEMBERS
        {
            next_members.push(trimmed.to_string());
        }
    }
    if group.member_bot_ids != next_members {
        group.member_bot_ids = next_members;
        changed = true;
    }
    changed
}

/// 列出全部全局 Bots（与 RouterAgent 共享单一事实来源，自动确保 Lead Bot 置顶存在）。
#[tauri::command]
pub async fn bots_list(state: State<'_, AppState>) -> Result<Vec<RouterAgent>, String> {
    let settings = ensure_lead_bot(&state.db)?;
    Ok(settings.agents)
}

/// 新建或更新一个全局 Bot（自动归一 id、校验并写入 `router_settings.agents`）。
#[tauri::command]
pub async fn bots_save(
    state: State<'_, AppState>,
    mut bot: RouterAgent,
) -> Result<RouterAgent, String> {
    normalize_bot_for_save(&mut bot);

    // 先确保内置 Lead Bot 已占据 id="lead"，防止新建同名 "Lead" 时 slugify 撞车绕过置顶保护
    let mut settings = ensure_lead_bot(&state.db)?;

    let is_new = bot.id.trim().is_empty();
    let target_index = if is_new {
        settings.agents.push(bot);
        settings.agents.len() - 1
    } else {
        let trimmed_id = bot.id.trim().to_string();
        bot.id = trimmed_id.clone();
        if let Some(idx) = settings.agents.iter().position(|a| a.id == trimmed_id) {
            settings.agents[idx] = bot;
            idx
        } else {
            settings.agents.push(bot);
            if !settings.worker_apps.iter().any(|w| w == &trimmed_id) {
                settings.worker_apps.push(trimmed_id);
            }
            settings.agents.len() - 1
        }
    };

    let mut normalized = settings.normalize_agents();
    normalize_router_settings_for_bots(&mut normalized);
    normalized.validate_agents()?;
    let saved = normalized
        .agents
        .get(target_index)
        .cloned()
        .ok_or_else(|| "bot-save-failed".to_string())?;

    state
        .db
        .save_router_settings(&normalized)
        .map_err(|e| e.to_string())?;
    Ok(saved)
}

/// 删除一个全局 Bot，同时从所有群组成员列表中移除引用（内置 Lead Bot 不可删除）。
#[tauri::command]
pub async fn bots_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Err("bot-id-required".into());
    }
    if trimmed == LEAD_BOT_ID {
        return Err("lead-bot-protected: 默认 Lead Bot 担任所有群组群主，不可删除".into());
    }
    let mut settings = state.db.router_settings().map_err(|e| e.to_string())?;
    settings.agents.retain(|a| a.id != trimmed);
    settings.worker_apps.retain(|w| w != trimmed);
    state
        .db
        .save_router_settings(&settings)
        .map_err(|e| e.to_string())?;

    state
        .db
        .purge_bot_references(trimmed)
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// 列出全部 Bot 群组（自动迁移旧群组由 Lead Bot 担任群主）。
#[tauri::command]
pub async fn bot_groups_list(state: State<'_, AppState>) -> Result<Vec<BotGroup>, String> {
    let _ = ensure_lead_bot(&state.db)?;
    let mut groups = state.db.list_bot_groups().map_err(|e| e.to_string())?;
    for group in &mut groups {
        if normalize_group_with_lead_host(group) {
            if let Ok(updated) = state.db.save_bot_group(group.clone()) {
                *group = updated;
            }
        }
    }
    Ok(groups)
}

/// 新建或更新 Bot 群组（强制由 Lead Bot 担任群主并位于成员首位）。
#[tauri::command]
pub async fn bot_groups_save(
    state: State<'_, AppState>,
    mut group: BotGroup,
) -> Result<BotGroup, String> {
    let _ = ensure_lead_bot(&state.db)?;
    normalize_group_with_lead_host(&mut group);
    state.db.save_bot_group(group).map_err(|e| e.to_string())
}

/// 删除 Bot 群组及其下属对话线程。
#[tauri::command]
pub async fn bot_groups_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state
        .db
        .delete_bot_group(id.trim())
        .map_err(|e| e.to_string())
}

/// 列出某个 Bot 或群组的全部对话线程。
#[tauri::command]
pub async fn bot_threads_list(
    state: State<'_, AppState>,
    target_kind: ThreadTargetKind,
    target_id: String,
) -> Result<Vec<BotThread>, String> {
    state
        .db
        .list_bot_threads(target_kind, target_id.trim())
        .map_err(|e| e.to_string())
}

fn validate_optional_workspace(
    db: &crate::Database,
    workspace_root: Option<String>,
) -> Result<Option<String>, String> {
    match workspace_root {
        Some(raw) if !raw.trim().is_empty() => validate_registered_workspace(db, &raw)
            .map(Some)
            .map_err(|e| e.to_string()),
        _ => Ok(None),
    }
}

/// 新建对话线程（可不挂载工作区，或带已登记的工作区路径）。
#[tauri::command]
pub async fn bot_threads_create(
    state: State<'_, AppState>,
    target_kind: ThreadTargetKind,
    target_id: String,
    title: Option<String>,
    workspace_root: Option<String>,
) -> Result<BotThread, String> {
    let validated_ws = validate_optional_workspace(state.db.as_ref(), workspace_root)?;
    state
        .db
        .create_bot_thread(target_kind, target_id.trim(), title, validated_ws)
        .map_err(|e| e.to_string())
}

/// 重命名单个话题。
#[tauri::command]
pub async fn bot_threads_rename(
    state: State<'_, AppState>,
    thread_id: String,
    title: String,
) -> Result<BotThread, String> {
    state
        .db
        .rename_bot_thread(thread_id.trim(), &title)
        .map_err(|e| e.to_string())
}

/// 删除单个对话线程及其消息。
#[tauri::command]
pub async fn bot_threads_delete(
    state: State<'_, AppState>,
    thread_id: String,
) -> Result<(), String> {
    state
        .db
        .delete_bot_thread(thread_id.trim())
        .map_err(|e| e.to_string())
}

/// 原子批量删除多个对话线程及其消息（`I-004`）。
#[tauri::command]
pub async fn bot_threads_delete_batch(
    state: State<'_, AppState>,
    thread_ids: Vec<String>,
) -> Result<usize, String> {
    state
        .db
        .delete_bot_threads(&thread_ids)
        .map_err(|e| e.to_string())
}

/// 动态挂载或卸载线程的工作区上下文（`None` = 回到全局模式，非空须为已登记工作区）。
#[tauri::command]
pub async fn bot_threads_mount_workspace(
    state: State<'_, AppState>,
    thread_id: String,
    workspace_root: Option<String>,
) -> Result<BotThread, String> {
    let validated_ws = validate_optional_workspace(state.db.as_ref(), workspace_root)?;
    state
        .db
        .mount_bot_thread_workspace(thread_id.trim(), validated_ws)
        .map_err(|e| e.to_string())
}

/// 获取线程内的全部消息。
#[tauri::command]
pub async fn bot_messages_list(
    state: State<'_, AppState>,
    thread_id: String,
) -> Result<Vec<BotMessage>, String> {
    state
        .db
        .list_bot_messages(thread_id.trim())
        .map_err(|e| e.to_string())
}

/// 跨全部 Bot 与群组话题搜索消息内容（`I-006`）。
#[tauri::command]
pub async fn bot_messages_search(
    state: State<'_, AppState>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<crate::bots::store::BotMessageSearchHit>, String> {
    state
        .db
        .search_bot_messages(&query, limit.unwrap_or(30))
        .map_err(|e| e.to_string())
}

/// 发送消息或继续接力调度（支持按单次发送动态指定群组协作模式、接力跳数上限与同题竞跑参战 Bot）。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn bot_send_message(
    app: AppHandle,
    state: State<'_, AppState>,
    thread_id: String,
    content: Option<String>,
    continue_relay: Option<bool>,
    mode: Option<GroupMode>,
    max_hops: Option<u32>,
    contender_bot_ids: Option<Vec<String>>,
    attached_paths: Option<Vec<String>>,
) -> Result<SendMessageResult, String> {
    engine::send_message_with_attachments(
        &app,
        state.db.as_ref(),
        thread_id.trim(),
        content,
        continue_relay.unwrap_or(false),
        mode,
        max_hops,
        contender_bot_ids.as_deref(),
        attached_paths.as_deref().unwrap_or(&[]),
    )
    .await
    .map_err(|e| e.to_string())
}

/// 取消指定对话线程中正在进行的生成任务。
#[tauri::command]
pub async fn bot_cancel(thread_id: String) -> Result<bool, String> {
    Ok(engine::cancel_run(&thread_id).await)
}

/// 在同题竞跑（Arena）对比卡片中采纳某个 Bot 的方案为主线。
#[tauri::command]
pub async fn bot_arena_select_winner(
    state: State<'_, AppState>,
    message_id: String,
    winner_bot_id: String,
) -> Result<BotMessage, String> {
    state
        .db
        .select_arena_winner(message_id.trim(), winner_bot_id.trim())
        .map_err(|e| e.to_string())
}

/// 读取 Bot 的双层记忆（全局层 + 当前挂载已登记工作区的叠加层）。
#[tauri::command]
pub async fn bot_memory_get(
    state: State<'_, AppState>,
    bot_id: String,
    workspace_root: Option<String>,
) -> Result<BotDualMemory, String> {
    let validated_ws = validate_optional_workspace(state.db.as_ref(), workspace_root)?;
    Ok(read_dual_memory(bot_id.trim(), validated_ws.as_deref()))
}

/// 保存 Bot 的指定层记忆（`scope = "global" | "workspace"`，写工作区层强制校验已登记目录）。
#[tauri::command]
pub async fn bot_memory_save(
    state: State<'_, AppState>,
    bot_id: String,
    scope: String,
    workspace_root: Option<String>,
    persona: String,
    memory: String,
) -> Result<BotDualMemory, String> {
    let validated_ws = validate_optional_workspace(state.db.as_ref(), workspace_root)?;
    save_dual_memory(
        bot_id.trim(),
        scope.trim(),
        validated_ws.as_deref(),
        &persona,
        &memory,
    )
    .map_err(|e| e.to_string())
}

/// 双向多对多查询：列出当前挂载在指定工作区上的所有 Bot 与群组对话线程。
#[tauri::command]
pub async fn bot_threads_for_workspace(
    state: State<'_, AppState>,
    workspace_root: String,
) -> Result<Vec<BotThread>, String> {
    state
        .db
        .list_bot_threads_for_workspace(workspace_root.trim())
        .map_err(|e| e.to_string())
}

/// 把 Bot / 群组对话结论一键升格为工作区中的真实 Backlog 任务卡。
#[tauri::command]
pub async fn bot_promote_to_task(
    state: State<'_, AppState>,
    workspace_root: String,
    title: String,
    content: String,
    assignee_bot_id: Option<String>,
) -> Result<TaskDetail, String> {
    promote_message_to_task(
        state.db.as_ref(),
        workspace_root.trim(),
        &title,
        &content,
        assignee_bot_id.as_deref(),
    )
    .map_err(|e| e.to_string())
}

pub(crate) const DISTILL_SYSTEM_PROMPT: &str = r#"你是 PHI 的任务提炼助手。请将用户的对话内容或选中文本浓缩为一张可直接执行的任务卡。
仅输出一个 JSON 对象，不要附加任何解释或 Markdown 围栏外的文字，字段严格如下：
{
  "title": "不超过24字的动宾标题",
  "goal": "1-2句话说清要达成的核心结果",
  "scope": "明确涉及的模块、文件或范围（没有可留空字符串）",
  "nonGoals": "明确不做的内容（没有可留空字符串）",
  "acceptance": ["2到5条可勾选项的验收标准"],
  "openQuestions": ["原文中明确需要用户先拍板或补充的待决问题；没有则为空数组 []"]
}
规则：
- 只提炼真实可执行信息，不要抄写客套话或整段分析过程。
- 若原文明确列出待用户确认的问题，务必全部提取到 openQuestions。
- 全部使用中文输出。"#;

/// 复用当前会话 Bot 的模型，将长回复或选区一键提炼为结构化任务草稿。
/// 文本过短、离线或模型异常时自动回退到确定性解析兜底，不阻塞建卡流程。
#[tauri::command]
pub async fn bot_distill_task(
    app: AppHandle,
    state: State<'_, AppState>,
    content: String,
    bot_id: Option<String>,
) -> Result<TaskDistillDraft, String> {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return Err("promote-content-empty".into());
    }
    if trimmed.chars().count() < 30 {
        return Ok(fallback_distill_draft(trimmed));
    }

    let settings = ensure_lead_bot(&state.db)?;
    let bot = bot_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .and_then(|id| settings.agent(id))
        .or_else(|| settings.agent(LEAD_BOT_ID))
        .or_else(|| settings.agents.first().cloned());

    let Some(bot) = bot else {
        return Ok(fallback_distill_draft(trimmed));
    };

    let clipped: String = trimmed.chars().take(12_000).collect();
    let prompt = format!("请从以下内容提炼一张可执行任务卡（严格返回 JSON）：\n\n{clipped}");
    match tokio::time::timeout(
        std::time::Duration::from_secs(60),
        engine::invoke_bot_chat_readonly(&app, &bot, DISTILL_SYSTEM_PROMPT, &prompt),
    )
    .await
    {
        Ok(Ok((raw, _, _))) => Ok(parse_distill_response(&raw, trimmed)),
        Ok(Err(err)) => {
            log::warn!("bot_distill_task fallback to heuristic: {err}");
            Ok(fallback_distill_draft(trimmed))
        }
        Err(_) => {
            log::warn!("bot_distill_task timed out after 60s, fallback to heuristic");
            Ok(fallback_distill_draft(trimmed))
        }
    }
}

/// 按结构化字段创建任务卡；无待决问题且开启 `autoStart` 时自动派发执行。
#[tauri::command]
pub async fn bot_promote_task_structured(
    app: AppHandle,
    state: State<'_, AppState>,
    input: PromoteTaskInput,
) -> Result<PromoteTaskResult, String> {
    let _ = ensure_lead_bot(state.db.as_ref());
    let (detail, held_for_questions) =
        create_structured_task(state.db.as_ref(), &input).map_err(|e| e.to_string())?;

    let mut auto_started = false;
    let mut start_error = None;
    if !held_for_questions && input.auto_start {
        let ws_root = input.workspace_root.trim().to_string();
        let task_id = detail.task.id.clone();
        let _guard = crate::super_agent::tick::TICK_LOCK.lock().await;
        match crate::super_agent::commands::start_task_locked(
            &app,
            state.db.as_ref(),
            &ws_root,
            &task_id,
        )
        .await
        {
            Ok(()) => auto_started = true,
            Err(err) => {
                log::warn!("auto-start promoted task {task_id} skipped: {err}");
                start_error = Some(err);
            }
        }
    }

    Ok(PromoteTaskResult {
        detail,
        held_for_questions,
        auto_started,
        start_error,
    })
}

pub(crate) const DISTILL_BATCH_SYSTEM_PROMPT: &str = r#"你是 PHI 的群方案批量拆卡助手。请将用户的多步方案拆解为 2 到 6 张可独立推进的子任务卡，并标注前置依赖关系。
仅输出一个 JSON 对象，不要附加任何解释或 Markdown 围栏外的文字，格式严格如下：
{
  "tasks": [
    {
      "key": "step-1",
      "title": "不超过24字的动宾标题",
      "goal": "1句话说清该子任务要产出的结果",
      "scope": "涉及的模块或文件",
      "acceptance": ["1到3条可勾选项的验收标准"],
      "dependsOnKeys": []
    }
  ]
}
规则：
- 可并行的独立模块不要强行串联，`dependsOnKeys` 留空数组 []。
- 必须先后执行的步骤用 `dependsOnKeys` 引用前置项的 `key`。
- 全部使用中文输出，最多 6 张卡。"#;

/// 将长方案或群讨论结论拆解为 `2..=6` 张带依赖关系的子任务草稿（失败自动回退确定性拆分）。
#[tauri::command]
pub async fn bot_distill_task_batch(
    app: AppHandle,
    state: State<'_, AppState>,
    content: String,
    bot_id: Option<String>,
) -> Result<TaskDistillBatchDraft, String> {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return Err("promote-content-empty".into());
    }
    let settings = ensure_lead_bot(&state.db)?;
    let bot = bot_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .and_then(|id| settings.agent(id))
        .or_else(|| settings.agent(LEAD_BOT_ID))
        .or_else(|| settings.agents.first().cloned());
    let Some(bot) = bot else {
        return Ok(fallback_distill_batch(trimmed));
    };
    let clipped: String = trimmed.chars().take(12_000).collect();
    let prompt =
        format!("请将以下方案拆解为 2～6 张带依赖关系的子任务卡（严格返回 JSON）：\n\n{clipped}");
    match tokio::time::timeout(
        std::time::Duration::from_secs(60),
        engine::invoke_bot_chat_readonly(&app, &bot, DISTILL_BATCH_SYSTEM_PROMPT, &prompt),
    )
    .await
    {
        Ok(Ok((raw, _, _))) => Ok(parse_distill_batch_response(&raw, trimmed)),
        Ok(Err(err)) => {
            log::warn!("bot_distill_task_batch fallback to heuristic: {err}");
            Ok(fallback_distill_batch(trimmed))
        }
        Err(_) => {
            log::warn!("bot_distill_task_batch timed out after 60s, fallback to heuristic");
            Ok(fallback_distill_batch(trimmed))
        }
    }
}

/// 按 DAG 拓扑顺序批量创建任务卡（自动把前置 `dependsOnKeys` 解析为真实任务 ID）。
/// 当 `autoStart = true` 时，仅立即派发无前置依赖的根节点任务到独立工作树并行执行。
#[tauri::command]
pub async fn bot_promote_task_batch(
    app: AppHandle,
    state: State<'_, AppState>,
    input: PromoteTaskBatchInput,
) -> Result<PromoteTaskBatchResult, String> {
    let _ = ensure_lead_bot(state.db.as_ref());
    let (created, batch_tag) =
        create_structured_task_batch(state.db.as_ref(), &input).map_err(|e| e.to_string())?;
    let ws_root = input.workspace_root.trim().to_string();

    let mut out_items = Vec::with_capacity(created.len());
    for row in created {
        let mut auto_started = false;
        let mut start_error = None;
        if input.auto_start && row.dependency_ids.is_empty() {
            let _guard = crate::super_agent::tick::TICK_LOCK.lock().await;
            match crate::super_agent::commands::start_task_locked(
                &app,
                state.db.as_ref(),
                &ws_root,
                &row.detail.task.id,
            )
            .await
            {
                Ok(()) => auto_started = true,
                Err(err) => {
                    log::warn!(
                        "auto-start batch root task {} skipped: {err}",
                        row.detail.task.id
                    );
                    start_error = Some(err);
                }
            }
        }
        out_items.push(PromoteTaskBatchItemResult {
            key: row.key,
            detail: row.detail,
            dependency_ids: row.dependency_ids,
            auto_started,
            start_error,
        });
    }

    Ok(PromoteTaskBatchResult {
        items: out_items,
        batch_tag,
    })
}

/// 一键将单条消息结论沉淀追加到全局记忆或工作区叠加记忆（工作区层强制校验已登记目录）。
#[tauri::command]
pub async fn bot_memory_append(
    state: State<'_, AppState>,
    bot_id: String,
    scope: String,
    workspace_root: Option<String>,
    entry: String,
) -> Result<BotDualMemory, String> {
    let validated_ws = validate_optional_workspace(state.db.as_ref(), workspace_root)?;
    append_dual_memory(bot_id.trim(), scope.trim(), validated_ws.as_deref(), &entry)
        .map_err(|e| e.to_string())
}

/// 手动结束当前线程处于 `awaiting-user` 的 Relay 接力状态。
#[tauri::command]
pub async fn bot_relay_dismiss(
    state: State<'_, AppState>,
    thread_id: String,
) -> Result<usize, String> {
    state
        .db
        .dismiss_relay_awaiting(thread_id.trim())
        .map_err(|e| e.to_string())
}

/// 非阻塞采集已登记工作区的实时工程状态（Git 分支 / 脏文件数 / 未完成看板任务数）。
#[tauri::command]
pub async fn bot_workspace_status(
    state: State<'_, AppState>,
    workspace_root: String,
) -> Result<WorkspaceLiveStatus, String> {
    let validated = validate_registered_workspace(state.db.as_ref(), &workspace_root)
        .map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || inspect_workspace_status(&validated))
        .await
        .map_err(|e| format!("workspace-status-join-error: {e}"))
}

/// 获取当前机器节点身份（多机联合工作台基础标识）。
#[tauri::command]
pub async fn bot_node_identity() -> Result<LocalNodeIdentity, String> {
    tokio::task::spawn_blocking(local_node_identity)
        .await
        .map_err(|e| format!("node-identity-join-error: {e}"))?
        .map_err(|e| e.to_string())
}

/// 获取本机全部底层引擎及其当前跟随模型的统一目录（SSOT）。
#[tauri::command]
pub async fn bot_engine_catalog(
    state: State<'_, AppState>,
) -> Result<Vec<EngineCatalogEntry>, String> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || list_engine_catalog(db.as_ref()))
        .await
        .map_err(|e| format!("engine-catalog-join-error: {e}"))?
        .map_err(|e| e.to_string())
}

// ─── TaskSpec（统一任务规格：once/timer/signal × solo/arena/relay） ────

#[tauri::command]
pub async fn task_spec_list(
    state: State<'_, AppState>,
    target_kind: Option<String>,
    target_id: Option<String>,
) -> Result<Vec<crate::bots::task_specs::TaskSpec>, String> {
    let tk = target_kind.as_deref().and_then(ThreadTargetKind::parse);
    state
        .db
        .list_task_specs(tk, target_id.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn task_spec_create(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    input: crate::bots::task_specs::CreateTaskSpecInput,
) -> Result<crate::bots::task_specs::TaskSpec, String> {
    use tauri::Emitter;
    let spec = state
        .db
        .create_task_spec(input)
        .map_err(|e| e.to_string())?;
    let _ = app.emit("taskspec:updated", serde_json::json!({ "specId": spec.id }));
    Ok(spec)
}

#[tauri::command]
pub async fn task_spec_toggle(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    enabled: bool,
) -> Result<crate::bots::task_specs::TaskSpec, String> {
    use tauri::Emitter;
    let spec = state
        .db
        .toggle_task_spec(&id, enabled)
        .map_err(|e| e.to_string())?;
    let _ = app.emit("taskspec:updated", serde_json::json!({ "specId": spec.id }));
    Ok(spec)
}

#[tauri::command]
pub async fn task_spec_delete(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<bool, String> {
    use tauri::Emitter;
    let ok = state.db.delete_task_spec(&id).map_err(|e| e.to_string())?;
    let _ = app.emit("taskspec:updated", serde_json::json!({ "specId": id }));
    Ok(ok)
}

#[tauri::command]
pub async fn task_spec_runs(
    state: State<'_, AppState>,
    spec_id: String,
    limit: Option<usize>,
) -> Result<Vec<crate::bots::task_specs::TaskSpecRun>, String> {
    state
        .db
        .list_task_spec_runs(&spec_id, limit.unwrap_or(20))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn task_spec_run_now(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<crate::bots::task_specs::TaskSpecRun, String> {
    let spec = state
        .db
        .get_task_spec(&id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "task-spec-not-found".to_string())?;
    crate::bots::task_specs::execute_task_spec(&app, state.db.as_ref(), &spec, "manual").await
}

#[tauri::command]
pub async fn task_spec_resume(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    run_id: String,
) -> Result<crate::bots::task_specs::TaskSpecRun, String> {
    crate::bots::task_specs::resume_task_spec_run(&app, state.db.as_ref(), &run_id).await
}

#[tauri::command]
pub async fn task_spec_fire_signal(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    source: String,
    detail: String,
) -> Result<usize, String> {
    Ok(crate::bots::task_specs::fire_signal_event(app, state.db.clone(), source, detail).await)
}

const MAX_TASK_CARD_BYTES: usize = 8192;
const MAX_TASK_CARD_SENDER_CHARS: usize = 64;

#[tauri::command]
pub fn task_link_origin_thread(
    state: State<'_, AppState>,
    root: String,
    task_id: String,
    thread_id: String,
) -> Result<(), String> {
    let tid = task_id.trim();
    if tid.is_empty() {
        return Err("empty-task-id".into());
    }
    let thread = state
        .db
        .get_bot_thread(thread_id.trim())
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "thread-not-found".to_string())?;
    let valid_root = crate::bots::bridge::validate_registered_workspace(&state.db, &root)
        .map_err(|e| e.to_string())?;
    state
        .db
        .link_task_origin_thread(&valid_root, tid, &thread.id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn bot_post_task_card(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    thread_id: String,
    sender_name: Option<String>,
    content: String,
) -> Result<BotMessage, String> {
    let thread = state
        .db
        .get_bot_thread(&thread_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "thread-not-found".to_string())?;
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return Err("empty-task-card".into());
    }
    if trimmed.len() > MAX_TASK_CARD_BYTES {
        return Err("task-card-too-large".into());
    }
    let Some(raw_json) = trimmed
        .strip_prefix("[[PHI_TASK_CARD:")
        .and_then(|s| s.strip_suffix("]]"))
    else {
        return Err("invalid-task-card".into());
    };
    let parsed: serde_json::Value =
        serde_json::from_str(raw_json).map_err(|_| "invalid-task-card".to_string())?;
    let kind = parsed.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    let title = parsed
        .get("title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if !matches!(kind, "board" | "spec") || title.is_empty() {
        return Err("invalid-task-card".into());
    }
    let safe_sender = sender_name
        .map(|s| {
            s.trim()
                .chars()
                .take(MAX_TASK_CARD_SENDER_CHARS)
                .collect::<String>()
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "任务卡片".into());
    let msg = state
        .db
        .insert_bot_message(BotMessage {
            id: uuid::Uuid::new_v4().to_string(),
            thread_id: thread.id.clone(),
            sender_kind: crate::bots::model::MessageSenderKind::Bot,
            sender_bot_id: None,
            sender_name: safe_sender,
            content: trimmed.to_string(),
            attachments: Vec::new(),
            status: crate::bots::model::MessageStatus::Done,
            hop_index: 0,
            duration_ms: None,
            created_at: crate::super_agent::store::now_ms(),
        })
        .map_err(|e| e.to_string())?;
    let _ = app.emit(
        "bot:thread-updated",
        serde_json::json!({
            "threadId": thread.id,
            "targetKind": thread.target_kind.as_str(),
            "targetId": thread.target_id,
        }),
    );
    Ok(msg)
}

const MAX_TEMP_ATTACHMENT_BYTES: usize = 10 * 1024 * 1024;

fn sanitize_temp_attachment_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
    {
        return Err("invalid-attachment-name".into());
    }
    let clean: String = trimmed
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .collect();
    if clean.is_empty() || clean.starts_with('.') {
        return Err("invalid-attachment-name".into());
    }
    Ok(clean)
}

pub(crate) fn save_temp_attachment_sync(
    filename: &str,
    base64_data: &str,
    max_bytes: usize,
) -> Result<(String, String), String> {
    let dir = crate::config::get_app_config_dir().join("temp-attachments");
    save_temp_attachment_in_dir(filename, base64_data, max_bytes, &dir)
}

fn save_temp_attachment_in_dir(
    filename: &str,
    base64_data: &str,
    max_bytes: usize,
    dir: &std::path::Path,
) -> Result<(String, String), String> {
    use base64::Engine as _;
    let clean_name = sanitize_temp_attachment_name(filename)?;
    let trimmed = base64_data.trim();
    if trimmed.is_empty() {
        return Err("empty-attachment".into());
    }
    let max_b64_len = max_bytes.div_ceil(3).saturating_mul(4);
    if trimmed.len() > max_b64_len {
        return Err("attachment-too-large".into());
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|_| "invalid-attachment-base64".to_string())?;
    if decoded.is_empty() {
        return Err("empty-attachment".into());
    }
    if decoded.len() > max_bytes {
        return Err("attachment-too-large".into());
    }
    use std::io::Write;
    match std::fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err("attachment-dir-unsafe".into());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir_all(dir).map_err(|e| format!("attachment-dir-failed: {e}"))?;
        }
        Err(e) => return Err(format!("attachment-dir-failed: {e}")),
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("attachment-dir-perm-failed: {e}"))?;
    }
    let unique_name = format!("{}-{clean_name}", uuid::Uuid::new_v4());
    let target = dir.join(&unique_name);
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts
        .open(&target)
        .map_err(|e| format!("attachment-write-failed: {e}"))?;
    file.write_all(&decoded)
        .map_err(|e| format!("attachment-write-failed: {e}"))?;
    Ok((target.to_string_lossy().into_owned(), clean_name))
}

/// 将剪贴板粘贴的图片写入系统临时附件目录，返回绝对路径供聊天附件引用（`I-051` / `I-059`）。
#[tauri::command]
pub async fn bot_save_temp_attachment(
    filename: String,
    base64_data: String,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        save_temp_attachment_sync(&filename, &base64_data, MAX_TEMP_ATTACHMENT_BYTES)
            .map(|(path, _)| path)
    })
    .await
    .map_err(|e| format!("attachment-task-failed: {e}"))?
}

// --------------------------------------------------------- #129 Snooze / Done / Quick Chat

#[tauri::command]
pub async fn bot_thread_set_snooze(
    app: AppHandle,
    state: State<'_, AppState>,
    thread_id: String,
    snoozed_until: Option<i64>,
) -> Result<BotThread, String> {
    let thread = state
        .db
        .set_bot_thread_snooze(&thread_id, snoozed_until)
        .map_err(|e| e.to_string())?;
    let _ = app.emit(
        "bot:thread-updated",
        serde_json::json!({
            "threadId": thread.id,
            "targetKind": thread.target_kind.as_str(),
            "targetId": thread.target_id,
        }),
    );
    Ok(thread)
}

#[tauri::command]
pub async fn bot_thread_set_done(
    app: AppHandle,
    state: State<'_, AppState>,
    thread_id: String,
    done: bool,
) -> Result<BotThread, String> {
    let thread = state
        .db
        .set_bot_thread_done(&thread_id, done)
        .map_err(|e| e.to_string())?;
    let _ = app.emit(
        "bot:thread-updated",
        serde_json::json!({
            "threadId": thread.id,
            "targetKind": thread.target_kind.as_str(),
            "targetId": thread.target_id,
        }),
    );
    Ok(thread)
}

#[tauri::command]
pub async fn bot_threads_claim_due_snoozed(
    state: State<'_, AppState>,
) -> Result<Vec<BotThread>, String> {
    state
        .db
        .claim_due_snoozed_threads(crate::super_agent::store::now_ms())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn bot_threads_delete_quick_chats(state: State<'_, AppState>) -> Result<usize, String> {
    state
        .db
        .delete_quick_chat_threads()
        .map_err(|e| e.to_string())
}

// --------------------------------------------------------- #130 Attachment Snapshots

#[tauri::command]
pub async fn bot_attachment_snapshot_save(
    state: State<'_, AppState>,
    thread_id: String,
    filename: String,
    base64_data: String,
    mime: Option<String>,
    derived_from_id: Option<String>,
    retention_days: Option<i64>,
) -> Result<crate::bots::attachments::AttachmentSnapshot, String> {
    use base64::Engine as _;
    const MAX_BASE64_LEN: usize = 25 * 1024 * 1024 * 4 / 3 + 16;
    if base64_data.len() > MAX_BASE64_LEN {
        return Err("attachment-too-large".into());
    }
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(base64_data.trim())
            .map_err(|_| "invalid-attachment-base64".to_string())?;
        let base_dir = crate::bots::attachments::default_base_dir();
        db.snapshot_attachment_bytes_in(
            &base_dir,
            &thread_id,
            &filename,
            &decoded,
            mime.as_deref().unwrap_or(""),
            None,
            derived_from_id,
            retention_days,
            crate::super_agent::store::now_ms(),
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("attachment-task-failed: {e}"))?
}

#[tauri::command]
pub async fn bot_attachment_snapshot_verify(
    state: State<'_, AppState>,
    snapshot_id: String,
) -> Result<crate::bots::attachments::AttachmentIntegrityReport, String> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        db.verify_attachment_snapshot(&snapshot_id)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("attachment-task-failed: {e}"))?
}

#[tauri::command]
pub async fn bot_attachment_snapshot_list(
    state: State<'_, AppState>,
    thread_id: String,
) -> Result<Vec<crate::bots::attachments::AttachmentIntegrityReport>, String> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        db.list_thread_attachment_reports(&thread_id)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("attachment-task-failed: {e}"))?
}

#[tauri::command]
pub async fn bot_attachment_working_copy(
    state: State<'_, AppState>,
    snapshot_id: String,
    scope_key: String,
) -> Result<crate::bots::attachments::AttachmentWorkingCopy, String> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        let base_dir = crate::bots::attachments::default_base_dir();
        db.prepare_attachment_working_copy_in(&base_dir, &snapshot_id, &scope_key)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("attachment-task-failed: {e}"))?
}

#[tauri::command]
pub async fn bot_attachment_snapshot_delete(
    state: State<'_, AppState>,
    snapshot_id: String,
) -> Result<crate::bots::attachments::AttachmentSnapshot, String> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        db.delete_attachment_snapshot(&snapshot_id, crate::bots::attachments::DELETE_REASON_USER)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("attachment-task-failed: {e}"))?
}

#[tauri::command]
pub async fn bot_attachment_storage_usage(
    state: State<'_, AppState>,
) -> Result<crate::bots::attachments::AttachmentStorageUsage, String> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || db.attachment_storage_usage().map_err(|e| e.to_string()))
        .await
        .map_err(|e| format!("attachment-task-failed: {e}"))?
}

// --------------------------------------------------------- #127 Local `!command` Runner

fn local_cmd_status_str(status: crate::bots::local_cmd::LocalCmdStatus) -> &'static str {
    match status {
        crate::bots::local_cmd::LocalCmdStatus::Running => "running",
        crate::bots::local_cmd::LocalCmdStatus::Done => "done",
        crate::bots::local_cmd::LocalCmdStatus::Failed => "failed",
        crate::bots::local_cmd::LocalCmdStatus::Cancelled => "cancelled",
    }
}

fn local_cmd_to_attachment(
    res: &crate::bots::local_cmd::LocalCmdResult,
) -> crate::bots::model::BotAttachment {
    crate::bots::model::BotAttachment::LocalCommand {
        handle_id: res.handle_id.clone(),
        command: res.command.clone(),
        cwd: res.cwd.clone(),
        host: res.host.clone(),
        status: local_cmd_status_str(res.status).to_string(),
        pid: res.pid,
        exit_code: res.exit_code,
        duration_ms: res.duration_ms,
        stdout: res.stdout.clone(),
        stderr: res.stderr.clone(),
        truncated: res.truncated,
        log_path: res.log_path.clone(),
    }
}

enum LocalCmdMsgSlot {
    Pending(Option<crate::bots::local_cmd::LocalCmdResult>),
    Inserted(String),
}

fn slot_record_completion(
    slot: &std::sync::Mutex<LocalCmdMsgSlot>,
    final_res: crate::bots::local_cmd::LocalCmdResult,
) -> Option<(String, crate::bots::local_cmd::LocalCmdResult)> {
    let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
    match &mut *guard {
        LocalCmdMsgSlot::Pending(stashed) => {
            *stashed = Some(final_res);
            None
        }
        LocalCmdMsgSlot::Inserted(id) => Some((id.clone(), final_res)),
    }
}

fn persist_local_cmd_message(
    db: &crate::database::Database,
    thread_id: &str,
    slot: &std::sync::Mutex<LocalCmdMsgSlot>,
    initial_res: &crate::bots::local_cmd::LocalCmdResult,
) -> Result<(String, crate::bots::local_cmd::LocalCmdResult), String> {
    let pre_final = {
        let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
        match &mut *guard {
            LocalCmdMsgSlot::Pending(stashed) => stashed.take(),
            LocalCmdMsgSlot::Inserted(_) => None,
        }
    };
    let effective = pre_final.unwrap_or_else(|| initial_res.clone());
    let evidence = crate::bots::local_cmd::format_command_evidence_text(&effective);
    let inserted = db
        .insert_bot_message(BotMessage {
            id: String::new(),
            thread_id: thread_id.to_string(),
            sender_kind: crate::bots::model::MessageSenderKind::User,
            sender_bot_id: None,
            sender_name: "local-cmd".to_string(),
            content: evidence,
            attachments: vec![local_cmd_to_attachment(&effective)],
            status: crate::bots::model::MessageStatus::Done,
            hop_index: 0,
            duration_ms: Some(effective.duration_ms as i64),
            created_at: 0,
        })
        .map_err(|e| format!("local-cmd-persist-failed: {e}"))?;

    let late_final = {
        let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
        let stashed = match &mut *guard {
            LocalCmdMsgSlot::Pending(s) => s.take(),
            LocalCmdMsgSlot::Inserted(_) => None,
        };
        *guard = LocalCmdMsgSlot::Inserted(inserted.id.clone());
        stashed
    };

    if let Some(late) = late_final {
        let late_evidence = crate::bots::local_cmd::format_command_evidence_text(&late);
        if let Err(err) = db.update_local_cmd_message(
            &inserted.id,
            &late_evidence,
            local_cmd_to_attachment(&late),
            late.duration_ms as i64,
        ) {
            log::warn!("failed to persist late local command completion: {err}");
        }
        return Ok((inserted.id, late));
    }
    Ok((inserted.id, effective))
}

#[tauri::command]
pub async fn bot_run_local_command(
    app: AppHandle,
    state: State<'_, AppState>,
    thread_id: String,
    command: String,
    workspace_root: Option<String>,
    is_remote: Option<bool>,
    wait_threshold_ms: Option<u64>,
) -> Result<crate::bots::local_cmd::LocalCmdResult, String> {
    let trimmed_tid = thread_id.trim().to_string();
    let thread = if trimmed_tid.is_empty() {
        None
    } else {
        state
            .db
            .get_bot_thread(&trimmed_tid)
            .map_err(|e| e.to_string())?
    };

    let msg_id_slot = std::sync::Arc::new(std::sync::Mutex::new(LocalCmdMsgSlot::Pending(None)));
    let hook_slot = msg_id_slot.clone();
    let hook_db = state.db.clone();
    let hook_app = app.clone();
    let hook_thread = thread.clone();

    let on_complete: Box<dyn FnOnce(crate::bots::local_cmd::LocalCmdResult) + Send> =
        Box::new(move |final_res| {
            if let (Some((mid, done_res)), Some(thr)) =
                (slot_record_completion(&hook_slot, final_res), hook_thread)
            {
                let evidence = crate::bots::local_cmd::format_command_evidence_text(&done_res);
                if let Err(err) = hook_db.update_local_cmd_message(
                    &mid,
                    &evidence,
                    local_cmd_to_attachment(&done_res),
                    done_res.duration_ms as i64,
                ) {
                    log::warn!("failed to persist local command completion: {err}");
                }
                let _ = hook_app.emit(
                    "bot:thread-updated",
                    serde_json::json!({
                        "threadId": thr.id,
                        "targetKind": thr.target_kind.as_str(),
                        "targetId": thr.target_id,
                    }),
                );
            }
        });

    let mut res = crate::bots::local_cmd::run_local_command_with_hook(
        &command,
        workspace_root.as_deref(),
        is_remote.unwrap_or(false),
        wait_threshold_ms.unwrap_or(crate::bots::local_cmd::DEFAULT_WAIT_THRESHOLD_MS),
        None,
        Some(on_complete),
    )
    .await?;

    if let Some(thr) = thread {
        let (_mid, persisted_res) =
            persist_local_cmd_message(&state.db, &thr.id, &msg_id_slot, &res)?;
        res = persisted_res;
        let _ = app.emit(
            "bot:thread-updated",
            serde_json::json!({
                "threadId": thr.id,
                "targetKind": thr.target_kind.as_str(),
                "targetId": thr.target_id,
            }),
        );
    }
    Ok(res)
}

#[tauri::command]
pub async fn bot_poll_local_command(
    handle_id: String,
) -> Result<crate::bots::local_cmd::LocalCmdResult, String> {
    crate::bots::local_cmd::poll_local_command(&handle_id)
}

#[tauri::command]
pub async fn bot_cancel_local_command(handle_id: String) -> Result<bool, String> {
    crate::bots::local_cmd::cancel_local_command(&handle_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ensure_lead_bot_seeds_at_index_zero_and_keeps_top_order() {
        let db = Database::memory().expect("memory db");
        let mut settings = db.router_settings().expect("settings");
        settings.agents.clear();
        settings.agents.push(RouterAgent {
            id: "doc".into(),
            name: "文档调研员".into(),
            app_id: "codex".into(),
            ..Default::default()
        });
        db.save_router_settings(&settings).expect("save");

        let ensured = ensure_lead_bot(&db).expect("ensure");
        assert_eq!(ensured.agents.len(), 2);
        assert_eq!(ensured.agents[0].id, LEAD_BOT_ID);
        assert_eq!(ensured.agents[0].avatar, LEAD_BOT_DEFAULT_AVATAR);
        assert_eq!(ensured.agents[1].id, "doc");
        assert_eq!(
            ensured.worker_apps.first().map(String::as_str),
            Some(LEAD_BOT_ID),
            "newly seeded Lead bot must be enabled in worker_apps by default"
        );

        // 即使被挪到后面，再次 ensure 仍会置顶并保持 pinned=true；
        // 且若用户主动从 worker_apps 取消勾选 lead，后续 ensure 不会强行覆盖用户选择
        let mut moved = ensured;
        let lead = moved.agents.remove(0);
        moved.agents.push(RouterAgent {
            pinned: false,
            ..lead
        });
        moved.worker_apps.retain(|w| w != LEAD_BOT_ID);
        db.save_router_settings(&moved).expect("save moved");

        let restored = ensure_lead_bot(&db).expect("ensure restored");
        assert_eq!(restored.agents[0].id, LEAD_BOT_ID);
        assert!(restored.agents[0].pinned);
        assert!(
            !restored.worker_apps.iter().any(|w| w == LEAD_BOT_ID),
            "explicit user disablement of Lead in worker_apps must be respected"
        );
    }

    #[test]
    fn normalize_group_with_lead_host_forces_lead_as_owner_and_first_member() {
        let mut group = BotGroup {
            name: "评审团".into(),
            member_bot_ids: vec!["doc".into(), "eng".into(), "doc".into()],
            lead_bot_id: Some("doc".into()),
            ..Default::default()
        };
        assert!(normalize_group_with_lead_host(&mut group));
        assert_eq!(group.lead_bot_id.as_deref(), Some(LEAD_BOT_ID));
        assert_eq!(group.member_bot_ids, vec!["lead", "doc", "eng"]);
        // 幂等性：再次归一无变化
        assert!(!normalize_group_with_lead_host(&mut group));
    }

    #[test]
    fn sanitize_temp_attachment_name_rejects_traversal() {
        assert_eq!(
            sanitize_temp_attachment_name("paste-123.png").unwrap(),
            "paste-123.png"
        );
        assert!(sanitize_temp_attachment_name("../secret.png").is_err());
        assert!(sanitize_temp_attachment_name("a/b.png").is_err());
        assert!(sanitize_temp_attachment_name(".hidden").is_err());
        assert!(sanitize_temp_attachment_name("").is_err());
    }

    #[test]
    fn local_cmd_completion_before_insert_is_not_lost() {
        let db = Database::memory().expect("memory db");
        let thr = db
            .create_bot_thread(ThreadTargetKind::Bot, "lead", Some("cmd".into()), None)
            .expect("thread");
        let slot = std::sync::Mutex::new(LocalCmdMsgSlot::Pending(None));

        let running_snap = crate::bots::local_cmd::LocalCmdResult {
            handle_id: "h-1".into(),
            command: "echo ok".into(),
            cwd: "/tmp".into(),
            host: "local".into(),
            status: crate::bots::local_cmd::LocalCmdStatus::Running,
            pid: Some(123),
            exit_code: None,
            duration_ms: 100,
            stdout: String::new(),
            stderr: String::new(),
            truncated: false,
            log_path: "/tmp/h-1.log".into(),
        };
        let done_snap = crate::bots::local_cmd::LocalCmdResult {
            status: crate::bots::local_cmd::LocalCmdStatus::Done,
            exit_code: Some(0),
            duration_ms: 150,
            stdout: "hello\n".into(),
            ..running_snap.clone()
        };

        // 模拟 on_complete 在 insert_bot_message 之前到达
        assert!(slot_record_completion(&slot, done_snap.clone()).is_none());

        let (mid, persisted) =
            persist_local_cmd_message(&db, &thr.id, &slot, &running_snap).expect("persist");
        assert_eq!(
            persisted.status,
            crate::bots::local_cmd::LocalCmdStatus::Done,
            "persisted snapshot must carry terminal status"
        );
        let msgs = db.list_bot_messages(&thr.id).expect("list");
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].id, mid);
        match &msgs[0].attachments[0] {
            crate::bots::model::BotAttachment::LocalCommand {
                status,
                exit_code,
                stdout,
                ..
            } => {
                assert_eq!(status, "done");
                assert_eq!(*exit_code, Some(0));
                assert_eq!(stdout, "hello\n");
            }
            other => panic!("unexpected attachment: {other:?}"),
        }

        // 已落库后再到达的回调应直接返回消息 ID 以触发补写
        let post = slot_record_completion(&slot, done_snap).expect("post-insert callback");
        assert_eq!(post.0, mid);
    }

    #[test]
    fn save_temp_attachment_rejects_oversized_base64_before_decode() {
        let tmp = tempfile::tempdir().expect("tmp");
        let dir = tmp.path().join("temp-attachments");
        // 非法 base64 字符但超长：若先 decode 会返回 invalid-attachment-base64，
        // 先校验长度则必须直接返回 attachment-too-large。
        let oversized = "!".repeat(64);
        let err = save_temp_attachment_in_dir("a.png", &oversized, 16, &dir).unwrap_err();
        assert_eq!(err, "attachment-too-large");
        assert!(!dir.exists());
    }

    #[cfg(unix)]
    #[test]
    fn save_temp_attachment_rejects_symlink_dir() {
        let tmp = tempfile::tempdir().expect("tmp");
        let real = tmp.path().join("real");
        std::fs::create_dir_all(&real).expect("real");
        let link = tmp.path().join("link");
        std::os::unix::fs::symlink(&real, &link).expect("symlink");
        let err = save_temp_attachment_in_dir("a.png", "AQID", 1024, &link).unwrap_err();
        assert_eq!(err, "attachment-dir-unsafe");
        assert_eq!(std::fs::read_dir(&real).expect("read real").count(), 0);
    }
}
