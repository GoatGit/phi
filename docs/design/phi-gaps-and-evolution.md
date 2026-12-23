# PHI 短板改进与对标 Orca 演进设计

> 状态：Phase 1（G1–G5）本轮落地实施；Phase 2（G6–G8）已完成架构与契约设计，待独立迭代推进
> 来源：2026-12-18 对 PHI (`v1.3.0`) 全仓审查及与开源项目 `stablyai/orca` 架构对比
> 前置阅读：[orca-borrowing-requirements-zh.md](../orca-borrowing-requirements-zh.md)（R-WT / R-RV / R-CT / R-EV / R-MEM / R-LF 已落地）、[super-agent-router.md](./super-agent-router.md)

---

## 0. 背景与定位边界

PHI 在 2026-11 已经完成了对 `stablyai/orca` 执行面六项核心能力的借鉴落地（工作树隔离、审阅队列与批注回传、控制面 HTTP/MCP/CLI、事件触发、智能体长期记忆、Zellij 持久化后端），且在**本地多协议 LLM 网关、统一多 CLI 配置治理、费用账本与人机审批边界**上显著领先于 Orca。

但对照实际工程使用与 Orca 的成熟能力，PHI 仍存在两类明显短板：

1. **执行与交付链路断点（Phase 1，立刻补齐）**：
   - **G1 事件校验漏洞与事件源单一**：`event.rs::precondition` 对缺失 `branch` 的事件跳过分支过滤；仅内置 GitHub 载荷适配，缺少 GitLab / Linear / Sentry 原生 Webhook 解析。
   - **G2 Worktree 缺少项目环境初始化钩子**：`worktree.rs` 只做 `git worktree add` 与拷入 `backlog/`，真实项目缺少 `.env`、依赖目录或初始化脚本会导致 worker 无法跑通验证。
   - **G3 审阅队列缺少交付闭环**：审阅「收下」仅改卡片为 `Done`，合并分支与提 PR 仍需切出应用手工操作。
   - **G4 审阅大补丁截断且无只读文件上下文**：`PATCH_LIMIT`（200,000 字符）截断后无法查看完整文件上下文，也无法在非 diff 变更行上加批注。
   - **G5 跨平台 Worker 断层**：`ZellijWorkers` 仅在 macOS 编译，`TerminalWorker` 在非 macOS 直接报 `unsupported-platform`，导致 Linux / Windows 无法执行 Super Agent 派发。
2. **长期架构与外延演进（Phase 2，规划与契约先行）**：
   - **G6 独立 Headless Daemon（`phi daemon`）**：把本地网关、控制面/MCP、Webhook 与调度巡检从 Tauri 桌面进程解耦，解决关闭桌面端后后台 Zellij worker 失去网关与控制面响应的悖论。
   - **G7 同卡多模型竞跑（Arena / Fan-out）**：结合 PHI 的多模型网关 + 工作树 + 费用账本 + 审阅队列，支持一卡多树并行实现与并排 Diff/成本择优。
   - **G8 轻量浏览器取词插件 & 巨型文件模块化拆分**：以浏览器插件接本地 `/control` 替代重型内嵌 Chromium（Design Mode）；拆分 `commands/misc.rs`、`mode/controller.rs`、`proxy/forwarder.rs` 等超大文件。

**明确不做的事**：
- 不迁移至 Electron 或内嵌完整 Chromium 浏览器（保持 Tauri 轻量原生定位）；
- 不做 iOS/Android 独立伴侣 App 或远程 SSH/云 VM 编排层。

---

## 1. Phase 1 详细设计（本轮实施）

### G1：事件前置校验修复与多源 Webhook 解析器

#### 1.1 现状问题与修复
- **漏洞位置**：`src-tauri/src/super_agent/event.rs` 中 `precondition()`：
  - `repo` 校验在规则配了仓库但事件缺失 `repo` 时返回 `Err("repo-unknown")`；
  - `branch` 校验却写成 `if !branch.is_empty() && !event.branch.is_empty()`，导致规则配置了分支过滤（如 `main`、`release/*`）、但外部 webhook 载荷未提供 `branch` 时跳过过滤直接放行建卡。
