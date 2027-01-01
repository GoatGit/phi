//! Auto-router（super-agent）的对外数据结构。
//!
//! 与前端 `src/lib/api/superAgent.ts` 一一对应；改字段时两边同时改。
//! 这里只有数据，没有任何判定逻辑：判定在 [`crate::super_agent::tick`]，
//! 谓词调用在 [`crate::super_agent::judge`]。

use serde::{Deserialize, Serialize};

/// 智能体 harness 的长度上限（字符数）。
///
/// 超了在**保存时**就报错：派发时才失败会变成 CLI 的 `invalid-arguments`，
/// 卡片停在「运行中」其实从没跑起来，人只能看到一张永远不动的卡。
pub const AGENT_HARNESS_LIMIT: usize = 6000;

/// 五段式里成段文本的上限（结果、边界、完工标准），按字符数算。
pub const AGENT_TEXT_LIMIT: usize = 2000;
/// 五段式里列表单项的上限。
pub const AGENT_LIST_ITEM_LIMIT: usize = 600;
/// 「需要先问用户」最多几条。
pub const AGENT_ASK_USER_LIMIT: usize = 8;
/// 「执行步骤」最多几步。
pub const AGENT_STEPS_LIMIT: usize = 12;
/// 「必须遵守」最多几条。
pub const AGENT_CONSTRAINTS_LIMIT: usize = 8;
/// 「完工自查」最多几条。
pub const AGENT_EVIDENCE_LIMIT: usize = 8;

/// 可选头像的数量，与前端 `src/assets/bot-avatars/avatar-01…25.webp` 一一对应。
///
/// 设置里存的是键名（`avatar-07`），不是路径：换文件名等于换一批素材，键名不能随便改。
pub const AGENT_AVATAR_COUNT: usize = 25;

/// 一次 tick 最多走过的候选任务数（超过就交给注意力分桶收窄）。
pub const DEFAULT_ATTENTION_THRESHOLD: usize = 8;
/// 单个任务连续失败多少次之后不再自动派发，转人工。
pub const DEFAULT_MAX_ATTEMPTS: u32 = 3;
/// 一次运行的上限（秒）。一小时足够跑完一件正常任务；再久要么卡死、要么该由人来判断。
pub const DEFAULT_STALL_SECONDS: i64 = 3600;
/// 巡检节拍（秒）。看板是「持续盯着」的，但不能每几秒就扫一遍磁盘。
pub const DEFAULT_MONITOR_SECONDS: i64 = 120;
/// 巡检节拍的下限：比这更密就只是空转。
pub const MIN_MONITOR_SECONDS: i64 = 15;
/// 「等你看」多久没人处理就自动继续（秒）。
pub const DEFAULT_NEEDS_YOU_SECONDS: i64 = 3600;

/// worker 后端（R-LF-1 / G5）。
pub const WORKER_BACKEND_AUTO: &str = "auto";
/// 只有 zellij：不可用时如实报错或显式降级。
pub const WORKER_BACKEND_ZELLIJ: &str = "zellij";
/// 只有托管终端：关窗口就结束，仅 macOS。
pub const WORKER_BACKEND_TERMINAL: &str = "terminal";
/// 全平台无头子进程后端：零外部依赖，日志落盘、退出码直写 journal。
pub const WORKER_BACKEND_PROCESS: &str = "process";

/// 控制面默认端口（R-CT-1）。只监听 127.0.0.1。
pub const DEFAULT_CONTROL_PORT: u16 = 47824;
/// 单个智能体在一次运行内允许的写操作次数（R-CT-6）。
pub const DEFAULT_CONTROL_WRITE_LIMIT: usize = 30;
/// 一次注入给智能体的记忆上限（字符数，R-MEM-4）。
pub const DEFAULT_MEMORY_LIMIT_CHARS: usize = 6000;
/// 记忆归档后保留在 `memory.md` 的上限比例；超过上限就按最旧优先搬走。
/// 这里只留一个兜底常数：真正的上限由设置决定，两者取小的那个。
pub const DEFAULT_EVENT_DEDUPE_MINUTES: i64 = 60;

/// 老配置里没有这个字段时的默认去重窗口。
fn default_dedupe_minutes() -> i64 {
    DEFAULT_EVENT_DEDUPE_MINUTES
}

/// 「怎样才算完成」：交付标准 + 必须给出的自查证据。
///
/// 它与任务的验收标准是叠加关系，不是替代：任务的验收是这张卡的真相，这一份是
/// 「这类活我一律还要多做到这些」。两者任一不过就是没完成。
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentCompletion {
    /// 交付时做到什么算完。
    pub result: String,
    /// 交付前逐条自查的证据。
    pub evidence: Vec<String>,
}

