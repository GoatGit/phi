# IDEAS.md — PHI 产品需求与社区洞察池

持续收集来自外部社区与真实用户的产品反馈，作为 PHI 新功能规划与优先级排序的重要输入。

> 约定：
> - **状态标签**：`backlog`（待评估）/ `planned`（已排期）/ `shipped`（已落地）/ `wontfix`（明确不做，附理由）
> - **脱敏记录**：本文件不出现具体竞品名称、竞品仓库/频道链接或外部用户 ID，统一使用「外部同类工具社区 / 公开 Issue / 同类客户端」等中性描述；如需溯源，原始链接仅存放在本地私有笔记中。
> - **先查已有能力再入池**：不要重复记录 PHI 已落地的特性。
> - **明确排除**：不做企业合规、多人协作、多租户或复杂多 Profile 隔离，聚焦个人与小工作流的本地/多设备体验。

---

## 一、PHI 护城河（优先放大，不盲目跟风）

以下痛点在外部同类产品社区高频出现，而 PHI **已具备架构优势**，后续迭代应继续强化而非推倒重做：

- **统一多协议本地网关与第三方 Token Plan 配置**：同类工具用户仍在抱怨每个 Agent 需重复配置 API；PHI 一次配置即通用于多 CLI。
- **跨供应商自动故障转移、熔断与成本账本**：同类工具仍停留在「同供应商账号轮换 / 手动切模型」阶段。
- **零正文控制面 + P2P 直连（无中转锁死担忧）**：外部用户普遍担心强绑定官方中转的长期可用性或防火墙拦截；PHI 的 `net-broker`（零正文）+ 直连网格是显著信任优势，值得在官网与设备页明确表达。
- **原生 Bot 持久化身份与多引擎协作**：PHI 已具备 Bots / 群组 / 长期记忆 / 任务看板与 Arena 竞跑，优于纯原始会话视角。

---

## 二、需求池（按来源批次持续追加）

### 批次 2026-12-23 · 外部多 Agent IDE 社区讨论（359 条去重消息，2026-12-16 ～ 2026-12-23）

> 来源：外部开发者社区即时聊天频道（只读提炼，已做品牌与用户去标识化处理）

#### P0 / 高信号

| ID | 状态 | 想法 | 痛点摘要 | 对 PHI 的落地方向 |
| --- | --- | --- | --- | --- |
| `I-001` | `shipped` | 后台自动化任务独立选便宜小模型 + 单轮/日预算熔断 | 后台自动巡检默认高价模型，一轮消耗约 **4.3M token**，用户被迫手动关闭，并呼吁默认关闭。 | 已保持 `episode_model` 默认关闭（符合 `LESSONS.md`），并落地 `episodeMaxSteps`（钳位 `1..=24`）单轮步数上限、`dailyCostBudgetUsd` 日费用熔断、`router_today_cost_usd()` 统计、`tick.rs` 自动降级及 `AutoRouterPanel.tsx` 配置输入控件（回归切面 `rsi_cut_ideas_b4_budget.rs`）。 |
| `I-002` | `shipped` | Worker 启动指令瘦身（按角色注入最小子集） | 每次派发让 worker 先读 **48 KB（12k–15k token）** 完整手册，上下文与费用浪费严重。 | 已落地按角色编译最小五段式指令（`super_agent/agents.rs`）：受限 Worker 自动裁剪 `需要先问用户` 列表，且 `prompt` 与 `memory` 块统一经 `compact_prompt_block()` 压缩空白与多余空行（回归切面 `rsi_cut_ideas_r2_slimming.rs`）。 |
| `I-003` | `shipped` | 层级 Bot 的 `Needs You` 上报权限硬策略 | 多层级协作时上下游 Bot 都会触发 `Needs You` 重复打扰，用户希望通过策略开关硬限制（如仅允许顶层节点上报）。 | 已落地后端硬策略 + DTO + `reconcile()` 运行时接线 + Bot 编辑弹窗开关（`BotEditorDialog.tsx`），默认 `true`，关闭后受限 Worker 仅上报 Lead Bot 汇总（回归切面 `rsi_cut_ideas_r1_escalation.rs`、`rsi_cut_ideas_r5_tier4_agent_match.rs`）。 |
| `I-004` | `shipped` | Bot 内自动化话题自动归档、批量删除与折叠分组 | 主架构师 Bot 堆积 50+ 自动化子对话，宽屏都翻不到底，且只能逐条手动删除。 | 已落地单 SQLite 事务的 `Database::delete_bot_threads()`、`bot_threads_delete_batch` 命令及 `BotChatPage.tsx` 话题菜单搜索、「清理其余 N 个话题」二次确认与超过 10 条时自动折叠历史话题展开按钮（回归切面 `rsi_cut_ideas_b2_r2_batch_threads.rs`）。 |
| `I-005` | `shipped` | Worktree 磁盘统计、一键清理与依赖共享 | 高频使用后 worktree 堆积严重，每个 worktree 复制完整 `node_modules` 吃爆磁盘。 | 已落地 `dir_size_bytes()` / `scan_usage()` / `cleanup_stale()`、`router_worktree_usage` / `router_worktree_cleanup` 命令及 `AutoRouterPanel.tsx`「工作树磁盘占用」统计、一键清理入口与 `node_modules`/`.venv` 共享引导（回归切面 `rsi_cut_ideas_b2_r1_worktree.rs`）。 |

#### P1 / 中高价值