- **修复口径**：与 `repo` 保持严格一致。当规则配置了非空 `branch` 而事件缺失 `branch` 时，返回 `Err("branch-unknown")`，只写事件日志，不建卡。

#### 1.2 多源 Webhook 归一化（`from_webhook`）
保持 `IncomingEvent` 与 `POST /events/webhook` 单一处理路径不变，在 `from_webhook` 中自动识别以下载荷格式（无须用户手选解析器）：

| 事件源 | 识别特征 | 字段提取规则 |
|---|---|---|
| **GitHub**（既有） | `pull_request` / `issue` / `repository.full_name` / 顶层通用字段 | 保持完全向后兼容 |
| **GitLab** | `object_kind`（`merge_request` / `pipeline` / `issue`）与 `object_attributes` / `project.path_with_namespace` | 标题取 `object_attributes.title` 或 `Pipeline #<id> (<status>)`；仓库取 `project.path_with_namespace`；分支取 `object_attributes.source_branch` / `object_attributes.ref`；链接取 `object_attributes.url`；标签取 `labels[].title` |
| **Linear** | `type`（`Issue` / `Comment`）+ `action` + 顶层 `url` + `data.identifier` / `data.title` | 标题取 `<identifier> <title>`（或 `data.issue.title`）；分支取 `data.branchName`；仓库取 `data.repository` 或 `organizationId`（留空不伪造）；标签取 `data.labels[].name`；reason 取 `action` + `data.body` 摘要 |
| **Sentry** | `event` / `data.issue`（含 `culprit` / `project.slug` / `permalink` / `web_url`） | 标题取 `data.issue.title` / `event.title`；链接取 `data.issue.permalink` / `url`；reason 取 `culprit` + `level`；标签取 `data.issue.tags` 或 `level`；指纹优先 `sentry:<issue.id>` |

**安全与幂等约束**：
- 所有外部 Webhook 仍强制经过 `control.rs` 的 HMAC-SHA256 / 密钥常量时间校验；
- 派生的 `fingerprint` 必须确定性且带源前缀与仓库/分支维度，确保窗口内去重稳定。

---

### G2：Worktree 项目环境配置与生命周期钩子（`.phi/worktree.yml`）

#### 2.1 配置文件约定
在仓库根目录支持可选文件 `.phi/worktree.yml`（或 `.phi/worktree.yaml`），与 `.phi/agents/` 保持一致的仓库内可版本化风格：

```yaml
# 从主仓库复制到工作树的相对路径（如本地未跟踪的 .env）
copyFiles:
  - .env.local
  - config/secrets.dev.json

# 从主仓库软链进工作树的目录（如只读缓存或共享依赖目录）
symlinkDirs:
  - .cache/pip

# 首次创建工作树后执行的初始化命令（cwd 为新工作树）
afterCreate:
  - pnpm install --frozen-lockfile

# 拆除工作树前执行的清理命令（cwd 为工作树，失败只记日志不阻断清理）
beforeRemove:
  - docker compose -p "$PHI_WORKTREE_SLUG" down

# 单条钩子命令超时时间（秒），默认 180，上限 900
hookTimeoutSeconds: 180
```

字段同时兼容 `snake_case` 与 `camelCase`（通过 `#[serde(alias = "...")]`），避免手写配置踩命名坑。

#### 2.2 执行时机与幂等边界
1. **`worktree::ensure` 返回 `Worktree` 时增加 `created: bool`**（区分首次创建与返工复用）。
2. **`worktree::setup_env(repo, tree)`**：
   - `copyFiles`：每次 `created == true` 执行；目标不存在时复制。
   - `symlinkDirs`：每次 `created == true` 执行；目标已存在时跳过并打 debug 日志，不覆盖。
   - `afterCreate`：仅在 `created == true` 时顺序执行，注入环境变量 `PHI_WORKTREE_PATH`、`PHI_WORKTREE_BRANCH`、`PHI_WORKTREE_SLUG`、`PHI_REPO_ROOT`、`PHI_TASK_ID`。
   - 任意项失败（文件拷贝失败、配置解析错误、路径越界、钩子非零退出或超时）：
     - 记录结构化日志；
     - **立即回滚删除刚创建的工作树**（不留半初始化脏树）；
     - 返回 `Err("worktree-hook-failed:<原因>")`，由调用方按 R-WT-6 把卡退回待办列并停在 `needs-you`，绝不退化回主工作区裸跑。