/// 一个可被派发的智能体：判官只在它们之间选人，执行细节（应用、模型、
/// 追加参数、角色提示词）都写在这里，不在派发时临时猜。
///
/// `id` 是稳定标识，派发、允许列表与运行记录都用它；改名不改 id，所以卡片上的
/// `assignee` 一直有效。`name` 与 `description` 只给人看，也是判官选人的依据。
///
/// 前六个字段回答「怎么启动」，后面五段回答「它是谁、负责什么、怎样算完成」。
/// 五个新段全为空时 [`RouterAgent::harness`] 返回空串，派发退回老行为。
fn default_bot_pinned() -> bool {
    true
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RouterAgent {
    pub id: String,
    pub name: String,
    /// 选过的头像键（`avatar-01`…`avatar-25`）。
    ///
    /// 空 = 没选过，前端按 id 哈希派生一张，所以老设置不需要迁移。它只影响显示，
    /// 不参与编译 harness，也不进派发参数。
    pub avatar: String,
    /// 一句话说明「什么任务适合派给它」。判官按名称与用途选人，不猜模型强弱。
    pub description: String,
    pub app_id: String,
    pub prompt: String,
    pub model: String,
    pub arguments: Vec<String>,
    /// 它负责的结果：接这类活要交出什么。
    pub outcome: String,
    /// 负责边界：什么不接，遇到什么转给别人。
    pub boundary: String,
    /// 动手前必须先问用户的情况。
    pub ask_user_when: Vec<String>,
    /// 执行步骤，按顺序。
    pub steps: Vec<String>,
    /// 必须遵守的约束（比步骤更硬）。
    pub constraints: Vec<String>,
    /// 怎样才算完成。
    pub completion: AgentCompletion,
    /// 是否在左侧栏 Bots 区块常驻展示（默认 true，向后兼容既有设置）。
    #[serde(default = "default_bot_pinned")]
    pub pinned: bool,
    /// 新建对话时可选默认挂载的工作区根路径（None = 全局不挂载）。
    #[serde(default)]
    pub default_workspace: Option<String>,
    /// Bot 级连接器权限：`None` 表示允许全部已连接连接器；`Some([])` 表示禁用全部；
    /// `Some([...])` 表示仅允许清单中的连接器 id。
    #[serde(default)]
    pub allowed_connector_ids: Option<Vec<String>>,
    /// 对话输入框显式指定的模型覆盖（`None` = 跟随底层引擎默认）。
    /// 与已弃用的 `model` 字段分离，不影响任务派发不变量。
    #[serde(default)]
    pub chat_model: Option<String>,
    /// 对话推理级别覆盖（`None` = 跟随模型默认；支持 `low` / `medium` / `high` / `xhigh` / `max`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    /// 层级协作上报权限硬策略：是否允许直接向用户发起 Needs You（默认 `true` 向后兼容）。
    /// 为 `false` 时，底层 Worker 遇阻只能上报 Lead Bot，由群主汇总后再找用户拍板。
    #[serde(default = "default_true")]
    pub can_escalate_to_user: bool,
    /// 直答模式（`I-084`）：为 `true` 时 Bot 直接在对话中作答，不派发子任务、不生成任务卡、
    /// 不把轻量问答升级为任务追踪流程（默认 `false` 向后兼容）。
    #[serde(default)]
    pub direct_reply_only: bool,
    /// Bot 级技能权限（`I-041`）：`None` = 继承全部已装技能；`Some([])` = 禁用全部；
    /// `Some([...])` = 仅允许清单内技能，防止非开发 Bot 被编程技能污染上下文。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_skill_ids: Option<Vec<String>>,
}

impl Default for RouterAgent {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            avatar: String::new(),
            description: String::new(),
            app_id: String::new(),
            prompt: String::new(),
            model: String::new(),
            arguments: Vec::new(),
            outcome: String::new(),
            boundary: String::new(),
            ask_user_when: Vec::new(),
            steps: Vec::new(),
            constraints: Vec::new(),
            completion: AgentCompletion::default(),
            pinned: true,
            default_workspace: None,
            allowed_connector_ids: None,
            chat_model: None,
            reasoning_effort: None,
            can_escalate_to_user: true,
            direct_reply_only: false,
            allowed_skill_ids: None,
        }
    }
}

