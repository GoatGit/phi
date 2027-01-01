#![allow(non_snake_case)]

use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::UpdaterExt;

/// 应用更新下载进度事件名（与前端 `src/lib/updater.ts` 保持一致）。
const UPDATE_DOWNLOAD_PROGRESS_EVENT: &str = "update-download-progress";
/// 应用更新状态变更事件名（与前端 `src/lib/updater.ts` 保持一致）。
const UPDATE_STATE_CHANGED_EVENT: &str = "update-state-changed";
/// 应用更新缓存目录名（位于 app_cache_dir 下）。
const UPDATE_CACHE_DIR_NAME: &str = "updates";
/// 下载进度事件节流间隔（毫秒）。
const UPDATE_PROGRESS_EMIT_INTERVAL_MS: u64 = 150;
/// 缓存文件名允许的最大版本字符串长度。
const MAX_VERSION_FILENAME_LEN: usize = 64;

/// 应用更新下载进度（通过 `update-download-progress` 事件发给前端）。
#[derive(Clone, serde::Serialize)]
struct UpdateDownloadProgress {
    downloaded: u64,
    total: Option<u64>,
}

/// 检查更新返回给前端的版本信息。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateInfo {
    pub current_version: String,
    pub available_version: String,
    pub notes: Option<String>,
    pub pub_date: Option<String>,
    pub is_downloaded: bool,
}

/// 应用更新状态快照（通过 `update-state-changed` 事件与 `get_app_update_state` 共享）。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStateSnapshot {
    pub status: String,
    pub version: Option<String>,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub error: Option<String>,
}

impl Default for UpdateStateSnapshot {
    fn default() -> Self {
        Self {
            status: "idle".to_string(),
            version: None,
            downloaded: 0,
            total: None,
            error: None,
        }
    }
}

struct DownloadedUpdate {
    version: String,
    update: tauri_plugin_updater::Update,
    path: PathBuf,
    sha256: [u8; 32],
    size: u64,
}

#[derive(Default)]
struct UpdaterCacheState {
    latest: Option<tauri_plugin_updater::Update>,
    downloaded: Option<DownloadedUpdate>,
    snapshot: UpdateStateSnapshot,
}

fn update_download_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn update_cancel_notify() -> &'static tokio::sync::Notify {
    static NOTIFY: OnceLock<tokio::sync::Notify> = OnceLock::new();
    NOTIFY.get_or_init(tokio::sync::Notify::new)
}

fn update_cancel_flag() -> &'static AtomicBool {
    static FLAG: AtomicBool = AtomicBool::new(false);
    &FLAG
}

fn update_cache_state() -> &'static Mutex<UpdaterCacheState> {
    static STATE: OnceLock<Mutex<UpdaterCacheState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(UpdaterCacheState::default()))
}

fn set_and_emit_update_state(app: &AppHandle, snapshot: UpdateStateSnapshot) {
    if let Ok(mut guard) = update_cache_state().lock() {
        guard.snapshot = snapshot.clone();
    }
    let _ = app.emit(UPDATE_STATE_CHANGED_EVENT, snapshot);
}

fn update_to_info(update: &tauri_plugin_updater::Update, is_downloaded: bool) -> AppUpdateInfo {
    let pub_date = update
        .raw_json
        .get("pub_date")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    AppUpdateInfo {
        current_version: update.current_version.clone(),
        available_version: update.version.clone(),
        notes: update.body.clone(),
        pub_date,
        is_downloaded,
    }
}

fn sanitize_version_for_filename(version: &str) -> String {
    let trimmed = version.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return "unknown".to_string();
    }
    let sanitized: String = trimmed
        .chars()
        .take(MAX_VERSION_FILENAME_LEN)
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '.' || ch == '-' || ch == '_' || ch == '+' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    if sanitized.is_empty() || sanitized.chars().all(|c| c == '.') {
        "unknown".to_string()
    } else {
        sanitized
    }
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        if !dir.exists() {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir)
                .map_err(|e| format!("创建更新缓存目录失败: {e}"))?;
        } else {
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
                .map_err(|e| format!("设置更新缓存目录权限失败: {e}"))?;
        }
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir).map_err(|e| format!("创建更新缓存目录失败: {e}"))?;
    }
    Ok(())
}

fn update_cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("获取应用缓存目录失败: {e}"))?;
    let dir = base.join(UPDATE_CACHE_DIR_NAME);
    ensure_private_dir(&dir)?;
    Ok(dir)
}

fn remove_other_files_in_dir(dir: &Path, keep: Option<&Path>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if let Some(keep_path) = keep {
            if path == keep_path {
                continue;
            }
        }
        if path.is_file() {
            if let Err(err) = fs::remove_file(&path) {
                log::warn!("清理旧更新缓存文件失败 ({}): {err}", path.display());
            }
        }
    }
}

fn cleanup_update_cache_dir(app: &AppHandle) {
    if let Ok(base) = app.path().app_cache_dir() {
        let dir = base.join(UPDATE_CACHE_DIR_NAME);
        if dir.is_dir() {
            remove_other_files_in_dir(&dir, None);
        }
    }
}

