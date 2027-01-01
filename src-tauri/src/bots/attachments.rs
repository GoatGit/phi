//! 聊天附件原件快照、独立工作副本与完整性校验（Discussion #130）。
//!
//! 边界说明：
//! - 发送时把附件固化到独立只读快照路径，记录稳定 ID、SHA-256 摘要与字节数；
//!   历史消息引用快照本身，不随原始源路径变更或删除而漂移。
//! - Bot 如需修改/转换附件，必须经 `prepare_working_copy*` 创建任务作用域内的
//!   可写工作副本；衍生输出作为新附件入库，绝不覆盖原件。
//! - Unix 平台对原件快照设置 `0o444` 只读权限以防止普通误写；这**不是**
//!   面向同一系统账号任意进程的安全隔离。
//! - 回看/重发/恢复时发现快照缺失、被删、到期清理或摘要不符，必须显式返回
//!   对应状态，严禁静默用其他文件替代。

use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::config::get_app_config_dir;
use crate::database::lock_conn;
use crate::error::AppError;
use crate::super_agent::store::now_ms;
use crate::Database;

const ATTACHMENTS_ROOT_DIR: &str = "attachments";
const SNAPSHOTS_SUBDIR: &str = "snapshots";
const WORKCOPIES_SUBDIR: &str = "workcopies";
const DEFAULT_RETENTION_DAYS: i64 = 30;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const MAX_SNAPSHOT_BYTES: usize = 25 * 1024 * 1024;

pub const DELETE_REASON_USER: &str = "user-deleted";
pub const DELETE_REASON_EXPIRED: &str = "retention-expired";

fn db_err(e: impl std::fmt::Display) -> AppError {
    AppError::Database(format!("Attachments: {e}"))
}

/// 附件原件完整性状态。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AttachmentIntegrityStatus {
    /// 快照存在且 SHA-256 与大小完全一致。
    Ok,
    /// 快照记录未标记删除，但磁盘文件已缺失。
    Missing,
    /// 磁盘文件存在，但 SHA-256 或字节数与发送时记录不符。
    Mismatch,
    /// 用户显式删除了该快照（历史记录保留以便解释）。
    Deleted,
    /// 保留期届满且无活跃会话引用，已被清理。
    Expired,
}

/// 持久化的附件原件快照元数据。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentSnapshot {
    pub id: String,
    pub thread_id: String,
    pub orig_name: String,
    pub mime: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub snapshot_path: String,
    pub source_path: Option<String>,
    pub derived_from_id: Option<String>,
    pub deleted_reason: Option<String>,
    pub created_at: i64,
    pub retention_until: Option<i64>,
}

/// 附件原件实时校验结果。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentIntegrityReport {
    pub snapshot: AttachmentSnapshot,
    pub status: AttachmentIntegrityStatus,
    pub actual_sha256: Option<String>,
    pub actual_size_bytes: Option<u64>,
}

/// 附件快照磁盘占用统计。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentStorageUsage {
    pub total_bytes: u64,
    pub active_count: usize,
    pub deleted_count: usize,
    pub referenced_thread_count: usize,
}

/// 任务作用域工作副本返回结构。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentWorkingCopy {
    pub snapshot_id: String,
    pub scope_key: String,
    pub path: String,
    pub sha256: String,
    pub size_bytes: u64,
}

pub(crate) fn create_tables(conn: &rusqlite::Connection) -> Result<(), AppError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS bot_attachment_snapshots (
            id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            orig_name TEXT NOT NULL,
            mime TEXT NOT NULL DEFAULT '',
            sha256 TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            snapshot_path TEXT NOT NULL,
            source_path TEXT,
            derived_from_id TEXT,
            deleted_reason TEXT,
            created_at INTEGER NOT NULL,
            retention_until INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_bot_attachment_snapshots_thread
            ON bot_attachment_snapshots(thread_id, created_at DESC);",
    )
    .map_err(db_err)?;
    Ok(())
}

pub(crate) fn default_base_dir() -> PathBuf {
    get_app_config_dir().join(ATTACHMENTS_ROOT_DIR)
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn sanitize_segment(raw: &str, fallback: &str) -> String {
    let trimmed = raw.trim();
    let base = Path::new(trimmed)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(trimmed);
    let ext = Path::new(base)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| {
            e.chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .take(12)
                .collect::<String>()
        })
        .filter(|e| !e.is_empty());
    let stem = Path::new(base)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(base);
    let cleaned_stem: String = stem
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .take(64)
        .collect();
    if cleaned_stem.is_empty() || cleaned_stem.contains("..") {
        let short_hash = &sha256_hex(trimmed.as_bytes())[..12];
        match ext {
            Some(e) => format!("{fallback}-{short_hash}.{e}"),
            None => format!("{fallback}-{short_hash}"),
        }
    } else {
        match ext {
            Some(e) => format!("{cleaned_stem}.{e}"),
            None => cleaned_stem,
        }
    }
}

