//! 任务看板的 Tauri 命令层。
//!
//! 所有读写都限制在「用户登记过的工作区」内：`root` 参数先规范化，再比对本机
//! 登记表。这样前端即使拿到任意路径也读不了别人的目录。

use crate::store::AppState;
use crate::super_agent::model::RouterSettings;
use crate::tasks::model::{
    Board, InboxTaskItem, NewTask, Task, TaskDetail, TaskLink, WorkspaceInfo,
};
use crate::tasks::{board, document, repository};
use crate::Database;
use std::path::{Path, PathBuf};
use tauri::State;

fn canonical(root: &str) -> Result<PathBuf, String> {
    let path = Path::new(root)
        .canonicalize()
        .map_err(|_| "invalid-directory".to_string())?;
    if !path.is_dir() {
        return Err("invalid-directory".into());
    }
    Ok(path)
}

fn registered_in(db: &Database, root: &str) -> Result<PathBuf, String> {
    let path = canonical(root)?;
    let roots = db.task_workspaces().map_err(|e| e.to_string())?;
    if !roots.iter().any(|entry| Path::new(entry) == path) {
        return Err("workspace-not-registered".into());
    }
    Ok(path)
}

fn registered(state: &AppState, root: &str) -> Result<PathBuf, String> {
    registered_in(&state.db, root)
}

pub(crate) fn open(state: &AppState, root: &str) -> Result<document::Workspace, String> {
    open_in(&state.db, root)
}

/// 只要 `Database` 的版本：门判定在阻塞线程池里跑，那里拿不到 `AppState`。
pub(crate) fn open_in(db: &Database, root: &str) -> Result<document::Workspace, String> {
    document::open(&registered_in(db, root)?)
}

/// 打开已登记工作区；若完全未初始化 backlog，则自动创建最小 `backlog/` 布局。
pub(crate) fn open_or_init_in(db: &Database, root: &str) -> Result<document::Workspace, String> {
    document::open_or_init(&registered_in(db, root)?)
}

pub(super) fn detail_with_links(
    state: &AppState,
    workspace: &document::Workspace,
    id: &str,
) -> Result<TaskDetail, String> {
    let mut detail = repository::read(workspace, id)?;
    let key = workspace.root.to_string_lossy().into_owned();
    detail.links = state
        .db
        .task_links(&key, &detail.task.id)
        .map_err(|e| e.to_string())?;
    fill_schedule(&state.db, &key, &mut detail.task);
    detail.discussion_turns = state
        .db
        .discussion_turns(&key, &detail.task.id)
        .map_err(|e| e.to_string())?;
    detail.artifacts = crate::tasks::result::resolve_with_worktree(
        &workspace.root,
        detail.task.worktree.as_deref(),
        &crate::tasks::result::artifacts(&detail.body),
    );
    Ok(detail)
}

/// 把排期的「上次 / 下次」补进卡片。排期本身在卡片里，触发时刻在本机。
fn fill_schedule(db: &Database, root: &str, task: &mut Task) {
    let Some(schedule) = task.schedule.as_mut() else {
        task.schedule_spec = None;
        return;
    };
    let last = db.router_schedule_last(root, &task.id).ok().flatten();
    schedule.last_run_at = last;
    let Some(spec) = task.schedule_spec.as_ref() else {
        return;
    };
    // 一次性任务跑过之后没有「下一次」，不要把一个已经过去的时间当成待执行。
    schedule.next_run_at = if spec.spent(last) {
        None
    } else {
        spec.due_at(last)
    };
}

fn fill_schedules(db: &Database, root: &str, tasks: &mut [Task]) {
    for task in tasks {
        fill_schedule(db, root, task);
    }
}

/// 新排期先把起点落下，界面上的「下次运行」才是确定的，不用等下一轮巡检。
///
/// 只对间隔任务做：每日 / 一次性用的是绝对时刻，写一个「刚跑过」的起点反而会
/// 让它们少跑一轮。
fn arm_schedule(db: &Database, root: &str, task: &Task) {
    let Some(spec) = task.schedule_spec.as_ref() else {
        return;
    };
    if spec.kind != crate::tasks::schedule::Kind::Interval {
        return;
    }
    if db
        .router_schedule_last(root, &task.id)
        .ok()
        .flatten()
        .is_some()
    {
        return;
    }
    if let Err(error) = db.mark_router_schedule(root, &task.id, crate::super_agent::store::now_ms())
    {
        log::warn!("router schedule arm failed task={}: {error}", task.id);
    }
}

