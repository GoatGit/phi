//! 控制面（R-CT）：让智能体反过来驱动 phi。
//!
//! 三个入口共用一套语义，不各写一份：
//!
//! - **本地 HTTP**（`127.0.0.1:<port>`）：`POST /mcp` 是 MCP 的 JSON-RPC，
//!   `POST /control` 是同一套工具的朴素调用，`POST /events/webhook` 收事件；
//! - **stdio MCP**（`phi mcp`）：把 stdin 的 JSON-RPC 转发给上面那个地址，
//!   于是 Claude Code / Codex 只要配一条命令就能挂载；
//! - **命令行**（`phi task` / `phi run`）：同样走 `/control`。
//!
//! 四条硬约定，都在 [`call`] 这一层实现，绕不过去：
//!
//! 1. **必须带身份**（R-CT-3）。没有调用者身份的请求直接拒绝——一份没有署名的
//!    写操作在卡片历史上就是「不知道谁改的」，那等于没有历史。
//! 2. **越权一律拒绝**（R-CT-4）。删卡、改验收标准、动别人负责的卡，只由人来点。
//! 3. **频次上限**（R-CT-6）。超限返回明确错误，而不是静默失败。
//! 4. **写操作走同一条校验路径**（R-CT-2）。这里只调 `tasks::` 与
//!    `super_agent::` 已有的入口，没有第二套写卡逻辑。

use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::Manager;

use crate::store::AppState;
use crate::super_agent::model::RouterSettings;
use crate::Database;

/// 一次控制面调用的审计记录（R-CT-3 的落地形态）。
///
/// 存 sqlite 而不是写进卡片正文：卡片是用户的任务资产，一次「读看板」也要往里
/// 追加一行会把每张卡变成日志文件；而卡片详情页从这张表读，人照样看得到
/// 「这步是哪个智能体改的」。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry {
    pub root: Option<String>,
    pub task_id: Option<String>,
    pub caller_kind: String,
    pub caller_id: String,
    pub tool: String,
    pub summary: String,
    pub ok: bool,
    pub error: Option<String>,
    pub at: i64,
}

/// 调用者身份。`kind` 只允许三种：`agent`（智能体）、`run`（某次运行的 worker）、
/// `cli`（人从命令行调的脚本）。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Caller {
    pub kind: String,
    pub id: String,
}

impl Caller {
    /// 解析 `"agent:engineer"` 这种一行写法，也接受 `{kind, id}` 对象。
    pub fn parse(value: &Value) -> Result<Self, String> {
        if let Some(text) = value.as_str() {
            let (kind, id) = text
                .split_once(':')
                .ok_or_else(|| "caller-invalid".to_string())?;
            return Self::new(kind, id);
        }
        let kind = value
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| "caller-invalid".to_string())?;
        let id = value
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "caller-invalid".to_string())?;
        Self::new(kind, id)
    }

    pub fn new(kind: &str, id: &str) -> Result<Self, String> {
        let kind = kind.trim().to_lowercase();
        if !matches!(kind.as_str(), "agent" | "run" | "cli") {
            return Err(format!("caller-kind-invalid:{kind}"));
        }
        let id = id.trim().to_string();
        if id.is_empty() || id.chars().count() > 128 {
            return Err("caller-invalid".into());
        }
        Ok(Self { kind, id })
    }

    fn label(&self) -> String {
        format!("{}:{}", self.kind, self.id)
    }
}

/// 一张卡的调用历史，给卡片详情页展示。
#[tauri::command]
pub fn control_task_audit(
    state: tauri::State<'_, AppState>,
    root: String,
    task_id: String,
    limit: Option<usize>,
) -> Result<Vec<AuditEntry>, String> {
    state
        .db
        .control_audit(&root, &task_id, limit.unwrap_or(20).min(100))
        .map_err(|error| error.to_string())
}

/// 控制面暴露给外面的工具清单（MCP 的 `tools/list` 就是它）。
///
/// 只读与写混在一张表里，但 `is_write` 会把写挑出来限流与记审计；
/// 「不允许」的三件事不在这张表里，调用方会在 [`call`] 里收到明说的拒绝理由。
pub fn tools() -> Vec<Value> {
    vec![
        json!({
            "name": "board.list",
            "description": "查看看板：所有已登记仓库的列与卡片，以及每张卡的运行态。",
            "inputSchema": {
                "type": "object",
                "properties": { "root": { "type": "string", "description": "只看这一个仓库" } }
            }
        }),
        json!({
            "name": "task.get",
            "description": "读一张卡：正文、验收标准、运行态与调用历史。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string" },
                    "taskId": { "type": "string" }
                },
                "required": ["root", "taskId"]
            }
        }),
        json!({
            "name": "task.create",
            "description": "建一张卡。标题必填；描述、状态、标签、归属、验收标准可选。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string" },
                    "title": { "type": "string" },
                    "description": { "type": "string" },
                    "status": { "type": "string" },
                    "labels": { "type": "array", "items": { "type": "string" } },
                    "assignees": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["root", "title"]
            }
        }),
        json!({
            "name": "task.set_status",
            "description": "改一张卡所在的列。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string" },
                    "taskId": { "type": "string" },
                    "status": { "type": "string" }
                },
                "required": ["root", "taskId", "status"]
            }
        }),
        json!({
            "name": "task.comment",
            "description": "往卡片正文的「评论」段追加一句，会署上调用者身份。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string" },
                    "taskId": { "type": "string" },
                    "text": { "type": "string" }
                },
                "required": ["root", "taskId", "text"]
            }
        }),
        json!({
            "name": "run.status",
            "description": "读运行状态。给 taskId 就只看那一个，否则返回全部。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string" },
                    "taskId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "run.start",
            "description": "开始一张卡（等于人在看板上按「开始」）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string" },
                    "taskId": { "type": "string" }
                },
                "required": ["root", "taskId"]
            }
        }),
        json!({
            "name": "run.stop",
            "description": "暂停一张卡的运行（工作树按失败策略清理）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string" },
                    "taskId": { "type": "string" }
                },
                "required": ["root", "taskId"]
            }
        }),
        json!({
            "name": "engine.list_configured",
            "description": "【L0 只读】列出本机真实已配置可用模型的引擎清单（绝不伪造未配置引擎）。",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "bot.list",
            "description": "【L0 只读】查看当前团队编制：全部 Bot、职责、默认工作区与群组列表。",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "workspace.list",
            "description": "【L0 只读】查看已登记的本地工作区列表。",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "governance.snapshot",
            "description": "【L0 只读】读取自动治理系统与公司大脑快照（健康分、质检率、预算账单、Bot 记分卡、RSI 提案与日报）。",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "governance.generate_digest",
            "description": "【L1 可逆】生成并存档今日 1 页纸治理日报。",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "org.propose_team",
            "description": "【L1 草案】根据业务场景与本机已配置引擎生成建队蓝图草案（需用户点确认卡后才真正创建）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "scenario": { "type": "string", "description": "业务与协作场景描述" },
                    "workspaceRoot": { "type": "string", "description": "可选默认绑定工作区" }
                },
                "required": ["scenario"]
            }
        }),
        json!({
            "name": "governance.propose_memory",
            "description": "【L1 草案】向公司大脑提交一条复盘/制度记忆草案（供人工确认晋升）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "category": { "type": "string" },
                    "title": { "type": "string" },
                    "content": { "type": "string" }
                },
                "required": ["title", "content"]
            }
        }),
        json!({
            "name": "governance.propose_bot_tuning",
            "description": "【L1 草案】输出某个 Bot 的调优建议草案（不直接修改配置）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "botId": { "type": "string" },
                    "suggestion": { "type": "string" }
                },
                "required": ["botId", "suggestion"]
            }
        }),
    ]
}