| ID | 状态 | 想法 | 痛点摘要 | 对 PHI 的落地方向 |
| --- | --- | --- | --- | --- |
| `I-006` | `shipped` | 跨 Bot 聊天全局全文搜索 & 文件内容全文搜索 | 用户高频反馈缺少跨全部 Bot 聊天的全文检索与仓库文件内容全文搜索。 | 已落地双端全文搜索：跨 Bot / 群组聊天（`Database::search_bot_messages()`、`bot_messages_search`、`⌘K` `CommandPalette.tsx` 直达话题）与本地工作区文件内容（纯 Rust `search_workspace_text()`、`workspace_fs_search`、`RepoFilesBrowser.tsx` 实时内容匹配与预览，回归切面 `rsi_cut_ideas_b3_search.rs`、`rsi_cut_ideas_b4_ws_search.rs`）。 |
| `I-007` | `shipped` | 移动端避坑：引用回复、直接下载文件、供应商切换对齐 | 外部移动端改版移除长按引用回复引发不满；PC 生成文件只能 share 无法直接下载；Android 仅能换模型不能换供应商。 | 已全部落地：发送按钮、唤醒队列消费、过期工作区清理、草稿重试、Bot 消息「引用」回复、文件列表「下载」按钮（`remoteFsRead` + Blob 下载），以及基于 `ops::ENGINE_LIST` 的 `mobile_remote_engines` 引擎/供应商切换下拉（`ChatTab.tsx`）。 |
| `I-008` | `shipped` | Artifact / HTML 原型沙箱实时预览面板 | 对话内生成 HTML 原型/报告时缺乏共享实时预览面板。 | 工作区 `FilePreviewPane.tsx` 与 Bot 对话 `BotMarkdown.tsx`（`html`/`htm`/`svg` 代码块「预览 / 源码」切换）均已内置严格沙箱 `<iframe sandbox="" srcDoc={...} />` 实时渲染。 |
| `I-009` | `shipped` | 明确「Bot vs 工作区」新手引导 + 多仓库工作区 | 新手反复困惑何时用 Bot / Workspace；全栈前后端分离用户抱怨默认 1 项目 = 1 Git 仓库。 | 已在侧栏 `Sidebar.tsx` 工作区标题补充清晰的一句话职责区分提示（工作区绑定仓库/看板/审阅/终端；Bot/群组负责跨工作区长期对话与记忆）。多仓库工作区作为后续中长期演进项保留。 |
| `I-010` | `shipped` | 终端 Smart Split（智能分屏） | 用户期待按当前窗格宽高比自动选择左右/上下分屏（如 `Cmd+Enter`）。 | 已在 `splitTree.ts` 新增 `pickSmartSplitDirection(width, height)`（宽≥高向右，否则向下，含单测），并接入 `AppTerminalTabs.tsx`「智能分屏（按宽高比）」菜单项与 `useTerminalWorkspace.ts` 的 `split:smart` 动作。 |
| `I-011` | `planned` | 可选全离线本地语音闭环（STT + TTS） | 多位用户青睐零 API 账单的全离线听写 + 语音回复体验，不满足于纯听写。 | 在现有云端语音转写之外，将本地离线 STT + TTS 列为后续可选零账单后端。 |

#### P2 / 体验与信任细节

| ID | 状态 | 想法 | 痛点摘要 | 对 PHI 的落地方向 |
| --- | --- | --- | --- | --- |
| `I-012` | `shipped` | 自治多账号切换稳定性与封号风险提示 | Linux 下增删第二个同源账号曾出现死循环；用户普遍担心主账号因自治高频调用被风控。 | 已在 `AutoRouterPanel.tsx` 正式自动调度开启（`enabled && !shadow`）时显示限流与风控风险提示；保持并发与日配额限制。 |
| `I-013` | `shipped` | 远端自动化权限隔离 | 任务跑在远端主机时，本地桌面端却弹出无障碍/录屏授权请求。 | 当前边界已守住：远端任务与 `node.ping`/RPC 不在本机触发无障碍/录屏权限申请，麦克风权限仅在用户主动录音时于本机请求。 |
| `I-014` | `shipped` | 上游 CLI 升新模型但客户端未识别时的提示 | 上游 CLI 已支持新模型，但客户端未同步更新前列表看不到，用户容易困惑。 | 已在 `BotChatPage.tsx` 引擎/模型选择器内加入轻量提示：「未看到 CLI 新模型？升级本机 CLI 后重启 PHI 可刷新目录」。 |
| `I-015` | `shipped` | UI 精雕（圆角/分割线/微动画/实机与官网一致） | 用户对圆角与分割线不一致、微动画质感及官网截图与实机落差很敏感。 | 已按 `DESIGN.md` 与 `LESSONS.md` 完成多轮 UI 精雕：全量清理 `workspace/`、`bots/`、`tasks/` 下的失效 `var()` Tailwind 透明修饰符（含 `FilePreviewPane.tsx`、`RouterRuntimeSettings.tsx`、`TaskBoardPage.tsx`、`TaskConfirmCard.tsx`、`TaskRulesSheet.tsx`）、统一群聊输入框防挤压与侧栏搜索框底色。 |
| `I-016` | `shipped` | 侧栏/App Rail 强化项目色标与图标 | 重复展示分支/标题/Agent 名干扰扫读，希望强调项目色标。 | 已在侧栏 `Sidebar.tsx` 为每个工作区图标叠加基于路径哈希的确定性色标圆点（`workspaceAccentClass`），提升多项目扫读辨识度。 |

---

### 批次 2026-12-23 · 外部多 Agent IDE 公开需求摘要（补充）

> 来源：公开社区需求追踪（已做去标识化处理）

| ID | 状态 | 想法 | 痛点摘要 | 对 PHI 的落地方向 |
| --- | --- | --- | --- | --- |
| `I-017` | `shipped` | 消息与代码联合回退（Rewind） | 希望在对话节点上把聊天轮次与对应代码改动一起回滚。 | 已落地非破坏性 Git 检查点完整后端与 UI 链路：`create_checkpoint` / `list_checkpoints` / `restore_checkpoint`（`refs/phi-checkpoints/*` + 严格 HEX OID 校验防参数注入，含单测）、`router_worktree_checkpoint_*` 命令、`superAgentApi` 及 `AutoRouterPanel.tsx` 一键保存与列表展示。 |
| `I-018` | `shipped` | 输入框旁实时 MCP 就绪状态灯 & 按意图推荐工具 | 希望发送前直接看到 MCP 是否在线，并按 Prompt 推荐相关插件/MCP。 | 已在 `BotChatPage.tsx` 输入框旁接入当前引擎已启用 MCP 服务数量状态灯（复用 `useAllMcpServers()`），并通过 `suggestMcpToolsForDraft()` 按输入关键词零开销提示匹配的已就绪 MCP 工具。 |
| `I-019` | `shipped` | 「发送到已有活跃会话」双选入口 | 发送批注或外部反馈时，不想被强制新开 Agent 会话。 | 核实 `ReviewQueue.tsx` 发送批注已提供三路选择：`send("resume")`（续跑已有会话）、`send("requeue")`（重排）与 `send("rework")`（开新返工卡）。 |
| `I-020` | `shipped` | 资源面板显示进程 → 会话归属 & 空闲未回收原因 | 重度用户看不清哪个对话占用了哪个 Agent 进程，也不知空闲进程为何未释放。 | 已在 `AppTerminalTabs.tsx` 终端页签悬停提示中补齐会话归属 ID、应用 ID、工作目录、运行态及未回收原因说明（活跃运行中，退出或关闭页签后回收），配合 `PTY N/32` 池余量预警（`I-042`）。 |
| `I-021` | `shipped` | 终端文件路径链接支持 CJK 全角括号边界 | 终端输出遇到 `【】`/`（）` 等全角括号时文件链接被截断。 | 已新增 `src/lib/filePathLinks.ts`（`extractFilePathLinks`，覆盖 `【】`/`（）`/`「」`/`《》`/中文标点及 `:line[:col]`）并补齐单测 `tests/lib/filePathLinks.test.ts`（3/3 通过）。 |
| `I-022` | `shipped` | 外部协作平台（Issues/PR）列表缓存与后台预取 | 重度切换 Issue/PR 视图时出现明显延迟。 | 已在 `src/lib/api/connectors.ts` 为 `openConnectorCatalog` / `openConnectorProviderActions` / `detectGhAuth` 增加 15s TTL 与 in-flight 去重缓存，并在连接/绑定操作后自动失效，消除视图切换卡顿。 |
| `I-023` | `shipped` | 关于/更新页轻量「路线图 / 社区反馈」入口 | 用户希望在应用内直观看到后续计划与反馈入口。 | 已在 `AboutSection.tsx` 新增轻量「路线图 / 社区反馈」按钮，直达仓库 Issues 页。 |

