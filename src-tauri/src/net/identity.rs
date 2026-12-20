use crate::config::get_app_config_dir;
use iroh::SecretKey;
use std::fs;
use std::path::{Path, PathBuf};

const KEY_FILE_NAME: &str = "net_identity.key";

fn key_path_in(config_root: &Path) -> PathBuf {
    config_root.join(KEY_FILE_NAME)
}

/// 读取或生成持久化的 iroh Ed25519 私钥（文件权限 0600，绝不对外暴露）。
pub fn load_or_create_secret_key() -> Result<SecretKey, String> {
    load_or_create_secret_key_in(&get_app_config_dir())
}

pub fn load_or_create_secret_key_in(config_root: &Path) -> Result<SecretKey, String> {
    fs::create_dir_all(config_root).map_err(|e| format!("创建配置目录失败：{e}"))?;
    let path = key_path_in(config_root);
    if path.is_file() {
        let raw = fs::read_to_string(&path).map_err(|e| format!("读取节点密钥失败：{e}"))?;
        let trimmed = raw.trim();
        if let Ok(bytes) = decode_hex_32(trimmed) {
            return Ok(SecretKey::from_bytes(&bytes));
        }
        // 损坏的密钥先备份再重建，避免静默丢失历史身份线索
        let backup = config_root.join(format!("{KEY_FILE_NAME}.bak"));
        let _ = fs::copy(&path, &backup);
        log::warn!(
            "[phi-net] 节点密钥文件无法解析，已备份至 {} 并重新生成",
            backup.display()
        );
    }
    let key = SecretKey::generate();
    let hex = encode_hex(&key.to_bytes());
    write_private_file(&path, &hex)?;
    Ok(key)
}

pub fn current_platform() -> &'static str {
    std::env::consts::OS
}

pub fn local_display_name() -> String {
    crate::bots::domain::local_node_identity()
        .map(|n| n.display_name)
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "PHI Device".to_string())
}

fn write_private_file(path: &Path, content: &str) -> Result<(), String> {
    fs::write(path, content).map_err(|e| format!("写入节点密钥失败：{e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn encode_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn decode_hex_32(hex: &str) -> Result<[u8; 32], String> {
    if !hex.is_ascii() || hex.len() != 64 {
        return Err("密钥长度或字符集无效".into());
    }
    let mut out = [0u8; 32];
    for i in 0..32 {
        out[i] = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16)
            .map_err(|_| "密钥格式无效".to_string())?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persists_stable_secret_key() {
        let dir = tempfile::tempdir().expect("tempdir");
        let k1 = load_or_create_secret_key_in(dir.path()).expect("first key");
        let k2 = load_or_create_secret_key_in(dir.path()).expect("reloaded key");
        assert_eq!(k1.public(), k2.public());
    }

    #[test]
    fn decode_hex_32_rejects_multibyte_utf8_without_panic() {
        // 32 个双字节字符（恰好 64 字节），若未校验 is_ascii 切片将直接 panic
        let bad = "é".repeat(32);
        assert_eq!(bad.len(), 64);
        assert!(decode_hex_32(&bad).is_err());
    }
}
