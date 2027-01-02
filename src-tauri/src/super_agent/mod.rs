//! Auto-router（super-agent）：看板任务的自动调度。
//!
//! 分层与职责：
//!
//! | 层 | 文件 | 有什么 |
//! |---|---|---|
//! | 数据 | [`model`] / [`store`] | DTO 与 sqlite 事实（运行态、租约、trace） |
//! | 读 | [`snapshot`] / [`prefilter`] | 把看板压成候选，再按确定性规则剔除 |
//! | 判断 | [`judge`] / [`episode`] / [`sidecar`] | 谓词（Jev）、规则版循环、pi sidecar 的协议与闸门 |
//! | 执行 | [`tick`] / [`worker`] | 结算决策、起停 worker、写运行态 |
//! | 边界 | [`commands`] / [`runtime`] | 前端命令与后台定时器 |
//!
//! 设计依据见 `docs/design/super-agent-router.md`。

pub(crate) mod agents;
pub mod arena;
pub mod autogov;
pub(crate) mod commands;
pub(crate) mod control;
pub(crate) mod delivery_gate;
pub(crate) mod discussion;
pub(crate) mod episode;
pub(crate) mod event;
pub mod governance;
pub(crate) mod judge;
pub(crate) mod memory;
pub mod model;
mod pr_repair;
pub(crate) mod prefilter;
pub(crate) mod proposals;
pub mod question_reminders;
pub mod review;
pub(crate) mod runtime;
pub(crate) mod sidecar;
pub(crate) mod snapshot;
pub(crate) mod store;
pub(crate) mod studio;
pub mod task_plan;
pub(crate) mod tick;
pub(crate) mod worker;
pub mod worktree;

#[cfg(test)]
mod tests;

/// 建表入口：由 `database::schema` 在初始化与迁移时调用。
pub(crate) fn create_tables(conn: &rusqlite::Connection) -> Result<(), crate::error::AppError> {
    store::create_tables(conn)?;
    question_reminders::create_tables(conn)
}
