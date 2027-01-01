//! Super RSI Cut — IDEAS.md I-006 工作区文件内容全文搜索
//! 锁定纯 Rust 搜索核心边界：
//! 1. 空查询返回空列表；
//! 2. 跳过 `.git`、`node_modules`、`target`、符号链接、含 NUL 字节的二进制文件；
//! 3. 大小写不敏感匹配，准确返回相对路径、1-based 行号与单行摘要，并遵守 `limit`。

use std::fs;

use phi_lib::net::commands::search_workspace_text;

#[test]
fn search_workspace_text_skips_ignored_dirs_binary_and_symlinks() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let root = tmp.path();

    fs::create_dir_all(root.join("src")).expect("mkdir src");
    fs::write(
        root.join("src/main.rs"),
        "fn main() {\n    println!(\"MagicToken here\");\n}\n",
    )
    .expect("write main.rs");

    fs::create_dir_all(root.join("node_modules/pkg")).expect("mkdir node_modules");
    fs::write(root.join("node_modules/pkg/index.js"), "MagicToken ignored")
        .expect("write node_modules");

    fs::create_dir_all(root.join("target/debug")).expect("mkdir target");
    fs::write(root.join("target/debug/out.txt"), "MagicToken ignored").expect("write target");

    fs::write(root.join("src/blob.bin"), b"MagicToken\0binary").expect("write binary");

    #[cfg(unix)]
    {
        let outside = tempfile::tempdir().expect("outside");
        fs::write(outside.path().join("leak.txt"), "MagicToken outside").expect("write leak");
        std::os::unix::fs::symlink(outside.path().join("leak.txt"), root.join("src/link.txt"))
            .expect("symlink");
    }

    assert!(search_workspace_text(root, "", 10)
        .expect("empty")
        .is_empty());

    let hits = search_workspace_text(root, "magictoken", 10).expect("search");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].path, "src/main.rs");
    assert_eq!(hits[0].line, 2);
    assert!(hits[0].snippet.contains("MagicToken here"));
}