/// Router 的开关、配额与阈值。整份存进 `router_settings` 一行 JSON。
///
/// 缺字段时按 `Default` 补，前端只传它关心的项也不会丢默认值。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RouterSettings {
    /// 总开关。关闭时 tick 直接空跑（不看任务、不调判官）。
    pub enabled: bool,
    /// 影子模式：照常判断、照常记账，但不派发任何 worker。
    /// 第一次开自动调度时建议先跑一周影子，确认判断对不对。
    pub shadow: bool,
    /// 哪一列的卡片会被派发。默认 `In Progress`。
    pub trigger_status: String,
    /// 同时运行的任务数上限。
    pub concurrency: usize,
    /// 单次 tick 最多派发几个。
    pub dispatches_per_tick: usize,
    /// 当天最多派发几次。
    pub dispatches_per_day: usize,
    /// 当天最多调用判官几次。
    pub judge_calls_per_day: usize,
    /// 候选超过这个数量时先让判官收窄。
    pub attention_threshold: usize,
    /// 允许被派发的智能体 id，顺序即优先级（第一个是默认值）。
    ///
    /// 老版本这里存的是应用 id；`agent()` 会把它们当成「跟随应用」的智能体认回来，
    /// 升级后不需要重新配置，也不会因为智能体列表为空而停派。
    pub worker_apps: Vec<String>,
    pub agents: Vec<RouterAgent>,
    /// Router 自己的头像键（`avatar-01`…`avatar-25`），空 = 按固定 id 派生一张。
    ///
    /// 它不是智能体：只决定讨论区那一行画哪张脸，不进派发、不进允许名单。
    pub router_avatar: String,
    /// 连续失败多少次（同一版卡片）之后不再自动派发，转人工。
    /// 卡片被改动或被拖回执行列时这个计数会清零：预算管的是「同一版卡片」，
    /// 不是这张卡——人一动手就是新的一版。
    pub max_attempts: u32,
    /// 一次运行最多跑多久（秒），超过就当作卡死：停掉它，按失败重试。
    /// 交互式 CLI 跑完一轮会停在提示符、进程不死，没有上限它就永远占着并发位。
    /// 0 表示不设上限。
    pub stall_seconds: i64,
    /// 巡检节拍（秒）：多久看一次看板、收尾一次已结束的 worker。
    /// 客户端重启后任务能不能及时自己起来，全看这一格。
    pub monitor_interval_seconds: i64,
    /// 「等你看」的忍耐时长（秒）。超过这么久没人处理，就按原卡片重新派一次。
    /// 0 表示一直等——需要人批的事就该一直等人。
    pub needs_you_seconds: i64,
    /// 是否自动结算退出码 0：Done 判完成，触发列未完成则按退避重试；关闭时转人工。
    pub trust_exit_zero: bool,
    /// 租约有效期（秒）。过期后下一次 tick 自动回收，避免任务永远停在 dispatched。
    pub lease_seconds: i64,
    /// 失败后的冷却时间（秒），期间不再自动重派。
    pub cooldown_seconds: i64,
    /// 判官模型。留空表示用用户名下的默认路由。
    pub judge_model: String,
    /// 每个运行开一份 git 工作树（R-WT）。
    ///
    /// 关掉它就是以前的行为：worker 直接在用户工作区里跑，两张卡会改同一批文件。
    /// 不是 git 仓库的工作区不受影响，一律原地执行。
    pub worktree_enabled: bool,
    /// 成功运行的工作树与分支保留多久（天）。到期后连同分支一起清掉。
    /// 0 表示不自动清（工作树会一直留在 `.worktrees/` 下）。
    pub worktree_keep_days: i64,
    /// 失败 / 超时 / 取消时，除了删工作树，是否连分支一起删。
    ///
    /// 默认删：这两个状态下的分支是「没跑成的那一版」，留着只会让下次返工
    /// 从旧代码接着改，越改越偏。想留证据就把它关掉，那时代码还在分支上。
    pub worktree_delete_branch_on_failure: bool,
    /// 调度器自己用的模型。空 = 不用模型，只按确定性规则判断。
    ///
    /// 取值是 phi 网关认的模型名；界面上给的是路由组别名 `group/<组名>`，
    /// 由网关展开成组内成员。没配、或网关没在监听，就退回规则版。
    pub episode_model: String,
    /// 后台自动化单轮 episode 步数上限（`I-001`）。`None` = 使用默认值（`EPISODE_STEPS`），
    /// 有效值钳位到 `1..=24`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub episode_max_steps: Option<usize>,
    /// 后台自动化日费用熔断阈值（美元，`I-001`）。`None` 或 `<= 0` = 不启用美元熔断；
    /// 达到或超过时自动关闭本轮判官/模型调用，退回零成本确定性规则。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daily_cost_budget_usd: Option<f64>,
    /// worker 后端（R-LF-1）：`auto` / `zellij` / `terminal`。
    ///
    /// `auto` 是有 zellij 就用它、没有就退回托管终端；`zellij` 是「必须是它」，
    /// 不可用时降到托管终端并在卡片上写明降级原因（R-LF-5）；`terminal` 是明确
    /// 选择「关窗口就结束」的老行为。
    pub worker_backend: String,
    /// 是否允许智能体反向驱动 phi（R-CT）。关闭时既不监听本地端口，也拒绝对外
    /// 暴露写入口——「没开」应该是真的没开，而不是靠调用方自觉。
    pub control_enabled: bool,
    /// 控制面监听端口。只绑 127.0.0.1（非目标：不对外网暴露）。
    pub control_port: u16,
    /// 控制面令牌。为空时首次启动生成一个并落盘；它的作用是不让同机的别的进程
    /// 随手就能派活，不是多用户权限体系。
    pub control_token: String,
    /// 是否放开控制面的写入口（R-CT-5）。
    ///
    /// 读与写分两个开关：`control_enabled` 管「端口开不开」，这一项管「开着的端口
    /// 上能不能建卡、改状态、发批注、起停运行」。默认关闭——脚本与 CI 先用只读的
    /// `phi task list` / `phi run status`，要写就显式打开，不给「顺手把写入口
    /// 开着」留默认值。
    pub control_write_enabled: bool,
    /// 单个智能体在一次运行内的写操作上限（R-CT-6）。0 表示不限。
    pub control_write_limit: usize,
    /// 每个智能体在这个仓库里的长期记忆是否启用（R-MEM）。
    pub memory_enabled: bool,
    /// 注入上下文时 `memory.md` 的字符上限（R-MEM-4）。0 表示不注入。
    pub memory_limit_chars: usize,
    /// 事件触发源（R-EV）。按仓库各配各的。
    pub event_triggers: Vec<EventTrigger>,
    /// webhook 用的共享密钥。为空时 `/events/webhook` 直接拒绝（501），
    /// 不给「没配密钥所以谁都能建卡」留口子。
    pub event_webhook_secret: String,
}

impl Default for RouterSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            shadow: true,
            trigger_status: "In Progress".into(),
            concurrency: 2,
            dispatches_per_tick: 4,
            dispatches_per_day: 200,
            judge_calls_per_day: 400,
            attention_threshold: DEFAULT_ATTENTION_THRESHOLD,
            agents: Vec::new(),
            router_avatar: String::new(),
            worker_apps: vec!["claude".into(), "codex".into()],
            max_attempts: DEFAULT_MAX_ATTEMPTS,
            stall_seconds: DEFAULT_STALL_SECONDS,
            monitor_interval_seconds: DEFAULT_MONITOR_SECONDS,
            needs_you_seconds: DEFAULT_NEEDS_YOU_SECONDS,
            trust_exit_zero: true,
            lease_seconds: 90,
            cooldown_seconds: 120,
            judge_model: "jev-latest".into(),
            worktree_enabled: true,
            worktree_keep_days: 7,
            worktree_delete_branch_on_failure: true,
            // 默认不用模型：先把确定性路径跑稳，模型是后来加上去的。
            episode_model: String::new(),
            episode_max_steps: None,
            daily_cost_budget_usd: None,
            // 打包态默认就用 zellij（R-LF-1 的拍板结论），没有它时自动退回托管终端。
            worker_backend: WORKER_BACKEND_AUTO.into(),
            control_enabled: false,
            control_port: DEFAULT_CONTROL_PORT,
            control_token: String::new(),
            // 写入口默认关闭：读工具照常可用，要写就得显式打开（R-CT-5）。
            control_write_enabled: false,
            control_write_limit: DEFAULT_CONTROL_WRITE_LIMIT,
            memory_enabled: true,
            memory_limit_chars: DEFAULT_MEMORY_LIMIT_CHARS,
            event_triggers: Vec::new(),
            event_webhook_secret: String::new(),
        }
    }
}

