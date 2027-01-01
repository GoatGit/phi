use super::protocol::{NodePermissions, TrustedNode};
use crate::database::Database;
use std::sync::{Mutex, OnceLock};

const TRUSTED_NODES_KEY: &str = "mesh_trusted_nodes";

/// 串行化受信任设备 JSON 数组的读-改-写，防止并发心跳覆盖撤销或权限更新。
fn trust_mutation_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn read_trusted_nodes_checked(db: &Database) -> Result<Vec<TrustedNode>, String> {
    let raw = db
        .get_setting(TRUSTED_NODES_KEY)
        .map_err(|e| format!("读取受信任设备列表失败：{e}"))?;
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str::<Vec<TrustedNode>>(&raw)
        .map_err(|e| format!("解析受信任设备列表失败：{e}"))
}

pub fn list_trusted_nodes(db: &Database) -> Vec<TrustedNode> {
    match read_trusted_nodes_checked(db) {
        Ok(nodes) => nodes,
        Err(err) => {
            log::error!("[phi-net] {err}");
            Vec::new()
        }
    }
}

fn save_trusted_nodes(db: &Database, nodes: &[TrustedNode]) -> Result<(), String> {
    let raw = serde_json::to_string(nodes).map_err(|e| format!("序列化设备列表失败：{e}"))?;
    db.set_setting(TRUSTED_NODES_KEY, &raw)
        .map_err(|e| format!("保存设备列表失败：{e}"))
}

pub fn is_trusted(db: &Database, node_id: &str) -> bool {
    let target = node_id.trim();
    list_trusted_nodes(db).iter().any(|n| n.node_id == target)
}

pub fn upsert_trusted_node(db: &Database, node: TrustedNode) -> Result<TrustedNode, String> {
    let _guard = trust_mutation_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut nodes = read_trusted_nodes_checked(db)?;
    if let Some(existing) = nodes.iter_mut().find(|n| n.node_id == node.node_id) {
        existing.display_name = node.display_name.clone();
        existing.platform = node.platform.clone();
        if node.last_seen_ms.is_some() {
            existing.last_seen_ms = node.last_seen_ms;
        }
        let updated = existing.clone();
        save_trusted_nodes(db, &nodes)?;
        return Ok(updated);
    }
    nodes.push(node.clone());
    save_trusted_nodes(db, &nodes)?;
    Ok(node)
}

pub fn rename_trusted_node(
    db: &Database,
    node_id: &str,
    name: &str,
) -> Result<TrustedNode, String> {
    let clean = name.trim();
    if clean.is_empty() {
        return Err("设备名称不能为空".into());
    }
    let _guard = trust_mutation_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut nodes = read_trusted_nodes_checked(db)?;
    let target = nodes
        .iter_mut()
        .find(|n| n.node_id == node_id.trim())
        .ok_or_else(|| "未找到该设备".to_string())?;
    target.display_name = clean.to_string();
    let updated = target.clone();
    save_trusted_nodes(db, &nodes)?;
    Ok(updated)
}

pub fn update_node_permissions(
    db: &Database,
    node_id: &str,
    permissions: NodePermissions,
) -> Result<TrustedNode, String> {
    let _guard = trust_mutation_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut nodes = read_trusted_nodes_checked(db)?;
    let target = nodes
        .iter_mut()
        .find(|n| n.node_id == node_id.trim())
        .ok_or_else(|| "未找到该设备".to_string())?;
    target.permissions = permissions;
    let updated = target.clone();
    save_trusted_nodes(db, &nodes)?;
    Ok(updated)
}

pub fn record_node_ping(
    db: &Database,
    node_id: &str,
    rtt_ms: u64,
    path: &str,
) -> Result<(), String> {
    let _guard = trust_mutation_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut nodes = read_trusted_nodes_checked(db)?;
    if let Some(target) = nodes.iter_mut().find(|n| n.node_id == node_id.trim()) {
        target.last_seen_ms = Some(chrono::Utc::now().timestamp_millis());
        target.last_rtt_ms = Some(rtt_ms);
        target.last_path = Some(path.to_string());
        save_trusted_nodes(db, &nodes)?;
    }
    Ok(())
}

pub fn revoke_trusted_node(db: &Database, node_id: &str) -> Result<bool, String> {
    let _guard = trust_mutation_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut nodes = read_trusted_nodes_checked(db)?;
    let before = nodes.len();
    nodes.retain(|n| n.node_id != node_id.trim());
    if nodes.len() == before {
        return Ok(false);
    }
    save_trusted_nodes(db, &nodes)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trust_crud_roundtrip_and_default_permissions() {
        let db = Database::memory().expect("mem db");
        let node = TrustedNode {
            node_id: "peer-12345678".into(),
            display_name: "Mac Studio".into(),
            platform: "macos".into(),
            paired_at_ms: 1000,
            permissions: NodePermissions::default(),
            last_seen_ms: None,
            last_rtt_ms: None,
            last_path: None,
        };
        assert!(node.permissions.chat);
        assert!(node.permissions.tasks);
        assert!(!node.permissions.terminal);
        assert!(!node.permissions.connectors);

        upsert_trusted_node(&db, node).expect("upsert");
        assert!(is_trusted(&db, "peer-12345678"));
        assert!(!is_trusted(&db, "stranger"));

        let renamed = rename_trusted_node(&db, "peer-12345678", "Studio 主力").expect("rename");
        assert_eq!(renamed.display_name, "Studio 主力");

        let removed = revoke_trusted_node(&db, "peer-12345678").expect("revoke");
        assert!(removed);
        assert!(!is_trusted(&db, "peer-12345678"));
    }
}