/// 默认工作区目录路径（`~/.phi/workspace/default`），用于承接未绑定具体代码仓库的全局任务与定时/信号规则。
pub(crate) fn default_workspace_path() -> PathBuf {
    crate::config::get_app_config_dir()
        .join("workspace")
        .join("default")
}

/// 若默认工作区已存在（且已初始化），返回其规范路径字符串。
pub(crate) fn default_workspace_root_if_exists() -> Option<String> {
    let dir = default_workspace_path();
    if dir.join("backlog").join("config.yml").is_file() {
        let resolved = std::fs::canonicalize(&dir).unwrap_or(dir);
        Some(resolved.to_string_lossy().into_owned())
    } else {
        None
    }
}

/// 启动时确保默认工作区存在、已初始化最小 `backlog/` 结构，并登记进 SQLite（幂等）。
pub(crate) fn ensure_default_workspace(db: &Database) -> Option<String> {
    let dir = default_workspace_path();
    if let Err(e) = std::fs::create_dir_all(&dir) {
        log::warn!("create default workspace dir failed: {e}");
        return None;
    }
    if !dir.join("backlog").join("config.yml").is_file() {
        if let Err(e) = document::initialize(&dir, "默认") {
            log::warn!("init default workspace backlog failed: {e}");
            return None;
        }
    }
    let resolved = std::fs::canonicalize(&dir).unwrap_or(dir);
    let key = resolved.to_string_lossy().into_owned();
    if let Err(e) = db.add_task_workspace(&key) {
        log::warn!("register default workspace failed: {e}");
    }
    Some(key)
}

#[tauri::command]
pub fn task_workspaces(state: State<'_, AppState>) -> Result<Vec<WorkspaceInfo>, String> {
    let default_key = ensure_default_workspace(&state.db);
    let roots = state.db.task_workspaces().map_err(|e| e.to_string())?;
    let mut infos: Vec<WorkspaceInfo> = roots
        .iter()
        .map(|root| board::info(Path::new(root)))
        .collect();
    if let Some(def) = default_key {
        infos.sort_by_key(|info| if info.root == def { 0 } else { 1 });
    }
    Ok(infos)
}

/// 登记任意本地目录为工作区：可写且完全未初始化时自动创建最小 `backlog/` 布局，
/// 若目录只读或存在异常配置则不阻塞登记，仍允许终端与会话使用。
pub(crate) fn register_workspace_in(db: &Database, root: &str) -> Result<WorkspaceInfo, String> {
    let path = canonical(root)?;
    let key = path.to_string_lossy().into_owned();
    db.add_task_workspace(&key).map_err(|e| e.to_string())?;
    if let Err(err) = document::open_or_init(&path) {
        log::debug!("auto-init backlog skipped for {key}: {err}");
    }
    Ok(board::info(&path))
}

#[tauri::command]
pub fn task_workspace_register(
    state: State<'_, AppState>,
    root: String,
) -> Result<WorkspaceInfo, String> {
    register_workspace_in(&state.db, &root)
}

/// 登记一个已存在的 backlog 工作区。缺 `backlog/config.yml` 时返回 `no-backlog`，
/// 前端据此提供「初始化」而不是让用户自己去建目录。
#[tauri::command]
pub fn task_workspace_add(
    state: State<'_, AppState>,
    root: String,
) -> Result<WorkspaceInfo, String> {
    let path = canonical(&root)?;
    let workspace = document::open(&path)?;
    let key = workspace.root.to_string_lossy().into_owned();
    state
        .db
        .add_task_workspace(&key)
        .map_err(|e| e.to_string())?;
    Ok(board::info(&workspace.root))
}