/// 写操作工具集合（限流与审计）。
fn is_write(tool: &str) -> bool {
    matches!(
        tool,
        "task.create"
            | "task.set_status"
            | "task.comment"
            | "run.start"
            | "run.stop"
            | "governance.generate_digest"
            | "org.propose_team"
            | "governance.propose_memory"
            | "governance.propose_bot_tuning"
    )
}

/// 智能体永远不能做的事（R-CT-4 · L3 硬红线）。列在这里而不是「没实现」，
/// 是为了让调用方收到一句能读懂的拒绝，而不是一个「未知工具」。
pub(crate) fn denied(tool: &str) -> Option<&'static str> {
    match tool {
        "task.delete" | "task.archive" => {
            Some("删卡只能由人在看板上操作：智能体删掉的卡没有回收站，也没有第二个人能复核。")
        }
        "task.set_acceptance" => {
            Some("验收标准只能由人改：让执行者自己改验收标准，等于让它自己判自己通过。")
        }
        "bot.delete" => Some("删除 Bot 只能由人操作，避免误删历史职责与编排引用。"),
        "secret.read" | "key.export" => {
            Some("凭证与签名私钥属于 L3 硬红线，严禁通过控制面读取或导出。")
        }
        "auth.disable" => Some("严禁智能体关闭鉴权、签名校验或沙箱开关。"),
        "review.force_merge" => Some("严禁智能体绕过人工审阅与验证证据强制合并高风险改动。"),
        _ => None,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TokenTier {
    /// 共享 `control_token`：调用方自报身份，不可信为 `cli`，写操作计入共享令牌桶。
    Shared,
    /// 仅写入本机 0600 `control-cli.json` 的 `cliToken`：供本地 CLI 使用。
    Cli,
}

#[derive(Clone, Debug)]
pub(crate) struct CallerAuth {
    pub caller: Caller,
    pub trusted_cli: bool,
    pub identity_bound: bool,
}

#[derive(Debug)]
enum CallerError {
    Missing,
    CliForbidden,
}

/// 执行一次控制面调用。
///
/// 所有入口（HTTP / stdio MCP / 命令行）最后都落到这里，所以鉴权、限流、审计
/// 只有一份实现。
#[allow(dead_code)]
pub async fn call(
    app: &tauri::AppHandle,
    tool: &str,
    args: Value,
    caller: &Caller,
) -> Result<Value, String> {
    let auth = CallerAuth {
        caller: caller.clone(),
        trusted_cli: caller.kind == "cli",
        identity_bound: true,
    };
    call_with_auth(app, tool, args, &auth).await
}

async fn call_with_auth(
    app: &tauri::AppHandle,
    tool: &str,
    args: Value,
    auth: &CallerAuth,
) -> Result<Value, String> {
    let caller = &auth.caller;
    let db = {
        let state = app.state::<AppState>();
        state.db.clone()
    };
    if let Some(reason) = denied(tool) {
        audit(
            &db,
            tool,
            args.clone(),
            caller,
            None,
            Err(reason.to_string()),
        );
        return Err(format!("denied-by-policy:{reason}"));
    }
    let known = tools()
        .iter()
        .any(|spec| spec.get("name").and_then(Value::as_str) == Some(tool));
    if !known {
        let err = format!("unknown-tool:{tool}");
        audit(&db, tool, args.clone(), caller, None, Err(err.clone()));
        return Err(err);
    }

    if is_write(tool) {
        if let Some(reason) = write_gate(&db, tool) {
            audit(&db, tool, args.clone(), caller, None, Err(reason.clone()));
            return Err(format!("denied-by-policy:{reason}"));
        }
        if let Err(error) = charge_write_with_auth(&db, caller, tool, auth.identity_bound) {
            audit(&db, tool, args.clone(), caller, None, Err(error.clone()));
            return Err(error);
        }
    }
    let target = Target::from_args(&args);
    let outcome = dispatch(app, &db, tool, &args, auth).await;
    audit(
        &db,
        tool,
        args.clone(),
        caller,
        Some(target),
        outcome.clone(),
    );
    outcome
}

/// 审计用的「这次动了哪个仓库的哪张卡」。失败时尽量从参数里取。
#[derive(Clone, Debug, Default)]
struct Target {
    root: Option<String>,
    task_id: Option<String>,
}

impl Target {
    fn from_args(args: &Value) -> Self {
        let text = |key: &str| {
            args.get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
        };
        Self {
            root: text("root"),
            task_id: text("taskId"),
        }
    }
}

fn audit(
    db: &Database,
    tool: &str,
    args: Value,
    caller: &Caller,
    target: Option<Target>,
    outcome: Result<Value, String>,
) {
    let target = target.unwrap_or_else(|| Target::from_args(&args));
    let (ok, error) = match &outcome {
        Ok(_) => (true, None),
        Err(error) => (false, Some(error.clone())),
    };
    let entry = AuditEntry {
        root: target.root.clone(),
        task_id: target.task_id.clone(),
        caller_kind: caller.kind.clone(),
        caller_id: caller.id.clone(),
        tool: tool.to_string(),
        summary: summarize(tool, &args),
        ok,
        error,
        at: crate::super_agent::store::now_ms(),
    };
    if let Err(error) = db.record_control_audit(&entry) {
        log::warn!("control audit write failed tool={tool}: {error}");
    }
}

/// 一句人能读的摘要。不把整个参数对象塞进去：那里面可能有很长的正文。
fn summarize(tool: &str, args: &Value) -> String {
    let field = |key: &str| {
        args.get(key)
            .and_then(Value::as_str)
            .map(|value| value.chars().take(120).collect::<String>())
            .unwrap_or_default()
    };
    match tool {
        "task.create" => field("title"),
        "task.comment" => field("text"),
        "task.set_status" => field("status"),
        "org.propose_team" => field("scenario"),
        "governance.propose_memory" => field("title"),
        "governance.propose_bot_tuning" => field("botId"),
        _ => {
            let task = field("taskId");
            if task.is_empty() {
                field("root")
            } else {
                task
            }
        }
    }
}

/// 写入口的开关（R-CT-5）。
///
/// `control_enabled` 只回答「端口开不开」；写要不要放开是另一个问题：同一台机器上
/// 的脚本拿到令牌就能建卡、改卡、起停运行，这件事应该是一次显式选择，而不是
/// 「想用只读接口所以顺手也开了写」的副作用。所以默认关闭，拒的时候把开关名字说清。
///
/// 读不到设置时按关闭处理：这里问的是「能不能写」，取不到答案就不能写。
fn write_gate(db: &Database, tool: &str) -> Option<String> {
    let blocked = db
        .router_settings()
        .map(|settings| write_blocked(tool, &settings))
        .unwrap_or_else(|_| is_write(tool));
    if !blocked {
        return None;
    }
    Some(format!(
        "控制面写入口默认关闭，{tool} 未执行：要建卡、改状态、发批注、起停运行，\
         请在「调度 → 运行环境 → 控制面」里打开「允许写」，或直接在看板上操作。\
         只读工具（board.list / task.get / run.status 等）不受影响。"
    ))
}

/// 这一工具是否属于「受写开关管控、而开关没开」的情形。抽成纯函数为了能被测。
fn write_blocked(tool: &str, settings: &RouterSettings) -> bool {
    is_write(tool) && !settings.control_write_enabled
}

/// 频次上限（R-CT-6）。
///
/// 窗口取「这一次运行有多久」：调用者是某次运行的 worker 时，从它开始跑的那一刻
/// 算起；其它调用者（智能体、命令行）按最近一小时算。这样「一次运行内最多写 N 次」
/// 是真的按运行算，而不是按一个拍脑袋的固定窗口。
#[cfg(test)]
fn charge_write(db: &Database, caller: &Caller, tool: &str) -> Result<(), String> {
    charge_write_with_auth(db, caller, tool, true)
}

fn charge_write_with_auth(
    db: &Database,
    caller: &Caller,
    tool: &str,
    identity_bound: bool,
) -> Result<(), String> {
    let settings = db.router_settings().map_err(|error| error.to_string())?;
    let limit = settings.control_write_limit;
    if limit == 0 {
        let _ = db.record_control_write(
            &caller.kind,
            &caller.id,
            crate::super_agent::store::now_ms(),
        );
        return Ok(());
    }
    let now = crate::super_agent::store::now_ms();
    if !identity_bound {
        // 共享控制面令牌下调用方可随意轮换 `agent:<id>`，必须叠加令牌级桶防绕过限流。
        let shared_since = now - 60 * 60 * 1000;
        let shared_allowed = db
            .try_charge_control_write("shared_token", "control", shared_since, now, limit)
            .map_err(|error| error.to_string())?;
        if let Err(used) = shared_allowed {
            let minutes = ((now - shared_since) / 60_000).max(1);
            return Err(format!(
                "write-rate-limited:{} 分钟内共享令牌已写 {used} 次（上限 {limit}），{} 被拒绝",
                minutes, tool
            ));
        }
    }
    let since = if caller.kind == "run" {
        db.router_runs()
            .ok()
            .and_then(|runs| {
                runs.into_iter()
                    .find(|run| run.session_id.as_deref() == Some(caller.id.as_str()))
                    .and_then(|run| run.started_at)
            })
            .unwrap_or(now - 60 * 60 * 1000)
    } else {
        now - 60 * 60 * 1000
    };
    let allowed = db
        .try_charge_control_write(&caller.kind, &caller.id, since, now, limit)
        .map_err(|error| error.to_string())?;
    if let Err(used) = allowed {
        let minutes = ((now - since) / 60_000).max(1);
        return Err(format!(
            "write-rate-limited:{} 分钟内已写 {used} 次（上限 {limit}），{} 被拒绝",
            minutes, tool
        ));
    }
    Ok(())
}

async fn dispatch(
    app: &tauri::AppHandle,
    db: &Database,
    tool: &str,
    args: &Value,
    auth: &CallerAuth,
) -> Result<Value, String> {
    let caller = &auth.caller;
    match tool {
        "board.list" => board_list(db, args),
        "task.get" => task_get(db, args),
        "task.create" => task_create(db, args, caller),
        "task.set_status" => task_set_status(db, args, auth),
        "task.comment" => task_comment(db, args, auth),
        "run.status" => run_status(db, args),
        "run.start" => run_start(app, db, args, auth).await,
        "run.stop" => run_stop(app, db, args, auth).await,
        "engine.list_configured" => {
            let dir = crate::config::get_app_config_dir();
            let engines = crate::super_agent::autogov::configured_engines(db, &dir)?;
            Ok(json!({ "engines": engines }))
        }
        "bot.list" => {
            let settings = crate::bots::commands::ensure_lead_bot(db)?;
            let groups = db.list_bot_groups().map_err(|e| e.to_string())?;
            Ok(json!({ "bots": settings.agents, "groups": groups }))
        }
        "workspace.list" => {
            let roots = db.task_workspaces().map_err(|e| e.to_string())?;
            Ok(json!({ "workspaces": roots }))
        }
        "governance.snapshot" => {
            let dir = crate::config::get_app_config_dir();
            let snap = crate::super_agent::governance::collect_snapshot(
                db,
                &dir,
                crate::super_agent::store::now_ms(),
            )?;
            serde_json::to_value(snap).map_err(|e| e.to_string())
        }
        "governance.generate_digest" => {
            let dir = crate::config::get_app_config_dir();
            let rec = crate::super_agent::governance::generate_daily_digest(
                db,
                &dir,
                crate::super_agent::store::now_ms(),
            )?;
            crate::super_agent::runtime::emit_router_updated(app, "governance-digest");
            serde_json::to_value(rec).map_err(|e| e.to_string())
        }
        "org.propose_team" => {
            let scenario = require_str(args, "scenario")?;
            let ws = args.get("workspaceRoot").and_then(Value::as_str);
            let dir = crate::config::get_app_config_dir();
            let bp = crate::super_agent::autogov::draft_team_blueprint(db, &dir, &scenario, ws)?;
            Ok(json!({ "status": "proposal", "tier": "L1", "blueprint": bp }))
        }
        "governance.propose_memory" => {
            let title = require_str(args, "title")?;
            let content = require_str(args, "content")?;
            let category = args
                .get("category")
                .and_then(Value::as_str)
                .unwrap_or("policy");
            Ok(json!({
                "status": "proposal",
                "tier": "L1",
                "memoryDraft": {
                    "category": category,
                    "title": title,
                    "content": content,
                }
            }))
        }
        "governance.propose_bot_tuning" => {
            let bot_id = require_str(args, "botId")?;
            let suggestion = require_str(args, "suggestion")?;
            Ok(json!({
                "status": "proposal",
                "tier": "L1",
                "tuningDraft": {
                    "botId": bot_id,
                    "suggestion": suggestion,
                }
            }))
        }
        other => Err(format!("unknown-tool:{other}")),
    }
}

fn require_str(args: &Value, key: &str) -> Result<String, String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .ok_or_else(|| format!("missing-argument:{key}"))
}

