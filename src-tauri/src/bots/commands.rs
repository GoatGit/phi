//! 全局 Bots 与群组协作 Tauri 命令层。
//!
//! Bot 实体与 `router_settings.agents` 共享同一份事实来源（SSOT），所有修改自动同步。

use tauri::{AppHandle, State};

use crate::bots::bridge::{promote_message_to_task, validate_registered_workspace};
use crate::bots::engine;
use crate::bots::model::{
    BotDualMemory, BotGroup, BotMessage, BotThread, GroupMode, SendMessageResult,
    ThreadTargetKind, WorkspaceLiveStatus,
};
use crate::bots::store::{append_dual_memory, read_dual_memory, save_dual_memory};
use crate::bots::workspace_ctx::inspect_workspace_status;
use crate::store::AppState;
use crate::super_agent::model::RouterAgent;
use crate::tasks::model::TaskDetail;

/// 列出全部全局 Bots（与 RouterAgent 共享单一事实来源）。
#[tauri::command]
pub async fn bots_list(state: State<'_, AppState>) -> Result<Vec<RouterAgent>, String> {
    let settings = state
        .db
        .router_settings()
        .map_err(|e| e.to_string())?;
    Ok(settings.agents)
}

/// 新建或更新一个全局 Bot（自动归一 id、校验并写入 `router_settings.agents`）。
#[tauri::command]
pub async fn bots_save(
    state: State<'_, AppState>,
    mut bot: RouterAgent,
) -> Result<RouterAgent, String> {
    bot.name = bot.name.trim().to_string();
    bot.description = bot.description.trim().to_string();
    bot.model = bot.model.trim().to_string();
    if bot.app_id.trim().is_empty() {
        bot.app_id = "claude".to_string();
    } else {
        bot.app_id = bot.app_id.trim().to_string();
    }
    bot.default_workspace = bot.default_workspace.and_then(|raw| {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            None
        } else {
            Some(trimmed.to_string())
        }
    });

    let mut settings = state
        .db
        .router_settings()
        .map_err(|e| e.to_string())?;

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
            settings.agents.len() - 1
        }
    };

    let normalized = settings.normalize_agents();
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

/// 删除一个全局 Bot，同时从所有群组成员列表中移除引用。
#[tauri::command]
pub async fn bots_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Err("bot-id-required".into());
    }
    let mut settings = state
        .db
        .router_settings()
        .map_err(|e| e.to_string())?;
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

/// 列出全部 Bot 群组。
#[tauri::command]
pub async fn bot_groups_list(state: State<'_, AppState>) -> Result<Vec<BotGroup>, String> {
    state.db.list_bot_groups().map_err(|e| e.to_string())
}

/// 新建或更新 Bot 群组。
#[tauri::command]
pub async fn bot_groups_save(
    state: State<'_, AppState>,
    group: BotGroup,
) -> Result<BotGroup, String> {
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
        Some(raw) if !raw.trim().is_empty() => {
            validate_registered_workspace(db, &raw)
                .map(Some)
                .map_err(|e| e.to_string())
        }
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

/// 发送消息或继续接力调度（支持按单次发送动态指定群组协作模式与接力跳数上限）。
#[tauri::command]
pub async fn bot_send_message(
    app: AppHandle,
    state: State<'_, AppState>,
    thread_id: String,
    content: Option<String>,
    continue_relay: Option<bool>,
    mode: Option<GroupMode>,
    max_hops: Option<u32>,
) -> Result<SendMessageResult, String> {
    engine::send_message(
        &app,
        state.db.as_ref(),
        thread_id.trim(),
        content,
        continue_relay.unwrap_or(false),
        mode,
        max_hops,
    )
    .await
    .map_err(|e| e.to_string())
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
    append_dual_memory(
        bot_id.trim(),
        scope.trim(),
        validated_ws.as_deref(),
        &entry,
    )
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
    let validated =
        validate_registered_workspace(state.db.as_ref(), &workspace_root)
            .map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || inspect_workspace_status(&validated))
        .await
        .map_err(|e| format!("workspace-status-join-error: {e}"))
}