/// 一个事件触发源（R-EV-1）。
///
/// 存进 RouterSettings 的 JSON 里：它是「这台机器上的调度配置」，不是用户仓库的
/// 文件。卡片里的东西是用户的资产，phi 的触发器不该混进去。
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EventTrigger {
    pub id: String,
    /// 哪个仓库（工作区根目录的绝对路径）。
    pub root: String,
    /// `pr-checks`（检查失败）/ `pr-review`（新评审意见）/ `webhook`（通用 JSON）。
    pub kind: String,
    pub enabled: bool,
    /// `owner/name`。为空时从仓库的 git remote 推断；推断不出来就不轮询。
    pub repo: String,
    /// 分支前缀匹配。为空表示任意分支（R-EV-4）。
    pub branch: String,
    /// 建卡时打的标签，也用于匹配「同一类活」的结论记录。
    pub labels: Vec<String>,
    /// 建卡落在哪一列。为空用看板默认列。
    pub status: String,
    /// 指派给谁。为空表示不指派，交给判官选人。
    pub agent: String,
    /// 卡片标题模板，支持 `{{number}}` `{{title}}` `{{branch}}` `{{reason}}`。
    pub title: String,
    /// 卡片描述模板，同样的占位符。
    pub body: String,
    /// 去重窗口（分钟，R-EV-3）。同一 PR 的同一类事件在窗口内只建一张卡。
    #[serde(default = "default_dedupe_minutes")]
    pub dedupe_minutes: i64,
    /// 触发前置条件：仓库里必须存在的标签（都满足才触发）。
    pub require_labels: Vec<String>,
}

/// 首次安装时在册的三个智能体。
///
/// 它们是「一队人长什么样」的默认答案，不是模板库：id 会真正落盘，卡片上的
/// `assignee` 从此有东西可写，改名改设置也都按改后的走。执行应用统一填 `claude`
/// （`worker_apps` 的老默认第一项）；换成本机实际在用的应用是一次编辑的事，
/// 默认值不替用户猜。
///
/// 头像显式给不同的三张：默认值也要看得出「这是三个人」，不能靠哈希撞运气。
fn starter_agents() -> Vec<RouterAgent> {
    vec![
        RouterAgent {
            id: "doc-researcher".into(),
            name: "文档调研员".into(),
            avatar: "avatar-05".into(),
            description: "查资料、读文档、写说明。适合要先查清事实再动笔的活。".into(),
            app_id: "claude".into(),
            outcome: "一份经得起复查的说明：结论、依据与出处都在里面。".into(),
            boundary: "不接改代码、跑测试、动仓库配置这类实现活；查不到的出处不写。".into(),
            ask_user_when: vec!["要查的材料只有内部渠道能拿到".into()],
            steps: vec![
                "先确认要回答的问题、读者是谁，以及这版不需要覆盖的部分。".into(),
                "逐条查资料，把出处与日期记在旁边。".into(),
                "按结论、依据、仍待确认三块整理成文。".into(),
            ],
            constraints: vec!["资料不足就直说缺什么，不用推测填空。".into()],
            completion: AgentCompletion {
                result: "读者能按这份说明自己复述结论，并找到每一条的出处。".into(),
                evidence: vec!["每个结论都能对应到实际查过的来源。".into()],
            },
            ..Default::default()
        },
        RouterAgent {
            id: "product-manager".into(),
            name: "产品经理".into(),
            avatar: "avatar-09".into(),
            description: "把想法收敛成能开工的需求：目标、范围与验收标准。适合还说不清的活。"
                .into(),
            app_id: "claude".into(),
            outcome: "一份能直接开工的需求：要解决什么问题、这版做到哪、怎么验收。".into(),
            boundary: "不替人定优先级与排期；不接纯实现类的活。".into(),
            ask_user_when: vec!["几个目标互相冲突，得由人挑一个".into()],
            steps: vec![
                "先问清用户是谁、现在卡在哪一步。".into(),
                "把目标、范围与这版不做的部分写清楚。".into(),
                "给出可以逐条打勾的验收标准。".into(),
            ],
            constraints: vec!["范围之外的想法记成「这版不做」，不顺手扩。".into()],
            completion: AgentCompletion {
                result: "这份需求可以直接交给工程师，验收标准能逐条判断过没过。".into(),
                evidence: vec!["每条验收标准都对应一次可做的观察或操作。".into()],
            },
            ..Default::default()
        },
        RouterAgent {
            id: "engineer".into(),
            name: "工程师".into(),
            avatar: "avatar-13".into(),
            description: "改代码、补测试、修 bug。适合已经说清要做什么的实现任务。".into(),
            app_id: "claude".into(),
            outcome: "一次能跑通的改动：代码、测试，以及一句说清怎么验证的结论。".into(),
            boundary: "需求还说不清时先退回产品经理或问用户，不自行扩大范围。".into(),
            ask_user_when: vec!["改动会动到数据迁移或删除用户数据".into()],
            steps: vec![
                "先读相关代码，确认真正要动的位置。".into(),
                "做最小的改动，并补上对应的测试。".into(),
                "跑项目现有的检查命令，把结果写回卡片。".into(),
            ],
            constraints: vec![
                "不改与这次任务无关的文件。".into(),
                "不为了让测试变绿而放宽断言。".into(),
            ],
            completion: AgentCompletion {
                result: "改动通过项目现有的检查命令，并说清了怎么验证。".into(),
                evidence: vec!["列出实际跑过的命令与结果。".into()],
            },
            ..Default::default()
        },
    ]
}

impl RouterSettings {
    /// 还没有任何设置落盘时的第一份：三个默认智能体已经在册，自动调度仍然关着。
    ///
    /// 只在「库里没有这一行」时用它。存过设置的（哪怕智能体是空的、允许名单还是
    /// 老的应用 id）一律用存下来的那份：那是一份真实配置，不能被默认值盖掉。
    pub fn starter() -> Self {
        let agents = starter_agents();
        Self {
            worker_apps: agents.iter().map(|agent| agent.id.clone()).collect(),
            agents,
            ..Self::default()
        }
    }

