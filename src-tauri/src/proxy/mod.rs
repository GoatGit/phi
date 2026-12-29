//! 代理服务器模块
//!
//! 提供本地HTTP代理服务，支持多Provider故障转移和请求透传

pub mod body_filter;
pub mod cache_injector;
pub mod circuit_breaker;
pub(crate) mod content_encoding;
pub mod copilot_optimizer;
pub(crate) mod decision;
pub mod error;
pub mod error_mapper;
pub(crate) mod failover_switch;
mod forwarder;
pub(crate) mod gateway_observer;
pub mod gemini_url;
pub mod handler_config;
pub mod handler_context;
mod handlers;
pub mod http_client;
pub mod hyper_client;
pub(crate) mod ingress;
pub(crate) mod json_canonical;
pub(crate) mod ledger_observer;
pub mod log_codes;
pub mod media_sanitizer;
pub mod model_mapper;
pub mod opaque_state_rectifier;
pub mod protocol;
pub mod provider_router;
pub mod providers;
pub mod response_processor;
pub(crate) mod responses_websocket;
pub(crate) mod server;
pub mod session;
pub(crate) mod sse;
pub(crate) mod switch_lock;
pub mod thinking_budget_rectifier;
pub mod thinking_optimizer;
pub mod thinking_rectifier;
pub(crate) mod tool_media;
pub(crate) mod types;
pub mod usage;

// 公开导出给外部使用（commands, services等模块需要）
#[allow(unused_imports)]
pub use circuit_breaker::{
    CircuitBreaker, CircuitBreakerConfig, CircuitBreakerStats, CircuitState,
};
#[allow(unused_imports)]
pub use error::ProxyError;
#[allow(unused_imports)]
pub use provider_router::ProviderRouter;
#[allow(unused_imports)]
pub use session::{extract_session_id, SessionIdResult, SessionIdSource};
#[allow(unused_imports)]
pub use server::ProxyServer;
#[allow(unused_imports)]
pub use types::{ProxyConfig, ProxyServerInfo, ProxyStatus};

/// 进程内问一次 System One（供 super-agent 的判官使用，不监听端口）。
#[allow(unused_imports)]
pub(crate) use decision::ask_system_one;

// 内部模块间共享（供子模块使用）
// 注意：这个导出用于模块内部，编译器可能警告未使用但实际被子模块使用
#[allow(unused_imports)]
pub(crate) use types::*;

pub(crate) mod supervisor;

pub(crate) mod chat_bridge;
pub(crate) mod chat_upstream;

#[cfg(test)]
mod golden;

/// 测试专用：直连 loopback 的 HTTP 客户端。
///
/// 与 [`http_client::builder`] 同源（测试构建下它会关掉代理），只是省掉调用点的
/// `build().expect(..)`。`reqwest::Client::new()` 会被系统代理接管，把发往
/// 127.0.0.1 的请求交给代理软件，常见表现是 502 空响应体。
#[cfg(test)]
pub(crate) fn loopback_test_client() -> reqwest::Client {
    http_client::builder()
        .build()
        .expect("build loopback test client")
}