/// 在用户选中的目录里建一份最小的 backlog 布局（config.yml + tasks + archive）。
#[tauri::command]
pub fn task_workspace_init(
    state: State<'_, AppState>,
    root: String,
    project_name: Option<String>,
) -> Result<WorkspaceInfo, String> {
    let path = canonical(&root)?;
    let workspace = document::initialize(&path, project_name.as_deref().unwrap_or_default())?;
    let key = workspace.root.to_string_lossy().into_owned();
    state
        .db
        .add_task_workspace(&key)
        .map_err(|e| e.to_string())?;
    Ok(board::info(&workspace.root))
}

#[tauri::command]
pub fn task_workspace_remove(state: State<'_, AppState>, root: String) -> Result<(), String> {
    if let Some(def) = default_workspace_root_if_exists() {
        if root.trim() == def {
            return Err("默认工作区不可移除".into());
        }
    }
    // 目录被删掉后也要能移除登记，所以先按原字符串比对；对不上再走规范化校验。
    let roots = state.db.task_workspaces().map_err(|e| e.to_string())?;
    let matched = roots
        .into_iter()
        .find(|entry| entry == &root)
        .or_else(|| {
            let path = registered(&state, &root).ok()?;
            Some(path.to_string_lossy().into_owned())
        })
        .ok_or_else(|| "workspace-not-registered".to_string())?;
    state
        .db
        .remove_task_workspace(&matched)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn task_board(state: State<'_, AppState>, root: String) -> Result<Board, String> {
    let workspace = open_or_init_in(&state.db, &root)?;
    let mut tasks = repository::list(&workspace)?;
    fill_schedules(&state.db, &workspace.root.to_string_lossy(), &mut tasks);
    Ok(board::project(&workspace, tasks))
}

/// 跨所有已登记工作区只读聚合任务与运行态（供「全局收件箱」视图使用，不触发写入/初始化）。
pub fn collect_inbox(db: &Database) -> Result<Vec<InboxTaskItem>, String> {
    let roots = db.task_workspaces().map_err(|e| e.to_string())?;
    let runs = db.router_runs().unwrap_or_default();
    let mut items = Vec::new();
    for root in roots {
        let Ok(workspace) = document::open(Path::new(&root)) else {
            continue;
        };
        let key = workspace.root.to_string_lossy().into_owned();
        let Ok(mut tasks) = repository::list(&workspace) else {
            continue;
        };
        fill_schedules(db, &key, &mut tasks);
        let ws_name = workspace.config.project_name.clone();
        let statuses = workspace.config.statuses.clone();
        let default_status = workspace.config.default_status.clone();
        for task in tasks {
            let run = runs
                .iter()
                .find(|r| r.root == key && r.task_id == task.id)
                .cloned();
            items.push(InboxTaskItem {
                root: key.clone(),
                workspace_name: ws_name.clone(),
                statuses: statuses.clone(),
                default_status: default_status.clone(),
                task,
                run,
            });
        }
    }
    Ok(items)
}

#[tauri::command]
pub fn task_inbox(state: State<'_, AppState>) -> Result<Vec<InboxTaskItem>, String> {
    collect_inbox(&state.db)
}

#[cfg(test)]
mod inbox_tests {
    use super::*;

    #[test]
    fn collect_inbox_aggregates_and_skips_uninitialized_without_side_effects() {
        let db = Database::memory().expect("mem db");
        let ws1 = tempfile::tempdir().expect("ws1");
        let ws2 = tempfile::tempdir().expect("ws2");
        let ws1_str = ws1
            .path()
            .canonicalize()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let ws2_str = ws2
            .path()
            .canonicalize()
            .unwrap()
            .to_string_lossy()
            .into_owned();

        db.add_task_workspace(&ws1_str).expect("reg ws1");
        db.add_task_workspace(&ws2_str).expect("reg ws2");

        let workspace = document::initialize(ws1.path(), "ws1").expect("init ws1");
        repository::create(
            &workspace,
            &NewTask {
                discussion_hold: true,
                discussion_question: Some("需确认接口".into()),
                title: "跨仓任务".into(),
                ..Default::default()
            },
        )
        .expect("create card");

        let items = collect_inbox(&db).expect("collect inbox");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].task.title, "跨仓任务");
        assert!(items[0].task.discussion_hold);
        assert!(!ws2.path().join("backlog").exists());
    }
}

#[tauri::command]
pub fn task_detail(
    state: State<'_, AppState>,
    root: String,
    task_id: String,
) -> Result<TaskDetail, String> {
    let workspace = open(&state, &root)?;
    detail_with_links(&state, &workspace, &task_id)
}