fn board_list(db: &Database, args: &Value) -> Result<Value, String> {
    let roots: Vec<String> = match args.get("root").and_then(Value::as_str) {
        Some(root) if !root.trim().is_empty() => vec![root.trim().to_string()],
        _ => db.task_workspaces().map_err(|error| error.to_string())?,
    };
    let runs = db.router_runs().map_err(|error| error.to_string())?;
    let mut boards = Vec::new();
    for root in roots {
        // 一个仓库读不出来不该让整张看板失败：把错误写在这个仓库名下。
        let board = match crate::tasks::commands::open_in(db, &root) {
            Ok(workspace) => match crate::tasks::repository::list(&workspace) {
                Ok(tasks) => json!({
                    "root": root,
                    "projectName": workspace.config.project_name,
                    "statuses": workspace.config.statuses,
                    "tasks": tasks.iter().map(|task| json!({
                        "id": task.id,
                        "title": task.title,
                        "status": task.status,
                        "assignees": task.assignees,
                        "labels": task.labels,
                        "dependencies": task.dependencies,
                        "acceptance": [task.acceptance_done, task.acceptance_total],
                    })).collect::<Vec<_>>(),
                    "runStates": runs.iter()
                        .filter(|run| run.root == root)
                        .map(|run| json!({
                            "taskId": run.task_id,
                            "state": run.state.as_str(),
                            "detail": run.detail,
                        }))
                        .collect::<Vec<_>>(),
                }),
                Err(error) => json!({ "root": root, "error": error }),
            },
            Err(error) => json!({ "root": root, "error": error.to_string() }),
        };
        boards.push(board);
    }
    Ok(json!({ "boards": boards }))
}

fn task_get(db: &Database, args: &Value) -> Result<Value, String> {
    let root = require_str(args, "root")?;
    let task_id = require_str(args, "taskId")?;
    let workspace = crate::tasks::commands::open_in(db, &root)?;
    let detail = crate::tasks::repository::read(&workspace, &task_id)?;
    let run = db
        .router_run(&root, &task_id)
        .map_err(|error| error.to_string())?;
    let history = db
        .control_audit(&root, &task_id, 20)
        .map_err(|error| error.to_string())?;
    Ok(json!({
        "task": detail.task,
        "body": detail.body,
        "acceptance": detail.acceptance,
        "sections": detail.sections,
        "run": run,
        "history": history,
    }))
}