3. **`worktree::remove` 中的 `beforeRemove`**：
   - 在执行 `git worktree remove` 之前（目录存在时）运行 `beforeRemove`；
   - 带超时控制；失败或超时仅记 `log::warn`，**不阻断拆树**（清理路径必须保证可收敛）。

#### 2.3 安全边界
- `copyFiles` 与 `symlinkDirs` 禁止绝对路径、禁止 `..` 组件、禁止指向 `.git` 或 `.worktrees`；
- 复制与软链源路径执行 `canonicalize()` 校验，必须真实落在仓库根内，防止恶意仓库通过软链偷读 `~/.ssh` 等仓外文件；
- 钩子进程在超时后必须 `kill()` + `wait()` 回收，避免僵尸进程；
- 命令执行输出按上限（如 16 KiB）截断，触发截断写 `log::warn`。

---

### G3：审阅队列交付闭环（本地合入 / 推送并建 PR）

#### 3.1 交付模式与数据契约
在 `super_agent::review`（及 `commands.rs`）新增交付入口 `router_review_deliver`：

```rust
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum DeliverMode {
    /// 将任务分支普通合入主仓库当前分支（--no-ff）
    Merge,
    /// 将任务分支压缩合入主仓库当前分支并生成单条提交
    Squash,
    /// 提交工作树改动、推送任务分支并调用 gh pr create 创建 PR
    Pr,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliverRequest {
    pub root: String,
    pub task_id: String,
    pub mode: DeliverMode,
    /// 可选提交说明；为空时默认使用 `feat(<task_id>): <title>`
    pub commit_message: Option<String>,
    /// 交付成功后是否立即清理工作树（本地合入默认 true，PR 默认 false）
    pub cleanup_worktree: Option<bool>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliverResult {
    pub mode: String,
    pub branch: String,
    pub target_branch: Option<String>,
    pub commit: Option<String>,
    pub pr_url: Option<String>,
    pub worktree_cleaned: bool,
}
```

#### 3.2 关键不变式与安全防线
1. **绝不把 `backlog/` 机器副本提交进业务分支**：
   - 在工作树内暂存未提交改动时，先通过 `git add -A -- . ':(exclude).worktrees' ':(exclude)<board_dir>'` 排除看板目录，并对已暂存的看板目录执行 `git reset HEAD -- <board_dir>`，保证业务分支提交干净。
2. **主仓库工作区保护（Merge / Squash）**：
   - 合入前检查主仓库 `git status --porcelain`（排除卡片目录及 `.worktrees/`）；若存在未提交业务改动，直接拒绝并返回 `main-worktree-dirty`，不碰用户正在改的代码。
   - 若 `git merge` 发生冲突：收集冲突文件列表，**立即执行 `git merge --abort`（或 squash 后 `git reset --merge`）还原主仓库**，返回 `merge-conflict:<files>`，绝不把主仓库留在半合并脏态。
3. **推送与 PR（Pr）**：
   - 确保工作树内改动已提交到 `phi/<task-id>`；
   - 执行 `git push -u origin <branch>`；
   - 执行 `gh pr create --head <branch> --title <title> --body <body>`（正文包含任务目标、验收清单与验证摘要）；
   - 若远端已有同分支 PR，识别或通过 `gh pr view <branch> --json url` 幂等返回已有 URL。
4. **收尾一致性**：
   - 交付成功后，将卡片状态置 `Done`、运行态置 `Idle`、释放租约、向卡片正文追加交付记录（提交号 / PR 链接），按 `cleanup_worktree` 决定是否调用 `drop_worktree`。

---

### G4：审阅队列工作树只读文件上下文查看

#### 4.1 后端契约（`router_review_file`）
```rust
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeFileView {
    pub path: String,
    pub start_line: usize,
    pub total_lines: usize,
    pub lines: Vec<String>,
    pub truncated: bool,
    pub binary: bool,
}
```
- **常量边界**：单次最多返回 `MAX_FILE_VIEW_LINES = 400` 行、最大文件扫描字节 `MAX_FILE_VIEW_BYTES = 1_048_576`（1 MiB），触达上限记录 `log::warn` 并置 `truncated = true`。
- **路径安全**：拒绝绝对路径与 `..`，使用 `canonicalize()` 确认目标文件真实位于该卡片的 `worktree` 目录内（拦截软链越界），且拒绝读取 `.git/` 与看板目录。
- **二进制检测**：前 8 KiB 包含 `\0` 字节时返回 `binary: true, lines: []`。