#[tauri::command]
pub fn task_create(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    root: String,
    input: NewTask,
) -> Result<TaskDetail, String> {
    let workspace = open(&state, &root)?;
    // 读不到调度设置不该拦住建卡：自动派发是附加能力，设置表出问题时
    // 退回默认值（未启用）就够，用户仍然能把卡建出来。
    let settings = state.db.router_settings().unwrap_or_else(|error| {
        log::warn!("router settings read failed, auto-start skipped: {error}");
        crate::super_agent::model::RouterSettings::default()
    });
    let (input, auto_started) = auto_start_input(&settings, &workspace.config.statuses, input);
    let detail = repository::create(&workspace, &input)?;
    let detail = detail_with_links(&state, &workspace, &detail.task.id)?;
    // 自动调度开着的时候，新建的卡已经落进触发列：立刻踢一轮，不用干等下一个
    // 节拍。否则用户建完看到的是一张不会动的卡，只能自己再拖一次或按「开始」。
    if auto_started {
        crate::super_agent::runtime::kick(&app);
    }
    Ok(detail)
}

/// 自动调度在跑的时候，新建的卡直接落进触发列。
///
/// 两处默认值叠在一起会让人以为调度器坏了：新建只收标题，状态走工作区的默认列
/// （`To Do`）；自动调度只认触发列（默认 `In Progress`）。所以「建完就等」永远
/// 等不到派发。这里的取舍是「新建 ＝ 交给调度器」。
///
/// 总开关关着或影子模式时不动它：影子模式不会真的派发，把卡挪进执行列只是骗人。
/// 用户显式指定了状态也尊重用户。
fn auto_start_input(
    settings: &RouterSettings,
    statuses: &[String],
    input: NewTask,
) -> (NewTask, bool) {
    if input.discussion_hold || !settings.enabled || settings.shadow || input.status.is_some() {
        return (input, false);
    }
    // 带排期的卡得等到点：排期靠「卡片不在执行列 + 到点才挪回来」生效，新建时
    // 直接塞进执行列会让预过滤当场派发一次，那张「每天 09:30」的卡建完就跑。
    if input.recurrence.is_some() || input.schedule.is_some() {
        return (input, false);
    }
    if !statuses
        .iter()
        .any(|status| status == &settings.trigger_status)
    {
        return (input, false);
    }
    (
        NewTask {
            status: Some(settings.trigger_status.clone()),
            ..input
        },
        true,
    )
}

#[tauri::command]
pub fn task_set_status(
    state: State<'_, AppState>,
    root: String,
    task_id: String,
    status: String,
    fingerprint: String,
) -> Result<TaskDetail, String> {
    let workspace = open(&state, &root)?;
    if !workspace.config.statuses.iter().any(|item| item == &status) {
        return Err("unknown-status".into());
    }
    let detail = repository::set_status(&workspace, &task_id, &status, &fingerprint)?;
    detail_with_links(&state, &workspace, &detail.task.id)
}

#[tauri::command]
pub fn task_set_schedule(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    root: String,
    task_id: String,
    recurrence: Option<String>,
    schedule: Option<String>,
    fingerprint: String,
) -> Result<TaskDetail, String> {
    let workspace = open(&state, &root)?;
    let detail = repository::set_schedule(
        &workspace,
        &task_id,
        recurrence.as_deref(),
        schedule.as_deref(),
        &fingerprint,
    )?;
    let key = workspace.root.to_string_lossy().into_owned();
    if detail.task.schedule.is_none() {
        // 排期被取消了：上次触发时刻也一起忘掉，否则再加回来会沿用旧起点立刻补跑。
        if let Err(error) = state.db.clear_router_schedule(&key, &detail.task.id) {
            log::warn!(
                "router schedule clear failed task={}: {error}",
                detail.task.id
            );
        }
    }
    arm_schedule(&state.db, &key, &detail.task);
    // 排期刚设好：马上踢一轮，到点的那种（每日 / 一次性）当场就能跑起来。
    crate::super_agent::runtime::kick(&app);
    detail_with_links(&state, &workspace, &detail.task.id)
}