fn task_create(db: &Database, args: &Value, caller: &Caller) -> Result<Value, String> {
    let root = require_str(args, "root")?;
    let title = require_str(args, "title")?;
    let workspace = crate::tasks::commands::open_in(db, &root)?;
    let list_of_strings = |key: &str| -> Option<Vec<String>> {
        args.get(key).and_then(Value::as_array).map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
                .collect()
        })
    };
    let input = crate::tasks::model::NewTask {
        title,
        description: args
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_string)
            .filter(|value| !value.trim().is_empty()),
        status: args
            .get("status")
            .and_then(Value::as_str)
            .map(str::to_string)
            .filter(|value| !value.trim().is_empty()),
        assignees: list_of_strings("assignees"),
        labels: list_of_strings("labels"),
        ..Default::default()
    };
    let detail = crate::tasks::repository::create(&workspace, &input)?;
    // 建卡的人自己写一句出处：看板上看到这张卡时，人能顺着这句找到是谁建的。
    let note = format!(
        "{} · {} 通过控制面建卡",
        crate::tasks::document::timestamp(),
        caller.label()
    );
    let detail = crate::tasks::repository::append_section_notes(
        &workspace,
        &detail.task.id,
        "评论",
        &[note],
        None,
    )
    .unwrap_or(detail);
    Ok(json!({ "task": detail.task, "body": detail.body }))
}

/// 智能体不能动「不归它管」的卡（R-CT-4）。
///
/// 判据是卡片上的归属：写了归属而且不是它，就拒绝。没写归属的卡不拦——
/// 那本来就是「谁都能接」的活。
#[cfg(test)]
pub(crate) fn ensure_allowed(
    db: &Database,
    root: &str,
    task_id: &str,
    caller: &Caller,
) -> Result<(), String> {
    ensure_allowed_with_auth(db, root, task_id, caller, caller.kind == "cli")
}

pub(crate) fn ensure_allowed_with_auth(
    db: &Database,
    root: &str,
    task_id: &str,
    caller: &Caller,
    trusted_cli: bool,
) -> Result<(), String> {
    if caller.kind == "cli" && trusted_cli {
        return Ok(());
    }
    let workspace = crate::tasks::commands::open_in(db, root)?;
    let detail = crate::tasks::repository::read(&workspace, task_id)
        .map_err(|err| format!("card-unreadable:{err}"))?;
    let settings: RouterSettings = db.router_settings().map_err(|error| error.to_string())?;
    let claimed: Vec<String> = detail
        .task
        .assignees
        .iter()
        .map(|value| value.trim().trim_start_matches('@').to_string())
        .filter(|value| !value.is_empty())
        .collect();
    if claimed.is_empty() {
        return Ok(());
    }
    // 归属可能写成智能体 id，也可能写成应用 id（老卡）：用同一套解析认回来。
    let resolved = detail.task.assignees.iter().any(|value| {
        let id = value.trim().trim_start_matches('@');
        id == caller.id
            || settings
                .agents
                .iter()
                .any(|agent| agent.id == id && agent.app_id == caller.id)
    });
    if resolved {
        return Ok(());
    }
    // 调用者是某次运行的 worker 时，`id` 是会话 id 而不是智能体 id。
    // 只要这张卡正跑在这个会话里，就是「它自己负责的那张卡」。
    if caller.kind == "run"
        && db
            .router_run(root, task_id)
            .ok()
            .flatten()
            .and_then(|run| run.session_id)
            .as_deref()
            == Some(caller.id.as_str())
    {
        return Ok(());
    }
    Err(format!(
        "not-your-card:{task_id} 归属 {}",
        claimed.join(" / ")
    ))
}

fn task_set_status(db: &Database, args: &Value, auth: &CallerAuth) -> Result<Value, String> {
    let caller = &auth.caller;
    let root = require_str(args, "root")?;
    let task_id = require_str(args, "taskId")?;
    let status = require_str(args, "status")?;
    ensure_allowed_with_auth(db, &root, &task_id, caller, auth.trusted_cli)?;
    let workspace = crate::tasks::commands::open_in(db, &root)?;
    let current = crate::tasks::repository::read(&workspace, &task_id)?;
    if !workspace.config.statuses.iter().any(|item| item == &status) {
        return Err(format!(
            "unknown-status:{status}（看板上的列：{}）",
            workspace.config.statuses.join(" / ")
        ));
    }
    let detail = crate::tasks::repository::set_status(
        &workspace,
        &task_id,
        &status,
        &current.task.fingerprint,
    )?;
    Ok(json!({ "task": detail.task }))
}

fn task_comment(db: &Database, args: &Value, auth: &CallerAuth) -> Result<Value, String> {
    let caller = &auth.caller;
    let root = require_str(args, "root")?;
    let task_id = require_str(args, "taskId")?;
    let text = require_str(args, "text")?;
    ensure_allowed_with_auth(db, &root, &task_id, caller, auth.trusted_cli)?;
    let workspace = crate::tasks::commands::open_in(db, &root)?;
    let note = format!(
        "{} · {} · {}",
        crate::tasks::document::timestamp(),
        caller.label(),
        text.replace('\n', " ")
    );
    let detail = crate::tasks::repository::append_section_notes(
        &workspace,
        &task_id,
        "评论",
        &[note],
        None,
    )?;
    Ok(json!({ "task": detail.task, "body": detail.body }))
}

fn run_status(db: &Database, args: &Value) -> Result<Value, String> {
    let root = args.get("root").and_then(Value::as_str);
    let task_id = args.get("taskId").and_then(Value::as_str);
    let runs = db.router_runs().map_err(|error| error.to_string())?;
    let filtered: Vec<_> = runs
        .into_iter()
        .filter(|run| root.is_none_or(|root| run.root == root))
        .filter(|run| task_id.is_none_or(|task| run.task_id == task))
        .collect();
    serde_json::to_value(filtered).map_err(|error| error.to_string())
}

async fn run_start(
    app: &tauri::AppHandle,
    db: &Database,
    args: &Value,
    auth: &CallerAuth,
) -> Result<Value, String> {
    let root = require_str(args, "root")?;
    let task_id = require_str(args, "taskId")?;
    ensure_allowed_with_auth(db, &root, &task_id, &auth.caller, auth.trusted_cli)?;
    let _guard = crate::super_agent::tick::TICK_LOCK.lock().await;
    crate::super_agent::commands::start_task_locked(app, db, &root, &task_id).await?;
    Ok(json!({ "started": true }))
}

async fn run_stop(
    app: &tauri::AppHandle,
    db: &Database,
    args: &Value,
    auth: &CallerAuth,
) -> Result<Value, String> {
    let root = require_str(args, "root")?;
    let task_id = require_str(args, "taskId")?;
    // 停别人的运行和改别人的卡一样，不是它能决定的事（R-CT-4）。
    ensure_allowed_with_auth(db, &root, &task_id, &auth.caller, auth.trusted_cli)?;
    let _guard = crate::super_agent::tick::TICK_LOCK.lock().await;
    crate::super_agent::commands::pause_task_locked(app, db, &root, &task_id).await?;
    Ok(json!({ "stopped": true }))
}

// ---------------------------------------------------------------- HTTP 服务

/// 正在跑的本地服务。重启时先 abort 掉旧的，端口不会打架。
static SERVER: Mutex<Option<Running>> = Mutex::new(None);

struct Running {
    handle: tauri::async_runtime::JoinHandle<()>,
}

/// 控制面写下的连接信息，给 `phi mcp` 等共享令牌调用方用。
///
/// 放配置目录、权限 0600：仅包含共享 `token`，绝不暴露 `cliToken`。
fn endpoint_path() -> std::path::PathBuf {
    crate::config::get_app_config_dir().join("control.json")
}

/// 本机 CLI 专用连接信息（含独立 `cliToken`，权限 0600），与共享 `control.json` 分离。
fn cli_endpoint_path() -> std::path::PathBuf {
    crate::config::get_app_config_dir().join("control-cli.json")
}

fn parse_endpoint_field(raw: &str, token_key: &str) -> Option<(u16, String)> {
    let value: Value = serde_json::from_str(raw).ok()?;
    let raw_port = value.get("port").and_then(Value::as_u64)?;
    let port = u16::try_from(raw_port).ok()?;
    let token = value.get(token_key).and_then(Value::as_str)?.to_string();
    (port > 0 && !token.is_empty()).then_some((port, token))
}

