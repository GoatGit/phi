# 侧栏重构：以工作区（目录）为中心的信息架构（方案 A）

> 状态：已实现（2026-12-18）
> 拍板记录（2026-12-18）：
> 1. 点击侧栏工作区后默认统一落「智能体 / 看板」页签；
> 2. 原应用入口并入「路由」页内作为第三个页签（路由总览 ｜ 供应商 ｜ 应用）；
> 3. 「Super Agent（`task-board`）」不再默认钉在顶部导航（工作区内自带智能体/看板/审阅，跨仓总览仍可在插件中心打开）。
> 目标：将左侧栏主体滚动区从「应用列表」彻底切换为「工作区（目录）列表」，原应用配置入口收拢至顶部一级全局导航，使 PHI 从「多工具配置切换器」演进为「项目驱动的 AI 开发工作台」。
> 相关源码：`src/components/shell/Sidebar.tsx`、`src/lib/navigation.ts`、`src/App.tsx`、`src/components/terminal/useTerminalWorkspace.ts`、`src/components/tasks/TaskBoardPage.tsx`、`src-tauri/src/tasks/commands.rs`

---

## 1. 为什么采用方案 A（彻底合并）

1. **对齐真实工作流**：开发者按「项目目录」组织心智（在这个仓库里同时开 Claude 写后端、Codex 跑测试、看这个仓库的看板和待审阅 Diff），而不是按 CLI 工具名割裂上下文。
2. **高低频分离**：
   - 高频（每天切几十次）：切换工作区、看哪个仓库有运行中 Agent / 待审阅改动、在该仓库下开终端与审阅；→ **占侧栏主体滚动区**。
   - 低频（配好后很少动）：增删供应商、调路由组、升级 CLI、修改单个应用配置；→ **收进顶部固定导航**。
3. **单入口不冗余**：避免「侧栏又列应用、又列工作区、顶部还有路由和插件」导致信息密度爆炸与导航迷路。

---

## 2. 新的侧栏与导航结构（v9）

### 2.1 左侧栏布局

```text
┌────────────────────────────┐
│ [红绿灯]            [收起] │
│ φ PHI          今日 $0.42  │  ← 点击进入「用量统计」
├────────────────────────────┤
│ 顶部固定导航（全局能力）    │
│  · 路由                    │  ← 路由总览 + 供应商资源池
│  · 应用                    │  ← 所有 CLI/桌面应用总览与单应用配置入口（原侧栏应用能力承接）
│  · 工具箱                  │  ← MCP / Skills / 提示词 / 全局会话
│  · 插件中心（+钉住插件）   │  ← 教训库 / 成绩单 / 协议等
│  · 设置                    │  ← 通用 / 网关 / 数据 / 关于
├────────────────────────────┤
│ 工作区（主体滚动区）        │
│  ▸ phi          ●2  审1    │  ← 目录名 + 活跃终端/Agent 点 + 待审阅徽标
│    my-saas                 │
│    docs-site     (2)       │
│  [ + 添加工作区 ]           │  ← 系统目录选择器，任意本地目录均可加入
└────────────────────────────┘
```

### 2.2 原「应用」功能的完整承接（零能力丢失）
- 顶部新增一级入口 **`应用`**（视图 `apps`），或复用并增强现有 `AppsPage`：
  - 列出全部内置应用（Claude Code、Codex、Gemini CLI、OpenCode、Antigravity、OpenClaw、Hermes、Pi 等）与路由专用应用；
  - 每行展示：图标、安装与版本状态、当前接入模式（直连 / 路由组名 / 告警点）、一键安装/升级按钮；
  - 点击任意应用行直接进入该应用原有详情页（`home` / `providers` / OpenClaw `workspace` / Hermes `hermesMemory`），面包屑返回「应用」。
- 原「设置 → 应用」分区可精简或重定向到一级「应用」页，消除重复入口。
- 保留纯网关/轻量用户的零摩擦体验：不添加任何工作区时，默认停留在「路由」或上次访问的全局页，不影响任何配置和路由功能。

---

## 3. 工作区（Workspace）数据模型与后端松绑

### 3.1 松绑 `backlog/` 强绑定
现状问题：`src-tauri/src/tasks/commands.rs` 的 `task_workspace_add` 调用 `document::open(&path)?`，若目录里没有 `backlog/config.yml` 直接报 `no-backlog`。

改造方案：
- 复用现有 SQLite 表 `task_workspaces`（零新表迁移成本，向后完全兼容已有登记的工作区）：
  - `workspace_add(root)`：只校验 `root` 是存在的本地目录（`canonical`），直接写入 `task_workspaces`，**不再强制要求存在 `backlog/`**；
  - `WorkspaceInfo`（`task_workspaces` 返回项）补充清晰事实字段：
    - `root: String`（规范化绝对路径）
    - `name: String`（目录名或 `backlog/config.yml` 里的 `project_name`）
    - `hasBacklog: bool`（是否已初始化任务看板）
    - `isGitRepo: bool`（是否为 Git 仓库，用于决定是否提示 Worktree 能力）
    - `missing: bool`（目录在磁盘上是否已被移动/删除，提供一键移除入口）
  - 原 `task_workspace_init(root, projectName)` 保留：用户在该工作区切换到「智能体/看板」且 `hasBacklog === false` 时，点击「初始化看板」按需创建 `backlog/`。