#### 4.2 前端体验
- 在 `RunDiffSection.tsx` 中，文件列表的每个文件提供可点击的「查看全文 / 上下文」入口；
- 展开后显示带行号的只读源码区（支持大文件分页加载下一段）；
- 在审阅模式下（传入 `onAddNote`），点击上下文任意行同样可以挂载 `ReviewNote`（`side: "new"`），与 diff 行级批注共用同一套存储和发回链路。

---

### G5：跨平台 Worker 后端补全（Linux Zellij + 全平台 `ProcessWorker`）

#### 5.1 两项改造
1. **新增全平台无头子进程后端 `ProcessWorker`（`super_agent/worker/process.rs`）**（本轮已落地）：
   - 适用于 macOS / Linux / Windows，零外部依赖（不依赖 Ghostty，也不依赖 Zellij）。
   - 执行方式：
     - 解析 CLI 可执行路径与参数（复用 `terminal::launch::cli` / `worker_flags` / `worker_arguments`，避免两套参数口径）；
     - `cwd` 指向工作树，stdout/stderr 合并重定向到 `<app_config_dir>/worker-logs/<session_id>.log`；
     - 在内存中维护活跃句柄表（`session_id -> TrackedProcess { pid, exited, updated_at }`，超限时按最旧已退出淘汰并记录日志），后台等待线程在子进程退出后确定性获取真实 `exit_code`，直接追加一行标准 TAB 格式记录到 `exit_hook::journal_path()`，复用既有 `reconcile` 结算链路；
     - `WorkerRecord` 的 `backend` 增加 `WorkerBackend::Process`（`pane_id` 存 PID 字符串，用于重启后通过 `sysinfo` 探测进程是否仍存活或执行跨重启 `cancel`）。
   - 后端调度顺序（`worker/mod.rs`）：
     - `workerBackend` 支持：`auto` / `zellij` / `terminal` / `process`；
     - `auto`：macOS 下优先 `zellij` → 次选托管终端；Linux / Windows 下直接使用 `process`（不再直接报 `unsupported-platform`）。
     - 用户显式选了 `zellij` 但不可用时，按平台降级（macOS 降级托管终端，非 macOS 降级 `process`）并标注 `degraded = Some("zellij-unavailable")`。
2. **Linux 开放 `ZellijWorkers`（延后至工作区 `terminal/launch.rs` 在途改动合入后统一放开）**：
   - 需将 `terminal/launch.rs` 中 `prepare_worker` / `ExitHookEnv` 与 `worker/zellij.rs` 同步放宽为 `#[cfg(unix)]`，并按 `LESSONS.md` 平台条件编译规则在 Linux CI 上实测对应单测。

---

## 2. Phase 2 架构设计（后续独立迭代）

### G6：独立 Headless Daemon（`phi daemon`）
- **核心问题**：当前本地 LLM 网关（`proxy/server.rs`）、控制面/MCP（`super_agent/control.rs`）、调度器（`super_agent/runtime.rs`）均绑定在 Tauri `AppHandle` 生命周期内。关闭窗口/退出应用后，仍在 Zellij 中运行的后台 worker 会因本地网关断开而无法访问模型，也无法回调 `phi mcp`。
- **架构拆解**：
  1. 提取 `PhiCore`（仅依赖 `Database`、`ProxyService`、`ControlServer`、`RouterRuntime`，不依赖 `tauri::AppHandle` / Webview）；
  2. 提供 `phi daemon start | stop | status` 子命令（PID 文件 + Unix Domain Socket / 本地管理端口），作为常驻后台服务运行；
  3. 桌面 GUI 启动时先探测 `phi daemon` 是否已运行：若已运行则作为薄客户端附着，关闭 GUI 不终止 daemon；若未运行则按用户偏好内嵌启动或自动拉起 daemon。