---

### 批次 2026-12-23 · 外部公开社区与开发者论坛（补充）

> 来源：公开技术论坛、问答社区与缺陷讨论摘要（聚焦可靠性、跨平台、安全与协作摩擦，已做品牌与标识脱敏）

#### P0 / 可靠性与安全

| ID | 状态 | 想法 | 痛点摘要 | 对 PHI 的落地方向 |
| --- | --- | --- | --- | --- |
| `I-024` | `shipped` | 并行 Worktree 同文件碰撞预警 & 冲突/落后徽标 | 多个并行 Agent 虽隔离在不同 worktree，但改到同一文件时执行期毫无提示，合并时才爆发大冲突；用户也无法从卡片一眼看出哪棵树已落后主干或需 rebase。 | 已落地全链路并行冲突预警：`WorktreeOverlap`、`detect_overlaps()`、`router_worktree_overlaps`、`superAgentApi.worktreeOverlaps()` 及 `AutoRouterPanel.tsx` `WorktreeCleanupRow` 冲突文件警告（回归切面 `rsi_cut_ideas_b6_overlaps.rs`）。 |
| `I-025` | `shipped` | Worktree 安全删除门禁 & 建树前拉取最新基准 | 本地基准分支过期导致新建 worktree 立刻分叉；删除 worktree/分支时解析边界失误会误删仍有未合并提交或开放 PR 的分支。 | 已落地全链路安全删除门禁（拒删根目录/软链、跳过脏树/非 `phi/` 分支、后端强制并入 DB 活跃运行记录）以及 `base_behind_remote()` / `router_worktree_behind` / `AutoRouterPanel.tsx` 基准分支落后上游提示。 |
| `I-026` | `planned` | 长运行内存封顶与 Windows/Linux 多会话稳定性 | 长时间运行数天后终端守护进程内存只增不减（单进程 300–400MB 乃至整机 OOM），Windows 并行超过 3 个会话偶发「未响应」或崩溃，Linux 切会话卡顿。 | 核心上限与清理已落地：`TERMINAL_EXEC` 64KB 限长、`terminal.stream` 4MB 总输出封顶与强杀进程组、远程 PTY `scrollback: 5000`、`invoke_antigravity_cli` 195s 超时 + stderr 64KB 限长；Windows/Linux 多日真机压测待补。 |
| `I-027` | `shipped` | 外部内容提示词注入防护 & 自治权限默认收敛 | Agent 自治读取外部 Issue/PR/网页内容并自带推送/发消息权限时，提示词注入与误操作风险极高，用户必须靠读安全文档自行兜底。 | 已核实 `task_specs.rs` 的 `fire_signal_event()` 仅向任务传入 `signal:{source}` 标签而不拼接原始外部 `detail` 正文；`super_agent/agents.rs` 已内置 `wrap_untrusted_external()`（伪造闭合标签中和 + 显式边界声明）、`requires_human_approval()` 高危命令识别原语与单测，并配合 CLI 白名单参数拒绝放宽沙箱（`I-028`）。 |

#### P1 / 协作与工作流

| ID | 状态 | 想法 | 痛点摘要 | 对 PHI 的落地方向 |
| --- | --- | --- | --- | --- |
| `I-028` | `shipped` | 尊重用户原生 CLI 权限配置（不静默覆写） | 宿主拉起 CLI Agent 时硬塞旧版沙箱参数，会覆写用户在配置文件中自定义的权限规则，导致 bind 端口或访问目录报 `EPERM`；严格沙箱内调宿主命令也会被拒。 | 已核实 `bots/engine.rs` 不硬编码 `--dangerously-*`/`--permission-mode`/`--sandbox`；`super_agent/agents.rs` 仅在用户显式配置白名单参数时透传（拒绝 `danger-full-access` / `workspace-write` 等放宽沙箱值），并已有 `super_agent/tests.rs` 单测覆盖。 |
| `I-029` | `shipped` | 「打开目录即用」轻量入口（反膨胀、降决策疲劳） | 重度流程工具强制先建项目、配 worktree、过弹窗，做小改动显得官僚且界面渐趋臃肿，部分用户因此弃用。 | 已落地：`workspace_fs_*` 与 `validate_registered_workspace` 支持无 `backlog/` 的普通目录直接打开、浏览、预览与编辑（修复 `no-backlog`）。 |
| `I-030` | `shipped` | 工作区级本地模型覆盖（隐私项目不污染全局） | 用户希望为特定敏感仓库单独锁定本地推理端点（如本地 OpenAI 兼容服务 / 离线模型），不改动全局默认供应商。 | 已落地 `src/lib/workspaceModelOverride.ts`（按规范化工作区路径独立持久化，含单测）并接入 `AutoRouterPanel.tsx` 工作区「工作区模型覆盖」输入框（留空跟随全局默认，不影响其他项目）。 |
| `I-031` | `shipped` | 子 Worktree 一键合并回父分支 & 从已有分支重建树 | 完成后仍需切回终端手动 `git` 合并或重建工作树，流程割裂。 | 已核实 `ReviewQueue.tsx` 支持一键 `squash` / `merge` / `pr` 交付回父分支；已落地 `list_local_branches()` / `create_from_branch()`、`router_worktree_branches` / `router_worktree_create_from_branch`、`superAgentApi` 及 `AutoRouterPanel.tsx`「从分支建树」选择器（含参数注入防护单测）。 |
| `I-032` | `shipped` | 移动端触发「AI 解冲突」必须走结构化任务链路 | 从移动端触发 AI 解冲突时，若直接把多行提示词塞进桌面端裸终端，会被 shell 误拆成命令执行且手机端毫无反馈。 | 已在移动端 `ReviewTab.tsx` 检测到冲突文件（`UU`/`AA`/`DD`）时提供「AI 解冲突」按钮，直接通过 `mobileApi.createTask()` 创建结构化任务卡片下发桌面端并刷新审阅状态，绝不向裸终端拼接多行命令。 |