### 3.2 导航状态扩展（`src/lib/navigation.ts`）
- 新增视图：`workspace:<tab>`（或顶层视图 `"workspaceView"` + `activeWorkspaceRoot: string | null` + `workspaceTab: "terminal" | "board" | "review" | "sessions"`），与 `toolbox:<tab>` 同一编码风格；
- 记住上次选中的 `activeWorkspaceRoot` 和 `workspaceTab`（localStorage），重启后无缝恢复；
- `LEGACY_VIEWS` 做好兼容映射：升级后用户历史 `phi-last-view` 不会落空。

---

## 4. 工作区工作台与终端归属改造

点击左侧某个工作区后，右侧主内容区进入 **`WorkspacePage`**，顶部页头显示：
- 左侧：工作区名 + 折叠路径提示（hover/点击可一键在访达/资源管理器打开）
- 中间/下方紧凑 Tab 栏：
  1. **终端**（macOS 原生 Ghostty / 非 macOS 提示或只读 worker 日志入口）
  2. **智能体**（复用 `AgentFlowView` + 看板视图切换，未初始化 `backlog/` 时展示轻量「初始化看板」引导）
  3. **审阅**（带数字徽标，直接复用 `ReviewQueue`，只展示当前 `activeRoot` 的待审项）
  4. **会话**（按当前工作区路径过滤的历史会话列表，复用现有会话阅读器）

### 4.1 终端按工作区归属（关键技术点）
现状：`useTerminalWorkspace.ts` 按 `appId` 归组（`selected: Record<AppId, string>`, `trees: Record<"${appId}:${rootId}", SplitNode>`）。

改造策略（最小侵入，不动 Rust 原生 Ghostty 层）：
- 后端 `TerminalSession` 已带 `launchCwd` 和 `appId`：
  - 将前端归组键从 `appId` 升级为 `workspaceKey`（匹配 `session.launchCwd` 落在哪个已登记工作区根目录或其 `.worktrees/` 子目录下；未命中任何已登记工作区的历史终端自动归入「其他/当前目录」或按 `launchCwd` 匹配）；
  - 工作区终端栏的「`+` 新建终端」支持直接选择 CLI（默认记住上次在该工作区用的 CLI，下拉可切 Claude / Codex / Gemini / OpenCode / Antigravity…），`cwd` 自动锁定当前工作区根目录；
  - 同一个工作区下可以**同时打开不同 CLI 的标签页并左右/上下分屏**（例如左窗格 Claude、右窗格 Codex）；
  - 从「智能体/看板」点击任务卡片「打开终端 / 查看 worker」时，直接切到该工作区的「终端」页签并聚焦对应窗格，不再跳出当前工作区上下文。

---

## 5. 体验与门禁核对（对照前端产品体验评审规则）

- **空态**：未添加工作区时，侧栏主体区给出 1 句自然引导 +「添加工作区」虚线按钮；工作区目录被外部删除时，行上标红/弱态提示并提供「移除」与「重新定位」动作，绝不白屏。
- **状态真实**：侧栏工作区行上的「运行中」呼吸点与「审阅数」直接消费后端 `router_status` / `router_review_queue` 与 `terminal://changed` 事件，不靠前端猜测。
- **窄窗口与收起态（52px 图标轨）**：收起侧栏后，每个工作区缩为首字母/图标方块 + 状态小点，`HoverTip` 在右侧报出工作区名、路径与待审数量。
- **不破坏现有页面测试**：分两步实施：
  1. **Step 1**：后端工作区松绑 + 顶部新增「应用」入口 + 侧栏主体替换为工作区列表 + `WorkspacePage`（挂载终端、看板、审阅、会话四个页签）；
  2. **Step 2**：终端按工作区归属重构（支持同工作区跨 CLI 标签页与分屏）+ 补齐四语 i18n 与组件单测。

---

## 6. 已拍板决策

1. **点击工作区默认页签**：默认统一落「智能体 / 看板」，支持切换「审阅」「终端」「会话」。
2. **应用入口位置**：并入「路由」页内作为第三个页签（`路由总览` ｜ `供应商` ｜ `应用`），点击任意应用行直接进入该应用的配置首页；顶部固定导航收拢为 4 项（路由 / 插件中心 / 工具箱 / 设置）。
3. **顶部 Super Agent 钉住**：不再默认钉在顶部（`DEFAULT_PINNED_PLUGINS = []`），避免与工作区内的智能体/看板入口重复；跨工作区总览仍可从插件中心打开或手动钉住。
