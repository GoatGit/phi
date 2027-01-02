//! HTTP代理服务器
//!
//! 基于Axum的HTTP服务器，处理代理请求
//!
//! Uses a manual hyper HTTP/1.1 accept loop with `preserve_header_case(true)` so
//! that the original header-name casing from the CLI client is captured in a
//! `HeaderCaseMap` extension.  This map is later forwarded to the upstream via
//! the hyper-based HTTP client, producing wire-level header casing identical to
//! a direct (non-proxied) CLI request.

use super::{
    failover_switch::FailoverSwitchManager,
    handlers,
    log_codes::srv as log_srv,
    provider_router::ProviderRouter,
    providers::{codex_chat_history::CodexChatHistoryStore, gemini_shadow::GeminiShadowStore},
    responses_websocket,
    types::*,
    ProxyError,
};
use crate::database::Database;
use axum::{
    extract::DefaultBodyLimit,
    routing::{get, on, post, MethodFilter},
    Router,
};
use hyper_util::rt::TokioIo;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::sync::{oneshot, RwLock};
use tokio::task::JoinHandle;

/// 代理服务器状态（共享）
#[derive(Clone)]
pub struct ProxyState {
    pub db: Arc<Database>,
    pub config: Arc<RwLock<ProxyConfig>>,
    pub status: Arc<RwLock<ProxyStatus>>,
    pub start_time: Arc<RwLock<Option<std::time::Instant>>>,
    /// 每个应用类型当前使用的 provider (app_type -> (provider_id, provider_name))
    pub current_providers: Arc<RwLock<std::collections::HashMap<String, (String, String)>>>,
    /// 共享的 ProviderRouter（持有熔断器状态，跨请求保持）
    pub provider_router: Arc<ProviderRouter>,
    /// Gemini Native shadow state，用于 thoughtSignature / tool call 回放
    pub gemini_shadow: Arc<GeminiShadowStore>,
    /// Codex Chat bridge history，用于恢复 previous_response_id 指向的 tool call
    pub codex_chat_history: Arc<CodexChatHistoryStore>,
    /// AppHandle，用于发射事件和更新托盘菜单
    pub app_handle: Option<tauri::AppHandle>,
    /// 故障转移切换管理器
    pub failover_manager: Arc<FailoverSwitchManager>,
    /// 插件运行时（脚本插件 + 内置隐私脱敏阶段），负责出站请求体改写。
    pub plugin_runtime: Arc<crate::plugin::PluginRuntime>,
}

/// 代理HTTP服务器
pub struct ProxyServer {
    config: ProxyConfig,
    state: ProxyState,
    lifecycle: tokio::sync::Mutex<()>,
    listener_health: super::supervisor::SharedHealth,
    shutdown_tx: Arc<RwLock<Option<oneshot::Sender<()>>>>,
    /// 服务器任务句柄，用于等待服务器实际关闭
    server_handle: Arc<RwLock<Option<JoinHandle<()>>>>,
}

#[cfg(test)]
impl ProxyState {
    /// 测试用：用这个数据库、其余都是默认值的状态。
    pub(crate) fn for_test(db: Arc<Database>) -> Self {
        ProxyServer::new(ProxyConfig::default(), db, None).state
    }
}

async fn serve_connection(stream: tokio::net::TcpStream, app: Router) {
    // Peek raw TCP bytes to capture original header casing
    // before hyper parses (and lowercases) the header names.
    let original_cases = {
        let mut peek_buf = vec![0u8; 8192];
        match tokio::time::timeout(
            std::time::Duration::from_secs(5),
            stream.peek(&mut peek_buf),
        )
        .await
        {
            Ok(Ok(n)) => {
                let cases =
                    super::hyper_client::OriginalHeaderCases::from_raw_bytes(&peek_buf[..n]);
                log::debug!(
                    "[ProxyServer] Peeked {} bytes, captured {} header casings",
                    n,
                    cases.cases.len()
                );
                cases
            }
            Ok(Err(e)) => {
                log::debug!("[ProxyServer] peek failed (non-fatal): {e}");
                super::hyper_client::OriginalHeaderCases::default()
            }
            Err(_) => {
                log::debug!("[ProxyServer] peek timed out after 5s");
                super::hyper_client::OriginalHeaderCases::default()
            }
        }
    };

    // service_fn 将 axum Router（tower::Service）桥接到 hyper
    let service = hyper::service::service_fn(move |req: hyper::Request<hyper::body::Incoming>| {
        let mut router = app.clone();
        let cases = original_cases.clone();
        async move {
            // 将 hyper::body::Incoming 转为 axum::body::Body，保留 extensions
            let (mut parts, body) = req.into_parts();

            // Insert our own header case map alongside hyper's internal one
            parts.extensions.insert(cases);

            let body = axum::body::Body::new(body);
            let axum_req = http::Request::from_parts(parts, body);
            <Router as tower::Service<http::Request<axum::body::Body>>>::call(&mut router, axum_req)
                .await
        }
    });

    // `with_upgrades()` 是 Responses WebSocket 的前提：不开的话 axum 拿不到
    // `OnUpgrade`，升级提取器直接报 “Connection not upgradable”，连接会被降级成 400。
    // 普通 HTTP/1.1 请求不走升级路径，行为不变。
    let connection = hyper::server::conn::http1::Builder::new()
        .timer(hyper_util::rt::TokioTimer::new())
        .header_read_timeout(std::time::Duration::from_secs(30))
        .preserve_header_case(true)
        .serve_connection(TokioIo::new(stream), service);
    if let Err(e) = connection.with_upgrades().await {
        // Connection reset / broken pipe 等在代理场景下很常见，debug 级别
        log::debug!("[{SRV}] connection error: {e}", SRV = log_srv::CONN_ERR);
    }
}

async fn run_listener(
    listener: tokio::net::TcpListener,
    app: Router,
    health: super::supervisor::SharedHealth,
) -> std::io::Result<()> {
    let mut heartbeat = tokio::time::interval(std::time::Duration::from_secs(5));
    let mut connections = tokio::task::JoinSet::new();
    let conn_limit = Arc::new(tokio::sync::Semaphore::new(256));
    let mut accept_errors = 0;
    loop {
        tokio::select! {
            _ = heartbeat.tick() => super::supervisor::heartbeat(&health),
            _ = connections.join_next(), if !connections.is_empty() => {},
            result = listener.accept() => {
                let (stream, _) = match result {
                    Ok(value) => { accept_errors = 0; value },
                    Err(error) => {
                        accept_errors += 1;
                        if accept_errors >= 8 { return Err(error); }
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                        continue;
                    }
                };
                // 非阻塞获取并发许可：达上限时立即丢弃新连接，绝不阻塞 heartbeat 或 join_next 回收
                let Ok(permit) = conn_limit.clone().try_acquire_owned() else {
                    log::warn!("代理入站连接达到上限（256），已拒绝新连接");
                    drop(stream);
                    continue;
                };
                let app_cloned = app.clone();
                connections.spawn(async move {
                    let _permit = permit;
                    serve_connection(stream, app_cloned).await;
                });
            }
        }
    }
}

/// 进程内调用入口：借一份 ProxyState，不监听端口。
/// 判官（System One）走这里，因此与普通代理请求共用同一套路由、故障转移与记账。
pub(crate) fn in_process_state(db: Arc<Database>) -> ProxyState {
    ProxyServer::new(ProxyConfig::default(), db, None).state
}

impl ProxyServer {
    pub fn new(
        config: ProxyConfig,
        db: Arc<Database>,
        app_handle: Option<tauri::AppHandle>,
    ) -> Self {
        // 创建共享的 ProviderRouter（熔断器状态将跨所有请求保持）
        let provider_router = Arc::new(ProviderRouter::new(db.clone()));
        // 创建故障转移切换管理器
        let failover_manager = Arc::new(FailoverSwitchManager::new());

        let state = ProxyState {
            db,
            config: Arc::new(RwLock::new(config.clone())),
            status: Arc::new(RwLock::new(ProxyStatus::default())),
            start_time: Arc::new(RwLock::new(None)),
            current_providers: Arc::new(RwLock::new(std::collections::HashMap::new())),
            provider_router,
            gemini_shadow: Arc::new(GeminiShadowStore::default()),
            codex_chat_history: Arc::new(CodexChatHistoryStore::default()),
            app_handle,
            failover_manager,
            plugin_runtime: Arc::new(crate::plugin::PluginRuntime::from_config_dir_with_builtins(
                crate::privacy::builtin_request_stages,
            )),
        };

        Self {
            config,
            state,
            lifecycle: tokio::sync::Mutex::new(()),
            listener_health: Default::default(),
            shutdown_tx: Arc::new(RwLock::new(None)),
            server_handle: Arc::new(RwLock::new(None)),
        }
    }

    pub async fn start(&self) -> Result<ProxyServerInfo, ProxyError> {
        let _operation = self.lifecycle.lock().await;
        if self
            .server_handle
            .read()
            .await
            .as_ref()
            .is_some_and(|task| task.is_finished())
        {
            self.shutdown_tx.write().await.take();
            self.server_handle.write().await.take();
        }
        // 检查是否已在运行
        if self.shutdown_tx.read().await.is_some() {
            return Err(ProxyError::AlreadyRunning);
        }

        let addr = SocketAddr::new(
            super::ingress::listen_ip(&self.config.listen_address)
                .map_err(ProxyError::BindFailed)?,
            self.config.listen_port,
        );

        // 创建关闭通道
        let (shutdown_tx, shutdown_rx) = oneshot::channel();

        // 构建路由
        let app = self.build_router();

        // 绑定监听器
        let listener = tokio::net::TcpListener::bind(&addr)
            .await
            .map_err(|e| ProxyError::BindFailed(e.to_string()))?;
        let local_addr = listener
            .local_addr()
            .map_err(|e| ProxyError::BindFailed(e.to_string()))?;
        let actual_port = local_addr.port();

        log::info!("[{}] 代理服务器启动于 {local_addr}", log_srv::STARTED);

        // 更新全局代理端口，用于系统代理检测
        crate::proxy::http_client::set_proxy_port(actual_port);

        // 保存关闭句柄
        *self.shutdown_tx.write().await = Some(shutdown_tx);

        // 更新状态
        let mut status = self.state.status.write().await;
        status.running = true;
        status.address = self.config.listen_address.clone();
        status.port = actual_port;
        drop(status);

        // 记录启动时间
        *self.state.start_time.write().await = Some(std::time::Instant::now());

        // 启动服务器 — 使用手动 hyper HTTP/1.1 accept loop
        // 开启 preserve_header_case 以捕获客户端请求头的原始大小写
        let state = self.state.clone();
        let health = self.listener_health.clone();
        *health.lock().unwrap_or_else(|e| e.into_inner()) = super::supervisor::Health::default();
        super::supervisor::heartbeat(&health);
        let handle = tokio::spawn(async move {
            super::supervisor::supervise(
                listener,
                local_addr,
                health,
                shutdown_rx,
                move |listener, health| run_listener(listener, app.clone(), health),
            )
            .await;
            state.status.write().await.running = false;
            *state.start_time.write().await = None;
        });

        // 保存服务器任务句柄
        *self.server_handle.write().await = Some(handle);

        Ok(ProxyServerInfo {
            address: self.config.listen_address.clone(),
            port: actual_port,
            started_at: chrono::Utc::now().to_rfc3339(),
        })
    }