#### P2 / 性能细节

| ID | 状态 | 想法 | 痛点摘要 | 对 PHI 的落地方向 |
| --- | --- | --- | --- | --- |
| `I-033` | `shipped` | 抑制高频 `git` 子进程风暴与主线程同步 I/O | 状态刷新缺乏防抖与缓存会导致上万次 `git` 进程派生，加上主线程同步文件读写，造成数十秒界面冻结与升级卡顿。 | 已核实 `router_worktree_*` 全部经 `tokio::task::spawn_blocking` 异步卸载；并在 `src/lib/api/superAgent.ts` 为 `worktreeUsage` / `worktreeOverlaps` / `worktreeBehind` / `worktreeBranches` 增加 4s TTL + in-flight 去重缓存（变更操作自动失效）。 |

---

### 批次 2026-12-23 · 外部社区问答/Beta/实战经验板块（深度调研）

> 来源：外部开发者社区问答论坛（扫描 218 个主题）、Beta 反馈区、实战技巧区与生态作品区（只读提炼，已做全面去标识化处理）

#### P0 / 高杠杆与可靠性

| ID | 状态 | 想法 | 痛点摘要 | 对 PHI 的落地方向 |
| --- | --- | --- | --- | --- |
| `I-034` | `shipped` | 上下文膨胀诊断与记忆索引封顶（「优化工作区」） | 实测 9 个 Bot 5 天消耗 **2.05B token** 中 **48% 是启动上下文**；单个审阅 Bot 记忆文件膨胀至 **74KB（约 18K token/次）**；简单问答也让两个 worker 各误读 **1,732 词**无关文档。 | 核心记忆已设 `BOT_MEMORY_INJECT_LIMIT = 4000` 并配合 `compact_prompt_block()` 瘦身；`BotMemoryDialog.tsx` 已内置字符计数与超限预警诊断（`overLimitHint`）。 |
| `I-035` | `shipped` | 定时自动化默认复用会话/工作树（防日增 24 棵树） | 每小时定时任务若默认新建 worktree 或新建终端，一天会堆积 **24 棵工作树 / 24 个标签页**，迅速拖垮磁盘与侧栏。 | 已核实 `src-tauri/src/bots/task_specs.rs` 中 `thread_policy` 字段与迁移默认均为 `'reuse'`，且 `resolve_thread_for_spec()` 在复用策略下自动命中既有话题（`[timer] <title>`），防止每小时堆积大量子对话。 |
| `I-036` | `shipped` | 「进程存活 + 输出活动」双判据与重连对账 | 死掉的后台命令在守护进程重启后仍显示运行 13h+（9/9 已完成任务残留运行态导致 Linux 任务上限耗尽）；仅看 PID 存活会漏检卡在权限/配额提示里的会话。 | 核实 `super_agent/tick.rs` `reconcile()` 已同时具备三判据：退出记录（`last_exit`）、进程存活探测（`workers.probe`）与活动超时看门狗（`stall_seconds` 对比 `run.updated_at`），卡死时自动回收并同步 worktree 卡片。 |
| `I-037` | `shipped` | 插件最小权限沙箱（严防宿主凭据暴露） | 插件若默认拥有宽泛宿主文件权限，可读取甚至篡改 SSH 私钥等敏感凭据。 | 已核实 `src-tauri/src/plugin/manifest.rs` 默认零宿主能力：清单禁止声明宿主权限（`#[serde(deny_unknown_fields)]`），脚本钩子仅做数据决策/改写，进程、文件系统与网络均不在沙箱内；并限制 `MAX_MANIFEST_BYTES` (64 KiB) / `MAX_SCRIPT_BYTES` (256 KiB) / `MAX_PLUGINS` (128) / `MAX_RULES` (32)。 |
| `I-038` | `shipped` | 升级前脏状态保护 & 精确保留模型后缀/权限参数 | 自动更新直接退出导致未保存编辑丢失；会话恢复时权限模式从全放行退回逐项确认；模型名 `[1m]` 等后缀被解析层剥离导致上下文从 1M 静默缩至 400K。 | 已落地全局脏状态登记表 `src/lib/dirtyRegistry.ts`（含单测），接入 `BotChatPage.tsx`（草稿登记 + `beforeunload` 离开保护）与 `AboutSection.tsx`（`installUpdate()` 前跨页确认提示），并核实 `modelsDev.ts` 不改写持久化 `[1m]` 模型 ID。 |

#### P1 / 架构与效率