fn ensure_private_dir(dir: &Path) -> Result<(), AppError> {
    std::fs::create_dir_all(dir)
        .map_err(|e| AppError::InvalidInput(format!("attachment-dir-failed: {e}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn write_file_atomic(target: &Path, bytes: &[u8], read_only: bool) -> Result<(), AppError> {
    let parent = target
        .parent()
        .ok_or_else(|| AppError::InvalidInput("attachment-invalid-parent".into()))?;
    let tmp = parent.join(format!(".tmp-{}", uuid::Uuid::new_v4().simple()));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let write_res = (|| -> Result<(), AppError> {
        let mut file = opts
            .open(&tmp)
            .map_err(|e| AppError::InvalidInput(format!("attachment-write-failed: {e}")))?;
        file.write_all(bytes)
            .map_err(|e| AppError::InvalidInput(format!("attachment-write-failed: {e}")))?;
        file.sync_all()
            .map_err(|e| AppError::InvalidInput(format!("attachment-sync-failed: {e}")))?;
        drop(file);
        std::fs::rename(&tmp, target)
            .map_err(|e| AppError::InvalidInput(format!("attachment-rename-failed: {e}")))?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    write_res?;

    if read_only {
        set_readonly_best_effort(target, true);
    }
    Ok(())
}

/// 平台尽力而为的防误写保护（Unix `0o444`，非 Unix 使用 `readonly` 属性）。
fn set_readonly_best_effort(path: &Path, read_only: bool) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = if read_only { 0o444 } else { 0o600 };
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode));
    }
    #[cfg(not(unix))]
    {
        if let Ok(meta) = std::fs::metadata(path) {
            let mut perms = meta.permissions();
            perms.set_readonly(read_only);
            let _ = std::fs::set_permissions(path, perms);
        }
    }
}

fn row_to_snapshot(row: &rusqlite::Row<'_>) -> rusqlite::Result<AttachmentSnapshot> {
    Ok(AttachmentSnapshot {
        id: row.get(0)?,
        thread_id: row.get(1)?,
        orig_name: row.get(2)?,
        mime: row.get(3)?,
        sha256: row.get(4)?,
        size_bytes: row.get::<_, i64>(5)?.max(0) as u64,
        snapshot_path: row.get(6)?,
        source_path: row.get(7)?,
        derived_from_id: row.get(8)?,
        deleted_reason: row.get(9)?,
        created_at: row.get(10)?,
        retention_until: row.get(11)?,
    })
}

fn verify_snapshot_row(snapshot: AttachmentSnapshot) -> AttachmentIntegrityReport {
    if let Some(reason) = snapshot.deleted_reason.as_deref() {
        let status = if reason == DELETE_REASON_EXPIRED {
            AttachmentIntegrityStatus::Expired
        } else {
            AttachmentIntegrityStatus::Deleted
        };
        return AttachmentIntegrityReport {
            snapshot,
            status,
            actual_sha256: None,
            actual_size_bytes: None,
        };
    }

    let path = Path::new(&snapshot.snapshot_path);
    let Ok(mut file) = std::fs::File::open(path) else {
        return AttachmentIntegrityReport {
            snapshot,
            status: AttachmentIntegrityStatus::Missing,
            actual_sha256: None,
            actual_size_bytes: None,
        };
    };

    // 流式计算 SHA-256，避免将 25 MiB 大文件整块读入内存。
    use std::io::Read as _;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 8192];
    let mut actual_size = 0u64;
    loop {
        match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                hasher.update(&buf[..n]);
                actual_size = actual_size.saturating_add(n as u64);
            }
            Err(_) => {
                return AttachmentIntegrityReport {
                    snapshot,
                    status: AttachmentIntegrityStatus::Missing,
                    actual_sha256: None,
                    actual_size_bytes: None,
                };
            }
        }
    }
    let digest = hasher.finalize();
    let mut actual_sha = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(actual_sha, "{b:02x}");
    }
    let status = if actual_size == snapshot.size_bytes && actual_sha == snapshot.sha256 {
        AttachmentIntegrityStatus::Ok
    } else {
        AttachmentIntegrityStatus::Mismatch
    };
    AttachmentIntegrityReport {
        snapshot,
        status,
        actual_sha256: Some(actual_sha),
        actual_size_bytes: Some(actual_size),
    }
}