    pub async fn stop(&self) -> Result<(), ProxyError> {
        let _operation = self.lifecycle.lock().await;
        // 1. 发送关闭信号
        if let Some(tx) = self.shutdown_tx.write().await.take() {
            let _ = tx.send(());
        } else {
            return Err(ProxyError::NotRunning);
        }

        // 2. 等待服务器任务结束（带 5 秒超时保护）
        if let Some(mut handle) = self.server_handle.write().await.take() {
            match tokio::time::timeout(std::time::Duration::from_secs(5), &mut handle).await {
                Ok(Ok(())) => {
                    log::info!("[{}] 代理服务器已完全停止", log_srv::STOPPED);
                    Ok(())
                }
                Ok(Err(e)) => {
                    log::warn!("[{}] 代理服务器任务异常终止: {e}", log_srv::TASK_ERROR);
                    Err(ProxyError::StopFailed(e.to_string()))
                }
                Err(_) => {
                    handle.abort();
                    let _ = handle.await;
                    self.state.status.write().await.running = false;
                    log::warn!(
                        "[{}] 代理服务器停止超时（5秒），强制继续",
                        log_srv::STOP_TIMEOUT
                    );
                    Err(ProxyError::StopTimeout)
                }
            }
        } else {
            Ok(())
        }
    }

    pub async fn get_status(&self) -> ProxyStatus {
        let mut status = self.state.status.read().await.clone();
        let task_alive = self
            .server_handle
            .read()
            .await
            .as_ref()
            .is_some_and(|task| !task.is_finished());
        {
            let health = self
                .listener_health
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            status.listener_state = health.state.into();
            status.listener_restarts = health.restarts;
            status.heartbeat_age_ms = health
                .heartbeat
                .map(|at| at.elapsed().as_millis().min(u64::MAX as u128) as u64);
            status.running &= task_alive
                && health.state == "listening"
                && status.heartbeat_age_ms.is_some_and(|ms| ms <= 15_000);
        }

        // 计算运行时间
        if let Some(start) = *self.state.start_time.read().await {
            status.uptime_seconds = start.elapsed().as_secs();
        }

        // 从 current_providers HashMap 获取每个应用类型当前正在使用的 provider
        let current_providers = self.state.current_providers.read().await;
        status.active_targets = current_providers
            .iter()
            .map(|(app_type, (provider_id, provider_name))| ActiveTarget {
                app_type: app_type.clone(),
                provider_id: provider_id.clone(),
                provider_name: provider_name.clone(),
            })
            .collect();

        status
    }

    /// 更新某个应用类型当前“目标供应商”（用于 UI 展示 active_targets）
    ///
    /// 注意：这不代表该供应商一定已经处理过请求，而是用于“热切换/启用故障转移立即切 P1”
    /// 等场景下，让 UI 能立刻反映最新目标。
    pub async fn set_active_target(&self, app_type: &str, provider_id: &str, provider_name: &str) {
        let mut current_providers = self.state.current_providers.write().await;
        current_providers.insert(
            app_type.to_string(),
            (provider_id.to_string(), provider_name.to_string()),
        );
    }

    fn build_router(&self) -> Router {
        let mut router = Router::new()
            // 健康检查
            .route("/health", get(handlers::health_check))
            .route("/status", get(handlers::get_status))
            // Claude API (支持带前缀和不带前缀两种格式)
            .route("/v1/messages", post(handlers::handle_messages))
            .route("/claude/v1/messages", post(handlers::handle_messages))
            // Claude Desktop 3P 本地 gateway（独立 provider namespace）
            .route(
                "/claude-desktop/v1/models",
                get(handlers::handle_claude_desktop_models),
            )
            .route(
                "/claude-desktop/v1/messages",
                post(handlers::handle_claude_desktop_messages),
            )
            // OpenAI Chat Completions API (Codex CLI，支持带前缀和不带前缀)
            .route("/chat/completions", post(handlers::handle_chat_completions))
            .route(
                "/v1/chat/completions",
                post(handlers::handle_chat_completions),
            )
            .route(
                "/v1/v1/chat/completions",
                post(handlers::handle_chat_completions),
            )
            .route(
                "/codex/v1/chat/completions",
                post(handlers::handle_chat_completions),
            )
            // OpenAI Models API (Codex CLI reachability check)
            .route("/models", get(handlers::handle_models))
            .route("/v1/models", get(handlers::handle_models))
            // OpenAI Responses API (Codex CLI，支持带前缀和不带前缀)。GET 是 WebSocket
            // 升级：Codex 内置的 openai 默认先试 WebSocket，升级后每一轮
            // `response.create` 帧都走到同一套 HTTP/SSE 语义上（见 `responses_websocket`）。
            .route(
                "/responses",
                post(handlers::handle_responses).get(responses_websocket::handle),
            )
            .route(
                "/v1/responses",
                post(handlers::handle_responses).get(responses_websocket::handle),
            )
            .route(
                "/v1/v1/responses",
                post(handlers::handle_responses).get(responses_websocket::handle),
            )
            .route(
                "/codex/v1/responses",
                post(handlers::handle_responses).get(responses_websocket::handle),
            )
            // Grok Build uses the Responses protocol but has an independent
            // provider namespace and failover queue.
            .route(
                "/grokbuild/v1/responses",
                post(handlers::handle_grokbuild_responses),
            )
            // 累加式路由应用的 OpenAI Chat 入口：每个应用一个独立命名空间，
            // 请求按路径归属到应用（用量、轨迹和故障转移都跟着应用走）。
            .route(
                "/opencode/v1/chat/completions",
                post(handlers::handle_opencode_chat_completions),
            )
            .route(
                "/openclaw/v1/chat/completions",
                post(handlers::handle_openclaw_chat_completions),
            )
            .route(
                "/hermes/v1/chat/completions",
                post(handlers::handle_hermes_chat_completions),
            )
            .route(
                "/pi/v1/chat/completions",
                post(handlers::handle_pi_chat_completions),
            )
            .route(
                "/mcode/v1/chat/completions",
                post(handlers::handle_mcode_chat_completions),
            )
            .route(
                "/opencode/v1/models",
                get(handlers::handle_route_app_models),
            )
            .route(
                "/openclaw/v1/models",
                get(handlers::handle_route_app_models),
            )
            .route("/hermes/v1/models", get(handlers::handle_route_app_models))
            .route("/pi/v1/models", get(handlers::handle_route_app_models))
            .route("/mcode/v1/models", get(handlers::handle_route_app_models))
            // System One 决策协议：pass-through，仅同组 System One 供应商。
            .route(
                "/typesafe/v1/systemone",
                post(handlers::handle_typesafe_systemone),
            )
            // 路由专用应用：统一从 LOCAL_APPS 单一来源动态注册，避免新增 CLI 路由遗漏 404。
            // OpenAI Responses Compact API (Codex CLI 远程压缩，透传)
            .route(
                "/responses/compact",
                post(handlers::handle_responses_compact),
            )
            .route(
                "/v1/responses/compact",
                post(handlers::handle_responses_compact),
            )
            .route(
                "/v1/v1/responses/compact",
                post(handlers::handle_responses_compact),
            )
            .route(
                "/codex/v1/responses/compact",
                post(handlers::handle_responses_compact),
            )
            .route(
                "/grokbuild/v1/responses/compact",
                post(handlers::handle_grokbuild_responses_compact),
            )
            // Codex standalone Alpha Search API. All local aliases normalize to
            // the selected provider's canonical sibling `/alpha/search` route.
            .route("/alpha/search", post(handlers::handle_alpha_search))
            .route("/v1/alpha/search", post(handlers::handle_alpha_search))
            .route("/v1/v1/alpha/search", post(handlers::handle_alpha_search))
            .route(
                "/codex/v1/alpha/search",
                post(handlers::handle_alpha_search),
            )
            // Codex built-in ImageGen still calls the legacy OpenAI Images API.
            .route(
                "/images/generations",
                post(handlers::handle_images_generations),
            )
            .route(
                "/v1/images/generations",
                post(handlers::handle_images_generations),
            )
            .route(
                "/v1/v1/images/generations",
                post(handlers::handle_images_generations),
            )
            .route(
                "/codex/v1/images/generations",
                post(handlers::handle_images_generations),
            )
            // Codex ImageGen posts to `/images/edits` when it references existing images.
            .route("/images/edits", post(handlers::handle_images_edits))
            .route("/v1/images/edits", post(handlers::handle_images_edits))
            .route("/v1/v1/images/edits", post(handlers::handle_images_edits))
            .route(
                "/codex/v1/images/edits",
                post(handlers::handle_images_edits),
            );
        let gemini_methods = MethodFilter::GET
            .or(MethodFilter::HEAD)
            .or(MethodFilter::POST);
        router = router
            // Gemini API (支持带前缀和不带前缀)
            //
            // 仅放行 GET / HEAD / POST：覆盖只读模型发现（GET `/models`、`/models/<id>`）
            // 与生成/计数（POST `:generateContent` / `:streamGenerateContent` / `:countTokens`），
            // 显式拒绝 PUT / PATCH / DELETE 等非预期方法（405），避免绕过绑定作用域。
            .route("/v1beta/*path", on(gemini_methods, handlers::handle_gemini))
            .route(
                "/gemini/v1beta/*path",
                on(gemini_methods, handlers::handle_gemini),
            )
            // Gemini 的 GA 版本也叫 /v1，给原 SDK 留一条出口
            .route(
                "/gemini/v1/*path",
                on(gemini_methods, handlers::handle_gemini),
            )
            // Antigravity CLI（agy）走 Gemini 原生协议，独立命名空间便于按应用选路与记账
            .route(
                "/antigravity/v1beta/*path",
                on(gemini_methods, handlers::handle_antigravity),
            )
            .route(
                "/antigravity/v1/*path",
                on(gemini_methods, handlers::handle_antigravity),
            );
        for app in crate::gateway::local_apps::LOCAL_APPS {
            router = router
                .route(
                    &format!("{}/v1/chat/completions", app.ingress),
                    post(handlers::handle_local_app_chat_completions),
                )
                .route(
                    &format!("{}/v1/models", app.ingress),
                    get(handlers::handle_route_app_models),
                );
        }
        router
            // 提高默认请求体大小限制（避免 413 Payload Too Large）
            .layer(DefaultBodyLimit::max(200 * 1024 * 1024))
            .layer(axum::middleware::from_fn_with_state(
                self.state.clone(),
                super::gateway_observer::observe,
            ))
            .layer(axum::middleware::from_fn_with_state(
                self.state.clone(),
                super::ledger_observer::observe,
            ))
            .layer(axum::middleware::from_fn_with_state(
                self.state.clone(),
                super::ingress::authenticate_bound,
            ))
            .with_state(self.state.clone())
    }

    /// 在不重启服务的情况下更新运行时配置
    pub async fn apply_runtime_config(&self, config: &ProxyConfig) {
        *self.state.config.write().await = config.clone();
    }

    /// 热更新熔断器配置
    ///
    /// 将新配置应用到所有已创建的熔断器实例
    pub async fn update_circuit_breaker_configs(
        &self,
        config: super::circuit_breaker::CircuitBreakerConfig,
    ) {
        self.state.provider_router.update_all_configs(config).await;
    }

    pub async fn update_circuit_breaker_config_for_app(
        &self,
        app_type: &str,
        config: super::circuit_breaker::CircuitBreakerConfig,
    ) {
        self.state
            .provider_router
            .update_app_configs(app_type, config)
            .await;
    }

    /// 重置指定 Provider 的熔断器
    pub async fn reset_provider_circuit_breaker(&self, provider_id: &str, app_type: &str) {
        self.state
            .provider_router
            .reset_provider_breaker(provider_id, app_type)
            .await;
    }
}

#[cfg(test)]
mod tests {
    /// 隔离设备状态（`~/.phi/live-state.json`）的临时 home：mode_state 走全局
    /// DeviceStore，不隔离的话本机真实模式（如 Codex 处于路由组代理）会漏进
    /// 测试，让空目录里的请求 503。Drop 时恢复原值，panic 也不泄漏。
    ///
    /// 互斥**不在这里**做。`PHI_TEST_HOME` 是进程级全局，本模块自己的 Mutex 只挡住
    /// 本模块的测试，挡不住 `proxy::ingress` / `app_config` 这些同样改它的模块；
    /// 只有 crate 级的 `#[serial]`（与 `database::backup` 一致）才真的是同一把锁。
    struct TestHomeGuard {
        old_test_home: Option<std::ffi::OsString>,
    }

