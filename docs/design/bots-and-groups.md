# PHI 全局 Bots、群组协作与双轨工作台设计

> 日期：2026-12-19  
> 状态：已确认（方案拍板：原生对话流为主 + Bot 与现有 `RouterAgent` 合并为单一数据源 + 群组支持 `@点名` / `同题竞跑 Arena` / `自动接力调度 Relay`）

---

## 1. 产品目标与心智模型

借鉴 Orca 的多工作区与多模型并行执行体验，进一步发挥 PHI 在本地 Gateway 路由、长期记忆、看板与多引擎托管上的优势，将产品模型升级为**双一等公民**：

- **全局 Bots & 群组（「找谁干」）**：持久存在的数字同事与协作小组，具备独立头像、人设、双层记忆、工具边界与绑定引擎，**不强绑任何代码仓库**，既能随时全球纯对话，也能按需挂载工作区执行代码任务。
- **工作区（「在哪干」）**：本地目录/Git 仓库，聚合看板、审阅、多栏终端与会话；**不绑死特定 Bot**，任务卡与终端可随时拉入任意全局 Bot 或群组。

```text
[Gateway 路由 / CLI 引擎 / Skills & MCP]
                │ 驱动
                ▼
     全局 Bots（单一事实来源 = 升级版 RouterAgent）
       ├── 单 Bot 原生对话（可不挂工作区，也可动态挂载任意工作区）
       └── 群组（@点名 / 同题竞跑 Arena / 自动接力调度 Relay）
                ▲
                │ 多对多动态挂载（叠加项目级记忆 + Worktree 隔离）
                ▼
     工作区（目录 / 看板 / 审阅 / 终端 / 会话）
```

---

## 2. 统一数据源（SSOT）与数据库 v34 → v35 迁移

### 2.1 Bot 实体：平滑扩展 `RouterAgent`（零破坏）

复用 `router_settings.agents` 作为唯一 Bot 实体源，避免侧栏与看板设置出现两张皮；通过 `#[serde(default)]` 追加可选字段：

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `pinned` | `bool` | `true` | 是否在左侧栏 Bots 区块常驻展示 |
| `default_workspace` | `Option<String>` | `None` | 新建对话时可选默认挂载的工作区根路径（可随时切换或解除） |

既有的 `id`、`name`、`avatar`、`description`、`app_id`、`model`、`prompt`、`outcome`、`boundary`、`ask_user_when`、`steps`、`constraints`、`completion` 全部保留，看板卡片 `assignee` 与历史运行快照零破坏兼容。

### 2.2 新增表结构（`SCHEMA_VERSION`: 34 → 35）

在 `src-tauri/src/database/schema.rs` 的 `create_tables` 与 `migrate_v34_to_v35` 中新增三张表（不使用数据库级外键约束，遵循 `database.md` 规范）：

1. **`bot_groups`**（Bot 群组定义）
   - `id TEXT PRIMARY KEY`
   - `name TEXT NOT NULL`
   - `description TEXT NOT NULL DEFAULT ''`
   - `avatar TEXT NOT NULL DEFAULT ''`
   - `mode TEXT NOT NULL DEFAULT 'mention'`（`mention` | `arena` | `relay`）
   - `member_bot_ids TEXT NOT NULL DEFAULT '[]'`（JSON 数组）
   - `lead_bot_id TEXT`（`relay` 模式主持人，可空则按成员顺序接力）
   - `max_hops INTEGER NOT NULL DEFAULT 2`（硬上限 `1..=5`，防失控烧钱）
   - `default_workspace TEXT`
   - `pinned INTEGER NOT NULL DEFAULT 1`
   - `created_at INTEGER NOT NULL`
   - `updated_at INTEGER NOT NULL`
2. **`bot_threads`**（单 Bot / 群组对话线程）
   - `id TEXT PRIMARY KEY`
   - `target_kind TEXT NOT NULL`（`bot` | `group`）
   - `target_id TEXT NOT NULL`
   - `title TEXT NOT NULL DEFAULT ''`
   - `workspace_root TEXT`（当前挂载的工作区根路径，`NULL` 表示全局未挂载）
   - `created_at INTEGER NOT NULL`
   - `updated_at INTEGER NOT NULL`
   - 索引：`idx_bot_threads_target (target_kind, target_id, updated_at DESC)`
3. **`bot_messages`**（对话消息与结构化执行卡片）
   - `id TEXT PRIMARY KEY`
   - `thread_id TEXT NOT NULL`
   - `sender_kind TEXT NOT NULL`（`user` | `bot` | `system`）
   - `sender_bot_id TEXT`
   - `sender_name TEXT NOT NULL DEFAULT ''`
   - `content TEXT NOT NULL DEFAULT ''`
   - `attachments_json TEXT NOT NULL DEFAULT '[]'`（JSON 数组：折叠步骤、Diff 摘要、Arena 候选对比卡、Relay 接力卡、终端 `sessionId` 链接）
   - `status TEXT NOT NULL DEFAULT 'done'`（`streaming` | `done` | `error` | `awaiting-user`）
   - `hop_index INTEGER NOT NULL DEFAULT 0`
   - `duration_ms INTEGER`
   - `created_at INTEGER NOT NULL`
   - 索引：`idx_bot_messages_thread (thread_id, created_at ASC)`

---

## 3. 双层记忆与工作区挂载隔离