impl Database {
    /// 将字节内容固化为不可变只读附件快照（用于粘贴/上传或衍生输出）。
    #[allow(clippy::too_many_arguments)]
    pub fn snapshot_attachment_bytes_in(
        &self,
        base_dir: &Path,
        thread_id: &str,
        orig_name: &str,
        bytes: &[u8],
        mime: &str,
        source_path: Option<String>,
        derived_from_id: Option<String>,
        retention_days: Option<i64>,
        now: i64,
    ) -> Result<AttachmentSnapshot, AppError> {
        let thread_id = thread_id.trim();
        if thread_id.is_empty() {
            return Err(AppError::InvalidInput("thread-id-required".into()));
        }
        if bytes.is_empty() {
            return Err(AppError::InvalidInput("empty-attachment".into()));
        }
        if bytes.len() > MAX_SNAPSHOT_BYTES {
            return Err(AppError::InvalidInput("attachment-too-large".into()));
        }

        let safe_name = sanitize_segment(orig_name, "attachment.bin");
        let id = format!("att-{}", uuid::Uuid::new_v4().simple());
        let snap_dir = base_dir.join(SNAPSHOTS_SUBDIR);
        ensure_private_dir(&snap_dir)?;
        let target = snap_dir.join(format!("{id}-{safe_name}"));
        write_file_atomic(&target, bytes, true)?;

        let sha256 = sha256_hex(bytes);
        let size_bytes = bytes.len() as u64;
        let days = retention_days.unwrap_or(DEFAULT_RETENTION_DAYS);
        let retention_until = if days > 0 {
            Some(now.saturating_add(days.saturating_mul(DAY_MS)))
        } else {
            None
        };

        let snapshot = AttachmentSnapshot {
            id,
            thread_id: thread_id.to_string(),
            orig_name: safe_name,
            mime: mime.trim().to_string(),
            sha256,
            size_bytes,
            snapshot_path: target.to_string_lossy().into_owned(),
            source_path,
            derived_from_id,
            deleted_reason: None,
            created_at: now,
            retention_until,
        };

        let insert_res = (|| -> Result<(), AppError> {
            let conn = lock_conn!(self.conn);
            create_tables(&conn)?;
            conn.execute(
                "INSERT INTO bot_attachment_snapshots (
                    id, thread_id, orig_name, mime, sha256, size_bytes,
                    snapshot_path, source_path, derived_from_id, deleted_reason,
                    created_at, retention_until
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, ?10, ?11)",
                params![
                    snapshot.id,
                    snapshot.thread_id,
                    snapshot.orig_name,
                    snapshot.mime,
                    snapshot.sha256,
                    snapshot.size_bytes as i64,
                    snapshot.snapshot_path,
                    snapshot.source_path,
                    snapshot.derived_from_id,
                    snapshot.created_at,
                    snapshot.retention_until,
                ],
            )
            .map_err(db_err)?;
            Ok(())
        })();
        if let Err(err) = insert_res {
            set_readonly_best_effort(&target, false);
            let _ = std::fs::remove_file(&target);
            return Err(err);
        }

