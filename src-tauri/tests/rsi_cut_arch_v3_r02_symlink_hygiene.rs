//! Super RSI Tier 4 Round 2 Adversarial Cut:
//! - P0-NEW-1: `src-tauri/binaries` 绝不能作为符号链接提交进 Git（必须为普通目录或不存在）
//! - P2: Windows 本地盘符路径 `C:/Users/alice/repo.git` 绝不能被误识别为 SCP remote 泄露本机路径

use std::path::Path;
use std::process::Command;

use phi_lib::bots::domain::resolve_workspace_ref;

#[test]
fn binaries_dir_is_not_a_tracked_symlink() {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let binaries_path = manifest_dir.join("binaries");
    if let Ok(meta) = std::fs::symlink_metadata(&binaries_path) {
        assert!(
            !meta.file_type().is_symlink(),
            "src-tauri/binaries 不得为符号链接，防止将开发者绝对路径污染进 Git"
        );
    }
}

#[test]
fn windows_drive_letter_remote_falls_back_to_local_key() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let repo = tmp.path().join("win-proj");
    std::fs::create_dir_all(&repo).unwrap();
    let status = Command::new("git")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .args(["init", "-q"])
        .arg(&repo)
        .status()
        .expect("git init");
    assert!(status.success());
    let status = Command::new("git")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .current_dir(&repo)
        .args(["remote", "add", "origin", "C:/Users/alice/win-proj.git"])
        .status()
        .expect("git remote add");
    assert!(status.success());

    let ws_ref = resolve_workspace_ref("node-win", &repo);
    assert_eq!(ws_ref.portable_key, "local:win-proj");
    assert!(!ws_ref.portable_key.contains("alice"));
}
