//! Chat-to-Action 桥接层：把 Bot / 群组对话结论一键升格为工作区真实 Backlog 任务卡。
//!
//! 强安全边界：始终通过 `crate::tasks::commands::open_in` 校验目标目录已在本地工作区登记，
//! 杜绝前端传入未授权路径写盘。

use crate::error::AppError;
use crate::tasks::model::{NewTask, TaskDetail};
use crate::Database;

const MAX_PROMOTED_TITLE_CHARS: usize = 100;
const MAX_PROMOTED_BODY_CHARS: usize = 16_000;

fn derive_title(explicit_title: &str, content: &str) -> String {
    let trimmed = explicit_title.trim();
    if !trimmed.is_empty() {
        return trimmed.chars().take(MAX_PROMOTED_TITLE_CHARS).collect();
    }
    let from_body = content
        .lines()
        .map(|l| l.trim().trim_start_matches('#').trim())
        .find(|l| !l.is_empty())
        .unwrap_or("Bot 协作任务");
    from_body.chars().take(MAX_PROMOTED_TITLE_CHARS).collect()
}

/// 将指定消息内容升格为已登记工作区中的 Backlog 任务卡。
pub fn promote_message_to_task(
    db: &Database,
    workspace_root: &str,
    title: &str,
    content: &str,
    assignee_bot_id: Option<&str>,
) -> Result<TaskDetail, AppError> {
    let body = content.trim();
    if body.is_empty() {
        return Err(AppError::InvalidInput("promote-content-empty".into()));
    }

    let workspace = crate::tasks::commands::open_in(db, workspace_root)
        .map_err(AppError::InvalidInput)?;

    let clean_title = derive_title(title, body);
    let clipped_body: String = body.chars().take(MAX_PROMOTED_BODY_CHARS).collect();

    let assignees = assignee_bot_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(|id| vec![id.to_string()]);

    let input = NewTask {
        title: clean_title,
        description: Some(clipped_body),
        assignees,
        labels: Some(vec!["from-bot".to_string()]),
        ..Default::default()
    };

    crate::tasks::repository::create(&workspace, &input).map_err(AppError::Config)
}