    pub fn agent(&self, id: &str) -> Option<RouterAgent> {
        self.agents
            .iter()
            .find(|a| a.id == id)
            .cloned()
            .or_else(|| {
                // 老设置只存应用 id，不改变原有的默认顺序。
                id.parse::<crate::app_config::AppType>()
                    .ok()
                    .filter(|app| app.as_str() == id && id != "claude-desktop")
                    .map(|_| RouterAgent {
                        id: id.into(),
                        name: id.into(),
                        app_id: id.into(),
                        ..Default::default()
                    })
            })
    }

    /// 计算本轮 episode 实际允许的最大步数（钳位到 `1..=24`，默认退回 `default_steps`）。
    pub fn effective_episode_steps(&self, default_steps: usize) -> usize {
        self.episode_max_steps
            .filter(|&n| n > 0)
            .map(|n| n.clamp(1, 24))
            .unwrap_or(default_steps)
    }

    /// 判断当日费用是否已触发 `I-001` 熔断（对 `None` / `<= 0` / `NaN` / `Infinity` 安全放行）。
    pub fn daily_cost_budget_exceeded(&self, spent_usd: f64) -> bool {
        let Some(budget) = self.daily_cost_budget_usd else {
            return false;
        };
        if !budget.is_finite() || budget <= 0.0 || !spent_usd.is_finite() {
            return false;
        }
        spent_usd >= budget
    }

    /// 把运行记录里的 `worker_app` 认回一个智能体 id。
    ///
    /// 落盘的 `worker_app` 是执行用的**应用**（`spec.app_id`），而 `worker_apps`
    /// 列的是**智能体** id。两个 id 在自定义智能体下不同名，直接比较会失配并
    /// 悄悄退回默认智能体——同一张卡自动派发用一种 prompt/model，人点「开始」
    /// 换成另一种，行为就对不上了。同 id 优先，其次取该应用下第一个被允许的。
    pub fn agent_for_worker(&self, worker: &str) -> Option<String> {
        if self.worker_apps.iter().any(|id| id == worker) {
            return Some(worker.to_string());
        }
        self.agents
            .iter()
            .find(|a| a.app_id == worker && self.worker_apps.contains(&a.id))
            .map(|a| a.id.clone())
    }

    /// 这张卡上次派给谁。快照里的 `agent_id` 优先：同一个应用可以建几个智能体
    /// （便宜的写文档、强的做审查），只靠应用 id 会认回其中第一个，人点「开始」
    /// 就换了一个人。老记录没有快照时才退回按应用猜。
    pub fn agent_for_run(&self, run: &TaskRun) -> Option<String> {
        if let Some(id) = run.agent_id.as_deref() {
            if self.worker_apps.iter().any(|allowed| allowed == id) {
                return Some(id.to_string());
            }
        }
        run.worker_app
            .as_deref()
            .and_then(|worker| self.agent_for_worker(worker))
    }

    /// 派发时用的默认 worker。`worker_apps` 为空时返回 None（谁来都不对）。
    pub fn default_worker(&self) -> Option<&str> {
        self.worker_apps.first().map(String::as_str)
    }

    /// 这一轮允许派发的智能体，按允许列表的顺序（第一个是默认）。
    ///
    /// 认不出来的 id 直接跳过：设置被手改过或智能体被删掉时，宁可不派，
    /// 也不要落到一个猜出来的应用上。
    pub fn allowed_agents(&self) -> Vec<RouterAgent> {
        self.worker_apps
            .iter()
            .filter_map(|id| self.agent(id))
            .collect()
    }
}

/// 任务的运行态。与看板列（markdown 里的 `status`）是两件事，不互相推导。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RunState {
    /// 还没进过 router。
    Idle,
    /// 已排队，等配额或等依赖。
    Queued,
    /// 已交给 worker，进程刚起。
    Dispatched,
    /// worker 正在干活（收到过会话活动）。
    Working,
    /// 正常结束。
    Done,
    /// 失败，等退避重试或转人工。
    Failed,
    /// 需要人给一个决定（判官判为「这事不该机器定」，或闸门拒绝）。
    NeedsYou,
    /// 用户按了暂停。
    Paused,
}

impl RunState {
    pub fn as_str(self) -> &'static str {
        match self {
            RunState::Idle => "idle",
            RunState::Queued => "queued",
            RunState::Dispatched => "dispatched",
            RunState::Working => "working",
            RunState::Done => "done",
            RunState::Failed => "failed",
            RunState::NeedsYou => "needs-you",
            RunState::Paused => "paused",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "idle" => RunState::Idle,
            "queued" => RunState::Queued,
            "dispatched" => RunState::Dispatched,
            "working" => RunState::Working,
            "done" => RunState::Done,
            "failed" => RunState::Failed,
            "needs-you" => RunState::NeedsYou,
            "paused" => RunState::Paused,
            _ => return None,
        })
    }

    /// 这个状态是否「机器正在处理」，占并发名额。
    pub fn is_running(self) -> bool {
        matches!(self, RunState::Dispatched | RunState::Working)
    }
}