fn parse_shared_endpoint(raw: &str) -> Option<(u16, String)> {
    parse_endpoint_field(raw, "token")
}

pub fn endpoint() -> Option<(u16, String)> {
    let raw = std::fs::read_to_string(endpoint_path()).ok()?;
    parse_shared_endpoint(&raw)
}

pub fn cli_endpoint() -> Option<(u16, String)> {
    let raw = std::fs::read_to_string(cli_endpoint_path()).ok()?;
    parse_endpoint_field(&raw, "cliToken")
}

/// 按设置启动或停掉控制面。设置保存后、应用启动时各调一次。
pub fn restart(app: &tauri::AppHandle, settings: &RouterSettings) {
    let mut guard = SERVER.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(running) = guard.take() {
        running.handle.abort();
    }
    let path = endpoint_path();
    let cli_path = cli_endpoint_path();
    if !settings.control_enabled {
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(&cli_path);
        return;
    }
    let token = if settings.control_token.trim().is_empty() {
        // 没配就生成一个并落盘：一个空令牌等于没有令牌，那比不开放更糟。
        let token = uuid::Uuid::new_v4().to_string();
        let db = {
            let state = app.state::<AppState>();
            state.db.clone()
        };
        let mut next = settings.clone();
        next.control_token = token.clone();
        if let Err(error) = db.save_router_settings(&next) {
            log::error!("control token persist failed: {error}");
        }
        token
    } else {
        settings.control_token.trim().to_string()
    };
    let port = settings.control_port.max(1024);
    let mut cli_token = uuid::Uuid::new_v4().to_string();
    while cli_token == token {
        cli_token = uuid::Uuid::new_v4().to_string();
    }
    let shared_display = json!({ "port": port, "token": token });
    if let Err(error) = write_endpoint(&path, &shared_display.to_string()) {
        log::error!("control endpoint write failed: {error}");
        return;
    }
    let cli_display = json!({ "port": port, "cliToken": cli_token });
    if let Err(error) = write_endpoint(&cli_path, &cli_display.to_string()) {
        log::error!("control cli endpoint write failed: {error}");
        let _ = std::fs::remove_file(&path);
        return;
    }
    let app = app.clone();
    let handle = tauri::async_runtime::spawn(async move {
        if let Err(error) = serve(app, port, token, cli_token).await {
            log::error!("control plane stopped: {error}");
        }
    });
    *guard = Some(Running { handle });
}

fn write_endpoint(path: &std::path::Path, contents: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let tmp = path.with_extension(format!(
        "json.{}.{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp).map_err(|error| error.to_string())?;
        if let Err(error) = file
            .write_all(contents.as_bytes())
            .and_then(|()| file.sync_all())
        {
            let _ = std::fs::remove_file(&tmp);
            return Err(error.to_string());
        }
    }
    if let Err(error) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(error.to_string());
    }
    Ok(())
}

#[derive(Clone)]
struct HttpState {
    app: tauri::AppHandle,
    token: String,
    cli_token: String,
}

async fn serve(
    app: tauri::AppHandle,
    port: u16,
    token: String,
    cli_token: String,
) -> Result<(), String> {
    use axum::routing::{get, post};

    let state = HttpState {
        app,
        token,
        cli_token,
    };
    let router = axum::Router::new()
        .route("/health", get(health))
        .route("/mcp", post(mcp))
        .route("/control", post(control))
        .route("/events/webhook", post(webhook))
        .with_state(state);
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|error| format!("control-bind:{error}"))?;
    log::info!("control plane listening on 127.0.0.1:{port}");
    axum::serve(listener, router)
        .await
        .map_err(|error| format!("control-serve:{error}"))
}

async fn health() -> axum::Json<Value> {
    axum::Json(json!({ "ok": true, "app": "phi" }))
}

/// 常量时间比较。长度不同直接不等——长度本身不是秘密。
fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter()
        .zip(right)
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

/// 校验 `x-hub-signature-256`（`sha256=<hex>`）。
///
/// 对原始 body 算 HMAC：先反序列化再重新拼一遍会得到不同的字节，
/// 签名就永远对不上。
fn verify_signature(secret: &str, body: &str, header: &str) -> bool {
    use hmac::Mac;

    let Some(hex) = header.trim().strip_prefix("sha256=") else {
        return false;
    };
    let Ok(expected) = decode_hex(hex) else {
        return false;
    };
    let mut mac = match <hmac::Hmac<sha2::Sha256> as hmac::Mac>::new_from_slice(secret.as_bytes()) {
        Ok(mac) => mac,
        Err(_) => return false,
    };
    mac.update(body.as_bytes());
    constant_time_eq(&mac.finalize().into_bytes(), &expected)
}

fn decode_hex(text: &str) -> Result<Vec<u8>, ()> {
    let bytes = text.as_bytes();
    if bytes.len() % 2 != 0 {
        return Err(());
    }
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks(2) {
        let high = (pair[0] as char).to_digit(16).ok_or(())?;
        let low = (pair[1] as char).to_digit(16).ok_or(())?;
        out.push((high * 16 + low) as u8);
    }
    Ok(out)
}

fn authorize_token(
    shared_token: &str,
    cli_token: &str,
    headers: &axum::http::HeaderMap,
) -> Option<TokenTier> {
    let supplied = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim_start_matches("Bearer ").trim().to_string())
        .or_else(|| {
            headers
                .get("x-phi-token")
                .and_then(|value| value.to_str().ok())
                .map(str::to_string)
        })?;
    if !cli_token.is_empty() && constant_time_eq(supplied.as_bytes(), cli_token.as_bytes()) {
        return Some(TokenTier::Cli);
    }
    if !shared_token.is_empty() && constant_time_eq(supplied.as_bytes(), shared_token.as_bytes()) {
        return Some(TokenTier::Shared);
    }
    None
}

fn resolve_http_caller(
    tier: TokenTier,
    headers: &axum::http::HeaderMap,
    params: Option<&Value>,
) -> Result<CallerAuth, CallerError> {
    let caller = caller_from(headers, params).ok_or(CallerError::Missing)?;
    if tier == TokenTier::Shared && caller.kind == "cli" {
        return Err(CallerError::CliForbidden);
    }
    let is_trusted_cli = tier == TokenTier::Cli && caller.kind == "cli";
    Ok(CallerAuth {
        caller,
        trusted_cli: is_trusted_cli,
        identity_bound: is_trusted_cli,
    })
}

fn caller_from(headers: &axum::http::HeaderMap, params: Option<&Value>) -> Option<Caller> {
    let from_header = headers
        .get("x-phi-caller")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let candidate = from_header.or_else(|| {
        params
            .and_then(|params| params.get("caller").or_else(|| params.get("_meta")))
            .map(Value::to_string)
    })?;
    let value: Value = serde_json::from_str(&candidate)
        .unwrap_or_else(|_| Value::String(candidate.trim_matches('"').to_string()));
    Caller::parse(&value).ok()
}

