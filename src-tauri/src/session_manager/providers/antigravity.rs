//! Antigravity CLI（`agy`）会话：列表与正文都走 ACP（见 [`crate::antigravity_acp`]）。
//!
//! 为什么不直接读它的 SQLite：会话库 `conversations/<id>.db` 的正文列 `step_payload`
//! 是无 schema 的 protobuf，跨 11 个会话能数出 5 种 `step_type`，JSON 只是嵌在里面的
//! 字符串。照样本反推字段等于给厂商私有格式写一个随时会静默错位的解析器，所以正文统一
//! 由 `session/load` 回放，这个模块只负责把回放事件翻成 phi 的消息。
//!
//! `sourcePath` 仍然指向那个 `.db` 文件本身：它被用作会话身份、目录归属校验、删除目标
//! 和指纹（mtime + size + `-wal`）。内容不从它读，但「这条会话属于谁、有没有更新」
//! 还是它说了算。

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::blocks;
use crate::session_manager::model::{SessionBlock, ToolKind, ToolStatus};
use crate::session_manager::{SessionMessage, SessionMeta};

const PROVIDER_ID: &str = "antigravity";

/// agy 只列顶层会话：子代理会话（`nesting_depth > 0`）不进列表，这是它的口径。
pub fn scan_sessions() -> Vec<SessionMeta> {
    let conversations = crate::antigravity_config::get_conversations_dir();
    if !conversations.is_dir() {
        return vec![];
    }
    let sessions = match crate::antigravity_acp::list_sessions() {
        Ok(sessions) => sessions,
        Err(error) => {
            // 会话页是「顺带看一眼」的地方：ACP 起不来（没装、没登录）不该让整页变红，
            // 其他 provider 的记录照常显示，这里只记一条警告。
            log::warn!("读取 Antigravity 会话列表失败: {error}");
            return vec![];
        }
    };

    sessions
        .into_iter()
        .filter_map(|session| {
            let source = conversations.join(format!("{}.db", session.session_id));
            if !source.is_file() {
                // 列表里有、文件不在：说明它的记录被清理过，条目没有正文可看
                log::debug!("Antigravity 会话缺少会话库文件: {}", source.display());
                return None;
            }
            Some(SessionMeta {
                provider_id: PROVIDER_ID.to_string(),
                session_id: session.session_id.clone(),
                title: session.title,
                summary: None,
                project_dir: session.cwd,
                // `session/list` 不返回创建时间，留空比编一个更诚实
                created_at: None,
                last_active_at: session.updated_at,
                source_path: Some(source.to_string_lossy().into_owned()),
                resume_command: Some(format!("agy --conversation {}", session.session_id)),
            })
        })
        .collect()
}

pub fn session_roots() -> Vec<PathBuf> {
    vec![crate::antigravity_config::get_conversations_dir()]
}

pub fn load_messages(source: &str) -> Result<Vec<SessionMessage>, String> {
    let path = Path::new(source);
    let session_id = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 64
                && id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        })
        .ok_or_else(|| format!("Invalid Antigravity session source: {source}"))?;
    let cwd = crate::antigravity_acp::session_cwd(session_id);
    let events = crate::antigravity_acp::load_session(session_id, cwd.as_deref())?;
    Ok(events_to_messages(&events))
}

/// 会话库由 agy 自己索引（`conversations` 与 `conversation_summaries` 两张表要对齐），
/// phi 直接删文件会让它的列表和搜索索引对不上。这里明确拒绝，让用户到 agy 里删。
pub fn delete_session(_root: &Path, _path: &Path, _session_id: &str) -> Result<bool, String> {
    Err("Antigravity 的会话由 agy 自己维护，请在 agy 里删除（phi 不直接删它的会话库，避免索引与文件不一致）".into())
}