/// 一个任务的运行态记录。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRun {
    pub task_id: String,
    pub root: String,
    pub state: RunState,
    /// 实际执行用的应用 id。历史记录按它显示，不随智能体改名而变。
    pub worker_app: Option<String>,
    /// 派发那一刻的智能体快照：改配置或删掉智能体都不改历史。
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub agent_model: Option<String>,
    pub session_id: Option<String>,
    pub attempts: u32,
    pub detail: Option<String>,
    /// 派发那一刻卡片的内容指纹。收尾时用它判断 worker 到底有没有动过这张卡。
    pub card_fingerprint: Option<String>,
    /// 这条记录来自影子模式（只记「本来会派谁」，没有真的派发）。
    pub shadow: bool,
    /// 实际干活的后端：`zellij` / `terminal`（R-LF-1）。没有派发时为空。
    pub backend: Option<String>,
    /// 这一次运行开始的时刻（毫秒）。重派会重置它，所以耗时只算当前这一轮。
    pub started_at: Option<i64>,
    /// 结束时刻（毫秒）。还没结束时为空。
    pub ended_at: Option<i64>,
    /// worker 自己的退出码。只有真的拿到时才记，不补 0（R-LF-3）。
    pub exit_code: Option<i32>,
    /// worker 在卡片里报告的验证命令与结果（R-RV-2）。未报告时为 `None`。
    pub evidence: Option<RunEvidence>,
    pub updated_at: i64,
}

impl TaskRun {
    /// 这一轮跑了多久（毫秒）。起点或终点缺失时返回 `None`，不拿当前时间凑。
    pub fn duration_ms(&self) -> Option<i64> {
        let start = self.started_at?;
        let end = self.ended_at?;
        (end >= start).then_some(end - start)
    }
}

/// worker 对「我验证了什么」的报告（R-RV-2）。
///
/// 来源是卡片正文的「验证」段：那是智能体自己写的，phi 不替它编造。
/// `reported=false` 时界面上必须写「未运行」，而不是摆一个空白表格。
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RunEvidence {
    pub reported: bool,
    pub commands: Vec<VerifyCommand>,
}

impl RunEvidence {
    /// 什么也没报。空记录不该被当成「验过了」。
    pub fn is_empty(&self) -> bool {
        self.commands.is_empty()
    }

    /// 写回卡片的那几行（R-RV-2）。
    ///
    /// worker 自己已经写进卡片就不再重复：同一个验证记录在一张卡上出现两遍，
    /// 以后谁也不知道哪一遍是原话。
    pub fn lines(&self) -> Vec<String> {
        if !self.reported {
            return Vec::new();
        }
        self.commands
            .iter()
            .map(|command| {
                let note = command.note.trim();
                if note.is_empty() {
                    format!("`{}` — {}", command.command, command.status)
                } else {
                    format!("`{}` — {}（{}）", command.command, command.status, note)
                }
            })
            .collect()
    }
}

/// 一条验证记录：跑的是什么、结果如何。
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VerifyCommand {
    pub command: String,
    /// `pass` / `fail` / `unknown`。认不出来的一律 `unknown`，不猜成通过。
    pub status: String,
    /// 智能体写的补充说明（例如用例数量、失败原因）。
    pub note: String,
}

/// 一个候选任务：看板上的卡片加上它当前的运行态。
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Candidate {
    pub discussion_hold: bool,
    pub task_id: String,
    pub root: String,
    pub title: String,
    pub status: String,
    /// 相对仓库根的任务文件路径，派发时交给 worker。
    pub file: String,
    pub fingerprint: String,
    /// frontmatter 里声明的依赖。任何依赖没到 Done 就先不动这张卡。
    pub dependencies: Vec<String>,
    /// 持续 / 定时任务的排期；普通任务是 `None`。
    pub schedule: Option<crate::tasks::schedule::Spec>,
    /// 卡片 frontmatter 里的归属人（`assignee`）。有值时派发给谁由它说了算。
    pub assignees: Vec<String>,
    /// 卡片的标签。用于调度器提议「同类活反复派给同一个应用」。
    pub labels: Vec<String>,
    /// 这张卡要续接的 CLI 会话；`None` 表示每次新起一个。
    pub session: Option<String>,
    pub run: Option<TaskRun>,
}

impl Candidate {
    pub fn state(&self) -> RunState {
        self.run
            .as_ref()
            .map(|run| run.state)
            .unwrap_or(RunState::Idle)
    }

    pub fn attempts(&self) -> u32 {
        self.run.as_ref().map(|run| run.attempts).unwrap_or(0)
    }

    /// 这张卡被指派给谁。
    ///
    /// `None` = 没指派（交给判官选人）；`Some(Err(id))` = 指派了一个本机不认识的
    /// 智能体。认不出来时**不猜、也不降级**：卡面上写着一个人的名字，机器不能
    /// 自己换个人去干，更不能悄悄落到「随便找个人跑」。
    pub fn assignee_agent(&self, settings: &RouterSettings) -> Option<Result<String, String>> {
        let raw = self
            .assignees
            .iter()
            .map(|value| value.trim())
            .find(|value| !value.is_empty())?;
        // Backlog.md 的习俗是写 `@codex`，本机的智能体 id 不带 @。
        let id = raw.trim_start_matches('@');
        if id.is_empty() {
            return None;
        }
        // 1. 就是允许名单里的一个智能体 id。
        if settings.worker_apps.iter().any(|allowed| allowed == id)
            && settings.agents.iter().any(|agent| agent.id == id)
        {
            return Some(Ok(id.to_string()));
        }
        // 2. 老卡写的是应用名：认回该应用下第一个被允许的智能体。
        if let Some(found) = settings
            .agents
            .iter()
            .find(|agent| agent.app_id == id && settings.worker_apps.contains(&agent.id))
        {
            return Some(Ok(found.id.clone()));
        }
        // 3. 允许名单里直接存着应用 id（没有显式定义时的兼容形态）。
        if settings.worker_apps.iter().any(|allowed| allowed == id) && settings.agent(id).is_some()
        {
            return Some(Ok(id.to_string()));
        }
        Some(Err(id.to_string()))
    }
}

/// 候选被剔除的原因。写进 trace 供排障，不影响判定。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilteredOut {
    pub task_id: String,
    pub reason: String,
}

/// Router 唯一能产出的三种动作。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    /// 派给一个 worker。
    Dispatch,
    /// 问人。
    Ask,
    /// 这一轮不动它。
    Skip,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    pub task_id: String,
    pub action: Action,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question: Option<String>,
}

