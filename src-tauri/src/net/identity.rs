use crate::config::get_app_config_dir;
use iroh::SecretKey;

pub use phi_mesh_core::identity::{
    current_platform, decode_hex_32, encode_hex, load_or_create_secret_key_in,
};

/// 读取或生成持久化的 iroh Ed25519 私钥（文件权限 0600，绝不对外暴露）。
pub fn load_or_create_secret_key() -> Result<SecretKey, String> {
    load_or_create_secret_key_in(&get_app_config_dir())
}

pub fn local_display_name() -> String {
    crate::bots::domain::local_node_identity()
        .map(|n| n.display_name)
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "PHI Device".to_string())
}