    impl Drop for TestHomeGuard {
        fn drop(&mut self) {
            match self.old_test_home.take() {
                Some(value) => std::env::set_var("PHI_TEST_HOME", value),
                None => std::env::remove_var("PHI_TEST_HOME"),
            }
        }
    }

    fn with_test_home() -> TestHomeGuard {
        let old_test_home = std::env::var_os("PHI_TEST_HOME");
        let tmp = tempfile::tempdir().expect("create test home");
        std::env::set_var("PHI_TEST_HOME", tmp.path());
        TestHomeGuard { old_test_home }
    }

    use super::*;
    use crate::provider::{Provider, ProviderMeta};
    use crate::proxy::loopback_test_client;
    use crate::AppError;
    use axum::http::{header, HeaderMap, StatusCode};
    use serde_json::{json, Value};
    use serial_test::serial;
    use tokio::sync::Mutex;

    #[derive(Debug)]
    struct CapturedRequest {
        path_and_query: String,
        authorization: Option<String>,
        body: Value,
    }

    /// 用真实网关配置拼路由（不启动监听）：升级链路要验证的是 axum 那一层，端口无关。
    fn responses_router() -> Router {
        let db = Arc::new(Database::memory().expect("memory database"));
        ProxyServer::new(
            ProxyConfig {
                listen_port: 0,
                ..ProxyConfig::default()
            },
            db,
            None,
        )
        .build_router()
    }

    fn plain_get(path: &str) -> axum::http::Request<axum::body::Body> {
        axum::http::Request::builder()
            .method(axum::http::Method::GET)
            .uri(path)
            .header(header::HOST, "127.0.0.1")
            .header(
                header::AUTHORIZATION,
                format!("Bearer {}", super::super::ingress::token("codex")),
            )
            .body(axum::body::Body::empty())
            .expect("build request")
    }

    #[tokio::test]
    #[serial]
    async fn responses_get_without_upgrade_is_answered_with_upgrade_required() {
        let _test_home = with_test_home();
        let router = responses_router();
        for path in [
            "/responses",
            "/v1/responses",
            "/v1/v1/responses",
            "/codex/v1/responses",
        ] {
            let response = serve_over_tcp(vec![plain_get(path)])
                .await
                .pop()
                .expect("one response");
            assert_eq!(response.0, 426, "{path}");
        }
        drop(router);
    }

    #[tokio::test]
    #[serial]
    async fn responses_upgrade_handshake_switches_protocols() {
        let _test_home = with_test_home();
        let _router = responses_router();
        let request = axum::http::Request::builder()
            .method(axum::http::Method::GET)
            .uri("/v1/responses")
            .header(header::CONNECTION, "Upgrade")
            .header(header::UPGRADE, "websocket")
            .header("sec-websocket-version", "13")
            .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
            .header(
                header::AUTHORIZATION,
                format!("Bearer {}", super::super::ingress::token("codex")),
            )
            .body(axum::body::Body::empty())
            .expect("build upgrade request");

        let response = serve_over_tcp(vec![request])
            .await
            .pop()
            .expect("one response");

        assert_eq!(response.0, 101);
        assert_eq!(
            response
                .1
                .get(header::UPGRADE)
                .and_then(|value| value.to_str().ok()),
            Some("websocket")
        );
    }

    /// 起一条真实 TCP 连接，按顺序发请求并读回每个响应（状态码 + 响应头）。
    /// 路由直调拿不到 `OnUpgrade`，升级路径必须走真实的 hyper 连接才有意义。
    async fn serve_over_tcp(
        requests: Vec<axum::http::Request<axum::body::Body>>,
    ) -> Vec<(u16, HeaderMap)> {
        use tokio::io::AsyncWriteExt;

        let router = responses_router();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind test listener");
        let addr = listener.local_addr().expect("test address");
        tokio::spawn(async move {
            if let Ok((stream, _)) = listener.accept().await {
                serve_connection(stream, router).await;
            }
        });

        let mut stream = tokio::net::TcpStream::connect(addr)
            .await
            .expect("connect test listener");
        let mut responses = Vec::new();
        for request in requests {
            let (parts, body) = request.into_parts();
            let bytes = axum::body::to_bytes(body, 1024 * 1024)
                .await
                .expect("read request body");
            let mut head = format!("{} {} HTTP/1.1\r\n", parts.method, parts.uri);
            if !parts.headers.contains_key(header::HOST) {
                head.push_str(&format!("Host: {}\r\n", addr));
            }
            for (name, value) in &parts.headers {
                head.push_str(&format!(
                    "{}: {}\r\n",
                    name,
                    value.to_str().expect("ascii header")
                ));
            }
            head.push_str(&format!("content-length: {}\r\n\r\n", bytes.len()));
            stream
                .write_all(head.as_bytes())
                .await
                .expect("write request head");
            stream.write_all(&bytes).await.expect("write request body");

            let (status, headers) = read_response_head(&mut stream).await;
            responses.push((status, headers));
            if status == 101 {
                break;
            }
        }
        responses
    }