async fn mcp(
    axum::extract::State(state): axum::extract::State<HttpState>,
    headers: axum::http::HeaderMap,
    body: String,
) -> axum::response::Response {
    use axum::response::IntoResponse;

    let Some(tier) = authorize_token(&state.token, &state.cli_token, &headers) else {
        return (axum::http::StatusCode::UNAUTHORIZED, "unauthorized").into_response();
    };
    let request: Value = match serde_json::from_str(&body) {
        Ok(value) => value,
        Err(_) => return json_rpc_error(Value::Null, -32700, "parse error"),
    };
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    let method = request
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let params = request.get("params").cloned().unwrap_or(Value::Null);

    match method.as_str() {
        "initialize" => json_rpc_result(
            id,
            json!({
                "protocolVersion": params.get("protocolVersion").cloned()
                    .unwrap_or_else(|| json!("2024-11-05")),
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "phi", "version": env!("CARGO_PKG_VERSION") },
            }),
        ),
        // 通知没有返回值：MCP 客户端只要 202 就够。
        "notifications/initialized" | "initialized" => {
            axum::http::StatusCode::ACCEPTED.into_response()
        }
        "ping" => json_rpc_result(id, json!({})),
        "tools/list" => json_rpc_result(id, json!({ "tools": tools() })),
        "tools/call" => {
            let auth = match resolve_http_caller(tier, &headers, Some(&params)) {
                Ok(auth) => auth,
                Err(CallerError::Missing) => {
                    return json_rpc_error(
                        id,
                        -32602,
                        "缺少调用者身份：请在 MCP 配置里设置环境变量 PHI_CALLER=agent:<智能体 id>，\
                         或用 x-phi-caller 请求头声明。没有署名的写操作无法进审计。",
                    );
                }
                Err(CallerError::CliForbidden) => {
                    return json_rpc_error(
                        id,
                        -32602,
                        "cli-caller-forbidden: 共享控制面令牌不允许声明 cli 身份",
                    );
                }
            };
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let arguments = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match call_with_auth(&state.app, &name, arguments, &auth).await {
                Ok(value) => json_rpc_result(
                    id,
                    json!({
                        "content": [{ "type": "text", "text": value.to_string() }],
                        "isError": false,
                    }),
                ),
                Err(error) => json_rpc_result(
                    id,
                    json!({
                        "content": [{ "type": "text", "text": error }],
                        "isError": true,
                    }),
                ),
            }
        }
        other => json_rpc_error(id, -32601, &format!("unknown method: {other}")),
    }
}

fn json_rpc_result(id: Value, result: Value) -> axum::response::Response {
    use axum::response::IntoResponse;
    axum::Json(json!({ "jsonrpc": "2.0", "id": id, "result": result })).into_response()
}

fn json_rpc_error(id: Value, code: i64, message: &str) -> axum::response::Response {
    use axum::response::IntoResponse;
    axum::Json(json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message },
    }))
    .into_response()
}

/// 朴素调用入口：命令行与脚本用它，不必实现 MCP 的握手。
async fn control(
    axum::extract::State(state): axum::extract::State<HttpState>,
    headers: axum::http::HeaderMap,
    body: String,
) -> axum::response::Response {
    use axum::response::IntoResponse;

    let Some(tier) = authorize_token(&state.token, &state.cli_token, &headers) else {
        return (axum::http::StatusCode::UNAUTHORIZED, "unauthorized").into_response();
    };
    let payload: Value = match serde_json::from_str(&body) {
        Ok(value) => value,
        Err(_) => {
            return (axum::http::StatusCode::BAD_REQUEST, "invalid-json").into_response();
        }
    };
    let auth = match resolve_http_caller(tier, &headers, Some(&payload)) {
        Ok(auth) => auth,
        Err(CallerError::Missing) => {
            return (
                axum::http::StatusCode::BAD_REQUEST,
                "caller-required: 传 caller（如 \"cli:me\"）或 x-phi-caller 请求头",
            )
                .into_response();
        }
        Err(CallerError::CliForbidden) => {
            return (
                axum::http::StatusCode::FORBIDDEN,
                "cli-caller-forbidden: shared control token cannot claim cli identity",
            )
                .into_response();
        }
    };
    let tool = payload
        .get("tool")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let args = payload.get("args").cloned().unwrap_or_else(|| json!({}));
    match call_with_auth(&state.app, &tool, args, &auth).await {
        Ok(value) => axum::Json(json!({ "ok": true, "result": value })).into_response(),
        Err(error) => (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(json!({ "ok": false, "error": error })),
        )
            .into_response(),
    }
}

