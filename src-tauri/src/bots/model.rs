//! 全局 Bots、群组、线程、消息与双层记忆的数据模型。

use serde::{Deserialize, Serialize};

/// 全局内置默认 Lead Bot 的固定 ID（置顶展示，且自动担任所有群组的群主/主持人）。
pub const LEAD_BOT_ID: &str = "lead";
/// 默认 Lead Bot 的头像键（与看板 Lead 使用的 `router` 派生头像保持一致）。
pub const LEAD_BOT_DEFAULT_AVATAR: &str = "avatar-05";
/// 群组最大逻辑编制上限（支持部门级大群按需点名/路由）。
pub const MAX_GROUP_MEMBERS: usize = 32;
/// `@all` 单轮直接并发扇出硬上限，防止大群误触同时烧光额度。
pub const MAX_DIRECT_FANOUT: usize = 8;
/// 同题竞跑（Arena）单轮并发候选上限。
pub const MAX_ARENA_MEMBERS: usize = 4;
/// 自动接力（Relay）最小跳数。
pub const MIN_RELAY_HOPS: u32 = 1;
/// 自动接力（Relay）默认跳数。
pub const DEFAULT_RELAY_HOPS: u32 = 2;
/// 自动接力（Relay）硬上限，防止死循环烧 Token。
pub const MAX_RELAY_HOPS: u32 = 5;
/// 记忆注入最大字符数（每层独立上限）。
pub const BOT_MEMORY_INJECT_LIMIT: usize = 4000;
/// 群组/线程标题最大字符数。
pub const MAX_TITLE_CHARS: usize = 120;
/// 群组简介最大字符数。
pub const MAX_DESC_CHARS: usize = 400;
/// 单条用户消息最大字符数。
pub const MAX_MESSAGE_CHARS: usize = 32_000;

/// 群组协作模式。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum GroupMode {
    /// `@点名`（默认）：仅被 `@` 的成员回复；未点名时仅由主持人/首位回复。
    #[default]
    Mention,
    /// `同题竞跑`：同一指令并发派发给群成员，并排对比后由用户采纳为主线。
    Arena,
    /// `自动接力调度`：从主持人出发按 `[[HANDOFF:@id]]` 自动接力，受 `max_hops` 硬闸门保护。
    Relay,
}

impl GroupMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Mention => "mention",
            Self::Arena => "arena",
            Self::Relay => "relay",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            "arena" => Self::Arena,
            "relay" => Self::Relay,
            _ => Self::Mention,
        }
    }
}

/// 对话线程目标类型。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ThreadTargetKind {
    Bot,
    Group,
}

impl ThreadTargetKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Bot => "bot",
            Self::Group => "group",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "bot" => Some(Self::Bot),
            "group" => Some(Self::Group),
            _ => None,
        }
    }
}

/// 消息发送者类型。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MessageSenderKind {
    User,
    Bot,
    System,
}

impl MessageSenderKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Bot => "bot",
            Self::System => "system",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            "user" => Self::User,
            "bot" => Self::Bot,
            _ => Self::System,
        }
    }
}

/// 消息执行状态。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MessageStatus {
    Streaming,
    #[default]
    Done,
    Error,
    AwaitingUser,
}

impl MessageStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Streaming => "streaming",
            Self::Done => "done",
            Self::Error => "error",
            Self::AwaitingUser => "awaiting-user",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            "streaming" => Self::Streaming,
            "error" => Self::Error,
            "awaiting-user" => Self::AwaitingUser,
            _ => Self::Done,
        }
    }
}

fn default_pinned() -> bool {
    true
}

fn default_max_hops() -> u32 {
    DEFAULT_RELAY_HOPS
}

/// Bot 群组定义。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BotGroup {
    pub id: String,
    pub name: String,
    pub description: String,
    pub avatar: String,
    pub mode: GroupMode,
    pub member_bot_ids: Vec<String>,
    pub lead_bot_id: Option<String>,
    #[serde(default = "default_max_hops")]
    pub max_hops: u32,
    pub default_workspace: Option<String>,
    #[serde(default = "default_pinned")]
    pub pinned: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

impl Default for BotGroup {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            description: String::new(),
            avatar: String::new(),
            mode: GroupMode::Mention,
            member_bot_ids: Vec::new(),
            lead_bot_id: None,
            max_hops: DEFAULT_RELAY_HOPS,
            default_workspace: None,
            pinned: true,
            created_at: 0,
            updated_at: 0,
        }
    }
}

impl BotGroup {
    /// 钳位 `max_hops` 到安全硬上限 `1..=5`。
    pub fn clamped_max_hops(&self) -> u32 {
        self.max_hops.clamp(MIN_RELAY_HOPS, MAX_RELAY_HOPS)
    }
}