    async fn read_response_head(stream: &mut tokio::net::TcpStream) -> (u16, HeaderMap) {
        use tokio::io::AsyncReadExt;

        let mut buffer = Vec::new();
        let mut byte = [0u8; 1];
        while !buffer.ends_with(b"\r\n\r\n") {
            let read = stream.read(&mut byte).await.expect("read response head");
            if read == 0 {
                break;
            }
            buffer.push(byte[0]);
        }
        let text = String::from_utf8_lossy(&buffer).to_string();
        let mut lines = text.split("\r\n");
        let status_line = lines.next().unwrap_or_default();
        let status = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|code| code.parse::<u16>().ok())
            .unwrap_or(0);
        let mut headers = HeaderMap::new();
        for line in lines {
            let Some((name, value)) = line.split_once(':') else {
                continue;
            };
            if let (Ok(name), Ok(value)) = (
                axum::http::HeaderName::from_bytes(name.trim().as_bytes()),
                axum::http::HeaderValue::from_str(value.trim()),
            ) {
                headers.insert(name, value);
            }
        }
        (status, headers)
    }

    /// 一轮 `response.create` 要真的走到上游：WS 入站的帧被聚合成 Responses 请求，
    /// 上游的 SSE 再被拆成帧推回连接。这条测试同时盯住“WS 入口和 HTTP 入口共用语义层”。
    #[tokio::test]
    #[serial]
    async fn responses_websocket_relays_a_turn_to_the_upstream() {
        use tokio::io::AsyncWriteExt;

        let _test_home = with_test_home();
        let captured = Arc::new(Mutex::new(Vec::<Value>::new()));
        let mock_app = Router::new().route(
            "/v1/responses",
            post({
                let captured = captured.clone();
                move |request: axum::extract::Request| {
                    let captured = captured.clone();
                    async move {
                        let (_, body) = request.into_parts();
                        let bytes = axum::body::to_bytes(body, 1024 * 1024)
                            .await
                            .expect("read mock request body");
                        let parsed: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                        captured.lock().await.push(parsed);
                        let sse = format!(
                            "event: response.created\ndata: {{\"type\":\"response.created\",\"response\":{{\"id\":\"resp_ws\",\"model\":{model}}}}}\n\nevent: response.output_text.delta\ndata: {{\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}}\n\nevent: response.completed\ndata: {{\"type\":\"response.completed\",\"response\":{{\"id\":\"resp_ws\",\"model\":{model},\"usage\":{{\"input_tokens\":3,\"output_tokens\":1,\"total_tokens\":4}}}}}}\n\n",
                            model = json!("gpt-5.5")
                        );
                        (
                            StatusCode::OK,
                            [(header::CONTENT_TYPE, "text/event-stream")],
                            sse,
                        )
                    }
                }
            }),
        );
        let mock_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind mock upstream");
        let mock_addr = mock_listener.local_addr().expect("mock upstream address");
        let mock_handle = tokio::spawn(async move {
            axum::serve(mock_listener, mock_app)
                .await
                .expect("serve mock upstream");
        });

        let db = Arc::new(Database::memory().expect("memory database"));
        let provider = Provider::with_id(
            "ws-upstream".to_string(),
            "ws-upstream".to_string(),
            json!({
                "base_url": format!("http://{mock_addr}/v1"),
                "auth": {"OPENAI_API_KEY": "upstream-secret"}
            }),
            None,
        );
        db.save_provider("codex", &provider)
            .expect("save ws provider");
        db.set_current_provider("codex", &provider.id)
            .expect("select ws provider");

        let router = ProxyServer::new(
            ProxyConfig {
                listen_port: 0,
                ..ProxyConfig::default()
            },
            db,
            None,
        )
        .build_router();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind test listener");
        let addr = listener.local_addr().expect("test address");
        tokio::spawn(async move {
            if let Ok((stream, _)) = listener.accept().await {
                serve_connection(stream, router).await;
            }
        });

        let mut stream = tokio::net::TcpStream::connect(addr)
            .await
            .expect("connect test listener");
        let upgrade = format!(
            "GET /v1/responses HTTP/1.1\r\nHost: {addr}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nAuthorization: Bearer {}\r\n\r\n",
            super::super::ingress::token("codex")
        );
        stream
            .write_all(upgrade.as_bytes())
            .await
            .expect("write upgrade request");
        let (status, _) = read_response_head(&mut stream).await;
        assert_eq!(status, 101);

        let frame = json!({
            "type": "response.create",
            "response": {"model": "gpt-5.5", "input": "ping"}
        })
        .to_string();
        write_client_text_frame(&mut stream, &frame).await;

        let mut received = Vec::new();
        while received.len() < 3 {
            let text = read_server_text_frame(&mut stream)
                .await
                .expect("server frame");
            received.push(serde_json::from_str::<Value>(&text).expect("json frame"));
        }
        assert_eq!(received[0]["type"], "response.created");
        assert_eq!(received[1]["type"], "response.output_text.delta");
        assert_eq!(received[2]["type"], "response.completed");

        let upstream = captured.lock().await;
        let request = upstream.first().expect("upstream request captured");
        assert_eq!(request["model"], "gpt-5.5");
        assert_eq!(request["stream"], true);

        mock_handle.abort();
    }

    /// 客户端→服务端文本帧（带掩码位，按 RFC 6455 最小实现）。
    async fn write_client_text_frame(stream: &mut tokio::net::TcpStream, text: &str) {
        use tokio::io::AsyncWriteExt;

        let payload = text.as_bytes();
        let mut frame = vec![0x81u8];
        if payload.len() < 126 {
            frame.push(0x80 | payload.len() as u8);
        } else {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        }
        let mask = [0x12u8, 0x34, 0x56, 0x78];
        frame.extend_from_slice(&mask);
        frame.extend(
            payload
                .iter()
                .enumerate()
                .map(|(i, byte)| byte ^ mask[i % 4]),
        );
        stream.write_all(&frame).await.expect("write ws frame");
    }

    /// 读一帧服务端文本帧（服务端不发掩码）。
    async fn read_server_text_frame(stream: &mut tokio::net::TcpStream) -> Option<String> {
        use tokio::io::AsyncReadExt;

        loop {
            let mut head = [0u8; 2];
            stream.read_exact(&mut head).await.ok()?;
            let opcode = head[0] & 0x0f;
            let masked = head[1] & 0x80 != 0;
            let mut len = (head[1] & 0x7f) as usize;
            if len == 126 {
                let mut extended = [0u8; 2];
                stream.read_exact(&mut extended).await.ok()?;
                len = u16::from_be_bytes(extended) as usize;
            } else if len == 127 {
                let mut extended = [0u8; 8];
                stream.read_exact(&mut extended).await.ok()?;
                len = u64::from_be_bytes(extended) as usize;
            }
            if masked {
                let mut mask = [0u8; 4];
                stream.read_exact(&mut mask).await.ok()?;
            }
            let mut payload = vec![0u8; len];
            stream.read_exact(&mut payload).await.ok()?;
            match opcode {
                0x1 => return String::from_utf8(payload).ok(),
                0x8 => return None,
                // ping / pong / continuation 不参与断言。
                _ => continue,
            }
        }
    }

    /// A base URL pasted as a complete endpoint with the full-URL switch left off
    /// must derive the sibling standalone endpoint instead of having the
    /// standalone path appended to it.
    #[tokio::test]
    #[serial]
    async fn codex_standalone_endpoints_derive_from_pasted_full_base_url() {
        let _test_home = with_test_home();
        let captured = Arc::new(Mutex::new(Vec::<CapturedRequest>::new()));
        let capture_handler = {
            let captured = captured.clone();
            move |request: axum::extract::Request| {
                let captured = captured.clone();
                async move {
                    let (parts, _body) = request.into_parts();
                    captured.lock().await.push(CapturedRequest {
                        path_and_query: parts
                            .uri
                            .path_and_query()
                            .map(|value| value.as_str().to_string())
                            .unwrap_or_else(|| parts.uri.path().to_string()),
                        authorization: parts
                            .headers
                            .get(header::AUTHORIZATION)
                            .and_then(|value| value.to_str().ok())
                            .map(ToString::to_string),
                        body: Value::Null,
                    });

                    (
                        StatusCode::OK,
                        [(header::CONTENT_TYPE, "application/json")],
                        r#"{"created":1,"data":[{"b64_json":"aW1hZ2U="}],"usage":{"input_tokens":7,"output_tokens":11,"total_tokens":18}}"#,
                    )
                }
            }
        };
        let mock_app = Router::new()
            .route("/v1/images/generations", post(capture_handler.clone()))
            .route("/v1/images/edits", post(capture_handler.clone()))
            .route("/Gateway/v1/images/edits", post(capture_handler.clone()))
            .route("/v1/alpha/search", post(capture_handler));
        let mock_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind mock upstream");
        let mock_addr = mock_listener.local_addr().expect("mock upstream address");
        let mock_handle = tokio::spawn(async move {
            axum::serve(mock_listener, mock_app)
                .await
                .expect("serve mock upstream");
        });

        let db = Arc::new(Database::memory().expect("memory database"));
        let proxy = ProxyServer::new(
            ProxyConfig {
                listen_port: 0,
                non_streaming_timeout: 10,
                ..ProxyConfig::default()
            },
            db.clone(),
            None,
        );
        let proxy_info = proxy.start().await.expect("start test proxy");
        let client = loopback_test_client();

        let cases = [
            (
                "pasted-mixed-case-chat-completions",
                format!("http://{mock_addr}/v1/Chat/Completions?api-version=CaseValue"),
                "/v1/images/edits",
                "/v1/images/edits?api-version=CaseValue&client_version=0.145.0",
            ),
            (
                "pasted-mixed-case-images-generations",
                format!("http://{mock_addr}/Gateway/v1/Images/Generations/?api-version=CaseValue#fragment"),
                "/v1/images/edits",
                "/Gateway/v1/images/edits?api-version=CaseValue&client_version=0.145.0",
            ),
            (
                "pasted-mixed-case-images-edits",
                format!("http://{mock_addr}/v1/Images/Edits/"),
                "/v1/images/generations",
                "/v1/images/generations?client_version=0.145.0",
            ),
            (
                "pasted-mixed-case-responses-compact",
                format!("http://{mock_addr}/v1/Responses/Compact/"),
                "/v1/alpha/search",
                "/v1/alpha/search?client_version=0.145.0",
            ),
            (
                "pasted-chat-completions",
                format!("http://{mock_addr}/v1/chat/completions"),
                "/v1/images/generations",
                "/v1/images/generations?client_version=0.145.0",
            ),
            (
                "pasted-chat-completions",
                format!("http://{mock_addr}/v1/chat/completions"),
                "/v1/images/edits",
                "/v1/images/edits?client_version=0.145.0",
            ),
            (
                "pasted-images-generations",
                format!("http://{mock_addr}/v1/images/generations?api-version=test"),
                "/v1/images/edits",
                "/v1/images/edits?api-version=test&client_version=0.145.0",
            ),
            (
                "pasted-responses",
                format!("http://{mock_addr}/v1/responses"),
                "/v1/alpha/search",
                "/v1/alpha/search?client_version=0.145.0",
            ),
        ];

        for (provider_id, base_url, local_path, expected_upstream) in cases {
            let provider = Provider::with_id(
                provider_id.to_string(),
                provider_id.to_string(),
                json!({
                    "base_url": base_url,
                    "auth": {"OPENAI_API_KEY": "upstream-secret"}
                }),
                None,
            );
            db.save_provider("codex", &provider)
                .expect("save pasted base URL provider");
            db.set_current_provider("codex", &provider.id)
                .expect("select pasted base URL provider");

            let response = client
                .post(format!(
                    "http://127.0.0.1:{}{local_path}?client_version=0.145.0",
                    proxy_info.port
                ))
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", super::super::ingress::token("codex")),
                )
                .json(&json!({"model": "gpt-image-1", "prompt": "pasted base URL"}))
                .send()
                .await
                .expect("send images request");

            assert_eq!(
                response.status(),
                StatusCode::OK,
                "{local_path} via {base_url}"
            );
            let request = captured
                .lock()
                .await
                .pop()
                .expect("upstream request captured");
            assert_eq!(
                request.path_and_query, expected_upstream,
                "{local_path} via {base_url}"
            );
            assert_eq!(
                request.authorization.as_deref(),
                Some("Bearer upstream-secret")
            );
        }

        proxy.stop().await.expect("stop test proxy");
        mock_handle.abort();
    }

    #[tokio::test]
    #[serial]
    async fn codex_images_generation_aliases_forward_and_record_usage() {
        let _test_home = with_test_home();
        let captured = Arc::new(Mutex::new(Vec::<CapturedRequest>::new()));
        let mock_app = Router::new().route(
            "/v1/images/generations",
            post({
                let captured = captured.clone();
                move |request: axum::extract::Request| {
                    let captured = captured.clone();
                    async move {
                        let (parts, body) = request.into_parts();
                        let body = axum::body::to_bytes(body, 1024 * 1024)
                            .await
                            .expect("read mock request body");
                        captured.lock().await.push(CapturedRequest {
                            path_and_query: parts
                                .uri
                                .path_and_query()
                                .map(|value| value.as_str().to_string())
                                .unwrap_or_else(|| parts.uri.path().to_string()),
                            authorization: parts
                                .headers
                                .get(header::AUTHORIZATION)
                                .and_then(|value| value.to_str().ok())
                                .map(ToString::to_string),
                            body: serde_json::from_slice(&body).expect("parse mock request body"),
                        });

                        (
                            StatusCode::OK,
                            [(header::CONTENT_TYPE, "application/json")],
                            r#"{"created":1,"data":[{"b64_json":"aW1hZ2U="}],"usage":{"input_tokens":7,"output_tokens":11,"total_tokens":18}}"#,
                        )
                    }
                }
            }),
        );
        let mock_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind mock upstream");
        let mock_addr = mock_listener.local_addr().expect("mock upstream address");
        let mock_handle = tokio::spawn(async move {
            axum::serve(mock_listener, mock_app)
                .await
                .expect("serve mock upstream");
        });

        let db = Arc::new(Database::memory().expect("memory database"));
        let provider = Provider::with_id(
            "images-api-upstream".to_string(),
            "Images API Upstream".to_string(),
            json!({
                "base_url": format!("http://{mock_addr}/v1"),
                "auth": {"OPENAI_API_KEY": "upstream-secret"}
            }),
            None,
        );
        db.save_provider("codex", &provider)
            .expect("save test provider");
        db.set_current_provider("codex", &provider.id)
            .expect("select test provider");

        let proxy = ProxyServer::new(
            ProxyConfig {
                listen_port: 0,
                enable_logging: true,
                non_streaming_timeout: 10,
                ..ProxyConfig::default()
            },
            db.clone(),
            None,
        );
        let proxy_info = proxy.start().await.expect("start test proxy");
        let client = loopback_test_client();
        let aliases = [
            "/images/generations",
            "/v1/images/generations",
            "/v1/v1/images/generations",
            "/codex/v1/images/generations",
        ];

        for (index, path) in aliases.iter().enumerate() {
            let response = client
                .post(format!(
                    "http://127.0.0.1:{}{}?client_version=0.145.0",
                    proxy_info.port, path
                ))
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", super::super::ingress::token("codex")),
                )
                .json(&json!({
                    "model": "gpt-image-1",
                    "prompt": format!("image generation alias {index}")
                }))
                .send()
                .await
                .expect("send images request");

            assert_eq!(response.status(), StatusCode::OK, "alias {path}");
            assert_eq!(
                response.text().await.expect("read proxy response"),
                r#"{"created":1,"data":[{"b64_json":"aW1hZ2U="}],"usage":{"input_tokens":7,"output_tokens":11,"total_tokens":18}}"#,
                "alias {path}"
            );
        }

        let (log_count, input_tokens, output_tokens): (i64, i64, i64) =
            tokio::time::timeout(std::time::Duration::from_secs(2), async {
                loop {
                    let totals = {
                        let conn = crate::database::lock_conn!(db.conn);
                        match conn.query_row(
                            "SELECT COUNT(*), COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0)
                             FROM proxy_request_logs WHERE provider_id = ?1",
                            ["images-api-upstream"],
                            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                        ) {
                            Ok(totals) => totals,
                            Err(error) => panic!("query images usage logs: {error}"),
                        }
                    };

                    if totals.0 == aliases.len() as i64 {
                        break Ok::<_, AppError>(totals);
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("images usage logs were not recorded")
            .expect("read images usage logs");
        assert_eq!(log_count, aliases.len() as i64);
        assert_eq!(input_tokens, 7 * aliases.len() as i64);
        assert_eq!(output_tokens, 11 * aliases.len() as i64);

        let mut full_url_provider = Provider::with_id(
            "images-api-full-url".to_string(),
            "Images API Full URL".to_string(),
            json!({
                "base_url": format!("http://{mock_addr}/v1/responses?api-version=test"),
                "auth": {"OPENAI_API_KEY": "full-url-secret"}
            }),
            None,
        );
        full_url_provider.meta = Some(ProviderMeta {
            is_full_url: Some(true),
            ..ProviderMeta::default()
        });
        db.save_provider("codex", &full_url_provider)
            .expect("save full URL images provider");
        db.set_current_provider("codex", &full_url_provider.id)
            .expect("select full URL images provider");

        let response = client
            .post(format!(
                "http://127.0.0.1:{}/v1/images/generations?client_version=0.145.0",
                proxy_info.port
            ))
            .header(
                header::AUTHORIZATION,
                format!("Bearer {}", super::super::ingress::token("codex")),
            )
            .json(&json!({
                "model": "gpt-image-1",
                "prompt": "image generation full URL"
            }))
            .send()
            .await
            .expect("send full URL images request");

        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.text().await.expect("read full URL image response"),
            r#"{"created":1,"data":[{"b64_json":"aW1hZ2U="}],"usage":{"input_tokens":7,"output_tokens":11,"total_tokens":18}}"#
        );

        let captured = captured.lock().await;
        assert_eq!(captured.len(), aliases.len() + 1);
        for (index, request) in captured.iter().take(aliases.len()).enumerate() {
            assert_eq!(
                request.path_and_query,
                "/v1/images/generations?client_version=0.145.0"
            );
            assert_eq!(
                request.authorization.as_deref(),
                Some("Bearer upstream-secret")
            );
            assert_eq!(request.body["model"], "gpt-image-1");
            assert_eq!(
                request.body["prompt"],
                format!("image generation alias {index}")
            );
        }

        let full_url_request = captured.last().expect("full URL image request captured");
        assert_eq!(
            full_url_request.path_and_query,
            "/v1/images/generations?api-version=test&client_version=0.145.0"
        );
        assert_eq!(
            full_url_request.authorization.as_deref(),
            Some("Bearer full-url-secret")
        );
        assert_eq!(full_url_request.body["model"], "gpt-image-1");
        assert_eq!(full_url_request.body["prompt"], "image generation full URL");

        proxy.stop().await.expect("stop test proxy");
        mock_handle.abort();
    }

    #[tokio::test]
    #[serial]
    async fn codex_images_edit_aliases_forward_and_record_usage() {
        let _test_home = with_test_home();
        // Real Images API responses carry `input_tokens_details` with text/image
        // splits; the shared Codex usage parser must tolerate them.
        const UPSTREAM_BODY: &str = r#"{"created":1,"data":[{"b64_json":"ZWRpdA=="}],"usage":{"input_tokens":13,"output_tokens":17,"total_tokens":30,"input_tokens_details":{"text_tokens":5,"image_tokens":8}}}"#;
        const IMAGE_DATA_URL: &str = "data:image/png;base64,Zm9v";

        let captured = Arc::new(Mutex::new(Vec::<CapturedRequest>::new()));
        let mock_app = Router::new().route(
            "/v1/images/edits",
            post({
                let captured = captured.clone();
                move |request: axum::extract::Request| {
                    let captured = captured.clone();
                    async move {
                        let (parts, body) = request.into_parts();
                        let body = axum::body::to_bytes(body, 1024 * 1024)
                            .await
                            .expect("read mock request body");
                        captured.lock().await.push(CapturedRequest {
                            path_and_query: parts
                                .uri
                                .path_and_query()
                                .map(|value| value.as_str().to_string())
                                .unwrap_or_else(|| parts.uri.path().to_string()),
                            authorization: parts
                                .headers
                                .get(header::AUTHORIZATION)
                                .and_then(|value| value.to_str().ok())
                                .map(ToString::to_string),
                            body: serde_json::from_slice(&body).expect("parse mock request body"),
                        });

                        (
                            StatusCode::OK,
                            [(header::CONTENT_TYPE, "application/json")],
                            UPSTREAM_BODY,
                        )
                    }
                }
            }),
        );
        let mock_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind mock upstream");
        let mock_addr = mock_listener.local_addr().expect("mock upstream address");
        let mock_handle = tokio::spawn(async move {
            axum::serve(mock_listener, mock_app)
                .await
                .expect("serve mock upstream");
        });

        let db = Arc::new(Database::memory().expect("memory database"));
        let provider = Provider::with_id(
            "images-edit-upstream".to_string(),
            "Images Edit Upstream".to_string(),
            json!({
                "base_url": format!("http://{mock_addr}/v1"),
                "auth": {"OPENAI_API_KEY": "upstream-secret"}
            }),
            None,
        );
        db.save_provider("codex", &provider)
            .expect("save test provider");
        db.set_current_provider("codex", &provider.id)
            .expect("select test provider");

        let proxy = ProxyServer::new(
            ProxyConfig {
                listen_port: 0,
                enable_logging: true,
                non_streaming_timeout: 10,
                ..ProxyConfig::default()
            },
            db.clone(),
            None,
        );
        let proxy_info = proxy.start().await.expect("start test proxy");
        let client = loopback_test_client();
        let aliases = [
            "/images/edits",
            "/v1/images/edits",
            "/v1/v1/images/edits",
            "/codex/v1/images/edits",
        ];

        for (index, path) in aliases.iter().enumerate() {
            let response = client
                .post(format!(
                    "http://127.0.0.1:{}{}?client_version=0.145.0",
                    proxy_info.port, path
                ))
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", super::super::ingress::token("codex")),
                )
                .json(&json!({
                    "model": "gpt-image-2",
                    "prompt": format!("image edit alias {index}"),
                    "images": [{"image_url": IMAGE_DATA_URL}]
                }))
                .send()
                .await
                .expect("send images edit request");

            assert_eq!(response.status(), StatusCode::OK, "alias {path}");
            assert_eq!(
                response.text().await.expect("read proxy response"),
                UPSTREAM_BODY,
                "alias {path}"
            );
        }

        let (log_count, input_tokens, output_tokens): (i64, i64, i64) =
            tokio::time::timeout(std::time::Duration::from_secs(2), async {
                loop {
                    let totals = {
                        let conn = crate::database::lock_conn!(db.conn);
                        match conn.query_row(
                            "SELECT COUNT(*), COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0)
                             FROM proxy_request_logs WHERE provider_id = ?1",
                            ["images-edit-upstream"],
                            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                        ) {
                            Ok(totals) => totals,
                            Err(error) => panic!("query images edit usage logs: {error}"),
                        }
                    };

                    if totals.0 == aliases.len() as i64 {
                        break Ok::<_, AppError>(totals);
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("images edit usage logs were not recorded")
            .expect("read images edit usage logs");
        assert_eq!(log_count, aliases.len() as i64);
        assert_eq!(input_tokens, 13 * aliases.len() as i64);
        assert_eq!(output_tokens, 17 * aliases.len() as i64);

        // A full URL pasted for the sibling generations route must derive
        // `/images/edits` instead of posting edit payloads to generations.
        let mut full_url_provider = Provider::with_id(
            "images-edit-full-url".to_string(),
            "Images Edit Full URL".to_string(),
            json!({
                "base_url": format!("http://{mock_addr}/v1/images/generations?api-version=test"),
                "auth": {"OPENAI_API_KEY": "full-url-secret"}
            }),
            None,
        );
        full_url_provider.meta = Some(ProviderMeta {
            is_full_url: Some(true),
            ..ProviderMeta::default()
        });
        db.save_provider("codex", &full_url_provider)
            .expect("save full URL images edit provider");
        db.set_current_provider("codex", &full_url_provider.id)
            .expect("select full URL images edit provider");

        let response = client
            .post(format!(
                "http://127.0.0.1:{}/v1/images/edits?client_version=0.145.0",
                proxy_info.port
            ))
            .header(
                header::AUTHORIZATION,
                format!("Bearer {}", super::super::ingress::token("codex")),
            )
            .json(&json!({
                "model": "gpt-image-2",
                "prompt": "image edit full URL",
                "images": [{"image_url": IMAGE_DATA_URL}]
            }))
            .send()
            .await
            .expect("send full URL images edit request");

        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response
                .text()
                .await
                .expect("read full URL image edit response"),
            UPSTREAM_BODY
        );

        let captured = captured.lock().await;
        assert_eq!(captured.len(), aliases.len() + 1);
        for (index, request) in captured.iter().take(aliases.len()).enumerate() {
            assert_eq!(
                request.path_and_query,
                "/v1/images/edits?client_version=0.145.0"
            );
            assert_eq!(
                request.authorization.as_deref(),
                Some("Bearer upstream-secret")
            );
            assert_eq!(request.body["model"], "gpt-image-2");
            assert_eq!(request.body["prompt"], format!("image edit alias {index}"));
            assert_eq!(request.body["images"][0]["image_url"], IMAGE_DATA_URL);
        }

        let full_url_request = captured
            .last()
            .expect("full URL image edit request captured");
        assert_eq!(
            full_url_request.path_and_query,
            "/v1/images/edits?api-version=test&client_version=0.145.0"
        );
        assert_eq!(
            full_url_request.authorization.as_deref(),
            Some("Bearer full-url-secret")
        );
        assert_eq!(full_url_request.body["model"], "gpt-image-2");
        assert_eq!(full_url_request.body["prompt"], "image edit full URL");
        assert_eq!(
            full_url_request.body["images"][0]["image_url"],
            IMAGE_DATA_URL
        );

        proxy.stop().await.expect("stop test proxy");
        mock_handle.abort();
    }

    #[tokio::test]
    #[serial]
    async fn alpha_search_routes_forward_to_canonical_upstream() {
        let _test_home = with_test_home();
        let captured = Arc::new(Mutex::new(Vec::<CapturedRequest>::new()));
        let mock_app = Router::new().route(
            "/v1/alpha/search",
            post({
                let captured = captured.clone();
                move |request: axum::extract::Request| {
                    let captured = captured.clone();
                    async move {
                        let (parts, body) = request.into_parts();
                        let body = axum::body::to_bytes(body, 1024 * 1024)
                            .await
                            .expect("read mock request body");
                        captured.lock().await.push(CapturedRequest {
                            path_and_query: parts
                                .uri
                                .path_and_query()
                                .map(|value| value.as_str().to_string())
                                .unwrap_or_else(|| parts.uri.path().to_string()),
                            authorization: parts
                                .headers
                                .get(header::AUTHORIZATION)
                                .and_then(|value| value.to_str().ok())
                                .map(ToString::to_string),
                            body: serde_json::from_slice(&body).expect("parse mock request body"),
                        });

                        let mut headers = HeaderMap::new();
                        headers.insert(
                            header::CONTENT_TYPE,
                            "application/json".parse().expect("content type"),
                        );
                        headers.insert(
                            "x-upstream-request-id",
                            "search-1".parse().expect("request id"),
                        );
                        (
                            StatusCode::ACCEPTED,
                            headers,
                            r#"{"encrypted_output":"ciphertext"}"#,
                        )
                    }
                }
            }),
        );
        let mock_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind mock upstream");
        let mock_addr = mock_listener.local_addr().expect("mock upstream address");
        let mock_handle = tokio::spawn(async move {
            axum::serve(mock_listener, mock_app)
                .await
                .expect("serve mock upstream");
        });

        let db = Arc::new(Database::memory().expect("memory database"));
        let provider = Provider::with_id(
            "alpha-search-upstream".to_string(),
            "Alpha Search Upstream".to_string(),
            json!({
                "base_url": format!("http://{mock_addr}/v1"),
                "auth": {"OPENAI_API_KEY": "upstream-secret"}
            }),
            None,
        );
        db.save_provider("codex", &provider)
            .expect("save test provider");
        db.set_current_provider("codex", &provider.id)
            .expect("select test provider");

        let proxy = ProxyServer::new(
            ProxyConfig {
                listen_port: 0,
                enable_logging: false,
                non_streaming_timeout: 10,
                ..ProxyConfig::default()
            },
            db.clone(),
            None,
        );
        let proxy_info = proxy.start().await.expect("start test proxy");
        let client = loopback_test_client();
        let aliases = [
            "/alpha/search",
            "/v1/alpha/search",
            "/v1/v1/alpha/search",
            "/codex/v1/alpha/search",
        ];

        for (index, path) in aliases.iter().enumerate() {
            let response = client
                .post(format!(
                    "http://127.0.0.1:{}{}?client_version=0.144.6",
                    proxy_info.port, path
                ))
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", super::super::ingress::token("codex")),
                )
                .json(&json!({
                    "id": format!("search-{index}"),
                    "model": "gpt-5.6-sol",
                    "commands": {"search_query": [{"q": "test"}]}
                }))
                .send()
                .await
                .expect("send alpha search request");

            assert_eq!(response.status(), StatusCode::ACCEPTED, "alias {path}");
            assert_eq!(
                response
                    .headers()
                    .get("x-upstream-request-id")
                    .and_then(|value| value.to_str().ok()),
                Some("search-1"),
                "alias {path}"
            );
            assert_eq!(
                response.text().await.expect("read proxy response"),
                r#"{"encrypted_output":"ciphertext"}"#,
                "alias {path}"
            );
        }

        // Full-URL providers were the known flaw in the original PR: without a
        // sibling-endpoint rewrite, this request would be posted back to
        // `/v1/responses` instead of `/v1/alpha/search`.
        let mut full_url_provider = Provider::with_id(
            "alpha-search-full-url".to_string(),
            "Alpha Search Full URL".to_string(),
            json!({
                "base_url": format!("http://{mock_addr}/v1/responses?api-version=test"),
                "auth": {"OPENAI_API_KEY": "full-url-secret"}
            }),
            None,
        );
        full_url_provider.meta = Some(ProviderMeta {
            is_full_url: Some(true),
            ..ProviderMeta::default()
        });
        db.save_provider("codex", &full_url_provider)
            .expect("save full URL provider");
        db.set_current_provider("codex", &full_url_provider.id)
            .expect("select full URL provider");

        let response = client
            .post(format!(
                "http://127.0.0.1:{}/v1/alpha/search?client_version=0.144.6",
                proxy_info.port
            ))
            .header(
                header::AUTHORIZATION,
                format!("Bearer {}", super::super::ingress::token("codex")),
            )
            .json(&json!({
                "id": "search-full-url",
                "model": "gpt-5.6-sol",
                "commands": {"search_query": [{"q": "full URL"}]}
            }))
            .send()
            .await
            .expect("send full URL alpha search request");
        assert_eq!(response.status(), StatusCode::ACCEPTED);
        assert_eq!(
            response.text().await.expect("read full URL response"),
            r#"{"encrypted_output":"ciphertext"}"#
        );

        proxy.stop().await.expect("stop test proxy");
        mock_handle.abort();

        let captured = captured.lock().await;
        assert_eq!(captured.len(), aliases.len() + 1);
        for (index, request) in captured.iter().take(aliases.len()).enumerate() {
            assert_eq!(
                request.path_and_query,
                "/v1/alpha/search?client_version=0.144.6"
            );
            assert_eq!(
                request.authorization.as_deref(),
                Some("Bearer upstream-secret")
            );
            assert_eq!(request.body["id"], format!("search-{index}"));
            assert_eq!(request.body["model"], "gpt-5.6-sol");
            assert_eq!(request.body["commands"]["search_query"][0]["q"], "test");
        }

        let full_url_request = captured.last().expect("full URL request captured");
        assert_eq!(
            full_url_request.path_and_query,
            "/v1/alpha/search?api-version=test&client_version=0.144.6"
        );
        assert_eq!(
            full_url_request.authorization.as_deref(),
            Some("Bearer full-url-secret")
        );
        assert_eq!(full_url_request.body["id"], "search-full-url");
        assert_eq!(
            full_url_request.body["commands"]["search_query"][0]["q"],
            "full URL"
        );
    }
    #[tokio::test]
    #[serial_test::serial]
    async fn shared_policy_failover_preserves_anthropic_auth_and_records_final_usage() {
        use crate::gateway::{Endpoint, RouteCandidate, RoutePolicy, SupplierUpsert};
        let seen = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
        let capture = seen.clone();
        let upstream = Router::new().route("/:supplier/v1/messages", post(move |request: axum::extract::Request| {
            let seen = capture.clone();
            async move {
                let (parts, body) = request.into_parts();
                assert!(!parts.headers.contains_key("authorization"));
                assert!(!parts.headers.contains_key("x-phi-token"));
                assert_eq!(parts.headers["x-api-key"], "upstream-key");
                let bytes = axum::body::to_bytes(body, 100_000).await.unwrap();
                let body: Value = serde_json::from_slice(&bytes).unwrap();
                seen.lock().await.push((parts.uri.path().into(), body["model"].as_str().unwrap().into()));
                if parts.uri.path().starts_with("/first/") {
                    (StatusCode::TOO_MANY_REQUESTS, axum::Json(json!({"error":{"type":"rate_limit_error","message":"test failure"}})))
                } else {
                    (StatusCode::OK, axum::Json(json!({"id":"msg_test","type":"message","role":"assistant","model":"upstream-model","content":[{"type":"text","text":"response content"}],"stop_reason":"end_turn","usage":{"input_tokens":12,"output_tokens":4}})))
                }
            }
        }));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, upstream).await.unwrap();
        });
        let db = Arc::new(Database::memory().unwrap());
        let mut catalog = db.gateway_catalog().unwrap();
        for name in ["first", "second"] {
            catalog = db
                .create_gateway_supplier(SupplierUpsert {
                    name: Some(name.into()),
                    endpoint: Some(Endpoint {
                        protocol: "anthropic".into(),
                        base_url: format!("http://{address}/{name}/v1"),
                    }),
                    models: Some(vec!["upstream-model".into()]),
                    api_key: Some("upstream-key".into()),
                    auth_field: Some("ANTHROPIC_API_KEY".into()),
                    ..Default::default()
                })
                .unwrap();
        }
        catalog.policies.push(RoutePolicy {
            group_id: None,
            id: "policy".into(),
            name: "Policy at request time".into(),
            app_id: "codex".into(),
            enabled: true,
            match_model: "client-alias".into(),
            request_model: String::new(),
            priority: 1,
            failover: true,
            candidates: catalog
                .suppliers
                .iter()
                .map(|supplier| RouteCandidate {
                    supplier_id: supplier.id.clone(),
                    model: "upstream-model".into(),
                })
                .collect(),
        });
        db.save_gateway_catalog(catalog).unwrap();
        let proxy = ProxyServer::new(
            ProxyConfig {
                listen_port: 0,
                enable_logging: true,
                ..Default::default()
            },
            db.clone(),
            None,
        );
        let info = proxy.start().await.unwrap();
        let response = loopback_test_client()
            .post(format!("http://127.0.0.1:{}/v1/responses", info.port))
            .bearer_auth(super::super::ingress::token("codex"))
            .json(&json!({"model":"client-alias","input":"hello","stream":false}))
            .send()
            .await
            .unwrap();
        let status = response.status();
        let body = response.text().await.unwrap();
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body.contains("response content"));
        let observed_calls = seen.clone();
        let seen = seen.lock().await;
        assert_eq!(seen.len(), 2);
        assert_eq!(
            seen[0],
            ("/first/v1/messages".into(), "upstream-model".into())
        );
        assert_eq!(
            seen[1],
            ("/second/v1/messages".into(), "upstream-model".into())
        );
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if db
                    .gateway_traces()
                    .unwrap()
                    .first()
                    .is_some_and(|trace| trace.outcome == "completed")
                {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let trace = db.gateway_traces().unwrap().remove(0);
        assert_eq!(trace.events[0].outcome, "rate_limit");
        let ledger = db
            .ledger_page(crate::ledger::LedgerQuery::default())
            .unwrap();
        assert_eq!(ledger.total, 1);
        assert_eq!(ledger.records[0].id, trace.id);
        let attempts = db.ledger_attempts(&trace.id).unwrap();
        assert_eq!(attempts.len(), 2);
        assert_eq!(attempts[0].state, "failed");
        assert!(attempts[0].usage.is_none());
        assert_eq!(attempts[1].state, "completed");
        assert_eq!(attempts[1].usage.as_ref().unwrap().input, 12);
        assert_eq!(attempts[1].usage.as_ref().unwrap().output, 4);
        db.save_budget(crate::ledger::Budget {
            id: String::new(),
            name: "Stop new attempts".into(),
            scope: "global".into(),
            scope_value: None,
            window: "daily".into(),
            limit_cost: None,
            limit_tokens: Some(0),
            action: "block".into(),
            enabled: true,
        })
        .unwrap();
        drop(seen);
        let response = loopback_test_client()
            .post(format!("http://127.0.0.1:{}/v1/responses", info.port))
            .bearer_auth(super::super::ingress::token("codex"))
            .json(&json!({"model":"client-alias","input":"must not reach upstream","stream":false}))
            .timeout(std::time::Duration::from_secs(5))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(response.text().await.unwrap().contains("budget_error"));
        assert_eq!(
            observed_calls.lock().await.len(),
            2,
            "budget refusal made no new upstream call"
        );
        assert_eq!(trace.events[1].supplier_name, "second");
        assert_eq!(trace.input_tokens, Some(12));
        assert_eq!(trace.output_tokens, Some(4));
        assert!(!serde_json::to_string(&trace)
            .unwrap()
            .contains("response content"));
        assert!(!serde_json::to_string(&trace)
            .unwrap()
            .contains("upstream-key"));
        proxy.stop().await.unwrap();
        server.abort();
    }
    /// 累加式应用经各自的 Chat 入口接入：令牌只开自己的命名空间，请求按应用
    /// 归属到网关轨迹，模型清单来自当前路由组。
    #[tokio::test]
    async fn additive_app_chat_ingress_routes_models_and_attributes_the_request() {
        use crate::gateway::{Endpoint, SupplierUpsert};

        let captured = Arc::new(Mutex::new(Vec::<CapturedRequest>::new()));
        let capture = captured.clone();
        let upstream = Router::new().route(
            "/v1/chat/completions",
            post(move |request: axum::extract::Request| {
                let captured = capture.clone();
                async move {
                    let (parts, body) = request.into_parts();
                    let body = axum::body::to_bytes(body, 1024 * 1024)
                        .await
                        .expect("read upstream body");
                    captured.lock().await.push(CapturedRequest {
                        path_and_query: parts
                            .uri
                            .path_and_query()
                            .map(|value| value.as_str().to_string())
                            .unwrap_or_else(|| parts.uri.path().to_string()),
                        authorization: parts
                            .headers
                            .get(header::AUTHORIZATION)
                            .and_then(|value| value.to_str().ok())
                            .map(ToString::to_string),
                        body: serde_json::from_slice(&body).expect("parse upstream body"),
                    });
                    axum::Json(json!({
                        "id": "chatcmpl-additive",
                        "object": "chat.completion",
                        "model": "glm-5",
                        "choices": [{
                            "index": 0,
                            "message": {"role": "assistant", "content": "hello from additive"},
                            "finish_reason": "stop"
                        }],
                        "usage": {"prompt_tokens": 6, "completion_tokens": 3, "total_tokens": 9}
                    }))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, upstream).await.unwrap();
        });

        let db = Arc::new(Database::memory().unwrap());
        let mut catalog = db
            .create_gateway_supplier(SupplierUpsert {
                name: Some("chat-relay".into()),
                endpoint: Some(Endpoint {
                    protocol: "openai_chat".into(),
                    base_url: format!("http://{address}/v1"),
                }),
                models: Some(vec!["glm-5".into()]),
                api_key: Some("upstream-chat-key".into()),
                auth_field: Some("OPENAI_API_KEY".into()),
                ..Default::default()
            })
            .unwrap();
        let supplier_id = catalog.suppliers[0].id.clone();
        catalog.groups.push(
            serde_json::from_value(json!({
                "id": "additive",
                "name": "Additive",
                "appIds": ["opencode"],
                "strategy": "ordered",
                "failover": false,
                "maxAttempts": 1,
                "members": [{
                    "id": "only",
                    "supplierId": supplier_id,
                    "model": "glm-5"
                }]
            }))
            .unwrap(),
        );
        let mut connection =
            crate::gateway::routing::group_policy(&catalog, "opencode", "additive", "").unwrap();
        connection.id = crate::gateway::routing::connection_id("opencode");
        catalog.policies.push(connection);
        db.save_gateway_catalog(catalog).unwrap();

        let proxy = ProxyServer::new(
            ProxyConfig {
                listen_port: 0,
                enable_logging: true,
                ..Default::default()
            },
            db.clone(),
            None,
        );
        let info = proxy.start().await.unwrap();
        let client = loopback_test_client();
        let token = super::super::ingress::token("opencode");

        let response = client
            .post(format!(
                "http://127.0.0.1:{}/opencode/v1/chat/completions",
                info.port
            ))
            .bearer_auth(token)
            .json(&json!({
                "model": "glm-5",
                "messages": [{"role": "user", "content": "hi"}]
            }))
            .send()
            .await
            .unwrap();
        let status = response.status();
        let body = response.text().await.unwrap();
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body.contains("hello from additive"));

        // 另一个应用的令牌不能借用 OpenCode 的入口。
        let denied = client
            .post(format!(
                "http://127.0.0.1:{}/openclaw/v1/chat/completions",
                info.port
            ))
            .bearer_auth(token)
            .json(&json!({"model": "glm-5", "messages": []}))
            .send()
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);

        // 模型清单一律来自当前路由组，供客户端选择器和连通性检查使用。
        let models = client
            .get(format!("http://127.0.0.1:{}/opencode/v1/models", info.port))
            .bearer_auth(token)
            .send()
            .await
            .unwrap();
        assert_eq!(models.status(), StatusCode::OK);
        let models: Value = models.json().await.unwrap();
        assert_eq!(models["data"][0]["id"], "glm-5");

        let seen = captured.lock().await;
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].path_and_query, "/v1/chat/completions");
        assert_eq!(seen[0].body["model"], "glm-5");
        assert_eq!(
            seen[0].authorization.as_deref(),
            Some("Bearer upstream-chat-key")
        );

        let trace = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if let Some(trace) = db
                    .gateway_traces()
                    .unwrap()
                    .into_iter()
                    .find(|trace| trace.outcome == "completed")
                {
                    break trace;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("gateway trace completes");
        assert_eq!(trace.app_id, "opencode");
        assert_eq!(trace.events[0].supplier_name, "chat-relay");
        assert_eq!(trace.input_tokens, Some(6));
        assert_eq!(trace.output_tokens, Some(3));

        proxy.stop().await.expect("stop test proxy");
        server.abort();
    }

    /// 路由专用应用（Command Code）经自己的入口接入路由组：模型清单、请求归属
    /// 和用量都跟着应用走，别的应用的令牌借不到这个入口。
    #[tokio::test]
    async fn local_routing_app_ingress_routes_models_and_attributes_the_request() {
        let (base_url, seen, upstream) = upstream_capture("/v1/chat/completions", || {
            axum::response::Response::builder()
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    json!({
                        "id": "chatcmpl-local",
                        "object": "chat.completion",
                        "model": "glm-5",
                        "choices": [{
                            "index": 0,
                            "message": {"role": "assistant", "content": "hello from local app"},
                            "finish_reason": "stop"
                        }],
                        "usage": {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6}
                    })
                    .to_string(),
                ))
                .unwrap()
        })
        .await;
        let (proxy, port, db) =
            seed_single_supplier_route("commandcode", "openai_chat", base_url, "OPENAI_API_KEY")
                .await;
        let client = loopback_test_client();
        let token = super::super::ingress::token("commandcode");

        let response = client
            .post(format!(
                "http://127.0.0.1:{port}/commandcode/v1/chat/completions"
            ))
            .bearer_auth(token)
            .json(&json!({
                "model": "glm-5",
                "messages": [{"role": "user", "content": "hi"}]
            }))
            .send()
            .await
            .unwrap();
        let status = response.status();
        let body = response.text().await.unwrap();
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body.contains("hello from local app"), "{body}");

        // 别的应用的令牌不能借用这个入口。
        let denied = client
            .post(format!(
                "http://127.0.0.1:{port}/commandcode/v1/chat/completions"
            ))
            .bearer_auth(super::super::ingress::token("crush"))
            .json(&json!({"model": "glm-5", "messages": []}))
            .send()
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);

        // 模型清单同样来自该应用的路由组。
        let models = client
            .get(format!("http://127.0.0.1:{port}/commandcode/v1/models"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap();
        assert_eq!(models.status(), StatusCode::OK);
        let models: Value = models.json().await.unwrap();
        assert_eq!(models["data"][0]["id"], "glm-5");

        let trace = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if let Some(trace) = db
                    .gateway_traces()
                    .unwrap()
                    .into_iter()
                    .find(|trace| trace.outcome == "completed")
                {
                    break trace;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("gateway trace completes");
        assert_eq!(trace.app_id, "commandcode");
        assert_eq!(trace.input_tokens, Some(4));
        assert_eq!(trace.output_tokens, Some(2));
        assert_eq!(seen.lock().await.len(), 1);

        proxy.stop().await.expect("stop test proxy");
        upstream.abort();
    }

    /// 起一个只服务固定路径的假上游，返回 (地址, 捕获的请求)。
    async fn upstream_capture(
        path: &'static str,
        reply: impl Fn() -> axum::response::Response + Send + Sync + Clone + 'static,
    ) -> (
        String,
        Arc<Mutex<Vec<(String, String, Value)>>>,
        tokio::task::JoinHandle<()>,
    ) {
        let seen = Arc::new(Mutex::new(Vec::<(String, String, Value)>::new()));
        let capture = seen.clone();
        let handler = move |request: axum::extract::Request| {
            let capture = capture.clone();
            let reply = reply.clone();
            async move {
                let (parts, body) = request.into_parts();
                let raw = axum::body::to_bytes(body, 1024 * 1024)
                    .await
                    .expect("read upstream body");
                capture.lock().await.push((
                    parts
                        .uri
                        .path_and_query()
                        .map(|value| value.as_str().to_string())
                        .unwrap_or_else(|| parts.uri.path().to_string()),
                    parts
                        .headers
                        .get(header::AUTHORIZATION)
                        .and_then(|value| value.to_str().ok())
                        .unwrap_or_default()
                        .to_string(),
                    serde_json::from_slice(&raw).unwrap_or(Value::Null),
                ));
                reply()
            }
        };
        let router = Router::new().route(path, post(handler));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        (format!("http://{address}/v1"), seen, server)
    }

    /// 把一家供应商接成某个应用的路由组，返回监听端口。
    async fn seed_single_supplier_route(
        app_id: &str,
        protocol: &str,
        base_url: String,
        auth_field: &str,
    ) -> (ProxyServer, u16, Arc<Database>) {
        use crate::gateway::{Endpoint, SupplierUpsert};

        let db = Arc::new(Database::memory().unwrap());
        let mut catalog = db
            .create_gateway_supplier(SupplierUpsert {
                name: Some("bridge-relay".into()),
                endpoint: Some(Endpoint {
                    protocol: protocol.into(),
                    base_url,
                }),
                models: Some(vec!["glm-5".into()]),
                api_key: Some("upstream-key".into()),
                auth_field: Some(auth_field.into()),
                ..Default::default()
            })
            .unwrap();
        let supplier_id = catalog.suppliers[0].id.clone();
        catalog.groups.push(
            serde_json::from_value(json!({
                "id": "bridge",
                "name": "Bridge",
                "appIds": [app_id],
                "strategy": "ordered",
                "failover": false,
                "maxAttempts": 1,
                "members": [{
                    "id": "only",
                    "supplierId": supplier_id,
                    "model": "glm-5"
                }]
            }))
            .unwrap(),
        );
        let mut connection =
            crate::gateway::routing::group_policy(&catalog, app_id, "bridge", "").unwrap();
        connection.id = crate::gateway::routing::connection_id(app_id);
        catalog.policies.push(connection);
        db.save_gateway_catalog(catalog).unwrap();

        let proxy = ProxyServer::new(
            ProxyConfig {
                listen_port: 0,
                enable_logging: true,
                ..Default::default()
            },
            db.clone(),
            None,
        );
        let info = proxy.start().await.unwrap();
        (proxy, info.port, db)
    }

    /// Chat 入口接 Responses 成员：请求要归一成 Responses（`/responses` +
    /// `input`），回包要转回 Chat completion。
    #[tokio::test]
    async fn chat_ingress_bridges_a_responses_supplier() {
        let (base_url, seen, upstream) = upstream_capture("/v1/responses", || {
            axum::response::Response::builder()
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    json!({
                        "id": "resp_1",
                        "object": "response",
                        "created_at": 1,
                        "model": "glm-5",
                        "status": "completed",
                        "output": [{
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": "hello from responses"}]
                        }],
                        "usage": {"input_tokens": 6, "output_tokens": 3, "total_tokens": 9}
                    })
                    .to_string(),
                ))
                .unwrap()
        })
        .await;
        let (proxy, port, db) =
            seed_single_supplier_route("pi", "openai_responses", base_url, "OPENAI_API_KEY").await;

        let response = loopback_test_client()
            .post(format!("http://127.0.0.1:{port}/pi/v1/chat/completions"))
            .bearer_auth(super::super::ingress::token("pi"))
            .json(&json!({
                "model": "glm-5",
                "messages": [{"role": "user", "content": "hi"}],
                "tools": [{"type": "function", "function": {"name": "list", "parameters": {}}}]
            }))
            .send()
            .await
            .unwrap();
        let status = response.status();
        let body: Value = response.json().await.unwrap();
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["object"], "chat.completion");
        assert_eq!(
            body["choices"][0]["message"]["content"],
            "hello from responses"
        );
        assert_eq!(body["choices"][0]["finish_reason"], "stop");

        let seen = seen.lock().await;
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].0, "/v1/responses");
        assert_eq!(seen[0].1, "Bearer upstream-key");
        assert_eq!(seen[0].2["model"], "glm-5");
        assert_eq!(seen[0].2["input"][0]["role"], "user");
        assert_eq!(seen[0].2["tools"][0]["name"], "list");
        assert!(seen[0].2.get("messages").is_none());

        let trace = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if let Some(trace) = db
                    .gateway_traces()
                    .unwrap()
                    .into_iter()
                    .find(|trace| trace.outcome == "completed")
                {
                    break trace;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("gateway trace completes");
        assert_eq!(trace.app_id, "pi");
        assert_eq!(trace.input_tokens, Some(6));
        assert_eq!(trace.output_tokens, Some(3));

        proxy.stop().await.expect("stop test proxy");
        upstream.abort();
    }

    /// Chat 入口接 Anthropic 成员：请求体要变成 Messages（system / max_tokens /
    /// tool_use），回包同样转回 Chat。
    #[tokio::test]
    async fn chat_ingress_bridges_an_anthropic_supplier() {
        let (base_url, seen, upstream) = upstream_capture("/v1/messages", || {
            axum::response::Response::builder()
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    json!({
                        "id": "msg_1",
                        "type": "message",
                        "role": "assistant",
                        "model": "claude-x",
                        "content": [{"type": "text", "text": "hello from anthropic"}],
                        "stop_reason": "end_turn",
                        "usage": {"input_tokens": 5, "output_tokens": 2}
                    })
                    .to_string(),
                ))
                .unwrap()
        })
        .await;
        let (proxy, port, _db) =
            seed_single_supplier_route("openclaw", "anthropic", base_url, "ANTHROPIC_AUTH_TOKEN")
                .await;

        let response = loopback_test_client()
            .post(format!(
                "http://127.0.0.1:{port}/openclaw/v1/chat/completions"
            ))
            .bearer_auth(super::super::ingress::token("openclaw"))
            .json(&json!({
                "model": "glm-5",
                "messages": [
                    {"role": "system", "content": "be brief"},
                    {"role": "user", "content": "hi"}
                ]
            }))
            .send()
            .await
            .unwrap();
        let status = response.status();
        let body: Value = response.json().await.unwrap();
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["object"], "chat.completion");
        assert_eq!(
            body["choices"][0]["message"]["content"],
            "hello from anthropic"
        );

        let seen = seen.lock().await;
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].0, "/v1/messages");
        assert_eq!(seen[0].2["system"][0]["text"], "be brief");
        assert!(seen[0].2["max_tokens"].as_u64().is_some());
        assert_eq!(seen[0].2["messages"][0]["role"], "user");
        assert!(seen[0].2.get("input").is_none());

        proxy.stop().await.expect("stop test proxy");
        upstream.abort();
    }

    /// Chat 入口接 Anthropic 成员的流式回包：Anthropic SSE 直接变成 Chat chunk。
    #[tokio::test]
    async fn chat_ingress_streams_an_anthropic_supplier_as_chat_chunks() {
        let (base_url, seen, upstream) = upstream_capture("/v1/messages", || {
            let sse = concat!(
                "event: message_start\n",
                "data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_s\",\"model\":\"claude-x\",\"usage\":{\"input_tokens\":4}}}\n\n",
                "event: content_block_start\n",
                "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                "event: content_block_delta\n",
                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"hello\"}}\n\n",
                "event: message_delta\n",
                "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":1}}\n\n",
                "event: message_stop\n",
                "data: {\"type\":\"message_stop\"}\n\n"
            );
            axum::response::Response::builder()
                .header(header::CONTENT_TYPE, "text/event-stream")
                .body(axum::body::Body::from(sse))
                .unwrap()
        })
        .await;
        let (proxy, port, _db) =
            seed_single_supplier_route("openclaw", "anthropic", base_url, "ANTHROPIC_AUTH_TOKEN")
                .await;

        let response = loopback_test_client()
            .post(format!(
                "http://127.0.0.1:{port}/openclaw/v1/chat/completions"
            ))
            .bearer_auth(super::super::ingress::token("openclaw"))
            .json(&json!({
                "model": "glm-5",
                "stream": true,
                "messages": [{"role":"user","content":"hi"}]
            }))
            .send()
            .await
            .unwrap();
        let status = response.status();
        let body = response.text().await.unwrap();
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body.contains("\"role\":\"assistant\""), "{body}");
        assert!(body.contains("\"content\":\"hello\""), "{body}");
        assert!(body.contains("\"finish_reason\":\"stop\""), "{body}");
        assert!(body.contains("data: [DONE]"), "{body}");

        let seen = seen.lock().await;
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].0, "/v1/messages");
        assert!(seen[0].2.get("input").is_none());

        proxy.stop().await.expect("stop test proxy");
        upstream.abort();
    }

    /// Chat 入口接 Responses 成员的流式回包：SSE 事件要逐块变成 Chat chunk。
    #[tokio::test]
    async fn chat_ingress_streams_a_responses_supplier_as_chat_chunks() {
        let (base_url, _seen, upstream) = upstream_capture("/v1/responses", || {
            let sse = concat!(
                "event: response.created\n",
                "data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_s\",\"model\":\"glm-5\",\"status\":\"in_progress\",\"output\":[]}}\n\n",
                "event: response.output_text.delta\n",
                "data: {\"type\":\"response.output_text.delta\",\"output_index\":0,\"content_index\":0,\"delta\":\"hello\"}\n\n",
                "event: response.completed\n",
                "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_s\",\"model\":\"glm-5\",\"status\":\"completed\",\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"hello\"}]}],\"usage\":{\"input_tokens\":4,\"output_tokens\":1,\"total_tokens\":5}}}\n\n"
            );
            axum::response::Response::builder()
                .header(header::CONTENT_TYPE, "text/event-stream")
                .body(axum::body::Body::from(sse))
                .unwrap()
        })
        .await;
        let (proxy, port, db) =
            seed_single_supplier_route("mcode", "openai_responses", base_url, "OPENAI_API_KEY")
                .await;

        let response = loopback_test_client()
            .post(format!("http://127.0.0.1:{port}/mcode/v1/chat/completions"))
            .bearer_auth(super::super::ingress::token("mcode"))
            .json(&json!({
                "model": "glm-5",
                "stream": true,
                "messages": [{"role": "user", "content": "hi"}]
            }))
            .send()
            .await
            .unwrap();
        let status = response.status();
        let body = response.text().await.unwrap();
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(
            body.contains("\"object\":\"chat.completion.chunk\""),
            "{body}"
        );
        assert!(body.contains("\"content\":\"hello\""), "{body}");
        // 客户端没要 usage，就不要往流里塞 usage chunk；但轨迹里的 token 仍要有。
        assert!(!body.contains("\"usage\""), "{body}");
        assert!(body.trim_end().ends_with("data: [DONE]"), "{body}");

        let trace = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if let Some(trace) = db
                    .gateway_traces()
                    .unwrap()
                    .into_iter()
                    .find(|trace| trace.outcome == "completed")
                {
                    break trace;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("gateway trace completes");
        assert_eq!(trace.app_id, "mcode");
        assert_eq!(trace.input_tokens, Some(4));
        assert_eq!(trace.output_tokens, Some(1));

        proxy.stop().await.expect("stop test proxy");
        upstream.abort();
    }

    /// 客户端要流、上游却回整包：补成一次 Chat SSE，别让客户端把 JSON 当流解析。
    #[tokio::test]
    async fn chat_ingress_synthesizes_a_stream_when_the_upstream_ignores_stream() {
        let (base_url, _seen, upstream) = upstream_capture("/v1/responses", || {
            axum::response::Response::builder()
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    json!({
                        "id": "resp_json",
                        "object": "response",
                        "created_at": 1,
                        "model": "glm-5",
                        "status": "completed",
                        "output": [{
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": "whole"}]
                        }],
                        "usage": {"input_tokens": 2, "output_tokens": 1, "total_tokens": 3}
                    })
                    .to_string(),
                ))
                .unwrap()
        })
        .await;
        let (proxy, port, _db) =
            seed_single_supplier_route("opencode", "openai_responses", base_url, "OPENAI_API_KEY")
                .await;

        let response = loopback_test_client()
            .post(format!(
                "http://127.0.0.1:{port}/opencode/v1/chat/completions"
            ))
            .bearer_auth(super::super::ingress::token("opencode"))
            .json(&json!({
                "model": "glm-5",
                "stream": true,
                "messages": [{"role": "user", "content": "hi"}]
            }))
            .send()
            .await
            .unwrap();
        let status = response.status();
        let content_type = response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_string();
        let body = response.text().await.unwrap();
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(content_type.contains("text/event-stream"), "{content_type}");
        assert!(body.contains("\"content\":\"whole\""), "{body}");
        assert!(body.contains("\"usage\""), "{body}");
        assert!(body.trim_end().ends_with("data: [DONE]"), "{body}");

        proxy.stop().await.expect("stop test proxy");
        upstream.abort();
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn shared_group_failover_preserves_paths_and_live_outlet_counts() {
        use crate::gateway::{Endpoint, RouteCandidate, RoutePolicy, SupplierUpsert};
        let seen = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
        let capture = seen.clone();
        let upstream = Router::new().route("/:supplier/v1/messages", post(move |request: axum::extract::Request| {
            let seen = capture.clone();
            async move {
                let (parts, body) = request.into_parts();
                assert!(!parts.headers.contains_key("authorization"));
                assert!(!parts.headers.contains_key("x-phi-token"));
                assert_eq!(parts.headers["x-api-key"], "upstream-key");
                let bytes = axum::body::to_bytes(body, 100_000).await.unwrap();
                let body: Value = serde_json::from_slice(&bytes).unwrap();
                seen.lock().await.push((parts.uri.path().into(), body["model"].as_str().unwrap().into()));
                if parts.uri.path().starts_with("/first/") {
                    (StatusCode::TOO_MANY_REQUESTS, axum::Json(json!({"error":{"type":"rate_limit_error","message":"test failure"}})))
                } else {
                    (StatusCode::OK, axum::Json(json!({"id":"msg_test","type":"message","role":"assistant","model":"upstream-model","content":[{"type":"text","text":"response content"}],"stop_reason":"end_turn","usage":{"input_tokens":12,"output_tokens":4}})))
                }
            }
        }));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, upstream).await.unwrap();
        });
        let db = Arc::new(Database::memory().unwrap());
        let mut catalog = db.gateway_catalog().unwrap();
        for name in ["first", "second"] {
            catalog = db
                .create_gateway_supplier(SupplierUpsert {
                    name: Some(name.into()),
                    endpoint: Some(Endpoint {
                        protocol: "anthropic".into(),
                        base_url: format!("http://{address}/{name}/v1"),
                    }),
                    models: Some(vec!["upstream-model".into()]),
                    api_key: Some("upstream-key".into()),
                    auth_field: Some("ANTHROPIC_API_KEY".into()),
                    ..Default::default()
                })
                .unwrap();
        }
        catalog.policies.push(RoutePolicy {
            group_id: None,
            id: "policy".into(),
            name: "Policy at request time".into(),
            app_id: "codex".into(),
            enabled: true,
            match_model: "client-alias".into(),
            request_model: String::new(),
            priority: 1,
            failover: true,
            candidates: catalog
                .suppliers
                .iter()
                .map(|supplier| RouteCandidate {
                    supplier_id: supplier.id.clone(),
                    model: "upstream-model".into(),
                })
                .collect(),
        });
        let group: crate::gateway::routing::RouteGroup = serde_json::from_value(json!({
            "id":"production","name":"Production","appIds":["codex"],"strategy":"ordered","failover":true,"maxAttempts":2,
            "members":catalog.suppliers.iter().enumerate().map(|(index,s)|json!({"id":format!("m-{index}"),"supplierId":s.id,"model":"upstream-model"})).collect::<Vec<_>>()
        })).unwrap();
        catalog.groups.push(group);
        catalog.policies.clear();
        db.save_gateway_catalog(catalog).unwrap();
        let proxy = ProxyServer::new(
            ProxyConfig {
                listen_port: 0,
                enable_logging: true,
                ..Default::default()
            },
            db.clone(),
            None,
        );
        let info = proxy.start().await.unwrap();
        let response = loopback_test_client()
            .post(format!("http://127.0.0.1:{}/v1/responses", info.port))
            .bearer_auth(super::super::ingress::token("codex"))
            .json(&json!({"model":"group/production","input":"hello","stream":false}))
            .send()
            .await
            .unwrap();
        let status = response.status();
        let body = response.text().await.unwrap();
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body.contains("response content"));
        let seen = seen.lock().await;
        assert_eq!(seen.len(), 2);
        assert_eq!(
            seen[0],
            ("/first/v1/messages".into(), "upstream-model".into())
        );
        assert_eq!(
            seen[1],
            ("/second/v1/messages".into(), "upstream-model".into())
        );
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if db
                    .gateway_traces()
                    .unwrap()
                    .first()
                    .is_some_and(|trace| trace.outcome == "completed")
                {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let trace = db.gateway_traces().unwrap().remove(0);
        assert_eq!(trace.events[0].outcome, "rate_limit");
        assert_eq!(trace.events[1].supplier_name, "second");
        assert_eq!(trace.input_tokens, Some(12));
        assert_eq!(trace.output_tokens, Some(4));
        assert!(!serde_json::to_string(&trace)
            .unwrap()
            .contains("response content"));
        assert!(!serde_json::to_string(&trace)
            .unwrap()
            .contains("upstream-key"));
        assert_eq!(trace.events[1].group_path, vec!["production"]);
        assert_eq!(
            trace.decision.as_ref().unwrap().groups[0].name,
            "Production"
        );
        assert!(db.gateway_runtime.active().is_empty());
        let statuses = db.gateway_runtime.statuses();
        assert_eq!(statuses.iter().map(|s| s.active).sum::<u32>(), 0);
        assert_eq!(statuses.iter().map(|s| s.requests).sum::<u64>(), 2);
        assert_eq!(statuses.iter().map(|s| s.successes).sum::<u64>(), 1);
        assert_eq!(statuses.iter().map(|s| s.failures).sum::<u64>(), 1);
        proxy.stop().await.unwrap();
        server.abort();
    }
}