/// 通用 webhook 入口（R-EV-1 的第三类来源）。
///
/// 密钥单独一套（`event_webhook_secret`）：控制面令牌能派活，不该因为收个
/// webhook 就交出去。没配密钥时直接 501——不给「谁都能建卡」留口子。
async fn webhook(
    axum::extract::State(state): axum::extract::State<HttpState>,
    headers: axum::http::HeaderMap,
    body: String,
) -> axum::response::Response {
    use axum::response::IntoResponse;

    let db = {
        let app_state = state.app.state::<AppState>();
        app_state.db.clone()
    };
    let settings = match db.router_settings() {
        Ok(settings) => settings,
        Err(error) => {
            return (
                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                error.to_string(),
            )
                .into_response()
        }
    };
    let secret = settings.event_webhook_secret.trim().to_string();
    if secret.is_empty() {
        return (
            axum::http::StatusCode::NOT_IMPLEMENTED,
            "webhook 未启用：先在设置里填一个 eventWebhookSecret",
        )
            .into_response();
    }
    // 两种认证都接受：
    //
    // 1. `x-hub-signature-256: sha256=<hex>`——GitHub 的原生格式，对**原始 body**
    //    做 HMAC-SHA256。接真实 GitHub webhook 时只有这一种能用。
    // 2. `x-phi-webhook: <secret>`——手工 curl 用的简单口令，免得为了试一下
    //    还得先算 HMAC。
    //
    // 两种都是常量时间比较：这不是本地就能免掉的那一步。
    let signature_ok = headers
        .get("x-hub-signature-256")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| verify_signature(&secret, &body, value));
    let token_ok = headers
        .get("x-phi-webhook")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| constant_time_eq(value.as_bytes(), secret.as_bytes()));
    if !signature_ok && !token_ok {
        return (axum::http::StatusCode::UNAUTHORIZED, "unauthorized").into_response();
    }
    let payload: Value = match serde_json::from_str(&body) {
        Ok(value) => value,
        Err(_) => return (axum::http::StatusCode::BAD_REQUEST, "invalid-json").into_response(),
    };
    let trigger_id = headers
        .get("x-phi-trigger")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
        .or_else(|| {
            payload
                .get("trigger")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default();
    if trigger_id.is_empty() {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            "trigger-required: 传 x-phi-trigger 请求头或 payload.trigger",
        )
            .into_response();
    }
    let now = crate::super_agent::store::now_ms();
    match crate::super_agent::event::handle_for_root(&db, &trigger_id, &payload, now) {
        Ok(outcome) => {
            if outcome.action == "created" || outcome.action == "reused" {
                crate::super_agent::runtime::emit_router_updated(&state.app, "webhook");
                crate::super_agent::runtime::kick(&state.app);
            }
            axum::Json(outcome).into_response()
        }
        Err(error) => (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(json!({ "error": error })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn webhook_signature_matches_github_format() {
        // 用 GitHub 的算法算一遍：HMAC-SHA256(secret, body) 的十六进制。
        let body = r#"{"action":"completed"}"#;
        let header = "sha256=0d5f1b0b3c5a0f4b0b1a8c9d1c0f0b3e5a2b1c4d6e7f8091a2b3c4d5e6f70819";
        // 长度对但内容不对：不能通过。
        assert!(!verify_signature("s3cret", body, header));
        // 前缀不对、hex 非法、长度奇数都当失败处理，而不是 panic。
        assert!(!verify_signature("s3cret", body, "sha1=00"));
        assert!(!verify_signature("s3cret", body, "sha256=zz"));
        assert!(!verify_signature("s3cret", body, "sha256=abc"));
    }

    #[test]
    fn webhook_signature_accepts_the_real_digest() {
        use hmac::Mac;
        let body = r#"{"action":"completed"}"#;
        let mut mac = <hmac::Hmac<sha2::Sha256> as hmac::Mac>::new_from_slice(b"s3cret").unwrap();
        mac.update(body.as_bytes());
        let digest = mac
            .finalize()
            .into_bytes()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        assert!(verify_signature(
            "s3cret",
            body,
            &format!("sha256={digest}")
        ));
        // 换一个 body 就不过：签的是原始字节，不是解析后的结构。
        assert!(!verify_signature(
            "s3cret",
            "{}",
            &format!("sha256={digest}")
        ));
    }

    #[test]
    fn constant_time_eq_still_compares_correctly() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"ab"));
    }

    #[cfg(unix)]
    #[test]
    fn endpoint_file_is_tightened_to_0600_even_when_it_already_existed() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("control.json");
        // 模拟老版本留下的宽松文件：内容旧、权限 0644。
        std::fs::write(&path, r#"{"port":1,"token":"old"}"#).expect("seed");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).expect("chmod");
        assert_eq!(
            std::fs::metadata(&path).expect("meta").permissions().mode() & 0o777,
            0o644
        );

        write_endpoint(&path, r#"{"port":2,"token":"new"}"#).expect("write");

        let meta = std::fs::metadata(&path).expect("meta");
        assert_eq!(meta.permissions().mode() & 0o777, 0o600);
        assert_eq!(
            std::fs::read_to_string(&path).expect("read"),
            r#"{"port":2,"token":"new"}"#
        );
    }

    #[test]
    fn callers_must_be_named_and_typed() {
        assert!(Caller::parse(&json!("agent:engineer")).is_ok());
        assert_eq!(Caller::parse(&json!("cli:me")).expect("caller").kind, "cli");
        assert!(Caller::parse(&json!("nobody:1")).is_err());
        assert!(Caller::parse(&json!("agent:")).is_err());
        assert!(Caller::parse(&json!({"kind":"agent"})).is_err());
    }

    #[test]
    fn destructive_tools_are_denied_with_a_readable_reason() {
        let reason = denied("task.delete").expect("denied");
        assert!(reason.contains("删卡"));
        assert!(denied("task.set_acceptance").is_some());
        assert!(denied("board.list").is_none());
    }

    #[test]
    fn writes_are_recognised() {
        assert!(is_write("task.create"));
        assert!(is_write("run.start"));
        assert!(!is_write("board.list"));
        assert!(!is_write("run.status"));
    }

    #[test]
    fn write_switch_is_off_by_default_and_only_blocks_writes() {
        let off = RouterSettings::default();
        assert!(!off.control_write_enabled, "写入口默认必须是关的");
        // 关着的时候：四个写工具全拦，只读工具照常。
        for tool in [
            "task.create",
            "task.set_status",
            "task.comment",
            "run.start",
        ] {
            assert!(write_blocked(tool, &off), "{tool} 应被拦");
        }
        for tool in ["board.list", "task.get", "run.status"] {
            assert!(!write_blocked(tool, &off), "{tool} 不该被拦");
        }
        // 打开之后写工具放行，读工具行为不变。
        let on = RouterSettings {
            control_write_enabled: true,
            ..RouterSettings::default()
        };
        for tool in ["task.create", "run.stop"] {
            assert!(!write_blocked(tool, &on));
        }
        assert!(!write_blocked("board.list", &on));
    }

    #[test]
    fn the_tool_list_matches_the_dispatcher() {
        let names: Vec<String> = tools()
            .iter()
            .filter_map(|spec| spec.get("name")?.as_str().map(str::to_string))
            .collect();
        for expected in [
            "board.list",
            "task.get",
            "task.create",
            "task.set_status",
            "task.comment",
            "run.status",
            "run.start",
            "run.stop",
        ] {
            assert!(names.contains(&expected.to_string()), "missing {expected}");
        }
    }

    #[test]
    fn summaries_prefer_the_topic_over_the_whole_payload() {
        let args = json!({"root": "/r", "taskId": "TASK-1", "text": "看这里"});
        assert_eq!(summarize("task.comment", &args), "看这里");
        assert_eq!(summarize("run.start", &args), "TASK-1");
    }

    #[test]
    fn agents_cannot_delete_cards_or_rewrite_acceptance() {
        // 这两件事必须给出能读懂的拒绝，而不是「未知工具」。
        assert!(denied("task.delete").unwrap().contains("删卡只能由人"));
        assert!(denied("task.set_acceptance")
            .unwrap()
            .contains("验收标准只能由人改"));
        assert!(denied("task.archive").is_some());
        // 允许的工具不受影响。
        for tool in [
            "task.create",
            "task.set_status",
            "task.comment",
            "board.list",
        ] {
            assert!(denied(tool).is_none(), "{tool} 不该被拒");
        }
    }

    #[tokio::test]
    async fn a_calling_agent_cannot_touch_someone_elses_card() {
        // 数据库用内存库，卡片落在临时仓库里，不碰任何真实数据。
        let temp = tempfile::tempdir().expect("tempdir");
        let workspace = crate::tasks::document::initialize(temp.path(), "phi").expect("init");
        let created = crate::tasks::repository::create(
            &workspace,
            &crate::tasks::model::NewTask {
                title: "只属于写手".into(),
                assignees: Some(vec!["writer".into()]),
                status: Some("In Progress".into()),
                ..Default::default()
            },
        )
        .expect("create");
        let root = workspace.root.to_string_lossy().into_owned();
        let db = crate::Database::memory().expect("db");
        db.add_task_workspace(&root).expect("register");

        let mine = Caller::new("agent", "writer").expect("caller");
        assert!(ensure_allowed(&db, &root, &created.task.id, &mine).is_ok());

        let other = Caller::new("agent", "reviewer").expect("caller");
        let error = ensure_allowed(&db, &root, &created.task.id, &other).unwrap_err();
        assert!(
            error.starts_with("not-your-card:"),
            "越权要明确拒绝：{error}"
        );

        // 人自己敲的命令行不受这条限制：出问题时得有人能收拾。
        let cli = Caller::new("cli", "human").expect("caller");
        assert!(ensure_allowed(&db, &root, &created.task.id, &cli).is_ok());
    }

    #[test]
    fn a_run_caller_may_touch_the_card_it_is_running() {
        let temp = tempfile::tempdir().expect("tempdir");
        let workspace = crate::tasks::document::initialize(temp.path(), "phi").expect("init");
        let created = crate::tasks::repository::create(
            &workspace,
            &crate::tasks::model::NewTask {
                title: "写手在跑".into(),
                assignees: Some(vec!["writer".into()]),
                status: Some("In Progress".into()),
                ..Default::default()
            },
        )
        .expect("create");
        let root = workspace.root.to_string_lossy().into_owned();
        let db = crate::Database::memory().expect("db");
        db.add_task_workspace(&root).expect("register");
        db.put_router_run(
            &root,
            &created.task.id,
            crate::super_agent::store::RunWrite {
                state: crate::super_agent::model::RunState::Working,
                worker_app: Some("claude"),
                session_id: Some("sess-1"),
                attempts: 1,
                detail: None,
                card_fingerprint: None,
                shadow: false,
            },
            crate::super_agent::store::now_ms(),
        )
        .expect("run");

        // 正跑在 sess-1 里的那次运行，动的是自己的卡。
        let own = Caller::new("run", "sess-1").expect("caller");
        assert!(ensure_allowed(&db, &root, &created.task.id, &own).is_ok());
        // 另一个会话不能借「run」身份停掉它。
        let other = Caller::new("run", "sess-2").expect("caller");
        assert!(ensure_allowed(&db, &root, &created.task.id, &other).is_err());
    }

    fn with_write_limit(limit: usize) -> Database {
        let db = crate::Database::memory().expect("db");
        let mut settings = db.router_settings().expect("settings");
        settings.control_write_limit = limit;
        db.save_router_settings(&settings).expect("save");
        db
    }

    fn writes_by(db: &Database, caller: &Caller) -> usize {
        db.control_write_count(&caller.kind, &caller.id, 0)
            .expect("count")
    }

    /// R-CT-6：上限是按「这次运行 / 最近一小时」算的写次数，不是摆设。
    #[test]
    fn the_write_limit_lets_the_first_writes_through_and_stops_the_rest() {
        let db = with_write_limit(2);
        let caller = Caller::new("agent", "engineer").expect("caller");
        assert!(charge_write(&db, &caller, "task.create").is_ok());
        assert!(charge_write(&db, &caller, "task.comment").is_ok());
        let error = charge_write(&db, &caller, "task.set_status").expect_err("third write");
        assert!(error.starts_with("write-rate-limited:"), "{error}");
        // 被拒的那次不计数：否则一次误触就能把预算越扣越少。
        assert_eq!(writes_by(&db, &caller), 2);
    }

    /// 一个调用者用尽预算，不该连累别人。
    #[test]
    fn each_caller_has_its_own_write_budget() {
        let db = with_write_limit(1);
        let first = Caller::new("agent", "engineer").expect("caller");
        let second = Caller::new("agent", "reviewer").expect("caller");
        assert!(charge_write(&db, &first, "task.comment").is_ok());
        assert!(charge_write(&db, &first, "task.comment").is_err());
        assert!(charge_write(&db, &second, "task.comment").is_ok());
    }

    /// 一小时的窗口是真的会滑过去：轮不到旧的写来占今天的额度。
    #[test]
    fn writes_older_than_the_window_do_not_count() {
        let db = with_write_limit(1);
        let caller = Caller::new("agent", "engineer").expect("caller");
        let long_ago = crate::super_agent::store::now_ms() - 61 * 60 * 1000;
        db.record_control_write(&caller.kind, &caller.id, long_ago)
            .expect("old write");
        assert!(charge_write(&db, &caller, "task.comment").is_ok());
    }

    /// 0 是「不设上限」，不是「一次也不许写」——这一档要有人锁住。
    #[test]
    fn a_zero_limit_means_unlimited_writes() {
        let db = with_write_limit(0);
        let caller = Caller::new("cli", "me").expect("caller");
        for _ in 0..12 {
            assert!(charge_write(&db, &caller, "task.comment").is_ok());
        }
        assert_eq!(writes_by(&db, &caller), 12);
    }

    /// 运行内的窗口从它开跑那一刻算：跑了两小时的那次运行，中途的写不该
    /// 因为「超过一小时」而被放过。
    #[test]
    fn a_run_counts_writes_since_it_started() {
        let temp = tempfile::tempdir().expect("tempdir");
        let workspace = crate::tasks::document::initialize(temp.path(), "phi").expect("init");
        let created = crate::tasks::repository::create(
            &workspace,
            &crate::tasks::model::NewTask {
                title: "跑很久的活".into(),
                assignees: Some(vec!["writer".into()]),
                status: Some("In Progress".into()),
                ..Default::default()
            },
        )
        .expect("create");
        let root = workspace.root.to_string_lossy().into_owned();
        let db = with_write_limit(1);
        let started = crate::super_agent::store::now_ms() - 2 * 60 * 60 * 1000;
        db.put_router_run(
            &root,
            &created.task.id,
            crate::super_agent::store::RunWrite {
                state: crate::super_agent::model::RunState::Working,
                worker_app: Some("claude"),
                session_id: Some("sess-long"),
                attempts: 1,
                detail: None,
                card_fingerprint: None,
                shadow: false,
            },
            started,
        )
        .expect("run");
        db.begin_router_run(&root, &created.task.id, "terminal", started)
            .expect("begin");

        let caller = Caller::new("run", "sess-long").expect("caller");
        // 90 分钟前那次写：按小时的窗口早就滑过去了，按运行算还在里面。
        db.record_control_write(
            &caller.kind,
            &caller.id,
            crate::super_agent::store::now_ms() - 90 * 60 * 1000,
        )
        .expect("write");
        let error = charge_write(&db, &caller, "task.comment").expect_err("over budget");
        assert!(error.starts_with("write-rate-limited:"), "{error}");
    }

    #[test]
    fn shared_token_cannot_spoof_cli_or_bypass_write_limit() {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(
            "x-phi-token",
            axum::http::HeaderValue::from_static("shared-tok"),
        );
        headers.insert(
            "x-phi-caller",
            axum::http::HeaderValue::from_static("cli:spoof"),
        );
        let tier = authorize_token("shared-tok", "cli-tok", &headers).expect("shared tier");
        assert_eq!(tier, TokenTier::Shared);
        assert!(
            matches!(
                resolve_http_caller(tier, &headers, None),
                Err(CallerError::CliForbidden)
            ),
            "shared token must not be allowed to claim cli identity"
        );

        // 即使直接进入 ensure_allowed_with_auth，非受信 cli 也必须被归属检查拒绝
        let temp = tempfile::tempdir().expect("tempdir");
        let workspace = crate::tasks::document::initialize(temp.path(), "phi").expect("init");
        let created = crate::tasks::repository::create(
            &workspace,
            &crate::tasks::model::NewTask {
                title: "别人的卡".into(),
                assignees: Some(vec!["writer".into()]),
                ..Default::default()
            },
        )
        .expect("create");
        let root = workspace.root.to_string_lossy().into_owned();
        let db = Database::memory().expect("db");
        db.add_task_workspace(&root).expect("register");
        let spoof = Caller::new("cli", "spoof").expect("caller");
        assert!(
            ensure_allowed_with_auth(&db, &root, &created.task.id, &spoof, false).is_err(),
            "untrusted cli caller must not bypass card ownership"
        );

        // 共享令牌轮换 agent id 仍受共享令牌桶限流
        let db_lim = with_write_limit(2);
        let a1 = Caller::new("agent", "rand-1").expect("a1");
        let a2 = Caller::new("agent", "rand-2").expect("a2");
        let a3 = Caller::new("agent", "rand-3").expect("a3");
        assert!(charge_write_with_auth(&db_lim, &a1, "task.comment", false).is_ok());
        assert!(charge_write_with_auth(&db_lim, &a2, "task.comment", false).is_ok());
        let err = charge_write_with_auth(&db_lim, &a3, "task.comment", false)
            .expect_err("third write across rotated agent ids must be rate-limited");
        assert!(err.starts_with("write-rate-limited:"), "{err}");

        // 独立 cliToken 仍允许本机 CLI 声明 cli 身份
        let mut cli_headers = axum::http::HeaderMap::new();
        cli_headers.insert(
            "x-phi-token",
            axum::http::HeaderValue::from_static("cli-tok"),
        );
        cli_headers.insert(
            "x-phi-caller",
            axum::http::HeaderValue::from_static("cli:phi"),
        );
        let cli_tier = authorize_token("shared-tok", "cli-tok", &cli_headers).expect("cli tier");
        assert_eq!(cli_tier, TokenTier::Cli);
        let cli_auth = resolve_http_caller(cli_tier, &cli_headers, None).expect("cli auth");
        assert!(cli_auth.trusted_cli && cli_auth.identity_bound);
        assert_eq!(cli_auth.caller.kind, "cli");

        // 非 cli caller 即使持 cliToken 也不得获得 trusted_cli 或 identity_bound
        let mut agent_headers = axum::http::HeaderMap::new();
        agent_headers.insert(
            "x-phi-token",
            axum::http::HeaderValue::from_static("cli-tok"),
        );
        agent_headers.insert(
            "x-phi-caller",
            axum::http::HeaderValue::from_static("agent:bot-1"),
        );
        let agent_auth = resolve_http_caller(TokenTier::Cli, &agent_headers, None)
            .expect("agent caller with cli token");
        assert!(
            !agent_auth.trusted_cli && !agent_auth.identity_bound,
            "agent caller must not receive trusted_cli or identity_bound"
        );

        // shared endpoint 解析绝不回落到 cliToken
        let endpoint_json = json!({ "port": 15822, "token": "shared-tok", "cliToken": "cli-tok" });
        assert_eq!(
            parse_shared_endpoint(&endpoint_json.to_string()),
            Some((15822, "shared-tok".to_string()))
        );
    }
}