impl Decision {
    pub fn dispatch(
        task_id: impl Into<String>,
        app_id: impl Into<String>,
        reason: impl Into<String>,
    ) -> Self {
        Self {
            task_id: task_id.into(),
            action: Action::Dispatch,
            app_id: Some(app_id.into()),
            reason: Some(reason.into()),
            question: None,
        }
    }

    pub fn ask(task_id: impl Into<String>, question: impl Into<String>) -> Self {
        Self {
            task_id: task_id.into(),
            action: Action::Ask,
            app_id: None,
            reason: None,
            question: Some(question.into()),
        }
    }

    pub fn skip(task_id: impl Into<String>, reason: impl Into<String>) -> Self {
        Self {
            task_id: task_id.into(),
            action: Action::Skip,
            app_id: None,
            reason: Some(reason.into()),
            question: None,
        }
    }
}

/// 一轮 episode 的产出。`unfinished` 表示模型没有调 `finish`；
/// 这不算失败，只把已观测到的决策降级采用。
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionSet {
    pub decisions: Vec<Decision>,
    pub unfinished: bool,
}

/// 一次 tick 的结果。命令层直接把它交给前端。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TickReport {
    pub trace_id: String,
    pub at: i64,
    pub trigger: String,
    /// 空跑原因（关闭、配额用尽、没有候选）。
    pub skipped: Option<String>,
    pub scanned: usize,
    pub candidates: usize,
    pub filtered: Vec<FilteredOut>,
    pub narrowed: bool,
    /// 判官调用失败等降级事实，逐条写清。
    pub degraded: Vec<String>,
    pub decisions: Vec<Decision>,
    pub dispatched: Vec<String>,
    pub needs_you: Vec<String>,
    pub judge_calls: usize,
    pub duration_ms: i64,
    pub shadow: bool,
}

/// 当天已经用掉的配额。
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaUsage {
    pub dispatches: usize,
    pub judge_calls: usize,
}

/// 看板侧需要的整体状态。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RouterStatus {
    pub settings: RouterSettings,
    pub runs: Vec<TaskRun>,
    pub traces: Vec<RouterTrace>,
    pub today: QuotaUsage,
}

/// 一次 tick 的事实记录。只写不读（除排障与配额统计）。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RouterTrace {
    pub id: String,
    pub root: Option<String>,
    pub created_at: i64,
    pub trigger: String,
    pub candidates: usize,
    pub narrowed: bool,
    pub degraded: Vec<String>,
    pub decisions: Vec<Decision>,
    pub judge_calls: usize,
    pub duration_ms: i64,
    pub unfinished: bool,
    pub shadow: bool,
}

/// 规划 DAG 的一个节点：`plan_task` 的产物，落在 `router_plan_nodes`。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanNode {
    pub task_id: String,
    pub node_id: String,
    pub title: String,
    pub worker_app: Option<String>,
    pub depends_on: Vec<String>,
    pub state: String,
}

/// 派发规格：worker 要知道「哪个仓库、哪张卡、干什么」。
#[derive(Clone, Debug, PartialEq)]
pub struct DispatchSpec {
    pub task_id: String,
    pub root: String,
    pub app_id: String,
    pub agent: RouterAgent,
    /// 相对仓库根的任务文件路径。
    pub file: String,
    pub title: String,
    /// 要续接的 CLI 会话 id；只在支持按 id 续接的应用上才会派发。
    pub session: Option<String>,
    /// worker 的工作目录。开了工作树时是树内路径，没开时退回 `root`。
    ///
    /// 卡片路径（`file`）是相对仓库根的，而两种情况下卡片都在这个目录里可读：
    /// 工作树里那份是派发前拷进去的（`worktree::materialize`）。
    pub cwd: Option<String>,
    /// 这个智能体在这个仓库里的记忆（R-MEM-2）。注入时已经带上出处，
    /// 派发层不再拼接，也不再判断它是不是「本次要求」。
    pub memory: Option<String>,
}

impl DispatchSpec {
    /// worker 该在哪个目录里干活：有工作树就是树内，否则就是用户工作区。
    pub fn workdir(&self) -> &str {
        self.cwd.as_deref().unwrap_or(&self.root)
    }

    /// 交给 CLI 的初始指令。一句话，不做花活：worker 自己会读卡片。
    ///
    /// 生产路径已经直接走 `self.agent.launch_arguments`（要带上智能体的 arguments
    /// 与 model），所以这里只留给测试断言「两条入口说的是同一句话」。
    #[cfg(test)]
    pub fn prompt(&self) -> String {
        self.agent.prompt_with(&self.file, self.memory.as_deref())
    }
}

/// 交给 CLI 的初始指令。
///
/// 自动派发与看板上手动「开始会话」必须说同一句话：两条入口各写一份，
/// 迟早会出现「机器派活知道读哪张卡、人点的会话两眼一抹黑」。
/// 路径是相对仓库根的，而两种入口都以仓库根当 cwd，所以这里不需要绝对路径。
///
/// 默认自主推进；普通信息缺口与可逆选择不应触发人工等待。只有真正无法继续的
/// 阻塞才用 [`NEEDS_HUMAN_MARKER`] 记录：结算仍依赖这行区分「受阻」和「未完成」，
/// 不能删掉等待协议后让同一个真实阻塞在冷却后反复重派。
pub fn task_prompt(file: &str) -> String {
    format!(
        "读 {file} 这张任务卡，自主推进并完成任务。\
         先查阅任务卡、仓库代码、项目规则和已有实现，优先沿用项目惯例；\
         可逆的实现选择自行决定，把必要假设与取舍写进结论，不要仅因信息不完整或存在多种方案而停下。\
         需要联网查资料时直接用命令行工具（curl 等）取公开页面并注明来源：worker 的沙箱已允许网络访问，\
         而需要交互审批的工具在无人值守时会被直接拒掉，不要等它。\
         完成后验证结果，在卡片正文里记录改了什么、验证了什么及未验证的风险，并将已满足验收要求的任务状态更新为 Done；\
         未完成或验证失败时如实记录，不要标为 Done。\
         用户看的是交付物，不是过程：在卡片正文里用 `## 结果` 写一两句话说清这次交付了什么，\
         再用 `## 产物` 逐行列出用户要拿走的文件（仓库相对路径，行格式 `- `路径` — 一句话说明`）或链接；\
         没有产物就写「无产物」，不要拿执行步骤凑数。\
         只有经过排查仍无法继续、确实需要用户提供关键事实或授权时，才在正文里另起一行写\
         「{NEEDS_HUMAN_MARKER}<具体阻塞、已排查内容及需要的最小信息>」，并继续完成不受阻塞的部分；\
         不得编造事实、凭证或授权，也不得绕过安全与权限限制。"
    )
}

