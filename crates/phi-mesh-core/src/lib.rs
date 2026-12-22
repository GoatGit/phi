//! PHI 多机与移动端共享的纯 Rust `iroh` P2P 协议核心。
//!
//! 本 crate 刻意保持零 `tauri` / `rusqlite` 依赖，供桌面端（`src-tauri`）
//! 与 Tauri 2 Mobile 移动端（`mobile/src-tauri`）共用同一份协议、帧格式、
//! 配对码/二维码解析、受信任设备模型与唤醒推送契约。

pub mod broker;
pub mod client;
pub mod framing;
pub mod identity;
pub mod protocol;
pub mod store;

pub use protocol::*;