fn write_verified_update_file(
    dir: &Path,
    version: &str,
    bytes: &[u8],
) -> Result<(PathBuf, [u8; 32], u64), String> {
    ensure_private_dir(dir)?;
    let safe_version = sanitize_version_for_filename(version);
    let final_path = dir.join(format!("phi-update-{safe_version}.pkg"));
    let tmp_path = dir.join(format!("phi-update-{safe_version}.pkg.tmp"));

    let digest: [u8; 32] = Sha256::digest(bytes).into();
    let size = bytes.len() as u64;

    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }

    let write_res = (|| -> Result<(), String> {
        let mut file = options
            .open(&tmp_path)
            .map_err(|e| format!("打开临时更新文件失败: {e}"))?;
        file.write_all(bytes)
            .map_err(|e| format!("写入临时更新文件失败: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("同步临时更新文件失败: {e}"))?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    if let Err(err) = fs::rename(&tmp_path, &final_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("提交更新缓存文件失败: {err}"));
    }

    remove_other_files_in_dir(dir, Some(&final_path));
    Ok((final_path, digest, size))
}

fn read_and_verify_update_file(path: &Path, expected_sha256: &[u8; 32]) -> Result<Vec<u8>, String> {
    let bytes = fs::read(path).map_err(|e| format!("读取更新缓存文件失败: {e}"))?;
    let actual: [u8; 32] = Sha256::digest(&bytes).into();
    if &actual != expected_sha256 {
        let _ = fs::remove_file(path);
        return Err("更新缓存文件校验失败，将重新下载".to_string());
    }
    Ok(bytes)
}

fn should_emit_progress(
    last_emit: Option<Instant>,
    last_percent: Option<u8>,
    downloaded: u64,
    total: Option<u64>,
    now: Instant,
) -> (bool, Option<u8>) {
    let percent = total
        .filter(|t| *t > 0)
        .map(|t| ((downloaded.saturating_mul(100)) / t).min(100) as u8);
    let interval_elapsed = last_emit
        .map(|prev| {
            now.duration_since(prev) >= Duration::from_millis(UPDATE_PROGRESS_EMIT_INTERVAL_MS)
        })
        .unwrap_or(true);
    let finished = total.map(|t| t > 0 && downloaded >= t).unwrap_or(false);
    let percent_changed = percent != last_percent && percent.is_some();
    (interval_elapsed || percent_changed || finished, percent)
}

async fn download_update_bytes(
    app: &AppHandle,
    update: &tauri_plugin_updater::Update,
) -> Result<Vec<u8>, String> {
    log::info!("开始下载应用更新: {}", update.version);
    // 先注册并 enable Notify，再清空取消标志，避免 cancel 落在窗口内丢失唤醒
    let cancel_notified = update_cancel_notify().notified();
    tokio::pin!(cancel_notified);
    cancel_notified.as_mut().enable();
    update_cancel_flag().store(false, Ordering::SeqCst);
    let version = update.version.clone();
    let progress_handle = app.clone();
    let state_handle = app.clone();
    let throttle = Arc::new(Mutex::new((None::<Instant>, None::<u8>, 0_u64)));
    let throttle_cb = Arc::clone(&throttle);

    set_and_emit_update_state(
        app,
        UpdateStateSnapshot {
            status: "downloading".to_string(),
            version: Some(version.clone()),
            downloaded: 0,
            total: None,
            error: None,
        },
    );

    let download_fut = update.download(
        move |chunk_len, content_len| {
            let (should_emit, downloaded) = {
                let Ok(mut guard) = throttle_cb.lock() else {
                    return;
                };
                guard.2 = guard.2.saturating_add(chunk_len as u64);
                let now = Instant::now();
                let (emit, pct) = should_emit_progress(guard.0, guard.1, guard.2, content_len, now);
                if emit {
                    guard.0 = Some(now);
                    guard.1 = pct;
                }
                (emit, guard.2)
            };

            if should_emit {
                let _ = progress_handle.emit(
                    UPDATE_DOWNLOAD_PROGRESS_EVENT,
                    UpdateDownloadProgress {
                        downloaded,
                        total: content_len,
                    },
                );
                let snapshot = UpdateStateSnapshot {
                    status: "downloading".to_string(),
                    version: Some(version.clone()),
                    downloaded,
                    total: content_len,
                    error: None,
                };
                set_and_emit_update_state(&state_handle, snapshot);
            }
        },
        || {},
    );

    let bytes = tokio::select! {
        res = download_fut => res.map_err(|e| format!("下载更新失败: {e}"))?,
        _ = &mut cancel_notified => {
            return Err("download_cancelled".to_string());
        }
    };

    if update_cancel_flag().load(Ordering::SeqCst) {
        return Err("download_cancelled".to_string());
    }

    Ok(bytes)
}

const DEFAULT_UPDATE_CHECK_TIMEOUT_MS: u64 = 30_000;

async fn check_update_from_endpoint(
    app: &AppHandle,
    timeout_ms: Option<u64>,
) -> Result<Option<tauri_plugin_updater::Update>, String> {
    let updater = app
        .updater_builder()
        .timeout(Duration::from_millis(
            timeout_ms
                .filter(|ms| *ms > 0)
                .unwrap_or(DEFAULT_UPDATE_CHECK_TIMEOUT_MS),
        ))
        .build()
        .map_err(|e| format!("初始化更新器失败: {e}"))?;
    updater
        .check()
        .await
        .map_err(|e| format!("检查更新失败: {e}"))
}

fn merge_settings_for_save(
    mut incoming: crate::settings::AppSettings,
    existing: &crate::settings::AppSettings,
) -> crate::settings::AppSettings {
    // local_migrations 是纯后端状态（迁移完成标记），前端没有合法的修改场景，
    // 无条件取现有值。若按 incoming 透传：后端清掉 marker（如关闭统一会话
    // 开关）后、前端 query 缓存刷新前的一次全量保存会把旧 marker 重放回来，
    // 重新开启时被"复活"的标记挡住而漏迁。
    incoming.local_migrations = existing.local_migrations.clone();
    // 客户端地址只经 set_proxy_client_host 保存（它还要重写客户端）；全量保存带的是前端
    // 缓存里的旧值，透传会把刚保存的地址冲掉。
    incoming.proxy_client_host = existing.proxy_client_host.clone();
    incoming
}

/// 获取设置
#[tauri::command]
pub async fn get_settings() -> Result<crate::settings::AppSettings, String> {
    Ok(crate::settings::get_settings_for_frontend())
}

/// 保存设置
#[tauri::command]
pub async fn save_settings(
    state: tauri::State<'_, crate::store::AppState>,
    settings: crate::settings::AppSettings,
) -> Result<bool, String> {
    let existing = crate::settings::get_settings();
    let merged = merge_settings_for_save(settings, &existing);
    let unify_codex_changed =
        merged.unify_codex_session_history != existing.unify_codex_session_history;
    let unify_codex_enabled = merged.unify_codex_session_history;
    let classic_subagents_changed =
        merged.codex_stack_classic_subagents != existing.codex_stack_classic_subagents;
    crate::settings::update_settings(merged).map_err(|e| e.to_string())?;

    // 经典子 agent 开关只影响 Stack 模式下的合并目录：立即重写，失败时回滚设置，
    // 免得界面显示已打开、客户端还是旧目录。
    if classic_subagents_changed {
        if let Err(err) = crate::mode::controller::resync_codex_stack_catalog(state.inner()).await {
            log::warn!("经典子 agent 开关变更后重写 Codex 模型目录失败，回滚设置: {err}");
            let mut rollback = crate::settings::get_settings();
            rollback.codex_stack_classic_subagents = existing.codex_stack_classic_subagents;
            if let Err(rollback_err) = crate::settings::update_settings(rollback) {
                log::error!("回滚经典子 agent 开关失败: {rollback_err}");
            }
            return Err(format!(
                "子 agent 开关未生效（Codex 模型目录重写失败） (The sub-agent setting did not take effect: rewriting the Codex model catalog failed): {err}"
            ));
        }
    }

    // 统一会话开关变更时立即重写当前官方 Codex 供应商的 live 配置，
    // 不必等下一次切换才生效。
    if unify_codex_changed {
        // live 重写失败时回滚设置并把保存整体报失败：若设置保持已切换状态，
        // live 仍跑旧桶，后续的历史迁移/还原会让会话再次分裂（开启=历史
        // 迁走而新会话仍写 openai 桶；关闭=会话还原而 live 仍写 custom）。
        // 报错让前端 saved=false 短路还原；回滚是整次保存的事务语义
        // （本开关的保存只携带开关相关字段）。
        if let Err(err) =
            crate::services::provider::reapply_current_codex_official_live(state.inner())
        {
            log::warn!("统一 Codex 会话历史开关变更后重写 live 配置失败，回滚设置: {err}");
            if let Err(rollback_err) = crate::settings::update_settings(existing) {
                log::error!("回滚统一会话开关设置失败: {rollback_err}");
            }
            return Err(format!(
                "统一 Codex 会话历史开关未生效（live 配置重写失败）: {err}"
            ));
        }

        if unify_codex_enabled {
            // 后台执行存量迁移（openai 桶 → custom 桶；仅当用户勾选了迁入既有
            // 会话，函数内部自门控）。大会话目录可能要读数秒，不能阻塞设置保存；
            // 失败时不写完成标记，下次启动自动重试。
            tauri::async_runtime::spawn_blocking(|| {
                match crate::codex_history_migration::maybe_migrate_codex_official_history_to_unified_bucket() {
                    Ok(outcome) => {
                        if let Some(reason) = outcome.skipped_reason {
                            log::debug!("○ Codex official history unify migration skipped: {reason}");
                        } else {
                            log::info!(
                                "✓ Codex official history unify migration completed: jsonl_files={}, state_rows={}",
                                outcome.migrated_jsonl_files,
                                outcome.migrated_state_rows
                            );
                        }
                    }
                    Err(e) => {
                        log::warn!("✗ Codex official history unify migration failed: {e}");
                    }
                }
            });
        } else {
            // 清除标记与迁移意愿，让重新开启并再次勾选时能补迁
            // 关闭期间落入 openai 桶的官方会话。
            if let Err(err) = crate::settings::clear_codex_official_history_unify_migration() {
                log::warn!("清除统一会话迁移标记失败: {err}");
            }
            if let Err(err) = crate::settings::clear_codex_unify_migrate_existing() {
                log::warn!("清除统一会话迁移意愿失败: {err}");
            }
        }
    }
    Ok(true)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexUnifyHistoryRestoreResult {
    pub restored_jsonl_files: usize,
    pub restored_state_rows: usize,
    /// 还原被跳过的原因（如当前目录没有账本），前端据此提示而非报"成功 0 项"。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped_reason: Option<String>,
}

/// 是否存在统一会话开关的迁移备份（决定关闭弹窗里是否显示"恢复备份"勾选）。
#[tauri::command]
pub async fn has_codex_unify_history_backup() -> Result<bool, String> {
    Ok(crate::codex_history_migration::has_codex_official_history_unify_backup())
}

/// Codex 的 `config.toml` 是不是用 `[features] multi_agent_v2` 强制了新版子 agent 工具
/// （这时「经典子 agent 工具」开关不生效，界面上提示）。
#[tauri::command]
pub async fn codex_forces_multi_agent_v2() -> Result<bool, String> {
    let text = crate::codex_config::read_codex_config_text().map_err(|e| e.to_string())?;
    Ok(crate::codex_config::codex_config_forces_multi_agent_v2(
        &text,
    ))
}

/// Codex 会话压缩开关（`[features] local_thread_store_compression`）当前是否开启。
#[tauri::command]
pub async fn get_codex_session_compression() -> Result<bool, String> {
    crate::services::codex_session_compression::is_enabled().map_err(|e| e.to_string())
}

/// 开关 Codex 会话压缩，返回写入后的状态。
#[tauri::command]
pub async fn set_codex_session_compression(
    state: tauri::State<'_, crate::store::AppState>,
    enabled: bool,
) -> Result<bool, String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::services::codex_session_compression::set_enabled(&db, enabled)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

/// Codex 会话目录（sessions + archived_sessions）当前占用的字节数。
#[tauri::command]
pub async fn get_codex_sessions_disk_usage() -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(
        crate::services::codex_session_compression::sessions_disk_usage,
    )
    .await
    .map_err(|e| e.to_string())
}

/// 按迁移备份账本把当时迁入共享桶的官方会话还原回 "openai" 桶。
/// 由关闭统一会话开关的确认弹窗触发；幂等，可安全重试。
#[tauri::command]
pub async fn restore_codex_unified_history() -> Result<CodexUnifyHistoryRestoreResult, String> {
    let outcome = tauri::async_runtime::spawn_blocking(|| {
        crate::codex_history_migration::restore_codex_official_history_from_backups()
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;

    if let Some(reason) = &outcome.skipped_reason {
        log::debug!("○ Codex official history restore skipped: {reason}");
    } else {
        log::info!(
            "✓ Codex official history restored from backups: jsonl_files={}, state_rows={}",
            outcome.restored_jsonl_files,
            outcome.restored_state_rows
        );
    }

    Ok(CodexUnifyHistoryRestoreResult {
        restored_jsonl_files: outcome.restored_jsonl_files,
        restored_state_rows: outcome.restored_state_rows,
        skipped_reason: outcome.skipped_reason,
    })
}

/// 重启应用程序（当 app_config_dir 变更后使用）
#[tauri::command]
pub async fn restart_app(app: AppHandle) -> Result<bool, String> {
    if !crate::terminal::prepare_restart(&app).await? {
        return Ok(false);
    }
    crate::save_window_state_before_exit(&app);

    // 在后台延迟重启，让函数有时间返回响应
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
        // 本命令用于 app_config_dir 变更后的重启：新实例会切到新数据库，拿不到
        // 旧库里的 Live 备份，无法恢复被接管的 Live 配置。因此必须趁旧实例的
        // 事件循环仍存活，在这里同步完成恢复（保留代理状态，新实例启动时自动
        // 重新接管）。
        crate::cleanup_before_exit(&app).await;
        // 与自更新共用 restart_process，而不是 app.restart()：macOS 上经
        // LaunchServices 启动，新窗口才能回到前台。
        crate::restart_process(&app);
    });
    Ok(true)
}

/// 取消正在进行的应用更新后台下载。
#[tauri::command]
pub async fn cancel_app_update(app: AppHandle) -> Result<bool, String> {
    update_cancel_flag().store(true, Ordering::SeqCst);
    update_cancel_notify().notify_waiters();
    let version = update_cache_state()
        .lock()
        .ok()
        .and_then(|g| g.latest.as_ref().map(|u| u.version.clone()));
    set_and_emit_update_state(
        &app,
        UpdateStateSnapshot {
            status: if version.is_some() {
                "available".to_string()
            } else {
                "idle".to_string()
            },
            version,
            downloaded: 0,
            total: None,
            error: None,
        },
    );
    Ok(true)
}

/// 获取当前更新器状态快照（供前端重挂/刷新同步）。
#[tauri::command]
pub async fn get_app_update_state() -> Result<UpdateStateSnapshot, String> {
    let snapshot = update_cache_state()
        .lock()
        .map_err(|_| "更新状态锁不可用".to_string())?
        .snapshot
        .clone();
    Ok(snapshot)
}

/// 检查是否有可用的应用更新，返回完整更新信息（含是否已在后台下载完成）。
#[tauri::command]
pub async fn check_app_update(
    app: AppHandle,
    timeout_ms: Option<u64>,
) -> Result<Option<AppUpdateInfo>, String> {
    let maybe_update = check_update_from_endpoint(&app, timeout_ms).await?;
    let Some(update) = maybe_update else {
        if let Ok(mut guard) = update_cache_state().lock() {
            guard.latest = None;
            guard.downloaded = None;
        }
        cleanup_update_cache_dir(&app);
        set_and_emit_update_state(&app, UpdateStateSnapshot::default());
        return Ok(None);
    };

    let (is_downloaded, size) =
        {
            let Ok(mut guard) = update_cache_state().lock() else {
                return Err("更新状态锁不可用".to_string());
            };
            let cached = guard
                .downloaded
                .as_ref()
                .filter(|entry| entry.version == update.version && entry.path.is_file())
                .map(|entry| entry.size);
            guard.latest = Some(update.clone());
            match cached {
                Some(sz) => (true, sz),
                None => {
                    if guard.downloaded.as_ref().is_some_and(|entry| {
                        entry.version != update.version || !entry.path.is_file()
                    }) {
                        guard.downloaded = None;
                    }
                    (false, 0)
                }
            }
        };

    let current_status = update_cache_state()
        .lock()
        .ok()
        .map(|g| g.snapshot.status.clone())
        .unwrap_or_default();
    if current_status != "downloading" {
        if is_downloaded {
            set_and_emit_update_state(
                &app,
                UpdateStateSnapshot {
                    status: "ready".to_string(),
                    version: Some(update.version.clone()),
                    downloaded: size,
                    total: Some(size),
                    error: None,
                },
            );
        } else {
            set_and_emit_update_state(
                &app,
                UpdateStateSnapshot {
                    status: "available".to_string(),
                    version: Some(update.version.clone()),
                    downloaded: 0,
                    total: None,
                    error: None,
                },
            );
        }
    }

    Ok(Some(update_to_info(&update, is_downloaded)))
}

/// 在后台下载并校验更新包，落盘到应用缓存目录后释放内存。
/// 并发调用会串行复用同一个下载锁，避免重复下载。
#[tauri::command]
pub async fn download_app_update(
    app: AppHandle,
    expected_version: Option<String>,
) -> Result<Option<AppUpdateInfo>, String> {
    if crate::commands::misc::is_portable_binary().unwrap_or(false) {
        log::info!("便携版模式跳过后台自动下载更新");
        return Err("便携版不支持应用内自动更新".to_string());
    }

    let _guard = update_download_lock().lock().await;

    // 1. 已有对应版本的已校验缓存文件，直接返回 ready
    let existing_ready = {
        let cache = update_cache_state()
            .lock()
            .map_err(|_| "更新状态锁不可用".to_string())?;
        cache
            .downloaded
            .as_ref()
            .filter(|entry| {
                entry.path.is_file()
                    && expected_version
                        .as_deref()
                        .map(|v| v == entry.version)
                        .unwrap_or(true)
            })
            .map(|entry| (update_to_info(&entry.update, true), entry.size))
    };
    if let Some((info, size)) = existing_ready {
        set_and_emit_update_state(
            &app,
            UpdateStateSnapshot {
                status: "ready".to_string(),
                version: Some(info.available_version.clone()),
                downloaded: size,
                total: Some(size),
                error: None,
            },
        );
        return Ok(Some(info));
    }

    // 2. 优先复用最近一次 check 返回的 Update 句柄；没有或版本不符再请求远端
    let cached_latest = {
        let cache = update_cache_state()
            .lock()
            .map_err(|_| "更新状态锁不可用".to_string())?;
        cache.latest.as_ref().and_then(|u| {
            if expected_version
                .as_deref()
                .map(|v| v == u.version)
                .unwrap_or(true)
            {
                Some(u.clone())
            } else {
                None
            }
        })
    };

    let update = match cached_latest {
        Some(u) => u,
        None => match check_update_from_endpoint(&app, None).await {
            Ok(Some(u)) => u,
            Ok(None) => {
                if let Ok(mut guard) = update_cache_state().lock() {
                    guard.latest = None;
                    guard.downloaded = None;
                }
                cleanup_update_cache_dir(&app);
                set_and_emit_update_state(&app, UpdateStateSnapshot::default());
                return Ok(None);
            }
            Err(err) => {
                set_and_emit_update_state(
                    &app,
                    UpdateStateSnapshot {
                        status: "error".to_string(),
                        version: expected_version,
                        downloaded: 0,
                        total: None,
                        error: Some(err.clone()),
                    },
                );
                return Err(err);
            }
        },
    };

    let version = update.version.clone();
    let bytes = match download_update_bytes(&app, &update).await {
        Ok(b) => b,
        Err(err) if err == "download_cancelled" => {
            log::info!("应用更新下载已由用户取消 (v{version})");
            set_and_emit_update_state(
                &app,
                UpdateStateSnapshot {
                    status: "available".to_string(),
                    version: Some(version),
                    downloaded: 0,
                    total: None,
                    error: None,
                },
            );
            return Ok(None);
        }
        Err(err) => {
            log::warn!("后台下载应用更新失败 (v{version}): {err}");
            set_and_emit_update_state(
                &app,
                UpdateStateSnapshot {
                    status: "error".to_string(),
                    version: Some(version),
                    downloaded: 0,
                    total: None,
                    error: Some(err.clone()),
                },
            );
            return Err(err);
        }
    };

    let cache_dir = update_cache_dir(&app)?;
    let (path, sha256, size) = match write_verified_update_file(&cache_dir, &version, &bytes) {
        Ok(res) => res,
        Err(err) => {
            log::warn!("缓存应用更新包失败 (v{version}): {err}");
            set_and_emit_update_state(
                &app,
                UpdateStateSnapshot {
                    status: "error".to_string(),
                    version: Some(version),
                    downloaded: 0,
                    total: None,
                    error: Some(err.clone()),
                },
            );
            return Err(err);
        }
    };
    drop(bytes);

    let info = update_to_info(&update, true);
    if let Ok(mut guard) = update_cache_state().lock() {
        guard.latest = Some(update.clone());
        guard.downloaded = Some(DownloadedUpdate {
            version: version.clone(),
            update,
            path,
            sha256,
            size,
        });
    }

    log::info!("应用更新下载并校验完成: v{version} ({size} bytes)");
    // 若主窗口不在前台或已隐藏，发送一次系统原生通知提醒用户
    let should_notify = app
        .get_webview_window("main")
        .map(|w| !w.is_focused().unwrap_or(true) || !w.is_visible().unwrap_or(true))
        .unwrap_or(true);
    if should_notify {
        use tauri_plugin_notification::NotificationExt;
        let _ = app
            .notification()
            .builder()
            .title("PHI 更新已就绪")
            .body(format!(
                "新版本 v{version} 已在后台下载完成，重启即可安装。"
            ))
            .show();
    }
    set_and_emit_update_state(
        &app,
        UpdateStateSnapshot {
            status: "ready".to_string(),
            version: Some(version),
            downloaded: size,
            total: Some(size),
            error: None,
        },
    );
    Ok(Some(info))
}

/// 下载（或复用后台已校验的缓存包）并安装应用更新，然后由后端直接重启应用。
///
/// macOS 更新会原地替换 `.app` bundle。如果先返回前端、再让旧 WebView 调
/// `process.relaunch()`，旧进程可能已经处在 bundle 被替换后的不稳定窗口期。
/// 这里把退出清理、安装和重启串在同一个后端流程中，避免依赖旧前端继续执行。
#[tauri::command]
pub async fn install_update_and_restart(app: AppHandle) -> Result<bool, String> {
    if crate::commands::misc::is_portable_binary().unwrap_or(false) {
        return Err("便携版不支持应用内自动更新，请手动下载替换。".to_string());
    }

    let _guard = update_download_lock().lock().await;

    // 1. 优先复用后台已下载并经 minisign + SHA-256 校验的本地缓存
    let cached_entry = {
        let cache = update_cache_state()
            .lock()
            .map_err(|_| "更新状态锁不可用".to_string())?;
        cache.downloaded.as_ref().map(|entry| {
            (
                entry.version.clone(),
                entry.update.clone(),
                entry.path.clone(),
                entry.sha256,
            )
        })
    };

    let (update, bytes) = match cached_entry {
        Some((version, update, path, sha256)) => {
            match read_and_verify_update_file(&path, &sha256) {
                Ok(bytes) => {
                    log::info!(
                        "复用已下载的应用更新缓存: v{version} ({} bytes)",
                        bytes.len()
                    );
                    (update, bytes)
                }
                Err(err) => {
                    log::warn!("已缓存更新包不可用，回退为重新下载: {err}");
                    if let Ok(mut cache) = update_cache_state().lock() {
                        cache.downloaded = None;
                    }
                    let Some(fresh) = check_update_from_endpoint(&app, None).await? else {
                        return Ok(false);
                    };
                    let bytes = download_update_bytes(&app, &fresh).await?;
                    (fresh, bytes)
                }
            }
        }
        None => {
            let Some(fresh) = check_update_from_endpoint(&app, None).await? else {
                return Ok(false);
            };
            let bytes = download_update_bytes(&app, &fresh).await?;
            (fresh, bytes)
        }
    };

    let version = update.version.clone();
    log::info!("开始安装应用更新: {version}");
    set_and_emit_update_state(
        &app,
        UpdateStateSnapshot {
            status: "installing".to_string(),
            version: Some(version.clone()),
            downloaded: bytes.len() as u64,
            total: Some(bytes.len() as u64),
            error: None,
        },
    );

    #[cfg(target_os = "windows")]
    {
        // Windows updater 会在 install() 内启动安装器并直接退出当前进程
        // （插件内部 std::process::exit(0)，绕过 TrayIcon::drop、不发
        // NIM_DELETE，会残留死图标——与托盘"退出"路径相同的问题）。
        // 因此清理只能放在 install 前执行，且必须显式移除托盘图标。
        crate::save_window_state_before_exit(&app);
        crate::cleanup_before_exit(&app).await;
        crate::remove_tray_icon_before_exit(&app);
        crate::destroy_single_instance_lock(&app);
        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
        if let Err(e) = update.install(bytes) {
            let msg = format!(
                "Windows 更新安装失败: {e}。已执行退出前清理，代理或 Live 接管可能已暂停；请重启应用或重新开启代理后再试。"
            );
            set_and_emit_update_state(
                &app,
                UpdateStateSnapshot {
                    status: "error".to_string(),
                    version: Some(version),
                    downloaded: 0,
                    total: None,
                    error: Some(msg.clone()),
                },
            );
            return Err(msg);
        }
        Ok(true)
    }

    #[cfg(not(target_os = "windows"))]
    {
        // macOS/Linux install() 会返回；先安装，避免安装失败时误停代理/撤回接管。
        if let Err(e) = update.install(bytes) {
            let msg = format!("安装更新失败: {e}");
            set_and_emit_update_state(
                &app,
                UpdateStateSnapshot {
                    status: "error".to_string(),
                    version: Some(version),
                    downloaded: 0,
                    total: None,
                    error: Some(msg.clone()),
                },
            );
            return Err(msg);
        }

        if !crate::terminal::prepare_restart(&app).await? {
            return Ok(false);
        }

        crate::save_window_state_before_exit(&app);
        crate::cleanup_before_exit(&app).await;

        log::info!("应用更新安装完成，正在重启应用");
        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
        crate::restart_process(&app);
    }
}

/// 检查是否有可用的应用更新，返回可用的新版本号（无更新时返回 None）。
///
/// 数据库版本过新的恢复界面用它判断：升级应用能否解决问题。若返回 None，说明
/// 已是最新版本，但数据库仍不兼容（通常由第三方客户端或更高版本创建），应提示用户
/// 升级无法解决，而不是让其反复尝试。
#[tauri::command]
pub async fn check_app_update_available(app: AppHandle) -> Result<Option<String>, String> {
    Ok(check_app_update(app, None)
        .await?
        .map(|info| info.available_version))
}

/// 获取 app_config_dir 覆盖配置 (从 Store)
#[tauri::command]
pub async fn get_app_config_dir_override(app: AppHandle) -> Result<Option<String>, String> {
    Ok(crate::app_store::refresh_app_config_dir_override(&app)
        .map(|p| p.to_string_lossy().to_string()))
}

/// 设置 app_config_dir 覆盖配置 (到 Store)
#[tauri::command]
pub async fn set_app_config_dir_override(
    app: AppHandle,
    path: Option<String>,
) -> Result<bool, String> {
    crate::app_store::set_app_config_dir_to_store(&app, path.as_deref())?;
    Ok(true)
}

/// 设置开机自启
#[tauri::command]
pub async fn set_auto_launch(enabled: bool) -> Result<bool, String> {
    if enabled {
        crate::auto_launch::enable_auto_launch().map_err(|e| format!("启用开机自启失败: {e}"))?;
    } else {
        crate::auto_launch::disable_auto_launch().map_err(|e| format!("禁用开机自启失败: {e}"))?;
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::merge_settings_for_save;
    use crate::settings::{
        AppSettings, CodexOfficialHistoryUnifyMigration, CodexProviderTemplateMigration,
        CodexThirdPartyHistoryProviderBucketMigration, LocalMigrations,
    };

    #[test]
    fn save_settings_should_keep_the_existing_proxy_client_host() {
        let existing = AppSettings {
            proxy_client_host: Some("172.25.144.1".to_string()),
            ..AppSettings::default()
        };

        let merged = merge_settings_for_save(AppSettings::default(), &existing);

        assert_eq!(merged.proxy_client_host.as_deref(), Some("172.25.144.1"));
    }

    #[test]
    fn save_settings_should_preserve_local_migrations_when_payload_omits_it() {
        let existing = AppSettings {
            local_migrations: Some(LocalMigrations {
                codex_third_party_history_provider_bucket_v1: Some(
                    CodexThirdPartyHistoryProviderBucketMigration {
                        completed_at: "2026-05-20T00:00:00Z".to_string(),
                        target_provider_id: "custom".to_string(),
                        source_provider_ids: vec!["rightcode".to_string()],
                        migrated_jsonl_files: 2,
                        migrated_state_rows: 3,
                        scanned_history_files: true,
                    },
                ),
                codex_provider_template_v1: Some(CodexProviderTemplateMigration {
                    completed_at: "2026-05-20T00:01:00Z".to_string(),
                    migrated_provider_ids: vec!["legacy".to_string()],
                }),
                codex_official_history_unify_v1: Some(CodexOfficialHistoryUnifyMigration {
                    completed_at: "2026-06-12T00:00:00Z".to_string(),
                    target_provider_id: "custom".to_string(),
                    migrated_jsonl_files: 5,
                    migrated_state_rows: 7,
                    codex_config_dir: None,
                }),
            }),
            ..AppSettings::default()
        };

        let incoming = AppSettings::default();
        let merged = merge_settings_for_save(incoming, &existing);

        let migration = merged
            .local_migrations
            .as_ref()
            .and_then(|migrations| {
                migrations
                    .codex_third_party_history_provider_bucket_v1
                    .as_ref()
            })
            .expect("local migration marker should be preserved");
        assert_eq!(migration.target_provider_id, "custom");
        assert_eq!(migration.migrated_jsonl_files, 2);
        assert_eq!(migration.migrated_state_rows, 3);

        let template_migration = merged
            .local_migrations
            .as_ref()
            .and_then(|migrations| migrations.codex_provider_template_v1.as_ref())
            .expect("template migration marker should be preserved");
        assert_eq!(
            template_migration.migrated_provider_ids,
            vec!["legacy".to_string()]
        );

        let unify_migration = merged
            .local_migrations
            .as_ref()
            .and_then(|migrations| migrations.codex_official_history_unify_v1.as_ref())
            .expect("official unify migration marker should be preserved");
        assert_eq!(unify_migration.migrated_jsonl_files, 5);
        assert_eq!(unify_migration.migrated_state_rows, 7);
    }

    /// incoming 带有 local_migrations（哪怕是空的）也不能覆盖后端维护的标记。
    #[test]
    fn save_settings_should_keep_backend_migration_markers_over_incoming() {
        let existing = AppSettings {
            local_migrations: Some(LocalMigrations {
                codex_third_party_history_provider_bucket_v1: None,
                codex_provider_template_v1: None,
                codex_official_history_unify_v1: Some(CodexOfficialHistoryUnifyMigration {
                    completed_at: "2026-06-12T00:00:00Z".to_string(),
                    target_provider_id: "custom".to_string(),
                    migrated_jsonl_files: 1,
                    migrated_state_rows: 2,
                    codex_config_dir: None,
                }),
            }),
            ..AppSettings::default()
        };

        let incoming = AppSettings {
            local_migrations: Some(LocalMigrations::default()),
            ..AppSettings::default()
        };
        let merged = merge_settings_for_save(incoming, &existing);

        assert!(merged
            .local_migrations
            .as_ref()
            .and_then(|migrations| migrations.codex_official_history_unify_v1.as_ref())
            .is_some());
    }

    /// 后端清掉 marker 后（如关闭统一会话开关）、前端缓存刷新前的全量保存
    /// 会携带旧 marker；merge 必须忽略它，否则被"复活"的标记会让重新开启
    /// 时误判已迁移而漏迁。
    #[test]
    fn save_settings_should_ignore_stale_incoming_migration_markers() {
        let existing = AppSettings::default();

        let incoming = AppSettings {
            local_migrations: Some(LocalMigrations {
                codex_official_history_unify_v1: Some(CodexOfficialHistoryUnifyMigration {
                    completed_at: "2026-06-12T00:00:00Z".to_string(),
                    target_provider_id: "custom".to_string(),
                    migrated_jsonl_files: 1,
                    migrated_state_rows: 2,
                    codex_config_dir: None,
                }),
                ..LocalMigrations::default()
            }),
            ..AppSettings::default()
        };
        let merged = merge_settings_for_save(incoming, &existing);

        assert!(merged.local_migrations.is_none());
    }
}

/// 获取开机自启状态
#[tauri::command]
pub async fn get_auto_launch_status() -> Result<bool, String> {
    crate::auto_launch::is_auto_launch_enabled().map_err(|e| format!("获取开机自启状态失败: {e}"))
}

/// 获取整流器配置
#[tauri::command]
pub async fn get_rectifier_config(
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::proxy::types::RectifierConfig, String> {
    state.db.get_rectifier_config().map_err(|e| e.to_string())
}

/// 设置整流器配置
#[tauri::command]
pub async fn set_rectifier_config(
    state: tauri::State<'_, crate::AppState>,
    config: crate::proxy::types::RectifierConfig,
) -> Result<bool, String> {
    state
        .db
        .set_rectifier_config(&config)
        .map_err(|e| e.to_string())?;
    Ok(true)
}

/// 获取优化器配置
#[tauri::command]
pub async fn get_optimizer_config(
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::proxy::types::OptimizerConfig, String> {
    state.db.get_optimizer_config().map_err(|e| e.to_string())
}

/// 设置优化器配置
#[tauri::command]
pub async fn set_optimizer_config(
    state: tauri::State<'_, crate::AppState>,
    config: crate::proxy::types::OptimizerConfig,
) -> Result<bool, String> {
    state
        .db
        .set_optimizer_config(&config)
        .map_err(|e| e.to_string())?;
    Ok(true)
}

/// 获取 Copilot 优化器配置
#[tauri::command]
pub async fn get_copilot_optimizer_config(
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::proxy::types::CopilotOptimizerConfig, String> {
    state
        .db
        .get_copilot_optimizer_config()
        .map_err(|e| e.to_string())
}

/// 设置 Copilot 优化器配置
#[tauri::command]
pub async fn set_copilot_optimizer_config(
    state: tauri::State<'_, crate::AppState>,
    config: crate::proxy::types::CopilotOptimizerConfig,
) -> Result<bool, String> {
    state
        .db
        .set_copilot_optimizer_config(&config)
        .map_err(|e| e.to_string())?;
    Ok(true)
}

/// 获取日志配置
#[tauri::command]
pub async fn get_log_config(
    state: tauri::State<'_, crate::AppState>,
) -> Result<crate::proxy::types::LogConfig, String> {
    state.db.get_log_config().map_err(|e| e.to_string())
}

/// 设置日志配置
#[tauri::command]
pub async fn set_log_config(
    state: tauri::State<'_, crate::AppState>,
    config: crate::proxy::types::LogConfig,
) -> Result<bool, String> {
    state
        .db
        .set_log_config(&config)
        .map_err(|e| e.to_string())?;
    log::set_max_level(config.to_level_filter());
    log::info!(
        "日志配置已更新: enabled={}, level={}",
        config.enabled,
        config.level
    );
    Ok(true)
}

#[cfg(test)]
mod updater_tests {
    use super::*;

    #[test]
    fn sanitize_version_blocks_path_traversal_and_truncates() {
        assert_eq!(sanitize_version_for_filename("2.1.0"), "2.1.0");
        assert_eq!(
            sanitize_version_for_filename("2.1.0-beta.1+build.2"),
            "2.1.0-beta.1+build.2"
        );
        assert_eq!(sanitize_version_for_filename(""), "unknown");
        assert_eq!(sanitize_version_for_filename(".."), "unknown");
        assert_eq!(
            sanitize_version_for_filename("../evil/../../pkg"),
            ".._evil_.._.._pkg"
        );
        let long = "1".repeat(200);
        assert_eq!(
            sanitize_version_for_filename(&long).len(),
            MAX_VERSION_FILENAME_LEN
        );
    }

    #[test]
    fn cache_file_write_verify_cleanup_and_tamper_detection() {
        let dir = tempfile::tempdir().expect("tempdir");
        let cache_dir = dir.path().join("updates");

        let (old_path, _, _) =
            write_verified_update_file(&cache_dir, "2.0.1", b"old-package").expect("write old");
        assert!(old_path.is_file());

        let payload = b"verified-installer-bytes-2.1.0";
        let (path, digest, size) =
            write_verified_update_file(&cache_dir, "2.1.0", payload).expect("write new");
        assert_eq!(size, payload.len() as u64);
        assert!(path.is_file());
        assert!(!old_path.exists(), "stale update cache should be removed");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let file_mode = fs::metadata(&path).expect("meta").permissions().mode() & 0o777;
            assert_eq!(file_mode, 0o600);
            let dir_mode = fs::metadata(&cache_dir)
                .expect("dir meta")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700);
        }

        let loaded = read_and_verify_update_file(&path, &digest).expect("verify intact");
        assert_eq!(loaded, payload);

        // Tamper with cached file -> verification must fail and delete the bad file
        let mut tampered = payload.to_vec();
        tampered[0] ^= 0xff;
        fs::write(&path, &tampered).expect("tamper write");
        assert!(read_and_verify_update_file(&path, &digest).is_err());
        assert!(!path.exists(), "tampered cache file must be removed");
    }

    #[test]
    fn progress_emit_throttles_same_percent_and_emits_on_change_or_finish() {
        let t0 = Instant::now();
        // First chunk always emits
        let (emit, pct) = should_emit_progress(None, None, 10, Some(100), t0);
        assert!(emit);
        assert_eq!(pct, Some(10));

        // Same percent immediately after is throttled
        let (emit, pct) = should_emit_progress(
            Some(t0),
            Some(10),
            10,
            Some(100),
            t0 + Duration::from_millis(20),
        );
        assert!(!emit);
        assert_eq!(pct, Some(10));

        // Percent change emits immediately
        let (emit, pct) = should_emit_progress(
            Some(t0),
            Some(10),
            20,
            Some(100),
            t0 + Duration::from_millis(20),
        );
        assert!(emit);
        assert_eq!(pct, Some(20));

        // Interval elapsed emits even without percent change
        let (emit, _) = should_emit_progress(
            Some(t0),
            Some(10),
            10,
            Some(100),
            t0 + Duration::from_millis(UPDATE_PROGRESS_EMIT_INTERVAL_MS),
        );
        assert!(emit);

        // Completion always emits
        let (emit, pct) = should_emit_progress(
            Some(t0),
            Some(99),
            100,
            Some(100),
            t0 + Duration::from_millis(1),
        );
        assert!(emit);
        assert_eq!(pct, Some(100));
    }

    #[test]
    fn auto_download_updates_defaults_true_and_respects_explicit_false() {
        let default_settings: crate::settings::AppSettings =
            serde_json::from_str("{}").expect("deserialize empty settings");
        assert!(default_settings.auto_download_updates);

        let disabled: crate::settings::AppSettings =
            serde_json::from_str(r#"{"autoDownloadUpdates": false}"#)
                .expect("deserialize explicit false");
        assert!(!disabled.auto_download_updates);
    }
}