/// 卡片里表示「我停下来等人回话」的那一行的开头。
pub const NEEDS_HUMAN_MARKER: &str = "需要你决定：";

/// 推进 CommonMark 围栏代码块状态；返回该行是否属于围栏开/闭行或处于围栏内部。
pub(crate) fn fence_step(line: &str, fence: &mut Option<(char, usize)>) -> bool {
    let trimmed = line.trim_start();
    if let Some(ch @ ('`' | '~')) = trimmed.chars().next() {
        let len = trimmed.chars().take_while(|&c| c == ch).count();
        if len >= 3 {
            let rest = &trimmed[len..];
            match *fence {
                None => {
                    if ch == '~' || !rest.contains('`') {
                        *fence = Some((ch, len));
                    }
                    return true;
                }
                Some((open_ch, open_len)) => {
                    if open_ch == ch && len >= open_len && rest.trim().is_empty() {
                        *fence = None;
                    }
                    return true;
                }
            }
        }
    }
    fence.is_some()
}

/// 从卡片正文里找出 worker 留下的问题。
///
/// 只认围栏代码块与引用块之外、以标记开头的那一行，且只要标记之后的内容。
pub fn human_question(body: &str) -> Option<String> {
    let mut fence = None;
    body.lines().find_map(|raw| {
        if fence_step(raw, &mut fence) {
            return None;
        }
        let trimmed = raw.trim();
        if trimmed.starts_with('>') {
            return None;
        }
        let line = trimmed
            .trim_start_matches(['-', '*'])
            .trim()
            .strip_prefix("**")
            .unwrap_or_else(|| trimmed.trim_start_matches(['-', '*']).trim());
        let after = line.strip_prefix(NEEDS_HUMAN_MARKER)?;
        let question = after
            .trim()
            .strip_prefix("**")
            .unwrap_or(after.trim())
            .trim();
        (!question.is_empty()).then(|| question.chars().take(160).collect())
    })
}

/// 派发结果：成功时带会话 id，失败时带原因。
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct DispatchOutcome {
    pub session_id: String,
    /// 实际落在哪个后端上（R-LF-1）。它可能与配置想要的不一致：想要的不可用时
    /// 会降级，那就得写进 `degraded`。
    pub backend: crate::super_agent::store::WorkerBackend,
    /// 降级原因（R-LF-5）。`Some` 表示「本该用 A，实际用了 B」，卡片上要写清楚。
    pub degraded: Option<String>,
}

impl DispatchOutcome {
    pub(crate) fn new(
        session_id: impl Into<String>,
        backend: crate::super_agent::store::WorkerBackend,
    ) -> Self {
        Self {
            session_id: session_id.into(),
            backend,
            degraded: None,
        }
    }
}

/// 一张行级批注（R-RV-3）。
///
/// `line` 是**新文件**里的行号（`side = "new"`，新增行与上下文行都算），
/// 或者**旧文件**里的行号（`side = "old"`，被删掉的那行）。两套行号不能混着存，
/// 否则「改第 30 行」在一份带删除的补丁里会指到另一处。
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReviewNote {
    pub id: String,
    pub root: String,
    pub task_id: String,
    /// 相对仓库根的文件路径，与 diff 里的路径一致。
    pub file: String,
    /// 行号。0 表示整文件（没指到具体行）。
    pub line: i64,
    /// `new` / `old`。
    pub side: String,
    pub text: String,
    pub created_at: i64,
    pub updated_at: i64,
    /// 已经发回智能体（写进卡片并重新排过一次）。
    ///
    /// 发过的不再重复发：同一句话发两遍只会让 worker 以为人催了两次。
    pub sent: bool,
}

/// 审阅队列里的一项（R-RV-5）。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewItem {
    pub repair_head: Option<String>,
    pub root: String,
    pub task_id: String,
    pub title: String,
    pub status: String,
    pub state: RunState,
    pub detail: Option<String>,
    /// 智能体名字（派发时的快照）。
    pub agent_name: Option<String>,
    pub session_id: Option<String>,
    pub updated_at: i64,
    pub duration_ms: Option<i64>,
    pub exit_code: Option<i32>,
    /// worker 报告的验证记录；`reported=false` 就是「未运行」。
    pub evidence: Option<RunEvidence>,
    /// 验收标准逐条对照（R-RV-2）。
    pub acceptance: Vec<ReviewAcceptance>,
    /// diff 摘要（改动文件数与合计增删）。没有工作树时三项都是 0 且 `diff_note` 说明原因。
    pub files: usize,
    pub added: i64,
    pub deleted: i64,
    pub diff_note: Option<String>,
    /// 已经留了几条批注。
    pub notes: usize,
    /// 有未发出的批注。
    pub unsent_notes: usize,
    /// 任务分支名（存在工作树且有分支时才能直接交付合入或提 PR）。
    pub branch: Option<String>,
}

/// 验收标准的一条。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewAcceptance {
    pub text: String,
    pub done: bool,
}
