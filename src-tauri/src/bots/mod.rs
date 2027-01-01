//! 全局 Bots 与群组协作模块。
//!
//! - Bot 实体与 `super_agent::model::RouterAgent` 共享单一事实来源（SSOT），零破坏升级。
//! - 群组（`BotGroup`）支持三种协作模式：`@点名`（`mention`）、`同题竞跑`（`arena`）、
//!   `自动接力调度`（`relay`）。
//! - 记忆采用双层隔离：全局层 `~/.phi/bots/<slug>/` 跨项目常驻，工作区叠加层
//!   `<workspace>/.phi/agents/<slug>/` 仅在线程挂载该工作区时生效。

pub mod attachments;
pub mod bridge;
pub mod commands;
pub mod domain;
pub mod engine;
pub mod local_cmd;
pub mod model;
pub mod store;
pub mod task_specs;
pub mod workspace_ctx;

use crate::error::AppError;

pub(crate) fn create_tables(conn: &rusqlite::Connection) -> Result<(), AppError> {
    store::create_tables(conn)?;
    attachments::create_tables(conn)?;
    task_specs::create_tables(conn)
}