/// 选这张卡要续接哪一个 CLI 会话；`session` 为 `None` 就是恢复成「每次新起一个」。
///
/// 只写卡片，不派发：选会话是派发之前的准备动作，真正开工仍是「指派并开工」或自动调度。
#[tauri::command]
pub fn task_set_session(
    state: State<'_, AppState>,
    root: String,
    task_id: String,
    session: Option<String>,
    fingerprint: String,
) -> Result<TaskDetail, String> {
    let workspace = open(&state, &root)?;
    let detail = repository::set_session(&workspace, &task_id, session.as_deref(), &fingerprint)?;
    detail_with_links(&state, &workspace, &detail.task.id)
}

fn worktree_for_task(workspace: &document::Workspace, task_id: Option<&str>) -> Option<String> {
    let id = task_id?.trim();
    if id.is_empty() {
        return None;
    }
    repository::read(workspace, id)
        .ok()
        .and_then(|detail| detail.task.worktree)
}

/// 在文件管理器中显示一个产物。只接受仓库（或其独立工作树）内、确实存在的文件。
#[tauri::command]
pub async fn task_reveal_artifact(
    state: State<'_, AppState>,
    root: String,
    path: String,
    task_id: Option<String>,
) -> Result<bool, String> {
    let workspace = open(&state, &root)?;
    let worktree = worktree_for_task(&workspace, task_id.as_deref());
    let target = crate::tasks::result::within_workspace_or_worktree(
        &workspace.root,
        worktree.as_deref(),
        &path,
    )?;
    tauri::async_runtime::spawn_blocking(move || {
        tauri_plugin_opener::reveal_item_in_dir(&target)
            .map_err(|_| "无法在文件管理器中显示该文件".to_string())?;
        Ok(true)
    })
    .await
    .map_err(|e| format!("reveal-failed:{e}"))?
}

fn is_office_artifact_path(path: &str) -> bool {
    let lower = path.trim().to_ascii_lowercase();
    lower.ends_with(".docx") || lower.ends_with(".xlsx") || lower.ends_with(".pptx")
}