| 层级 | 磁盘路径 | 作用域 | 注入规则 |
| --- | --- | --- | --- |
| **全局层** | `~/.phi/bots/<slug>/persona.md`<br>`~/.phi/bots/<slug>/memory.md` | 跨所有对话与项目生效 | 每次 Bot 回复必注，标明来源 `[全局 persona/memory]` |
| **工作区叠加层** | `<workspace>/.phi/agents/<slug>/persona.md`<br>`<workspace>/.phi/agents/<slug>/memory.md` | 仅当线程挂载了该工作区时生效 | 卸载或切换工作区立即移除，严禁跨项目泄露 |

- 路径安全：`<slug>` 沿用 `memory::slug()` 仅保留 `[a-z0-9-]`，杜绝路径穿越。
- 显式作用域：每个 Bot / 群组对话页顶栏常驻「工作区挂载胶囊」——未挂载显示 `全局 · 未挂载工作区`（仅对话与只读分析）；挂载后显示 `工作区: <name>`，可一键切终端、发起 Arena 多 Worktree 竞跑或跳转到该工作区看板/审阅。

---

## 4. 群组三大协作引擎与安全闸门

### 4.1 `@点名` 模式（`mention`，默认）
- 解析用户消息中的 `@<bot_id>`、`@<bot_name>` 与 `@all`（大小写不敏感，去重保序）。
- 仅调用被点名的群成员（多点名时并发执行）；未显式 `@` 任何成员时，默认路由给 `lead_bot_id` 或首位成员并标明路由依据，**绝不静默全员回复烧钱**。

### 4.2 `同题竞跑` 模式（`arena`）
- 同一用户指令并发派发给群内全部成员（至少 2 个成员，上限 4 个）。
- **未挂载工作区**：各 Bot 独立生成回答，系统汇总成一条带 `arena-compare` 附件的消息卡，并排展示各 Bot 的模型、耗时与完整回复，用户点「采纳为主线」即锁定胜出上下文供后续追问。
- **已挂载工作区**：额外支持一键启动 `super_agent::arena::start_arena` 创建多候选隔离 Worktree，并在消息流中内嵌 `ArenaComparePanel`，采纳胜出方案后自动清理落选工作树与 `phi/*` 分支。

### 4.3 `自动接力调度` 模式（`relay`）
- 起始棒为 `lead_bot_id`（未设置则取 `member_bot_ids[0]`）。
- 每棒 Bot 回复末尾可通过显式指令控制下一跳：
  - `[[HANDOFF:@<member_id>]] <交接说明>` → 自动交给指定成员继续下一跳；
  - `[[AWAIT_USER]] <需要确认的问题>` → 立即停下并将消息标为 `awaiting-user` 交回给人；
  - 无接力指令或 `[[DONE]]` → 本轮自然收敛结束。
- **硬闸门**：
  - `max_hops` 强制钳位到 `1..=5`（默认 `2`），越界记告警日志并截断；
  - 达到 `max_hops` 仍有未完成交接时，强制插入系统提示并置 `awaiting-user`，由用户决定「继续接力」或终止，杜绝死循环烧 Token；
  - 禁止接力给自己或非本群成员（直接收敛并记日志）。

---

## 5. 前端信息架构与左侧栏三段式布局

延续液态玻璃四层表面与 [DESIGN.md](../../DESIGN.md) 约束：

1. **顶区**：`PHI` 品牌标志 + 今日用量胶囊 + 侧栏折叠按钮。
2. **中上区 · Bots & 群组**：
   - 标题行带快速新建按钮（`新建 Bot` / `新建群组`）；
   - 列出置顶/全部 Bot（16 套内置头像）与群组（带协作模式徽标：`@` / `Arena` / `Relay`）；
   - 超过 6 项提供轻量展开/收起，防止把下方工作区挤出首屏。
3. **中下区 · 工作区**：保留现有工作区目录列表与展开子项（运行中任务 / 待审阅 / 活跃终端）。
4. **底部固定区**：将 `路由`、`插件中心`、`工具箱`、`设置` 收纳为紧凑底栏（含更新红点与 `HoverTip`），收起侧栏时自然退化为紧凑图标轨。

---

## 6. 契约清单（Tauri Commands ↔ `src/lib/api/bots.ts`）

| 命令 | 职责 |
| --- | --- |
| `bots_list` / `bots_save` / `bots_delete` | 统一读写全局 Bot（底层与 `router_settings.agents` 共享 SSOT） |
| `bot_groups_list` / `bot_groups_save` / `bot_groups_delete` | 读写群组（校验模式、成员、钳位 `max_hops`） |
| `bot_threads_list` / `bot_threads_create` / `bot_threads_delete` / `bot_threads_mount_workspace` | 线程管理与动态挂载/卸载工作区 |
| `bot_messages_list` / `bot_send_message` / `bot_arena_select_winner` | 读取消息、统一驱动单 Bot / `@mention` / `arena` / `relay` 执行、采纳竞跑胜出方案 |
| `bot_memory_get` / `bot_memory_save` | 读写 Bot 全局记忆（`~/.phi/bots/<slug>/`）与当前挂载工作区叠加记忆 |

---

## 7. 实施与验收标准

- **Phase 1**：SQLite v34→v35 迁移与单元测试 + `bots` 后端模块（存储、双层记忆、三大群组协作引擎、Tauri 命令注册）。
- **Phase 2**：前端契约 `src/lib/api/bots.ts` + 路由 `bot:<id>` / `group:<id>` + 侧栏三段式重构 + 四语 locale 同步。
- **Phase 3**：`BotChatPage` 原生对话工作台（工作区挂载胶囊、新建/编辑 Bot 与群组弹窗、`@` 点名补全、Arena 并排对比卡、Relay 接力进度与人工接管、双层记忆编辑器）+ 前后端自动化回归测试。