| ID | 状态 | 想法 | 痛点摘要 | 对 PHI 的落地方向 |
| --- | --- | --- | --- | --- |
| `I-040` | `shipped` | 按任务复杂度与额度窗口自动路由 + 交叉模型审阅 | 将任务分 4 档（轻量/日常/进阶/前沿）并结合订阅 5h/周重置窗口派发，配合异构模型审阅，实测高价模型占比 **68%→32%、成本降 30%、日合入 PR 从 2–15 升至 20–28**。 | 已落地 4 档复杂度预设 `TIER_ROUTING_PRESETS` 与异构交叉审阅选择原语 `pickCrossReviewEngine()`（`src/lib/agentPresets.ts`，含单测），并在 `BotEditorDialog.tsx` 接入 4 档「推理档位」选择器与「交叉审阅建议」异构引擎提示。 |
| `I-041` | `shipped` | 按 Bot 独立挂载 Skills（避免污染非开发 Bot） | Bot 只能通过「关联整个项目」继承 Skills，给研究/财务/助理类 Bot 塞进了 **50+ 编程技能**。 | 已落地后端字段 `allowed_skill_ids` / `allows_skill()`（`rsi_cut_ideas_b9_skills.rs`）与 `BotEditorDialog.tsx` 技能白名单选择UI（全部继承 / 禁用全部 / 逐项勾选）。 |
| `I-042` | `shipped` | PTY 池健康度监控与 CLI 资源自管理 | 残留 shell 与旧中继泄漏 PTY 直至耗尽系统上限报 `posix_spawnp failed`，报错晦涩难排查。 | 已核实 `src-tauri/src/terminal/mod.rs` 硬性封顶 32 个活跃 PTY 会话（超限返回 `terminal-limit`）并暴露 `terminal_list()`；并在 `AppTerminalTabs.tsx` 接入活跃会话 ≥ 16 时的 `PTY N/32` 预警徽标（≥ 28 转红）。 |
| `I-043` | `shipped` | 可命名复用的 Agent 预设（引擎 + 供应商 + 模型） | 每次新建 Bot 或派发任务都要反复点三层下拉组合，复用成本高。 | 已落地 `src/lib/agentPresets.ts`（`DEFAULT_AGENT_PRESETS` / `loadAgentPresets` / `upsertAgentPreset`，单测 `tests/lib/agentPresets.test.ts`）并接入 `BotEditorDialog.tsx` 快捷预设选择条（一键套用引擎、模型与推理级别）。 |
| `I-044` | `shipped` | 聊天 UI 上下文水位 / 速率窗口 & Minimap 交接标记 | 聊天界面缺失 CLI TUI 的状态栏（如 300k 黄灯 / 350k 红灯提示交接、5h/周速率窗口），切换模型时也看不清历史交接节点。 | 已落地水位估算原语 `estimateContextWatermark()`（`src/lib/contextBudget.ts`，300k warn / 350k critical，单测 `tests/lib/contextBudget.test.ts`）并接入 `BotChatPage.tsx` 顶栏预警徽标。 |
| `I-045` | `shipped` | 跨工作区共享记忆 & 零权限 Bot 模板包 | 同一个 flaky test 根因在某 Agent 排查完后其他 Agent 不知情；用户希望一键导入角色设定 + 记忆骨架 + 脱敏 MCP 配置包。 | 已落地零权限模板包清洗原语 `sanitizeBotTemplate()`（`src/lib/agentPresets.ts`，强制剥离凭据、MCP、技能授权与工作区路径，含单测）并接入 `BotEditorDialog.tsx` 底部「复制模板 / 导入模板」按钮；全局共享记忆复用 Bot `global_memory` 层。 |
| `I-046` | `shipped` | 每日「卡住报告」与会话进展看板 | 把多个并行会话汇总为卡片（已完成/当前/下一步 +「10 分钟无进展」徽标），等待人工确认的永远置顶，显著拉升交付吞吐。 | 已落地 `sortNeedsYouFirst()` 与 `stalledMinutesLabel()` 原语（`src/lib/contextBudget.ts`，单测 `tests/lib/contextBudget.test.ts`）并在 `TaskBoardPage.tsx` 运行中卡片接入无进展时长徽标。 |
| `I-047` | `shipped` | Windows 后台子 CLI 无弹窗（防闪烁抢焦点） | Windows 插件拉起子 CLI 探针时会闪烁控制台窗口并抢走前台焦点，严重打断输入。 | 已在 `super_agent/worktree.rs` `git()` 与 `bots/engine.rs` `invoke_antigravity_cli()` 补齐 `CREATE_NO_WINDOW`（`0x0800_0000`），与现有 `codex_config.rs`/`commands/misc.rs`/`subscriptions.rs` 全链路对齐。 |

#### P2 / 生态与进阶交互

| ID | 状态 | 想法 | 痛点摘要 | 对 PHI 的落地方向 |
| --- | --- | --- | --- | --- |
| `I-049` | `shipped` | 插件 API：左侧栏挂载、富 Popover 与稳定会话 ID | 希望插件能挂载左侧栏；状态栏纯文本 tooltip 会把多行压成超宽单行；UI 视图 UUID 与底层会话哈希不一致导致插件难关联。 | 已核实 `Sidebar.tsx` 支持插件挂载左侧栏（`pluginView(entry.id)`），`HoverTip`（`hover-tip.tsx`）已支持 `max-w-xs whitespace-pre-line` 多行富文本换行防超宽，并新增 `src/lib/pluginSessionId.ts`（`resolveStableProviderSessionId`，含单测）。 |
| `I-050` | `wontfix` | 编排拓扑与 YAML 双向同步 & Artifact 可选内网开关 | 希望拖拽画层级/流水线拓扑（含质量门禁）并与仓库 YAML 同步；部分内部工具原型希望 Artifact 显式开启内网访问开关。 | 重型拖拽 YAML 编排拓扑双向同步与默认内网开放开关超出个人/小工作流定位，保持轻量任务流与默认严格沙箱边界。 |

---

### 批次 2026-12-23 · 公开缺陷与体验反馈（剪贴板 / 通知 / Git / Windows WSL）

> 来源：外部同类多 Agent 工具公开缺陷与功能讨论摘要（聚焦个人桌面与多设备体验，已做全面去标识化处理）

#### P1 / 高频交互