/// ACP 回放事件 → phi 的消息列表。
///
/// 切分口径：一段助手输出（思考 / 正文 / 工具调用）算一个「步骤」。工具调用之后再出现
/// 正文或思考，说明模型进入了下一轮，这里就开一条新消息——与其他 provider「一条消息
/// 对应一次模型响应」一致，阅读页不会出现一条吞掉整场会话的巨型消息。
pub(crate) fn events_to_messages(events: &[Value]) -> Vec<SessionMessage> {
    let mut builder = Builder::default();
    for event in events {
        if let Some(update) = event.pointer("/params/update") {
            builder.push_update(update);
        }
    }
    builder.finish()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Chunk {
    Text,
    Thinking,
}

#[derive(Default)]
struct Builder {
    messages: Vec<SessionMessage>,
    /// 当前助手消息的内容块
    blocks: Vec<SessionBlock>,
    /// 当前助手消息的正文投影（`content`，目录预览等场景用）
    text: String,
    /// 正在累积的同类型 chunk
    pending: Option<(Chunk, String)>,
    /// 正在累积的用户消息正文（连续多条 chunk 拼成一条消息）
    user: String,
    /// toolCallId → 该调用块在 `blocks` 里的下标
    calls: HashMap<String, usize>,
}

impl Builder {
    fn push_update(&mut self, update: &Value) {
        match update
            .get("sessionUpdate")
            .and_then(Value::as_str)
            .unwrap_or_default()
        {
            "user_message_chunk" => {
                let text = chunk_text(update);
                if text.is_empty() {
                    return;
                }
                // 用户开口 = 上一段助手输出结束
                self.flush_pending();
                self.flush_assistant();
                self.user.push_str(&text);
            }
            "agent_message_chunk" => {
                let text = chunk_text(update);
                if !text.is_empty() {
                    self.push_chunk(Chunk::Text, &text);
                }
            }
            "agent_thought_chunk" => {
                let text = chunk_text(update);
                if !text.is_empty() {
                    self.push_chunk(Chunk::Thinking, &text);
                }
            }
            "tool_call" => {
                self.flush_user();
                self.flush_pending();
                self.begin_tool_call(update);
            }
            "tool_call_update" => self.apply_tool_update(update),
            // usage_update / session_info_update / available_commands_update：与正文无关
            _ => {}
        }
    }

    fn finish(mut self) -> Vec<SessionMessage> {
        self.flush_pending();
        self.flush_assistant();
        self.flush_user();
        blocks::assign_turn_ids(&mut self.messages);
        self.messages
    }

    fn push_chunk(&mut self, kind: Chunk, text: &str) {
        self.flush_user();
        if self.starts_new_step() {
            self.flush_assistant();
        }
        if self.pending.as_ref().map(|(current, _)| *current) != Some(kind) {
            self.flush_pending();
            self.pending = Some((kind, String::new()));
        }
        if let Some((_, buffer)) = self.pending.as_mut() {
            buffer.push_str(text);
        }
    }

    /// 工具调用已经落块、且没有待收的 chunk：说明这一轮结束了。
    fn starts_new_step(&self) -> bool {
        self.pending.is_none()
            && self.blocks.last().is_some_and(|block| {
                matches!(
                    block,
                    SessionBlock::ToolCall { .. } | SessionBlock::ToolResult { .. }
                )
            })
    }

    fn flush_pending(&mut self) {
        let Some((kind, text)) = self.pending.take() else {
            return;
        };
        if text.trim().is_empty() {
            return;
        }
        match kind {
            Chunk::Text => {
                self.text.push_str(&text);
                self.blocks.push(SessionBlock::text(text));
            }
            Chunk::Thinking => {
                self.blocks
                    .push(blocks::thinking_block(&text, None, None, || None));
            }
        }
    }

    fn flush_assistant(&mut self) {
        self.flush_pending();
        if self.blocks.is_empty() {
            return;
        }
        let blocks = std::mem::take(&mut self.blocks);
        let content = std::mem::take(&mut self.text);
        self.calls.clear();
        self.messages.push(SessionMessage {
            role: "assistant".into(),
            content,
            ts: None,
            id: None,
            turn_id: None,
            injected: false,
            blocks,
            meta: None,
        });
    }

    fn flush_user(&mut self) {
        if self.user.trim().is_empty() {
            self.user.clear();
            return;
        }
        let text = std::mem::take(&mut self.user);
        self.messages.push(SessionMessage {
            role: "user".into(),
            content: text.clone(),
            ts: None,
            id: None,
            turn_id: None,
            injected: false,
            blocks: vec![SessionBlock::text(text)],
            meta: None,
        });
    }

    fn begin_tool_call(&mut self, update: &Value) {
        let id = call_id(update).unwrap_or_default();
        let index = self.blocks.len();
        self.blocks.push(tool_call_block(id, update));
        if !id.is_empty() {
            self.calls.insert(id.to_string(), index);
        }
        if let Some(result) = tool_result_block(id, update) {
            self.blocks.push(result);
        }
    }

    fn apply_tool_update(&mut self, update: &Value) {
        let Some(id) = call_id(update) else { return };
        let Some(&index) = self.calls.get(id) else {
            // 回放里只带了更新、没有调用开头：按一次新调用补上，别丢掉它
            self.flush_pending();
            self.begin_tool_call(update);
            return;
        };
        let input = tool_input(update);
        if let Some(SessionBlock::ToolCall {
            title,
            kind,
            diff,
            raw_name,
            ..
        }) = self.blocks.get_mut(index)
        {
            if let Some(new_title) = update.get("title").and_then(Value::as_str) {
                let refined = blocks::one_line_title(new_title);
                if !refined.is_empty() {
                    *title = refined;
                }
            }
            if let Some(name) = update.get("name").and_then(Value::as_str) {
                *raw_name = name.to_string();
            }
            if !input.is_null() {
                *kind = tool_kind(update, raw_name).0;
                *diff = blocks::diff_from_input(*kind, &input);
            }
        }
        let has_result = self.blocks.iter().skip(index + 1).any(
            |block| matches!(block, SessionBlock::ToolResult { call_id, .. } if call_id == id),
        );
        if !has_result {
            if let Some(result) = tool_result_block(id, update) {
                // 追加到末尾而不是插在调用后面：回放里更新很少，且都已带完整结果；
                // 实时的会话才可能走到这里，那时顺序差异不影响阅读。
                self.blocks.push(result);
            }
        }
    }
}

fn chunk_text(update: &Value) -> String {
    update
        .pointer("/content/text")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn call_id(update: &Value) -> Option<&str> {
    update
        .get("toolCallId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
}

fn tool_input(update: &Value) -> Value {
    update
        .get("rawInput")
        .or_else(|| update.get("args"))
        .cloned()
        .unwrap_or(Value::Null)
}

fn tool_call_block(id: &str, update: &Value) -> SessionBlock {
    let name = update.get("name").and_then(Value::as_str).unwrap_or("tool");
    let input = tool_input(update);
    let (kind, server) = tool_kind(update, name);
    let title = update
        .get("title")
        .and_then(Value::as_str)
        .map(blocks::one_line_title)
        .filter(|title| !title.is_empty())
        .unwrap_or_else(|| blocks::title_other(name));
    let preview = blocks::input_preview(&input);
    SessionBlock::ToolCall {
        id: id.to_string(),
        raw_name: name.to_string(),
        kind,
        title,
        detail: None,
        server,
        input_preview: preview.text,
        input_total_len: preview.total_len,
        // ACP 的输入是一次性给全的，没有可回溯的源行，所以不产出 `full` 引用
        input_full: None,
        diff: blocks::diff_from_input(kind, &input),
        by_user: false,
    }
}

fn tool_result_block(id: &str, update: &Value) -> Option<SessionBlock> {
    let status = tool_status(update.get("status").and_then(Value::as_str));
    let output = output_text(update);
    if output.trim().is_empty() && status == ToolStatus::Pending {
        // 还在跑：先不塞空结果，「正在执行」和「跑完没输出」是两回事
        return None;
    }
    let mut block = blocks::tool_result_block(id, status, &output, || None);
    if let SessionBlock::ToolResult {
        exit_code,
        saved_path,
        ..
    } = &mut block
    {
        *exit_code = update
            .pointer("/rawOutput/exit_code")
            .and_then(Value::as_i64)
            .and_then(|code| i32::try_from(code).ok());
        *saved_path = saved_output_path(&output);
    }
    Some(block)
}

/// agy 把超长输出落盘并在正文里给出 `file://` 链接；取出来当「完整输出路径」。
/// 文件已经不在时就当没有（指向一个不存在的路径比不给更糟）。
fn saved_output_path(text: &str) -> Option<String> {
    const PREFIX: &str = "file://";
    let start = text.find(PREFIX)? + PREFIX.len();
    let path: String = text[start..]
        .chars()
        .take_while(|c| !c.is_whitespace() && !matches!(c, ')' | '>' | '"' | '\'' | '`'))
        .collect();
    let path = path.trim_end_matches(['.', ',', ';', ':']);
    (path.starts_with('/') && Path::new(path).is_file()).then(|| path.to_string())
}

fn tool_status(status: Option<&str>) -> ToolStatus {
    match status {
        Some("completed") | Some("success") => ToolStatus::Success,
        Some("failed") | Some("error") => ToolStatus::Error,
        Some("cancelled") | Some("canceled") | Some("interrupted") => ToolStatus::Interrupted,
        Some("pending") | Some("in_progress") => ToolStatus::Pending,
        _ => ToolStatus::Unknown,
    }
}

fn output_text(update: &Value) -> String {
    if let Some(text) = update.pointer("/rawOutput/output").and_then(Value::as_str) {
        return text.to_string();
    }
    // ACP 的 ToolCallContent：`content[].content.text`
    update
        .get("content")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    item.pointer("/content/text")
                        .or_else(|| item.get("text"))
                        .and_then(Value::as_str)
                })
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

fn tool_kind(update: &Value, name: &str) -> (ToolKind, Option<String>) {
    if let Some((server, _)) = blocks::split_mcp_name(name) {
        return (ToolKind::Mcp, Some(server.to_string()));
    }
    let kind = match update.get("kind").and_then(Value::as_str) {
        // agy 把「跑命令」统一记成 execute；ls/find/rg 这类按命令名细分，
        // 与其他 provider 的 search 口径对齐
        Some("execute") => blocks::refine_shell_kind(&shell_command(update)),
        Some("read") => ToolKind::Read,
        // 删除/移动都是改动工作区的动作，按 edit 呈现
        Some("edit") | Some("delete") | Some("move") => ToolKind::Edit,
        Some("search") => ToolKind::Search,
        Some("fetch") => ToolKind::Web,
        Some("think") => ToolKind::Other,
        _ => kind_from_name(name),
    };
    (kind, None)
}

/// execute 类的命令文本：`rawInput.CommandLine` 优先，退回标题。
fn shell_command(update: &Value) -> String {
    update
        .pointer("/rawInput/CommandLine")
        .or_else(|| update.pointer("/args/CommandLine"))
        .or_else(|| update.get("title"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn kind_from_name(name: &str) -> ToolKind {
    match name {
        "run_command" | "run_shell_command" | "execute_command" => ToolKind::Shell,
        "read_file" | "view_file" => ToolKind::Read,
        "write_file" => ToolKind::Write,
        "replace" | "edit_file" => ToolKind::Edit,
        "search_web" | "web_search" | "fetch_url" | "read_url" => ToolKind::Web,
        "invoke_subagent" => ToolKind::Agent,
        "update_steps" | "write_todos" => ToolKind::Todo,
        "ask_user" | "ask_question" => ToolKind::Ask,
        _ => blocks::normalize_tool(blocks::ToolSource::Generic, name, None).kind,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn update(value: Value) -> Value {
        json!({ "params": { "sessionId": "s", "update": value } })
    }

    fn text_of(message: &SessionMessage) -> String {
        message
            .blocks
            .iter()
            .filter_map(|block| match block {
                SessionBlock::Text { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("")
    }

    #[test]
    fn replays_a_turn_into_user_and_assistant_messages() {
        let events = vec![
            update(
                json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": "你好" } }),
            ),
            update(
                json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": "，介绍一下" } }),
            ),
            update(
                json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "先看看目录" } }),
            ),
            update(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call_1",
                "name": "run_command",
                "kind": "execute",
                "status": "completed",
                "title": "ls -la",
                "rawInput": { "CommandLine": "ls -la" },
                "rawOutput": { "output": "total 8\n", "exit_code": 0 },
            })),
            update(
                json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "目录很小。" } }),
            ),
            update(json!({ "sessionUpdate": "usage_update" })),
        ];

        let messages = events_to_messages(&events);
        assert_eq!(messages.len(), 3, "{messages:#?}");

        assert_eq!(messages[0].role, "user");
        assert_eq!(messages[0].content, "你好，介绍一下");

        // 第一步：思考 + 命令 + 结果
        let first = &messages[1];
        assert_eq!(first.role, "assistant");
        assert!(matches!(first.blocks[0], SessionBlock::Thinking { .. }));
        let SessionBlock::ToolCall {
            id, kind, title, ..
        } = &first.blocks[1]
        else {
            panic!("expected tool call, got {:?}", first.blocks[1]);
        };
        assert_eq!(id, "call_1");
        // `ls` 开头的命令按 search 呈现，与其他 provider 一致
        assert_eq!(*kind, ToolKind::Search);
        assert_eq!(title, "ls -la");
        let SessionBlock::ToolResult {
            call_id,
            status,
            exit_code,
            ..
        } = &first.blocks[2]
        else {
            panic!("expected tool result");
        };
        assert_eq!(call_id, "call_1");
        assert_eq!(*status, ToolStatus::Success);
        assert_eq!(*exit_code, Some(0));

        // 工具调用之后的正文属于下一轮
        assert_eq!(messages[2].role, "assistant");
        assert_eq!(text_of(&messages[2]), "目录很小。");
        assert_eq!(messages[0].turn_id.as_deref(), Some("t1"));
        assert_eq!(messages[2].turn_id.as_deref(), Some("t1"));
    }

    #[test]
    fn tool_calls_without_output_keep_their_status_only() {
        let events = vec![
            update(
                json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": "跑一下" } }),
            ),
            update(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call_2",
                "name": "run_command",
                "kind": "execute",
                "status": "failed",
                "title": "false",
                "rawInput": { "CommandLine": "false" },
            })),
        ];
        let messages = events_to_messages(&events);
        let assistant = &messages[1];
        let SessionBlock::ToolResult {
            status, preview, ..
        } = &assistant.blocks[1]
        else {
            panic!("expected tool result");
        };
        assert_eq!(*status, ToolStatus::Error);
        assert!(preview.is_empty());
    }

    #[test]
    fn mcp_tools_keep_their_server_and_pending_calls_skip_empty_results() {
        let events = vec![update(json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_3",
            "name": "mcp__github__list_issues",
            "kind": "other",
            "status": "pending",
            "title": "List issues",
            "rawInput": { "repo": "phi" },
        }))];
        let messages = events_to_messages(&events);
        let SessionBlock::ToolCall { kind, server, .. } = &messages[0].blocks[0] else {
            panic!("expected tool call");
        };
        assert_eq!(*kind, ToolKind::Mcp);
        assert_eq!(server.as_deref(), Some("github"));
        // 还在跑：不补空结果
        assert_eq!(messages[0].blocks.len(), 1);
    }

    #[test]
    fn tool_call_update_fills_in_the_missing_result() {
        let events = vec![
            update(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call_4",
                "name": "read_file",
                "kind": "read",
                "status": "pending",
                "title": "src/main.rs",
                "rawInput": { "path": "src/main.rs" },
            })),
            update(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call_4",
                "status": "completed",
                "rawOutput": { "output": "fn main() {}\n" },
            })),
        ];
        let messages = events_to_messages(&events);
        let assistant = &messages[0];
        assert!(matches!(
            assistant.blocks[0],
            SessionBlock::ToolCall {
                kind: ToolKind::Read,
                ..
            }
        ));
        let SessionBlock::ToolResult {
            status, preview, ..
        } = &assistant.blocks[1]
        else {
            panic!("expected tool result");
        };
        assert_eq!(*status, ToolStatus::Success);
        assert_eq!(preview, "fn main() {}");
    }

    #[test]
    fn saved_output_path_requires_an_existing_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let output = dir.path().join("output.txt");
        std::fs::write(&output, "x").expect("write");
        let text = format!(
            "The tool's output was truncated. You can find the full output in a file at file://{}.\n\nHere is a preview",
            output.display()
        );
        assert_eq!(
            saved_output_path(&text).as_deref(),
            Some(output.to_str().expect("utf-8"))
        );

        assert_eq!(saved_output_path("nothing here"), None);
        assert_eq!(
            saved_output_path("see file:///nonexistent/phi-output.txt"),
            None
        );
    }

    #[test]
    fn chunk_kinds_switch_into_separate_blocks() {
        let events = vec![
            update(
                json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "想" } }),
            ),
            update(
                json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "说" } }),
            ),
        ];
        let messages = events_to_messages(&events);
        assert_eq!(messages.len(), 1);
        assert!(matches!(
            messages[0].blocks[0],
            SessionBlock::Thinking { .. }
        ));
        assert_eq!(text_of(&messages[0]), "说");
        assert_eq!(messages[0].content, "说");
    }

    // 端到端检查：真的起一个生 `agy acp` 子进程读本机会话。默认不跑（依赖本机安装与登录），
    // 改动映射时手动跑一次：`cargo test --lib antigravity -- --ignored --nocapture`。
    #[ignore = "需要本机安装并登录 agy"]
    #[test]
    fn live_scan_and_load_against_agy() {
        let sessions = scan_sessions();
        println!("sessions: {}", sessions.len());
        for session in sessions.iter().take(5) {
            println!(
                "  {} | {:?} | {:?} | {:?}",
                session.session_id, session.title, session.last_active_at, session.project_dir
            );
        }
        let target = sessions
            .iter()
            .max_by_key(|session| session.last_active_at.unwrap_or(0))
            .expect("至少一条会话");
        let messages = load_messages(target.source_path.as_deref().expect("source")).expect("load");
        println!(
            "target {} -> {} messages",
            target.session_id,
            messages.len()
        );
        for message in messages.iter().take(8) {
            let brief: String = message.content.chars().take(70).collect();
            let blocks: String = format!("{:?}", message.blocks).chars().take(260).collect();
            println!("- [{}] {brief} :: {blocks}", message.role);
        }
        assert!(messages.iter().any(|m| m.role == "user"));
        assert!(messages.iter().any(|m| m.role == "assistant"));

        // 缓存指纹在「内容没变」时必须稳住：否则每次打开都要重跑一次 ACP 回放。
        let source = target.source_path.as_deref().expect("source");
        let first = crate::session_manager::load_transcript("antigravity", source).expect("first");
        let second =
            crate::session_manager::load_transcript("antigravity", source).expect("second");
        println!("cached: {} -> {}", first.cached, second.cached);
        assert!(second.cached, "第二次读没有命中缓存，指纹不稳定");
        assert_eq!(
            first.transcript.messages.len(),
            second.transcript.messages.len()
        );
    }
}