- **验证标准**：拉起 `phi daemon`，派发一个经由 PHI 本地网关且调用 `phi mcp` 的长任务，关闭桌面 App，确认任务完整跑完、网关请求全部成功、重新打开 App 后结果与日志完整可见。

### G7：同卡多模型竞跑（Arena / Fan-out）
- **数据模型演进**：新增 SQLite 迁移（`router_arena_runs` 表，键 `(root, task_id, candidate_id)`），解耦「1 卡 1 运行」限制。
- **工作树命名**：单运行保持 `.worktrees/<slug>`；竞跑模式采用 `.worktrees/<slug>--<candidate_idx>` 与分支 `phi/<slug>--<agent_id>`。
- **审阅对比页**：在 `ReviewQueue` 中针对竞跑卡片提供并排 Tab / 分栏，展示各候选的「验证通过率 + 增删行数 + 耗时 + 从 `ledger` 关联的精确 Token/费用成本」，点击「采纳此方案」自动合入/提 PR 并清理其余败选工作树与分支。

### G8：轻量浏览器取词扩展 & 超大文件重构路线
1. **Chrome / Edge 轻量取词插件（`extensions/phi-picker/`）**：
   - 使用 Manifest V3 + Content Script 点击高亮页面元素，采集 `outerHTML` 片段、关键 computed styles、CSS Selector 与 `chrome.tabs.captureVisibleTab` 裁剪截图；
   - 通过本机 `http://127.0.0.1:<controlPort>/control`（携带 `x-phi-token`）调用 `task.create` 或 `task.comment` 附带视觉上下文，不引入任何内嵌 Chromium 开销。
2. **核心大文件拆分计划（按风险分批，避免与在途功能冲突）**：
   - 第一批：`commands/misc.rs`（9,384 行）按域名拆分为 `commands/{provider,mcp,settings,system,usage}.rs`；
   - 第二批：`mode/controller.rs`（9,140 行）与 `proxy/forwarder.rs`（8,780 行）按协议/阶段拆子模块；
   - 第三批：`src/App.tsx`（2,225 行）抽离导航状态机与全局对话框协调器。

---

## 3. 实施状态追踪

| 编号 | 能力项 | 阶段 | 状态 | 主要落点 | 验证方式 |
|---|---|---|---|---|---|
| G1 | 事件 `branch` 缺失校验修复 + GitLab/Linear/Sentry Webhook 解析 | Phase 1 | 已实现 | `super_agent/event.rs` | `cargo test --lib super_agent::event`（12 passed；先红后绿） |
| G2 | Worktree `.phi/worktree.yml` 复制/软链/生命周期钩子 | Phase 1 | 已实现 | `super_agent/worktree.rs` | `cargo test --lib super_agent::worktree`（含路径穿越/软链逃逸/钩子失败回滚） |
| G3 | 审阅队列交付闭环（本地 Merge/Squash、推送提 PR） | Phase 1 | 已实现 | `super_agent/review.rs`, `commands.rs`, `lib.rs`, `ReviewQueue.tsx` | 真实临时 Git 仓库 Merge/Squash/脏主仓拒绝/冲突自动回滚 + 前端单测 |
| G4 | 审阅工作树只读文件上下文查看与上下文批注 | Phase 1 | 已实现 | `super_agent/review.rs`, `commands.rs`, `lib.rs`, `RunDiffSection.tsx` | 分页/越界/软链/二进制单测 + 前端交互单测 |
| G5 | 全平台 `ProcessWorker` 后端（Linux `ZellijWorkers` 延后至在途改动合入后） | Phase 1 | 已实现（ProcessWorker） | `super_agent/worker/{mod,process}.rs`, `store.rs`, `model.rs`, `tick.rs`, `RouterRuntimeSettings.tsx` | 真实子进程派发/日志/退出码写 journal/取消测试 |
| G6 | 独立 Headless Daemon（`phi daemon`） | Phase 2 | 已设计 | 待独立迭代 | 关 GUI 后后台网关+MCP 端到端验证 |
| G7 | 同卡多模型竞跑（Arena / Fan-out） | Phase 2 | 已设计 | 待独立迭代 | 数据库迁移 + 多树并排审阅验证 |
| G8 | 浏览器取词插件 & 超大文件拆分 | Phase 2 | 已设计 | 待独立迭代 | 插件联调 + 模块重构零回归 |