/// 安全读取任务产物用于弹窗预览：支持主仓库与独立工作树回退、文本截断与二进制 base64。
#[tauri::command]
pub async fn task_read_artifact(
    state: State<'_, AppState>,
    root: String,
    path: String,
    task_id: Option<String>,
    binary: Option<bool>,
) -> Result<serde_json::Value, String> {
    let display_path = path.trim().to_string();
    let is_sensitive = display_path.replace('\\', "/").split('/').any(|seg| {
        let lower = seg.trim().to_ascii_lowercase();
        lower == ".git" || lower == ".env" || lower.starts_with(".env.")
    });
    if is_sensitive {
        return Err("invalid-artifact".into());
    }
    let db = state.db.clone();
    let want_binary = binary.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        use std::io::Read;
        let ws_root = registered_in(&db, &root)?;
        let workspace = document::open(&ws_root)?;
        let worktree = worktree_for_task(&workspace, task_id.as_deref());
        let target = crate::tasks::result::within_workspace_or_worktree(
            &workspace.root,
            worktree.as_deref(),
            &display_path,
        )?;
        // canonicalize 之后再校验真实路径段，防止仓内软链接 `notes.txt -> .env` 绕过拦截。
        let canon_root = workspace
            .root
            .canonicalize()
            .unwrap_or_else(|_| workspace.root.clone());
        let rel_target = target.strip_prefix(&canon_root).unwrap_or(&target);
        let real_sensitive = rel_target.components().any(|comp| {
            let lower = comp.as_os_str().to_string_lossy().to_ascii_lowercase();
            lower == ".git" || lower == ".env" || lower.starts_with(".env.")
        });
        if real_sensitive {
            return Err("invalid-artifact".into());
        }
        let meta = std::fs::metadata(&target).map_err(|e| format!("读取文件信息失败：{e}"))?;
        if !meta.is_file() {
            return Err("target-is-not-file".into());
        }
        if want_binary {
            use base64::Engine as _;
            const MAX_BINARY_BYTES: u64 = 16 * 1024 * 1024;
            const MAX_OFFICE_BYTES: u64 = 8 * 1024 * 1024;
            let limit = if is_office_artifact_path(&display_path) {
                MAX_OFFICE_BYTES
            } else {
                MAX_BINARY_BYTES
            };
            if meta.len() > limit {
                return Err(format!(
                    "文件超过 {}MB 预览上限，请在文件夹中显示后用外部应用打开",
                    limit / (1024 * 1024)
                ));
            }
            let file = std::fs::File::open(&target).map_err(|e| format!("打开文件失败：{e}"))?;
            let mut bytes = Vec::with_capacity((meta.len() as usize).min(limit as usize));
            file.take(limit + 1)
                .read_to_end(&mut bytes)
                .map_err(|e| format!("读取文件失败：{e}"))?;
            if bytes.len() as u64 > limit {
                return Err(format!(
                    "文件超过 {}MB 预览上限，请在文件夹中显示后用外部应用打开",
                    limit / (1024 * 1024)
                ));
            }
            let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
            let mime = crate::net::commands::mime_for_extension(&display_path);
            return Ok(serde_json::json!({
                "path": display_path,
                "mimeType": mime,
                "base64": encoded,
                "size": bytes.len(),
                "truncated": false,
                "isBinary": true,
            }));
        }
        const MAX_TEXT_BYTES: usize = 256 * 1024;
        let file = std::fs::File::open(&target).map_err(|e| format!("打开文件失败：{e}"))?;
        let mut buf = Vec::with_capacity(MAX_TEXT_BYTES.min(meta.len() as usize) + 1);
        file.take(MAX_TEXT_BYTES as u64 + 1)
            .read_to_end(&mut buf)
            .map_err(|e| format!("读取文件失败：{e}"))?;
        let truncated = buf.len() > MAX_TEXT_BYTES;
        let is_binary = buf.iter().take(8192).any(|&b| b == 0);
        if is_binary {
            return Ok(serde_json::json!({
                "path": display_path,
                "content": "",
                "size": meta.len(),
                "truncated": truncated,
                "isBinary": true,
            }));
        }
        let (content, _) = crate::net::transport::truncate_utf8_bytes(&buf, MAX_TEXT_BYTES);
        Ok(serde_json::json!({
            "path": display_path,
            "content": content,
            "size": meta.len(),
            "truncated": truncated,
            "isBinary": false,
        }))
    })
    .await
    .map_err(|e| format!("读取产物失败：{e}"))?
}

#[tauri::command]
pub fn task_archive(
    state: State<'_, AppState>,
    root: String,
    task_id: String,
    fingerprint: String,
) -> Result<(), String> {
    let workspace = open(&state, &root)?;
    repository::archive(&workspace, &task_id, &fingerprint)
}

/// 从一张已完成的任务派生出一张新的讨论卡。
///
/// 原卡不改：它的状态、结束时间与结论保持原样，新卡用 `phi_source_task` 指回去。
/// 返回新卡（含它的背景区块与用户这一轮的输入），前端直接跳到新卡详情继续讨论。
#[tauri::command]
pub fn task_discussion_derive(
    state: State<'_, AppState>,
    root: String,
    task_id: String,
    note: String,
) -> Result<TaskDetail, String> {
    let workspace = open(&state, &root)?;
    let detail = repository::discussion_derive(&workspace, &task_id, &note)?;
    detail_with_links(&state, &workspace, &detail.task.id)
}

/// 把一张待办列上的执行卡就地转成讨论卡。
///
/// 讨论只在讨论卡里发生，所以普通待办卡要先转类型；转换后卡片内容不变，
/// 详情页才出现输入框。已经开工的卡由 `discussion-not-pending` 拒绝。
#[tauri::command]
pub fn task_discussion_convert(
    state: State<'_, AppState>,
    root: String,
    task_id: String,
    fingerprint: String,
) -> Result<TaskDetail, String> {
    let workspace = open(&state, &root)?;
    let detail = repository::to_discussion(&workspace, &task_id, &fingerprint)?;
    detail_with_links(&state, &workspace, &detail.task.id)
}