        Ok(snapshot)
    }

    /// 从原始文件路径固化附件快照。后续历史读取绝不再访问原始路径。
    pub fn snapshot_attachment_from_path_in(
        &self,
        base_dir: &Path,
        thread_id: &str,
        source_path: &Path,
        mime: &str,
        derived_from_id: Option<String>,
        retention_days: Option<i64>,
    ) -> Result<AttachmentSnapshot, AppError> {
        let bytes = std::fs::read(source_path)
            .map_err(|e| AppError::InvalidInput(format!("attachment-source-unreadable: {e}")))?;
        let orig_name = source_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("attachment.bin");
        self.snapshot_attachment_bytes_in(
            base_dir,
            thread_id,
            orig_name,
            &bytes,
            mime,
            Some(source_path.to_string_lossy().into_owned()),
            derived_from_id,
            retention_days,
            now_ms(),
        )
    }

    pub fn get_attachment_snapshot(
        &self,
        snapshot_id: &str,
    ) -> Result<Option<AttachmentSnapshot>, AppError> {
        let conn = lock_conn!(self.conn);
        create_tables(&conn)?;
        conn.query_row(
            "SELECT id, thread_id, orig_name, mime, sha256, size_bytes,
                    snapshot_path, source_path, derived_from_id, deleted_reason,
                    created_at, retention_until
             FROM bot_attachment_snapshots
             WHERE id = ?1",
            params![snapshot_id.trim()],
            row_to_snapshot,
        )
        .optional()
        .map_err(db_err)
    }

    /// 校验附件原件完整性（不会用其他文件静默替代）。
    pub fn verify_attachment_snapshot(
        &self,
        snapshot_id: &str,
    ) -> Result<AttachmentIntegrityReport, AppError> {
        let snapshot = self
            .get_attachment_snapshot(snapshot_id)?
            .ok_or_else(|| AppError::InvalidInput("attachment-not-found".into()))?;
        Ok(verify_snapshot_row(snapshot))
    }

    /// 列出线程下全部附件快照及实时完整性状态。
    pub fn list_thread_attachment_reports(
        &self,
        thread_id: &str,
    ) -> Result<Vec<AttachmentIntegrityReport>, AppError> {
        let conn = lock_conn!(self.conn);
        create_tables(&conn)?;
        let mut stmt = conn
            .prepare(
                "SELECT id, thread_id, orig_name, mime, sha256, size_bytes,
                        snapshot_path, source_path, derived_from_id, deleted_reason,
                        created_at, retention_until
                 FROM bot_attachment_snapshots
                 WHERE thread_id = ?1
                 ORDER BY created_at ASC, rowid ASC",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![thread_id.trim()], row_to_snapshot)
            .map_err(db_err)?;
        let mut reports = Vec::new();
        for row in rows {
            reports.push(verify_snapshot_row(row.map_err(db_err)?));
        }
        Ok(reports)
    }

    /// 在任务作用域内创建独立的可写工作副本。若原件缺失/损坏/已删除则直接拒绝。
    pub fn prepare_attachment_working_copy_in(
        &self,
        base_dir: &Path,
        snapshot_id: &str,
        scope_key: &str,
    ) -> Result<AttachmentWorkingCopy, AppError> {
        let report = self.verify_attachment_snapshot(snapshot_id)?;
        if report.status != AttachmentIntegrityStatus::Ok {
            return Err(AppError::InvalidInput(
                format!("attachment-unavailable:{:?}", report.status).to_lowercase(),
            ));
        }
        let bytes = std::fs::read(&report.snapshot.snapshot_path)
            .map_err(|e| AppError::InvalidInput(format!("attachment-read-failed: {e}")))?;
        let safe_scope = sanitize_segment(scope_key, "task");
        let work_dir = base_dir.join(WORKCOPIES_SUBDIR).join(&safe_scope);
        ensure_private_dir(&work_dir)?;
        let target = work_dir.join(format!(
            "{}-{}",
            report.snapshot.id, report.snapshot.orig_name
        ));
        write_file_atomic(&target, &bytes, false)?;
        Ok(AttachmentWorkingCopy {
            snapshot_id: report.snapshot.id,
            scope_key: safe_scope,
            path: target.to_string_lossy().into_owned(),
            sha256: report.snapshot.sha256,
            size_bytes: report.snapshot.size_bytes,
        })
    }

    /// 删除附件原件文件并保留可解释的历史记录（标记为 `user-deleted` 或 `retention-expired`）。
    pub fn delete_attachment_snapshot(
        &self,
        snapshot_id: &str,
        reason: &str,
    ) -> Result<AttachmentSnapshot, AppError> {
        let snapshot = self
            .get_attachment_snapshot(snapshot_id)?
            .ok_or_else(|| AppError::InvalidInput("attachment-not-found".into()))?;
        let clean_reason = if reason == DELETE_REASON_EXPIRED {
            DELETE_REASON_EXPIRED
        } else {
            DELETE_REASON_USER
        };
        let path = Path::new(&snapshot.snapshot_path);
        if path.exists() {
            set_readonly_best_effort(path, false);
            std::fs::remove_file(path)
                .map_err(|e| AppError::InvalidInput(format!("attachment-delete-failed: {e}")))?;
        }
        {
            let conn = lock_conn!(self.conn);
            conn.execute(
                "UPDATE bot_attachment_snapshots SET deleted_reason = ?1 WHERE id = ?2",
                params![clean_reason, snapshot.id],
            )
            .map_err(db_err)?;
        }
        Ok(AttachmentSnapshot {
            deleted_reason: Some(clean_reason.to_string()),
            ..snapshot
        })
    }

    /// 统计当前附件快照磁盘占用与引用数。
    pub fn attachment_storage_usage(&self) -> Result<AttachmentStorageUsage, AppError> {
        let conn = lock_conn!(self.conn);
        create_tables(&conn)?;
        let mut stmt = conn
            .prepare("SELECT thread_id, size_bytes, deleted_reason FROM bot_attachment_snapshots")
            .map_err(db_err)?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?.max(0) as u64,
                    row.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(db_err)?;
        let mut total_bytes = 0u64;
        let mut active_count = 0usize;
        let mut deleted_count = 0usize;
        let mut threads = HashSet::new();
        for row in rows {
            let (tid, size, reason) = row.map_err(db_err)?;
            if reason.is_none() {
                total_bytes = total_bytes.saturating_add(size);
                active_count += 1;
                threads.insert(tid);
            } else {
                deleted_count += 1;
            }
        }
        Ok(AttachmentStorageUsage {
            total_bytes,
            active_count,
            deleted_count,
            referenced_thread_count: threads.len(),
        })
    }

    /// 清理已到期且**不再被活跃会话引用**的附件快照，返回清理条目数。
    pub fn cleanup_expired_attachments(
        &self,
        now: i64,
        active_thread_ids: &HashSet<String>,
    ) -> Result<usize, AppError> {
        let expired: Vec<String> = {
            let conn = lock_conn!(self.conn);
            create_tables(&conn)?;
            let mut stmt = conn
                .prepare(
                    "SELECT id, thread_id FROM bot_attachment_snapshots
                     WHERE deleted_reason IS NULL
                       AND retention_until IS NOT NULL
                       AND retention_until <= ?1",
                )
                .map_err(db_err)?;
            let rows = stmt
                .query_map(params![now], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(db_err)?;
            let mut ids = Vec::new();
            for row in rows {
                let (id, thread_id) = row.map_err(db_err)?;
                if !active_thread_ids.contains(&thread_id) {
                    ids.push(id);
                }
            }
            ids
        };
        let mut count = 0usize;
        for id in expired {
            self.delete_attachment_snapshot(&id, DELETE_REASON_EXPIRED)?;
            count += 1;
        }
        Ok(count)
    }
}

/// 清理指定路径列表的磁盘快照文件（线程删除级联兜底，忽略已不存在的文件）。
pub(crate) fn remove_snapshot_files_best_effort(paths: &[String]) {
    for raw in paths {
        let p = Path::new(raw);
        if p.exists() {
            set_readonly_best_effort(p, false);
            if let Err(err) = std::fs::remove_file(p) {
                log::warn!("failed to remove orphaned attachment snapshot: {err}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn concurrent_same_name_screenshots_stay_isolated_when_working_copy_mutates() {
        let db = Database::memory().expect("db");
        let tmp = TempDir::new().expect("tmp");

        let snap_a = db
            .snapshot_attachment_bytes_in(
                tmp.path(),
                "thr-a",
                "screen.png",
                b"png-bytes-alpha",
                "image/png",
                None,
                None,
                Some(30),
                1_000,
            )
            .expect("snap a");
        let snap_b = db
            .snapshot_attachment_bytes_in(
                tmp.path(),
                "thr-b",
                "screen.png",
                b"png-bytes-bravo-different",
                "image/png",
                None,
                None,
                Some(30),
                1_000,
            )
            .expect("snap b");

        assert_ne!(snap_a.id, snap_b.id);
        assert_ne!(snap_a.sha256, snap_b.sha256);
        assert_ne!(snap_a.snapshot_path, snap_b.snapshot_path);

        // 任务 A 创建工作副本并修改，两个原件均不受影响。
        let copy_a = db
            .prepare_attachment_working_copy_in(tmp.path(), &snap_a.id, "task-a")
            .expect("copy a");
        assert_ne!(copy_a.path, snap_a.snapshot_path);
        std::fs::write(&copy_a.path, b"mutated-output").expect("mutate copy");

        let report_a = db.verify_attachment_snapshot(&snap_a.id).expect("verify a");
        let report_b = db.verify_attachment_snapshot(&snap_b.id).expect("verify b");
        assert_eq!(report_a.status, AttachmentIntegrityStatus::Ok);
        assert_eq!(report_b.status, AttachmentIntegrityStatus::Ok);
        assert_eq!(
            report_a.actual_sha256.as_deref(),
            Some(snap_a.sha256.as_str())
        );
        assert_eq!(
            report_b.actual_sha256.as_deref(),
            Some(snap_b.sha256.as_str())
        );

        // 衍生图保存为新快照，并记录来源 ID。
        let derived = db
            .snapshot_attachment_bytes_in(
                tmp.path(),
                "thr-a",
                "screen-cropped.png",
                b"mutated-output",
                "image/png",
                None,
                Some(snap_a.id.clone()),
                Some(30),
                2_000,
            )
            .expect("derived");
        assert_eq!(derived.derived_from_id.as_deref(), Some(snap_a.id.as_str()));
        assert_ne!(derived.id, snap_a.id);
    }

    #[test]
    fn source_move_or_modify_does_not_affect_snapshot_and_tamper_is_detected() {
        let db = Database::memory().expect("db");
        let tmp = TempDir::new().expect("tmp");
        let src = tmp.path().join("orig.png");
        std::fs::write(&src, b"original-evidence").expect("write src");

        let snap = db
            .snapshot_attachment_from_path_in(tmp.path(), "thr-1", &src, "image/png", None, Some(7))
            .expect("snap");
        // 修改并删除源文件，历史快照依然完整。
        std::fs::write(&src, b"overwritten-source").expect("overwrite src");
        std::fs::remove_file(&src).expect("remove src");
        let ok_report = db.verify_attachment_snapshot(&snap.id).expect("ok");
        assert_eq!(ok_report.status, AttachmentIntegrityStatus::Ok);

        // 篡改快照文件（模拟异常覆盖），必须显式返回 Mismatch，绝不静默放行。
        set_readonly_best_effort(Path::new(&snap.snapshot_path), false);
        std::fs::write(&snap.snapshot_path, b"corrupted").expect("tamper");
        let bad_report = db.verify_attachment_snapshot(&snap.id).expect("mismatch");
        assert_eq!(bad_report.status, AttachmentIntegrityStatus::Mismatch);
        assert!(db
            .prepare_attachment_working_copy_in(tmp.path(), &snap.id, "task-x")
            .is_err());

        // 缺失文件时显式返回 Missing。
        std::fs::remove_file(&snap.snapshot_path).expect("delete file");
        let missing_report = db.verify_attachment_snapshot(&snap.id).expect("missing");
        assert_eq!(missing_report.status, AttachmentIntegrityStatus::Missing);
    }

    #[test]
    fn cleanup_respects_active_threads_and_preserves_explainable_deleted_state() {
        let db = Database::memory().expect("db");
        let tmp = TempDir::new().expect("tmp");
        let active_snap = db
            .snapshot_attachment_bytes_in(
                tmp.path(),
                "thr-active",
                "keep.png",
                b"keep",
                "image/png",
                None,
                None,
                Some(1),
                1_000,
            )
            .expect("active");
        let stale_snap = db
            .snapshot_attachment_bytes_in(
                tmp.path(),
                "thr-stale",
                "old.png",
                b"old-data",
                "image/png",
                None,
                None,
                Some(1),
                1_000,
            )
            .expect("stale");

        let mut active = HashSet::new();
        active.insert("thr-active".to_string());
        let cleaned = db
            .cleanup_expired_attachments(1_000 + 2 * DAY_MS, &active)
            .expect("cleanup");
        assert_eq!(cleaned, 1);

        assert_eq!(
            db.verify_attachment_snapshot(&active_snap.id)
                .unwrap()
                .status,
            AttachmentIntegrityStatus::Ok
        );
        assert_eq!(
            db.verify_attachment_snapshot(&stale_snap.id)
                .unwrap()
                .status,
            AttachmentIntegrityStatus::Expired
        );

        let usage = db.attachment_storage_usage().expect("usage");
        assert_eq!(usage.active_count, 1);
        assert_eq!(usage.deleted_count, 1);
        assert_eq!(usage.total_bytes, 4);
        assert_eq!(usage.referenced_thread_count, 1);

        // 非 ASCII 文件名应保留扩展名并避免碰撞
        let zh_a = sanitize_segment("截图.png", "attachment");
        let zh_b = sanitize_segment("另一张.png", "attachment");
        assert!(zh_a.ends_with(".png"));
        assert!(zh_b.ends_with(".png"));
        assert_ne!(zh_a, zh_b);
    }
}
