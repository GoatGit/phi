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
) {
    let targets: Vec<String> = list_trusted_nodes(db)
        .into_iter()
        .filter(|n| is_mobile_platform(&n.platform))
        .map(|n| n.node_id)
        .collect();
    if targets.is_empty() {
        return;
    }
    tokio::spawn(async move {
        let signing_key = super::identity::load_or_create_secret_key().ok();
        for target_id in targets {
            let _ = phi_mesh_core::broker::send_wake_signal(
                origin.as_deref(),
                &from_node_id,
                &target_id,
                kind.clone(),
                signing_key.as_ref(),
            )
            .await;
        }
    });
}