/// 单 Bot 或群组的对话线程。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotThread {
    pub id: String,
    pub target_kind: ThreadTargetKind,
    pub target_id: String,
    pub title: String,
    pub workspace_root: Option<String>,
    /// 稍后提醒截止时间戳（毫秒）。仅管理用户注意力，不影响后台 Bot 执行。
    #[serde(default)]
    pub snoozed_until: Option<i64>,
    /// 标记完成时间戳（毫秒）。仅归档出待办视图，不影响后台 Bot 执行。
    #[serde(default)]
    pub done_at: Option<i64>,
    /// 最近一次已触发的「延后到期恢复提醒」对应的 `snoozed_until` 值（用于跨重启去重）。
    #[serde(default)]
    pub snooze_notified_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Arena 同题竞跑中的单个 Bot 候选回复。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArenaCandidateReply {
    pub bot_id: String,
    pub bot_name: String,
    pub bot_avatar: String,
    pub model: String,
    pub content: String,
    pub duration_ms: i64,
    pub error: Option<String>,
}

/// 挂在消息上的结构化附件卡片。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum BotAttachment {
    /// 群组 Arena 同题竞跑并排对比卡。
    ArenaCompare {
        candidates: Vec<ArenaCandidateReply>,
        #[serde(rename = "winnerBotId")]
        winner_bot_id: Option<String>,
        #[serde(rename = "worktreeArenaTaskId")]
        worktree_arena_task_id: Option<String>,
    },
    /// Relay 接力交接记录卡。
    RelayHandoff {
        #[serde(rename = "fromBotId")]
        from_bot_id: String,
        #[serde(rename = "toBotId")]
        to_bot_id: Option<String>,
        hop: u32,
        #[serde(rename = "maxHops")]
        max_hops: u32,
        note: String,
        #[serde(rename = "awaitingUser")]
        awaiting_user: bool,
    },
    /// 路由依据或只读提示标签。
    RoutingNote { note: String },
    /// 关联的底层终端会话链接。
    TerminalLink {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "appId")]
        app_id: String,
        #[serde(rename = "workspaceRoot")]
        workspace_root: String,
    },
    /// 执行溯源元数据：记录本次回复实际命中的节点、底层引擎、模型与跨机工作区指纹。
    ExecutionMeta {
        #[serde(rename = "nodeId")]
        node_id: String,
        #[serde(rename = "nodeName")]
        node_name: String,
        #[serde(rename = "engineId")]
        engine_id: String,
        model: String,
        #[serde(rename = "workspaceKey")]
        workspace_key: Option<String>,
    },
    /// 聊天附件不可变原件快照引用（Discussion #130）。
    SnapshotRef {
        #[serde(rename = "attachmentId")]
        attachment_id: String,
        #[serde(rename = "origName")]
        orig_name: String,
        mime: String,
        sha256: String,
        #[serde(rename = "sizeBytes")]
        size_bytes: u64,
        #[serde(rename = "snapshotPath")]
        snapshot_path: String,
        #[serde(rename = "derivedFromId", default)]
        derived_from_id: Option<String>,
    },
    /// 用户显式 `!命令` 本地直跑证据卡（Discussion #127）。
    LocalCommand {
        #[serde(rename = "handleId")]
        handle_id: String,
        command: String,
        cwd: String,
        host: String,
        status: String,
        #[serde(default)]
        pid: Option<u32>,
        #[serde(rename = "exitCode", default)]
        exit_code: Option<i32>,
        #[serde(rename = "durationMs")]
        duration_ms: u64,
        stdout: String,
        stderr: String,
        truncated: bool,
        #[serde(rename = "logPath")]
        log_path: String,
    },
}

/// 对话线程中的单条消息。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotMessage {
    pub id: String,
    pub thread_id: String,
    pub sender_kind: MessageSenderKind,
    pub sender_bot_id: Option<String>,
    pub sender_name: String,
    pub content: String,
    pub attachments: Vec<BotAttachment>,
    pub status: MessageStatus,
    pub hop_index: u32,
    pub duration_ms: Option<i64>,
    pub created_at: i64,
}

/// 一次发送消息后的返回快照。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendMessageResult {
    pub thread: BotThread,
    pub user_message: Option<BotMessage>,
    pub replies: Vec<BotMessage>,
    pub awaiting_user: bool,
}

/// 挂载工作区的轻量实时工程状态（用于对话工作台顶栏状态胶囊）。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLiveStatus {
    pub is_git_repo: bool,
    pub branch: Option<String>,
    pub dirty_count: usize,
    pub open_tasks: usize,
}

/// Bot 双层记忆载荷（全局层 + 可选工作区叠加层）。
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotDualMemory {
    pub bot_id: String,
    pub global_persona: String,
    pub global_memory: String,
    pub global_dir: String,
    pub workspace_root: Option<String>,
    pub workspace_persona: String,
    pub workspace_memory: String,
    pub workspace_dir: Option<String>,
    pub inject_limit: usize,
}
