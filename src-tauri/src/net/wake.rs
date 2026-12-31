//! 移动端推送唤醒（零正文）发送器。
//!
//! 仅向已配对的 `ios` / `android` 设备发送无正文唤醒事件类型
//! (`await_user` / `task_done` / `task_failed` / `group_reply`)；
//! 手机端被唤醒后通过 `iroh` P2P 直连 PC 拉取真实内容。

use super::protocol::WakeEventKind;
use super::trust::list_trusted_nodes;
use crate::database::Database;

pub fn is_mobile_platform(platform: &str) -> bool {
    matches!(
        platform.trim().to_ascii_lowercase().as_str(),
        "ios" | "android"
    )
}

/// 异步通知所有已配对手机设备（静默尽力投递，不影响主业务流程）。
pub fn emit_mobile_wake_async(
    db: &Database,
    from_node_id: String,
    origin: Option<String>,
    kind: WakeEventKind,
    target: Option<WakeTarget>,
) {
    let targets: Vec<String> = list_trusted_nodes(db)
        .into_iter()
        .filter(|n| is_mobile_platform(&n.platform))
        .filter(|n| match kind {
            WakeEventKind::AwaitUser | WakeEventKind::GroupReply => n.permissions.chat,
            WakeEventKind::TaskDone | WakeEventKind::TaskFailed => n.permissions.tasks,
        })
        .map(|n| n.node_id)
        .collect();
    if targets.is_empty() {
        return;
    }
    tokio::spawn(async move {
        let Ok(signing_key) = super::identity::load_or_create_secret_key() else {
            return;
        };
        for target_id in targets {
            if let Ok((_, _, Some(event))) = phi_mesh_core::broker::send_wake_with_id(
                origin.as_deref(),
                &from_node_id,
                &target_id,
                kind.clone(),
                Some(&signing_key),
            )
            .await
            {
                if let Some(target) = target.as_ref() {
                    remember(target_id, event, target.clone());
                }
            }
        }
    });
}

// 工作区路径和任务 ID 仅保留在桌面内存，经授权的 P2P 连接按事件 ID 查询。
use std::collections::VecDeque;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

type TaskRef = (String, String);
#[derive(Clone)]
pub enum WakeTarget {
    Task(TaskRef),
    Chat(String),
}

struct WakeLink {
    peer: String,
    event: String,
    target: WakeTarget,
    created: Instant,
}
static LINKS: LazyLock<Mutex<VecDeque<WakeLink>>> = LazyLock::new(Default::default);

fn remember(peer: String, event: String, target: WakeTarget) {
    let mut links = LINKS.lock().unwrap_or_else(|e| e.into_inner());
    if links.len() >= 512 {
        links.pop_front();
    }
    links.push_back(WakeLink {
        peer,
        event,
        target,
        created: Instant::now(),
    });
}

fn lookup(peer: &str, event: &str) -> Option<WakeTarget> {
    let links = LINKS.lock().unwrap_or_else(|e| e.into_inner());
    links
        .iter()
        .rev()
        .find(|link| {
            link.peer == peer
                && link.event == event
                && link.created.elapsed() < Duration::from_secs(86400)
        })
        .map(|link| link.target.clone())
}

pub(super) fn task_for(peer: &str, event: &str, roots: &[String]) -> Option<TaskRef> {
    match lookup(peer, event)? {
        WakeTarget::Task(task) if roots.contains(&task.0) => Some(task),
        _ => None,
    }
}

pub(super) fn thread_for(peer: &str, event: &str) -> Option<String> {
    match lookup(peer, event)? {
        WakeTarget::Chat(thread) => Some(thread),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wake_task_bound_to_peer_event_and_visible_workspace() {
        remember(
            "phone".into(),
            "notice".into(),
            WakeTarget::Task(("root".into(), "TASK".into())),
        );
        remember(
            "phone".into(),
            "chat".into(),
            WakeTarget::Chat("thread".into()),
        );
        assert_eq!(thread_for("phone", "chat").as_deref(), Some("thread"));
        assert!(thread_for("other", "chat").is_none());
        assert!(thread_for("phone", "notice").is_none());
        assert!(task_for("phone", "chat", &[]).is_none());
        let roots = ["root".to_string()];
        assert_eq!(
            task_for("phone", "notice", &roots),
            Some(("root".into(), "TASK".into()))
        );
        assert!(task_for("other", "notice", &roots).is_none());
        assert!(task_for("phone", "other", &roots).is_none());
        assert!(task_for("phone", "notice", &[]).is_none());
    }
}