/// 删掉一张讨论卡。还在讨论列上就允许删，卡片里的结论也跟着一起消失。
#[tauri::command]
pub fn task_discussion_discard(
    state: State<'_, AppState>,
    root: String,
    task_id: String,
    fingerprint: String,
) -> Result<(), String> {
    let workspace = open(&state, &root)?;
    repository::discard_discussion(&workspace, &task_id, &fingerprint)?;
    // 卡没了，它的对话也不该留着：下次读到同一张卡时不该接上上一轮的聊天。
    let key = workspace.root.to_string_lossy().into_owned();
    state
        .db
        .clear_discussion_turns(&key, &task_id)
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn task_link_session(
    state: State<'_, AppState>,
    root: String,
    task_id: String,
    session_id: String,
    app_id: String,
) -> Result<TaskLink, String> {
    let workspace = open(&state, &root)?;
    if session_id.trim().is_empty() || app_id.trim().is_empty() {
        return Err("invalid-link".into());
    }
    state
        .db
        .link_task_session(
            &workspace.root.to_string_lossy(),
            &task_id.trim().to_uppercase(),
            session_id.trim(),
            app_id.trim(),
        )
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn task_unlink_session(
    state: State<'_, AppState>,
    root: String,
    task_id: String,
    session_id: String,
) -> Result<(), String> {
    let workspace = open(&state, &root)?;
    state
        .db
        .unlink_task_session(
            &workspace.root.to_string_lossy(),
            &task_id.trim().to_uppercase(),
            session_id.trim(),
        )
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::auto_start_input;
    use crate::super_agent::model::RouterSettings;
    use crate::tasks::model::NewTask;

    fn statuses() -> Vec<String> {
        vec!["To Do".into(), "In Progress".into(), "Done".into()]
    }

    fn new_task() -> NewTask {
        NewTask {
            discussion_hold: false,
            discussion_question: None,
            title: "整理今天的AI新闻".into(),
            description: None,
            status: None,
            priority: None,
            assignees: None,
            labels: None,
            dependencies: None,
            acceptance: None,
            recurrence: None,
            schedule: None,
        }
    }

    fn running() -> RouterSettings {
        RouterSettings {
            enabled: true,
            shadow: false,
            ..RouterSettings::default()
        }
    }

    #[test]
    fn new_task_enters_trigger_column_when_router_runs() {
        let (input, auto) = auto_start_input(&running(), &statuses(), new_task());
        assert!(auto, "调度器在跑时新建的卡应当直接交给它");
        assert_eq!(input.status.as_deref(), Some("In Progress"));
    }

    #[test]
    fn shadow_mode_keeps_the_default_column() {
        let settings = RouterSettings {
            shadow: true,
            ..running()
        };
        let (input, auto) = auto_start_input(&settings, &statuses(), new_task());
        assert!(!auto, "影子模式不会派发，挪进执行列只会骗人");
        assert!(input.status.is_none());
    }

    #[test]
    fn disabled_router_keeps_the_default_column() {
        let settings = RouterSettings {
            enabled: false,
            ..running()
        };
        let (_, auto) = auto_start_input(&settings, &statuses(), new_task());
        assert!(!auto);
    }

    #[test]
    fn scheduled_task_waits_for_its_slot() {
        // 排期卡不能「新建即派发」：否则「每天 09:30」建完立刻跑一次，
        // 到点还会再跑，等于白跑一轮。
        for (recurrence, schedule) in [
            (Some("2h".to_string()), None),
            (None, Some("09:30".to_string())),
        ] {
            let input = NewTask {
                recurrence,
                schedule,
                ..new_task()
            };
            let (kept, auto) = auto_start_input(&running(), &statuses(), input);
            assert!(!auto, "带排期的卡要等到点才进执行列");
            assert!(kept.status.is_none());
        }
    }

    #[test]
    fn explicit_status_wins() {
        let input = NewTask {
            status: Some("Done".into()),
            ..new_task()
        };
        let (kept, auto) = auto_start_input(&running(), &statuses(), input);
        assert!(!auto, "用户自己写了状态就不该被改写");
        assert_eq!(kept.status.as_deref(), Some("Done"));
    }

    #[test]
    fn unknown_trigger_column_falls_back() {
        let settings = RouterSettings {
            trigger_status: "执行中".into(),
            ..running()
        };
        let (_, auto) = auto_start_input(&settings, &statuses(), new_task());
        assert!(!auto, "触发列不在看板上时不能写一个不存在的状态");
    }
}
