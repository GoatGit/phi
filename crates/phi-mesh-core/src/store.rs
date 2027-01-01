use crate::protocol::{NodePermissions, TrustedNode};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// 受信任设备存储抽象：桌面端使用 SQLite，移动端使用 JSON 文件。
pub trait TrustStore: Send + Sync {
    fn list(&self) -> Vec<TrustedNode>;
    fn is_trusted(&self, node_id: &str) -> bool {
        let target = node_id.trim();
        self.list().iter().any(|n| n.node_id == target)
    }
    fn upsert(&self, node: TrustedNode) -> Result<TrustedNode, String>;
    fn rename(&self, node_id: &str, name: &str) -> Result<TrustedNode, String>;
    fn update_permissions(
        &self,
        node_id: &str,
        permissions: NodePermissions,
    ) -> Result<TrustedNode, String>;
    fn record_ping(&self, node_id: &str, rtt_ms: u64, path: &str) -> Result<(), String>;
    fn revoke(&self, node_id: &str) -> Result<bool, String>;
}

/// 面向移动端的零 SQLite 持久化受信任设备存储（原子写入 + 互斥串行）。
pub struct JsonFileTrustStore {
    path: PathBuf,
    lock: Mutex<()>,
}

impl JsonFileTrustStore {
    pub fn new(path: impl AsRef<Path>) -> Self {
        Self {
            path: path.as_ref().to_path_buf(),
            lock: Mutex::new(()),
        }
    }

    fn read_unlocked_checked(&self) -> Result<Vec<TrustedNode>, String> {
        let raw = match fs::read_to_string(&self.path) {
            Ok(content) => content,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(err) => return Err(format!("读取受信任设备列表失败：{err}")),
        };
        if raw.trim().is_empty() {
            return Ok(Vec::new());
        }
        serde_json::from_str::<Vec<TrustedNode>>(&raw)
            .map_err(|err| format!("解析受信任设备列表失败：{err}"))
    }

    fn read_unlocked(&self) -> Vec<TrustedNode> {
        match self.read_unlocked_checked() {
            Ok(nodes) => nodes,
            Err(err) => {
                eprintln!("[phi-mesh] {err}");
                Vec::new()
            }
        }
    }

    fn write_unlocked(&self, nodes: &[TrustedNode]) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建设备存储目录失败：{e}"))?;
        }
        let raw = serde_json::to_string_pretty(nodes)
            .map_err(|e| format!("序列化设备列表失败：{e}"))?;
        let tmp = self.path.with_file_name(format!(
            "{}.{}.tmp",
            self.path.file_name().and_then(|n| n.to_str()).unwrap_or("nodes.json"),
            std::process::id()
        ));
        let write_res: Result<(), String> = (|| {
            use std::io::Write;
            let mut file = fs::File::create(&tmp).map_err(|e| format!("创建临时设备列表失败：{e}"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
            }
            file.write_all(raw.as_bytes()).map_err(|e| format!("写入临时设备列表失败：{e}"))?;
            file.sync_all().map_err(|e| format!("刷盘临时设备列表失败：{e}"))?;
            drop(file);
            fs::rename(&tmp, &self.path).map_err(|e| format!("提交设备列表失败：{e}"))
        })();
        if write_res.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        write_res
    }
}

impl TrustStore for JsonFileTrustStore {
    fn list(&self) -> Vec<TrustedNode> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        self.read_unlocked()
    }

    fn upsert(&self, node: TrustedNode) -> Result<TrustedNode, String> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut nodes = self.read_unlocked_checked()?;
        if let Some(existing) = nodes.iter_mut().find(|n| n.node_id == node.node_id) {
            existing.display_name = node.display_name.clone();
            existing.platform = node.platform.clone();
            if node.last_seen_ms.is_some() {
                existing.last_seen_ms = node.last_seen_ms;
            }
            let updated = existing.clone();
            self.write_unlocked(&nodes)?;
            return Ok(updated);
        }
        nodes.push(node.clone());
        self.write_unlocked(&nodes)?;
        Ok(node)
    }

    fn rename(&self, node_id: &str, name: &str) -> Result<TrustedNode, String> {
        let clean = name.trim();
        if clean.is_empty() {
            return Err("设备名称不能为空".into());
        }
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut nodes = self.read_unlocked_checked()?;
        let target = nodes
            .iter_mut()
            .find(|n| n.node_id == node_id.trim())
            .ok_or_else(|| "未找到该设备".to_string())?;
        target.display_name = clean.to_string();
        let updated = target.clone();
        self.write_unlocked(&nodes)?;
        Ok(updated)
    }

    fn update_permissions(
        &self,
        node_id: &str,
        permissions: NodePermissions,
    ) -> Result<TrustedNode, String> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut nodes = self.read_unlocked_checked()?;
        let target = nodes
            .iter_mut()
            .find(|n| n.node_id == node_id.trim())
            .ok_or_else(|| "未找到该设备".to_string())?;
        target.permissions = permissions;
        let updated = target.clone();
        self.write_unlocked(&nodes)?;
        Ok(updated)
    }

    fn record_ping(&self, node_id: &str, rtt_ms: u64, path: &str) -> Result<(), String> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut nodes = self.read_unlocked_checked()?;
        if let Some(target) = nodes.iter_mut().find(|n| n.node_id == node_id.trim()) {
            target.last_seen_ms = Some(chrono::Utc::now().timestamp_millis());
            target.last_rtt_ms = Some(rtt_ms);
            target.last_path = Some(path.to_string());
            self.write_unlocked(&nodes)?;
        }
        Ok(())
    }

    fn revoke(&self, node_id: &str) -> Result<bool, String> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut nodes = self.read_unlocked_checked()?;
        let before = nodes.len();
        nodes.retain(|n| n.node_id != node_id.trim());
        if nodes.len() == before {
            return Ok(false);
        }
        self.write_unlocked(&nodes)?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_file_trust_store_roundtrip() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = JsonFileTrustStore::new(dir.path().join("trusted_nodes.json"));
        let node = TrustedNode {
            node_id: "pc-node-123456".into(),
            display_name: "Mac Studio".into(),
            platform: "macos".into(),
            paired_at_ms: 1000,
            permissions: NodePermissions::default(),
            last_seen_ms: None,
            last_rtt_ms: None,
            last_path: None,
        };
        store.upsert(node).expect("upsert");
        assert!(store.is_trusted("pc-node-123456"));
        let renamed = store.rename("pc-node-123456", "家里主力机").expect("rename");
        assert_eq!(renamed.display_name, "家里主力机");
        store
            .record_ping("pc-node-123456", 24, "direct")
            .expect("ping");
        let loaded = store.list();
        assert_eq!(loaded[0].last_rtt_ms, Some(24));
        assert_eq!(loaded[0].last_path.as_deref(), Some("direct"));
        assert!(store.revoke("pc-node-123456").expect("revoke"));
        assert!(store.list().is_empty());
    }
}