| ID | 状态 | 想法 | 痛点摘要 | 对 PHI 的落地方向 |
| --- | --- | --- | --- | --- |
| `I-051` | `shipped` | 剪贴板图片粘贴全链路支持（聊天、终端、移动端） | 桌面与移动端 `Cmd+V` 若只读纯文本会直接丢弃截图，导致 CLI Agent 收不到图片；宿主休眠时粘图也会被静默吞掉。 | 全链路已落地：①桌面端聊天 `onPaste`（`bot_save_temp_attachment` 限 10MB + 文件名净化）；②移动端聊天 `onPaste`（`ops::ATTACHMENT_SAVE` + 客户端压缩限 2.5MB + 唯一命名）；③macOS 原生内置终端 `terminal.m` `tryPasteClipboardImage`（`Cmd+V` / 右键 Paste 无文本且含 PNG/TIFF 时保存临时 PNG 并安全单引号转义路径注入终端）。 |
| `I-052` | `shipped` | Markdown 预览图片热刷新 & 相对路径内联渲染（含移动端） | 本地图片被覆盖后预览仍显示旧缓存（重开标签也不刷新）；聊天视图偶发丢弃 Agent 截图，移动端把工作区相对路径图片渲染成坏链或纯文本链接。 | 核实工作区 `FilePreviewPane.tsx` 本地图片通过 `binaryBase64` `dataUrl` 直读（天然无 HTTP 旧缓存）；桌面 `BotMarkdown.tsx` 与移动端 `SimpleMarkdown.tsx` 均已支持严格 `http/https` 白名单的 `![alt](url)` 安全内联图片渲染（`loading="lazy"` + 自适应宽度）。 |
| `I-053` | `shipped` | 一键快捷键直达最新通知（如 `Cmd+Option+Enter`） | 并行跑多个 Agent 时通知一闪而过，用户切回应用还得翻列表定位是哪个工作区完成或卡住。 | 已落地目标记录原语 `recordLatestNotificationTarget()` / `getLatestNotificationTarget()`（`src/lib/agentPresets.ts`），并在 `BotChatPage.tsx` 回复完成时记录目标、在 `App.tsx` 绑定 `Cmd+Option+Enter` / `Ctrl+Alt+Enter` 一键直达。 |
| `I-054` | `shipped` | 按事件类型自定义提示音 | 所有通知共用同一种声音，用户无法只凭听觉区分「等待人工输入」与「任务已完成」。 | 已落地 `src/lib/notifyChime.ts`（默认全静音，`needsYou` / `done` / `error` 独立配置 `off`/`soft`/`ping`/`alert` 音效与 Web Audio 合成，含单测），并接入 `GeneralSection.tsx`「事件提示音」设置卡片与 `BotChatPage.tsx` 完成提醒触发。 |
| `I-055` | `shipped` | 提交框 `↑`/`↓` 历史回溯 & AI Commit 强绑定暂存 Diff | 提交输入框缺少方向键回溯历史消息的肌肉记忆；模板缺失时 AI 生成提交说明会静默退回占位文本而忽略实际 staged diff。 | 已落地 `src/lib/inputHistory.ts`（单测 `tests/lib/inputHistory.test.ts`），并已同时接入 `RemotePtyPanel.tsx` 终端输入与 `ReviewQueue.tsx` 提交说明输入框的 `↑`/`↓`（及 `Alt+↑`/`↓`）历史回溯；提交说明默认来自真实工作树差异草稿（`draftDelivery`）。 |
| `I-056` | `shipped` | Diff 批注快捷键全视图统一 | 新增批注与发送批注快捷键在标准 Git Diff、AI Diff 与普通文件夹工作区中行为不一致，打断键盘流。 | 已新增统一快捷键原语 `src/lib/diffShortcuts.ts`（`isDiffNoteSubmitShortcut` / `isDiffNoteCancelShortcut` / `DIFF_NOTE_SUBMIT_HINT`，含 IME 守卫），并在 `RunDiffSection.tsx` 接入 `⌘/Ctrl+Enter` 保存、`Esc` 取消及按键提示。 |
| `I-057` | `shipped` | Windows 按项目切换 Shell（WSL / PowerShell / CMD） | 不同项目需混用 WSL 与 PowerShell，且部分仓库必须留在 `C:\` 盘；WSL 会话冷恢复易丢失 distro、路径风格与 CWD。 | 已落地工作区级 `shellOverride`（`auto`/`wsl`/`powershell`/`cmd`/`sh` + WSL 发行版校验）、跨平台 `windows_to_wsl_path`/`wsl_to_windows_path` 与安全 argv 构造；Windows/WSL2 真机冷恢复待实测。 |

#### P2 / 生命周期与细节

| ID | 状态 | 想法 | 痛点摘要 | 对 PHI 的落地方向 |
| --- | --- | --- | --- | --- |
| `I-058` | `shipped` | 工作区休眠/唤醒钩子 & 防止手动休眠被误唤醒 | 用户希望休眠/唤醒工作区时自动启停关联开发服务；部分实现中已手动休眠的工作区会被后台自动拉起执行 `--resume`。 | 已落地 `src/lib/workspaceSleep.ts`（`isWorkspaceSleeping` / `setWorkspaceSleeping` / `canAutoResumeWorkspace`，含单测），并接入 `AutoRouterPanel.tsx` 工作区「休眠 / 唤醒」切换按钮与「已休眠 · 暂停自动恢复」徽标。 |
| `I-059` | `shipped` | 临时截图/附件命名唯一化（防历史图片被覆盖） | 连续多步截图若复用同一个临时文件名，会导致对话历史里的旧图片被新图覆盖或显示错乱。 | 已新增 `uniqueAttachmentFilename(prefix, ext)`（`src/lib/filePathLinks.ts`，毫秒时间戳 + 随机 UUID 片段 + 前缀/扩展名净化）并补齐单测 `tests/lib/filePathLinks.test.ts`。 |
| `I-060` | `planned` | Windows + WSL2 下结构化聊天视图对齐原生体验 | WSL2 环境中结构化聊天视图与 CLI 终端切换能力明显滞后于 macOS/Linux。 | 已补齐工作区 Shell 覆盖与 WSL 路径互转基础能力；Windows + WSL2 真机端到端结构化聊天与终端切换待实测验证。 |

---

### 批次 2026-12-23 · 移动端专项深挖（iOS / Android / 平板）

> 来源：外部同类多 Agent 工具移动端公开反馈与缺陷讨论（已去重 `I-007` / `I-032` / `I-051` / `I-052`，并做全面去标识化处理）

#### P0 / 核心可用性

| ID | 状态 | 想法 | 痛点摘要 | 对 PHI 的落地方向 |
| --- | --- | --- | --- | --- |
| `I-061` | `planned` | 原生系统推送通道（APNs / FCM）与低延迟投递 | 仅靠前台 WebSocket 订阅时，切后台即被系统断连静默丢事件；部分中继推送出现 7–10 分钟延迟。 | 已完成设备 Ed25519 签名 `/push/*` 控制面认证、防重放 nonce、前台并行重连与延迟采样记录；待外部配置 APNs/FCM 转发网关凭证并启用 `PUSH_REQUIRE_SIGNATURE=true` 后完成真机验收。 |
| `I-062` | `shipped` | 移动端完整渲染并可作答权限审批弹窗 | 桌面 CLI 卡在权限确认弹窗时，手机只显示「等待用户输入」却无操作界面，外出时任务彻底僵死。 | 已在移动端 `ChatTab` 落地结构化操作授权确认卡片（解析命令摘要、高风险命令警示、允许继续 / 拒绝 / 暂缓补充快捷响应）。 |
| `I-063` | `shipped` | 移动端终端触摸滚动与软键盘解耦 | 滑动停止惯性易误判为点击导致软键盘反复弹出/收起；辅助键栏滑动易误输入；部分平板外接鼠标/触控板无法滚屏。 | 已落地输出区与快捷栏 tap-vs-pan 10px 阈值解耦、横向滑动防误触、以及外接键盘 `↑/↓/Esc/Ctrl+L` 快捷键；真机 120Hz 手感待抽检。 |
| `I-064` | `shipped` | 回前台极速重连（告别 4–8s 卡顿） | 切回前台时串行等待存活探针超时，每次唤醒干等 4–8 秒。 | 已修复 `node.ping` 协议错配误杀健康 QUIC 连接，并将 `mobile/src-tauri/src/lib.rs` 的 `mobile_reconnect_all()` 从串行 `for` 改为 `tokio::task::JoinSet` 全节点并发探测，消除多设备串行超时卡顿。 |

#### P1 / 稳定性与高频体验

| ID | 状态 | 想法 | 痛点摘要 | 对 PHI 的落地方向 |
| --- | --- | --- | --- | --- |
| `I-065` | `shipped` | 移动端草稿持久化失败后可自动重试 | 本地存储偶发写入失败一次后就停掉保存调度，导致后续输入在重启 App 后全部丢失。 | 已在 `mobile/src/components/ChatTab.tsx` 实现按目标键持久化草稿，写入失败保留脏标记并在下次输入/切后台自动重试。 |
| `I-066` | `shipped` | 聊天消息发送后防跳动/闪烁 & 同步滚动偏好 | 发送后消息列表来回跳动约 1 秒（滚底与保持可视位置冲突）；输入时无视桌面端「输入时不强制滚底」配置。 | 已在移动端 `ChatTab.tsx` 统一采用瞬时 `auto` 锚定避免 WebView `smooth` 动画回弹跳动，并在输入草稿或离底阅读期间跳过自动滚底。 |
| `I-067` | `shipped` | Android 终端行高防重叠 & 分屏/折叠屏不重启 | 部分 Android 机型终端 WebView 字符大小错位、行高重叠；进入分屏或折叠屏切换时进程重启或布局挤压。 | 已锁死移动端终端等宽字体栈与 `lineHeight: 1.5` / `tabular-nums` / `textSizeAdjust: 100%`，并在 `AndroidManifest.xml` 补齐 `density|fontScale` `configChanges`。 |
| `I-068` | `shipped` | 移动端大 Diff 准确性、尾换行可见与 Unicode 文件名归一化 | 大提交 Diff 在手机端将未改区块误标增删甚至漏改动；隐藏尾换行修改；分解式重音/韩文文件名在文件搜索与 Diff 审阅中被漏掉。 | 已在桌面 `RepoFilesBrowser.tsx` 与移动端 `mobile/src/lib/pairing.ts`（`decodeGitQuotedToken`）落地 Unicode NFC 归一化；并在桌面 `SessionDiff.tsx` 与移动端 `parseUnifiedDiff()` 恢复显示 `\ No newline at end of file` 尾换行标记。 |
| `I-069` | `shipped` | 移动端聊天/终端一键拍照直传 | 排查线下设备、报错屏幕或白板时，缺少直接调相机拍照发送的入口。 | 已落地 `ops::ATTACHMENT_SAVE`（`peer_can_chat` 权限 + `2.5 MiB` 限额 + `spawn_blocking` 落盘）、`mobile_save_temp_attachment` 及移动端 `ChatTab.tsx` 加号面板「拍照直传（`capture="environment"`）/ 选择图片」入口（客户端 ≤1600px JPEG 压缩、唯一命名、`[引用图片: ...]` 气泡徽章）；移动端当前无独立终端页。 |

#### P2 / 细节打磨

| ID | 状态 | 想法 | 痛点摘要 | 对 PHI 的落地方向 |
| --- | --- | --- | --- | --- |
| `I-070` | `shipped` | 持久化终端悬浮方向键/快捷栏展开状态 | 每次切会话或重启都要重新展开方向键/Tab/Ctrl/Esc 快捷栏，体验割裂。 | 已新增移动端 `TerminalTab.tsx`（接入 `App.tsx` 导航与 `mobileApi.remoteTerminalExec`），实现 `localStorage` 持久化的快捷栏展开态（`phi-mobile-term-quickbar-open`）、`↑`/`↓` 命令历史（限 30 条）与工作目录记忆，并预设 `git status` / `git diff` / `ls -la` / `pwd` / `Tab` / `Esc`。 |
| `I-071` | `shipped` | 移动端内嵌预览自适应手机视口 | 手机打开预览页若镜像桌面端分栏窄宽，内容会被挤成不可读的细条。 | 已在移动端 `ReviewTab.tsx`（diff 视图）与 `SimpleMarkdown.tsx`（Markdown/代码块/内联图片）统一锁定独立全宽 `maxWidth: "100%", width: "100%", boxSizing: "border-box"`，不继承桌面分栏窄宽。 |
| `I-072` | `shipped` | Android 分发与升级路径清晰化 | 官网只引导直接下载 APK 而不区分商店渠道，易让普通 Android 用户困惑。 | 已在移动端 `DevicesTab.tsx` 针对 Android 设备显式展示安装与升级渠道提示（直接安装 / GitHub Releases，提示从同一渠道覆盖安装）。 |

---

### 批次 2026-12-28 · 按需启用的专业工作台

| ID | 状态 | 想法 | 痛点摘要 | 对 PHI 的落地方向 |
| --- | --- | --- | --- | --- |
| `I-073` | `planned` | 视觉工作台 | 文字难描述具体界面位置 | [设计与验收](design/visual-studio.md)，先实现截图框选、并排比较与 Bot 草稿，再引入隔离网页预览和元素选取 |
| `I-074` | `planned` | 专业能力插件化 | 专业工具挤占通用界面 | 核心管理权限与生命周期，按需加载官方面板，后续扩展布局和版本化接口 |
| `I-075` | `backlog` | 独立桌面操作插件 | 原生界面需要自动交互验收 | 单独授权、可中止、操作留痕，与截图反馈分离 |
| `I-076` | `planned` | 可靠性验收 | 多端改动易回归 | 逐版本核验 Windows、Linux 安装包、首次请求、升级、卸载及 WSL2 切换，公布验证范围和校验值，推进 Windows 发布者签名，见[路线图](design/workbench-competition-roadmap.md) |
| `I-077` | `planned` | 浏览器与视觉插件 | 静态预览不能验证运行页 | 在 I-073 上增加隔离实时预览，见[路线图](design/workbench-competition-roadmap.md) |
| `I-078` | `planned` | SSH 运行服务 | 离开桌面后任务中断 | 先接一种 POSIX 主机的编码 CLI，主机授权、独立工作树、断线续读、重启中断提示、审阅与费用归集，见[路线图](design/workbench-competition-roadmap.md) |
| `I-079` | `planned` | 首页与统一布局 | 工具难找，项目切换费时 | 首次使用检测 CLI 安装与登录，提供示例项目，跟踪首次建卡到看见差异的耗时，统一上手文档，见[路线图](design/workbench-competition-roadmap.md) |
| `I-080` | `planned` | 审阅与交付 | 检查失败后重复或漏派 | 选取当前提交的失败检查和未解决意见，交回原会话修复复验，自动重试默认关闭并受预算和审批限制，见[路线图](design/workbench-competition-roadmap.md) |
| `I-081` | `planned` | 移动提醒 | 跨设备等待时易错过回复 | 签名真机验证锁屏直达、测试通知、事件静音和跨端已处理状态，取消配对即停止投递，见[路线图](design/workbench-competition-roadmap.md) |
| `I-082` | `planned` | 智能成本控制 | 未知费用易误判 | 显示单位成本并验证路由策略，见[路线图](design/workbench-competition-roadmap.md) |
| `I-083` | `planned` | 社区试用 | 难以复现用户卡点 | 体验指南、反馈表与公开演示，见[路线图](design/workbench-competition-roadmap.md) |

---

### 批次 2026-12-29 · 轻量直答、任务直派与运行时可靠性加固

> 来源：外部同类多 Agent 工作台公开社区动态与本机长跑故障复盘（已去标识化）

| ID | 状态 | 想法 | 痛点摘要 | 对 PHI 的落地方向 |
| --- | --- | --- | --- | --- |
| `I-084` | `shipped` | Bot「直答模式」开关 | 轻量日常问答也被派发子任务或生成任务卡，响应慢且污染看板。 | 已在 `RouterAgent.direct_reply_only`、`compose_bot_system_prompt` 与 `BotEditorDialog` 落地默认关闭的直答开关，开启后直接回复、跳过委派与建卡。 |
| `I-085` | `shipped` | 外部工单/PR 一键「派给 Bot」 | 从 Linear / Jira / Sentry / GitHub 浏览问题后想先和 Bot 讨论而非立刻建卡，跨页复制上下文繁琐。 | 已落地 `src/lib/sendToBot.ts`、`App.tsx`/`BotChatPage.tsx` 预填队列，并在 `IssueTrackerImportPanel` 与 `WorkspaceGithubPanel` 增设「派给 Bot」入口。 |
| `I-086` | `shipped` | 对话离屏待确认锚点与推理快捷键 | 长对话回看历史时容易错过底部待确认问题；切换推理档位需点开菜单。 | 已在 `BotChatPage.tsx` 增加「待确认 ↑」跳转锚点，并支持空输入框 `Shift+↑/↓` 步进切换推理档位。 |
| `I-087` | `shipped` | 终端分屏自动等比均衡 | 连续同向分屏会造成 `1/2 + 1/4 + 1/4` 不均等布局。 | 已在 `splitTree.ts` 新增 `rebalanceSplitTree()` 并接入 `useTerminalWorkspace.ts`，分屏与关闭窗格后自动按同轴叶数等比均衡。 |
| `I-088` | `shipped` | 网关 HalfOpen 熔断许可 RAII 守卫 | 客户端断连取消上游请求时，HalfOpen 探测名额可能泄漏导致熔断器卡死。 | 已在 `proxy/forwarder.rs` 引入 `HalfOpenPermitGuard`，覆盖 21 处退出点，未显式归还时 `Drop` 异步释放探测名额。 |
| `I-089` | `shipped` | 无头子进程进程组回收与守护进程停机诚实报错 | 取消进程型 worker 后子孙进程可能残留；守护进程无法验证 PID 身份时静默清锁误报已停止。 | 已在 `worker/process.rs` 启用 Unix `process_group(0)` 与进程组信号回收并校验 `start_time`，在 `daemon.rs` 遇未验证 PID 返回 `daemon-stop-unverified`。 |
| `I-090` | `backlog` | 动态读取 CLI 模型目录与 IM 双向答复 | 静态模型清单滞后于 CLI 发布；IM 频道暂缺直接回复待答问题与外发附件回显。 | 后续结合现有连接器与引擎目录按需演进，保持零云端中转与本地凭据隔离。 |

## 三、追加模板

```markdown
### 批次 YYYY-MM-DD · <抽象来源描述，不写竞品名>

> 来源：<渠道类型与时间范围，如：外部开发者社区即时聊天频道（已去标识化）>

| ID | 状态 | 想法 | 痛点摘要 | 对 PHI 的落地方向 |
| --- | --- | --- | --- | --- |
| `I-XXX` | `backlog` | <一句话标题> | <只写用户痛点与现象，不写竞品名/用户ID> | <结合 PHI 现状的建议> |
```

---

## 四、当前进度快照（2026-12-29）

共 88 项，编号无重复。已交付 71 项，计划中 14 项，待评估 2 项，明确不做 1 项。

- `planned` 包括依赖外部环境的 I-011、I-026、I-060、I-061，视觉与扩展能力 I-073、I-074，以及[八个建设方向](design/workbench-competition-roadmap.md) I-076 至 I-083。首批实现完成后仍按整体验收标准跟踪。
- `backlog` 为 I-075、I-090。
- `wontfix` 为 I-050。
