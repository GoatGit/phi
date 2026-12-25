# PHI「金手指」全局任务提炼与执行系统设计

> 日期：2026-12-25  
> 状态：已确认（第 1 步通用底座 + 第 2 步四大研发高频现场一次性落地）

---

## 1. 产品定位与心智模型

在多 Bots 协作工作台中，制约一个人同时指挥十几个 AI Bots 干活的最大阻力不是「终端开得不够多」，而是**「每次发现问题都要停下手头工作、切窗口、建分支、复制粘贴上下文、组织长 Prompt」**的上下文切换成本。

**「金手指（Golden Finger）」**是 PHI 的全局任务捕获、浓缩与派发底座。它将「提炼为任务」从单一会话页的局部按钮，升格为贯穿全工作台的通用原语：

> **点哪儿，哪儿就变成后台独立干活的 Bot。**  
> 在 PHI 内看到任何报错、代码隐患、红掉的 CI、PR 评审意见、外部 CLI 历史对话，或是随口说一段语音、粘贴一段剪贴板——按一下「金手指」（`⌘⇧T` / `Ctrl+Shift+T` 或右键菜单），扫一眼自动浓缩出的结构化任务卡，确认即在独立 Git 工作树（`.worktrees/`）派给对应 Bot 后台执行，当前视线与思路零中断。

```mermaid
flowchart LR
    subgraph Sources["八大捕获现场（装入标准信封）"]
      S1["闪念 / 语音 / 剪贴板 (⌘⇧T)"]
      S2["代码浏览 & 编辑器选区 (path:L1-L2)"]
      S3["本机 Ghostty & 远端 PTY 终端报错"]
      S4["GitHub Issues / PR Review / CI 修绿"]
      S5["外部 CLI 历史会话阅读器接棒"]
      S6["Bot & 群组对话 / Git Diff"]
    end

    Sources -->|"TaskCaptureEnvelope"| Host["GoldenFingerModal 全局通用面板\n（现场吸附条 + AI 结构化浓缩 + 待决问答 + 工作区/Bot 路由）"]
    Host -->|"TaskExecutionPipeline\n(本机 Tauri / 远端 Mesh RPC)"| Exec["结构化任务卡 + 分支级独立 Worktree + Bot 后台执行"]
    Exec --> Inbox["全局收件箱 & 审阅页（一键 Diff 合入）"]
```

---

## 2. 前端产品表达：既酷炫又好理解

为了避免「只有酷名但新用户不知道干嘛用」或「只有生硬工程名词缺乏辨识度」，前端统一采用**「品牌记忆锚点 + 直白动作副标 + 现场吸附反馈」**三合一表达：

### 2.1 专属视觉符号与主题适配

1. **专属几何图标 `GoldenFinger`**（收于 `src/components/icons/PhiIcons.tsx` 与 `phiIconSet.ts`）：
   - 采用与 PHI 自研线性图标体系一致的 `1.65px` 描边矢量造型：食指触点叠加十字星芒/准星光环，不使用系统 Emoji。
   - **色彩职责**：触发态与现场徽标复用品牌琥珀强调色（`text-action` / `bg-action-soft`），普通工具栏态保持安静的 `text-fg-2`，悬停点亮为琥珀色，不制造杂乱新色系。
2. **三套主题原生融合**：
   - **深色 / 浅色模式**：Spotlight 悬浮层使用现有语义令牌（`bg-surface`、`border-border`、`shadow-v7-md`），顶部配紧凑的琥珀色「现场吸附条（Context Snap Bar）」。
   - **纯 TUI 模式**：严格遵循零圆角、单像素框线、等宽字体与键位提示规范；底部状态栏常驻 `^⇧T 金手指`，无多余装饰阴影。

### 2.2 文案公式：「金手指 · 动作结果」

所有入口统一以「金手指」建立肌肉记忆，紧跟半句大白话说明作用对象：

| 入口位置                              | 展示文案                                                 | 快捷键提示             |
| ------------------------------------- | -------------------------------------------------------- | ---------------------- |
| 左侧导航栏顶栏（搜索框旁 / 折叠态）   | `金手指`（悬停：`金手指 · 选区 / 语音一键转任务`）       | `⌘⇧T` / `Ctrl+Shift+T` |
| `⌘K` 全局命令面板首项动作             | `金手指：选中内容 / 语音 / 剪贴板一键转任务`             | `⌘⇧T`                  |
| 任意可框选区右键菜单（含原生终端）    | `金手指：提炼为任务`                                     | `⌘⇧T`                  |
| 代码预览 / CodeMirror 编辑器顶栏      | `金手指 · 转任务 (L起始–L结束)`                          | —                      |
| 终端状态栏（本机 Ghostty / 远端 PTY） | `金手指 · 终端转任务`（退出态高亮：`金手指 · 提炼报错`） | —                      |
| GitHub 面板 `CI / Actions` 页签       | `金手指 · 提炼修绿任务`                                  | —                      |
| 外部 CLI 历史会话阅读器（每轮回复）   | `金手指 · 接棒为任务`                                    | —                      |

### 2.3 双态交互流（零多余点击）

1. **有现场模式（Context-Snap Mode）**：
   - 当用户框选了代码/报错/对话，或点击某条 CI 失败 / PR 评审 / 历史会话上的「金手指」时：
   - 面板打开瞬间，顶部「现场吸附条」明确回显已捕获的来源徽标、文件行号或检出分支（如 `[代码选区] src/lib/api.ts:42-68` 或 `[CI 失败] Backend Checks · 自动检出 feat/auth`），并**立即自动发起 AI 结构化浓缩**，用户无需多点一次「开始提炼」。
   - 同时提供单行可选的「补充一句要求（支持语音）」，输入后可一键按补充要求重提炼，或直接作为执行指令并入任务卡。
2. **闪念模式（Flash Mode）**：
   - 当界面无文本选区直接按 `⌘⇧T` 或点侧栏「金手指」图标时：
   - 首屏聚焦干净的闪念输入框，提供 **「粘贴剪贴板」** 与 **「语音口述」**（复用带波形动效的 `VoiceInputButton`）两个高频快捷钮，以及 **「目标工作区选择器（聚合本机 + 在线远端机器工作区）」**。
   - 输入一句话或粘贴报错后：短句可直接按 `⌘↵` 极速建卡开跑，长段杂乱报错可点「AI 提炼结构」自动拆出目标、范围、验收标准与待决问题。

---

## 3. 三层通用架构设计

### 3.1 第一层：统一转换通道（`TaskCaptureEnvelope`）

定义在 `src/lib/goldenFinger.ts`，所有触发源只需构造一个纯数据信封交给 `openGoldenFinger(envelope)`：

```ts
export type GoldenFingerSourceKind =
  | "flash" // 闪念 / 语音 / 剪贴板全局唤起
  | "chat" // Bot / 群组对话消息或选区
  | "code" // 代码预览或编辑器带行号选区
  | "git-diff" // 本地 Git 变更 Diff 选区或文件
  | "terminal" // 本机 Ghostty 或远端 PTY 终端输出
  | "github-issue" // GitHub Issue 整贴或评论选区
  | "github-pr" // GitHub PR Review 整贴或行级意见
  | "github-ci" // GitHub Actions 失败运行与失败日志
  | "linear" // Linear 本地直连工单
  | "jira" // Jira 本地直连工单
  | "sentry" // Sentry 本地直连报错
  | "session-history"; // 宿主机外部 CLI 历史会话接棒

export interface TaskCaptureEnvelope {
  sourceKind: GoldenFingerSourceKind;
  /** 顶部现场吸附条展示的简短可读来源标签，如 "src/App.tsx:120-148" 或 "CI #51803 · Backend Checks" */
  sourceLabel: string;
  /** 原始现场文本；闪念模式下初始可为空字符串 */
  rawContent: string;
  /** 是否来自本机受信任源；false 时强制走 <untrusted_external> 提示词防注入包裹 */
  trusted: boolean;
  /** 预设目标工作区根目录；为空时取当前活跃工作区或首个已登记工作区，并允许用户在面板内切换 */
  workspaceRoot?: string | null;
  /** 远端机器节点 ID；为空或 null 表示本机工作区 */
  nodeId?: string | null;
  /** 代码或 Diff 锚点：自动预填进任务 scope 并写入正文定位块 */
  fileAnchor?: {
    path: string;
    startLine?: number;
    endLine?: number;
  } | null;
  /** Git 分支基线：PR Review 与 CI 修绿自动锁定检出分支与远端名 */
  gitOrigin?: {
    baseBranch?: string | null;
    baseRemote?: string | null;
  } | null;
  /** 外部来源链接（写入任务卡 > 来源：...） */
  sourceUrl?: string | null;
  /** 防重复建卡与来源追踪标签，如 "github:ci#51803" / "github:pr#42" / "from-terminal" */
  originTag?: string | null;
  /** 推荐默认执行的 Bot ID */
  preferredBotId?: string | null;
}
```

### 3.2 第二层：全局通用面板（`GoldenFingerProvider` + `GoldenFingerModal`）

位于 `src/components/golden-finger/`，在 `App.tsx` 根部挂载一次：

1. **全局热键与选区自动嗅探**：
   - 监听 `⌘⇧T`（macOS）/ `Ctrl+Shift+T`（Windows/Linux）以及自定义 DOM 事件 `phi:golden-finger`。
   - 原生 macOS Ghostty 终端聚焦时（`NSView` 为 `firstResponder`），由 `src-tauri/native/terminal.m` 拦截 `⌘⇧T` 与原生右键菜单项 `金手指：提炼为任务`，通过内存态 `capturingGoldenFinger` 拦截 `writeClipboard` 回调获取终端选区（不污染系统剪贴板，校验 `GHOSTTY_CLIPBOARD_STANDARD` 与目标视图并按 `rangeOfComposedCharacterSequenceAtIndex` 对齐截断边界），向前端派发 `terminal://action`（`golden-finger:selection:<text>` / `golden-finger:empty`），无缝唤起同一面板；同时由于面板具有 `role="dialog"`，`terminal/presentation.ts` 自动遮罩并退让原生终端焦点，绝不产生图层穿透。
2. **跨机工作区与已启用 Bot 统一路由**：
   - 面板内置工作区选择器，聚合全部本机已登记工作区与在线远端节点工作区（如果从外部历史会话传入的 `projectDir` 尚未登记为本机工作区，面板明确标注「确认时自动登记此项目目录」并在建卡前自动完成安全登记）。
   - 自动同步所选节点（本机 `router_settings` 或远端 `bot.list` + `router.status`）的 Bot 清单与 `workerApps` 派发白名单，默认优先选中已启用派发的 Bot，对已停用派发的 Bot 显式标注 `（已停用派发）`。
3. **待决问题逐条对齐与非阻塞回执**：
   - 完整继承并升级 `DistillTaskCard` 的问答机制：有待决问题时逐条单行作答，全部答完即自动解锁「创建并执行」，回答原样写入任务卡 `### 已确认的决定`；也可点「跳过并执行」。
   - 提交成功后立即关闭浮层并将焦点归还触发前元素，弹出包含任务编号、执行状态与工作区名的轻量回执（可一键跳转至该工作区看板或全局收件箱）。

### 3.3 第三层：统一落地执行管线（`TaskExecutionPipeline`）

无论从哪个现场进入，确认提交后统一汇入同一条执行管线：

- **本机工作区**：调用 `botsApi.promoteTaskStructured`（后端 `create_structured_task` → `ensure_lead_bot` → `start_task_locked` → `worktree::ensure_from_source`），支持 `extraLabels`、`baseBranch`、`baseRemote`、`sourceUrl`。
- **远端机器工作区**：透明路由至 `netApi.peerCall(nodeId, "bot.promote_task", input)`，在远端机器本地检出独立 worktree 并启动远端 Bot 执行，任务进度实时汇聚回本机「收件箱」。

---

## 4. 第 2 步四大高频研发新现场详细设计

### 4.1 现场一：代码浏览、CodeMirror 编辑器与 Git Diff 带行号提炼

- **`CodeFileEditor.tsx`**：在 CodeMirror 6 `EditorView.updateListener` 中监听选区变化（`selectionSet`），通过 `state.doc.lineAt(from).number` 与 `lineAt(to).number` 计算精确起止行号（多字符选区时回调 `onSelectionChange({ text, startLine, endLine })`，空选区回调 `null`），并支持右键触发 `onRequestGoldenFinger`。
- **`RepoFilesBrowser.tsx` & `RemoteWorkspaceView.tsx` & `WorkspaceGitPanel.tsx`**：
  - 当代码编辑器、只读源码预览或 Git Diff 存在有效选区时，文件顶栏即时浮现 **`金手指 · 转任务 (L12–L38)`** 胶囊按钮，同时支持右键菜单 **`复制引用` / `金手指：提炼为任务`**。
  - 自动填充 `fileAnchor: { path, startLine, endLine }`，在浓缩草稿尚在生成时即先行预填 `scope = "path:L12-L38"`。

### 4.2 现场二：本机原生 Ghostty 终端与远端 PTY 终端报错提炼

- **本机 Ghostty 终端（`src-tauri/native/terminal.m` + `useTerminalWorkspace.ts` + `TerminalPane.tsx`）**：
  - 修复 `terminal.m` 与 `useTerminalWorkspace.ts` 中 `⌘T` 未区分 `Shift` 修饰键的问题：无 `Shift` 为新建终端页签，带 `Shift`（`⌘⇧T`）触发金手指。
  - 原生终端右键菜单新增 `金手指：提炼为任务`；若当前有终端高亮选区则自动复制选区并装入 `TaskCaptureEnvelope`（附带 `session.launchCwd` 与 `session.appId`），无选区则读取 `exit_hook` 最近退出状态并进入针对该工作区的闪念/剪贴板模式。
  - `TerminalPane.tsx` 底部 28px 状态栏右侧新增紧凑的 **`金手指`** 入口（进程已退出时高亮提示）。
- **远端 PTY 终端（`RemotePtyPanel.tsx`）**：
  - 维护最近 80 行去除了 ANSI 控制序列的环形输出缓冲与最近 `exitCode`；
  - 顶栏新增 **`金手指 · 终端转任务`** 按钮（优先取 `xterm.getSelection()`，无选区时自动抓取最近 80 行终端输出），一键把远端服务器上的报错转成该远端工作区的修复任务。

### 4.3 现场三：GitHub Actions CI 失败日志一键提炼「修绿」任务

- **后端（`src-tauri/src/github_tracker.rs` + Mesh RPC `github.ci_list` / `github.ci_detail`）**：
  - 新增 `GithubCiRunSummary` 与 `GithubCiRunDetail` DTO，以及 Tauri 命令 `workspace_github_ci_list`、`workspace_github_ci_detail`（同步注册进 `crates/phi-mesh-core/src/protocol.rs`、`net/transport.rs` 与 `net/commands.rs` `ALLOWED_PEER_CALL_OPS`）。
  - `list_workspace_github_ci_runs_with_bin`：复用 `inspect_repo_remote` 的多远端优先级与 `-R <repo_target>`，调用 `gh run list --limit 20 --json databaseId,displayTitle,workflowName,headBranch,headSha,status,conclusion,event,createdAt,url`。
  - `get_workspace_github_ci_detail_with_bin`：通过 `tokio::join!` **并发**执行 `gh run view <id> --json ...` 与 `gh run view <id> --log-failed`，剥离 ANSI 转义码、提取失败 Job/Step 清单并安全截断失败日志尾部关键报错（超限记 `log::warn!`），全部外部字段（工作流名、提交标题、分支名、失败日志）统一包裹在 `wrap_untrusted_external("github-ci", ...)` 边界内。
- **前端（`WorkspaceGithubPanel.tsx`）**：
  - 左栏顶部分段扩展为 `[ Issues | PR Review | CI ]`；
  - `CI` 视图默认优先凸显失败（`failure` / `timed_out` / `startup_failure`）流水线，右侧展示失败 Job 步骤与 `--log-failed` 核心报错日志（同样支持框选局部日志），顶栏一键点击 **`金手指 · 提炼修绿任务`** → 自动携带 `baseBranch: headBranch`、`baseRemote: remoteName` 与 `originTag: github:ci#<runId>` 唤起金手指建卡修绿。

### 4.4 现场四：外部 CLI 历史会话阅读器（`SessionReader`）一键接棒

- **`SessionFinalReply.tsx` & `SessionReader.tsx`**：
  - 在外部会话每轮最终回复右上角悬停操作区（紧邻「复制」）新增 **`金手指 · 接棒为任务`** 图标按钮；
  - 在会话正文阅读区支持框选文本右键菜单（`复制引用` / `金手指：引用提炼任务`）；
  - 自动提取 `session.projectDir` 作为目标工作区候选、`appName` 与会话标题作为 `sourceLabel`，让用户在宿主机原生 Claude Code / Codex / Gemini CLI 里聊到一半的方案一键接棒进 PHI 独立工作树继续落地。

---

## 5. 安全、可靠性与无障碍边界

1. **不可信外部输入隔离**：所有来自 `github-issue`、`github-pr`、`github-ci` 及外部剪贴板中可能含恶意指令的文本，均经 `neutralizeUntrustedExternalTags` / `wrap_untrusted_external` 转义大小写及空白变体闭合标签，杜绝提示词越界。
2. **Git 参数与目录边界校验**：`baseBranch` 与 `baseRemote` 强制经过 `validate_branch_ref` / `validate_remote_name` 校验（拒绝前导 `-`、`..`、`@`、`.lock` 及 YAML flow 特殊字符）；外部会话 `projectDir` 自动登记前走既有目录存在性与规范化校验。
3. **子进程非交互与硬超时**：新增 `gh run list/view` 沿用 `GH_PROMPT_DISABLED=1`、`GIT_TERMINAL_PROMPT=0`、`Stdio::null()`、`kill_on_drop(true)` 与 20 秒硬超时，绝不挂死后台线程。
4. **键盘与无障碍**：面板具备完整 `DialogTitle`、字段 `aria-label`、`Esc` 关闭并归还焦点、`⌘↵` / `Ctrl+Enter` 快速确认提交；颜色绝不作为唯一状态区分手段。

---

## 6. 验收与测试计划

1. **后端单测**：
   - `github_tracker::tests`：覆盖 `gh run list`、`gh run view --log-failed` 并发解析、ANSI 剥离、`<untrusted_external>` 闭合标签转义与 `-R` 远端透传；
   - `net::commands::peer_call_allowlist_tests`：锁定 `github.ci_list` 与 `github.ci_detail` 白名单契约。
2. **前端组件与集成单测**：
   - `GoldenFingerModal.test.tsx`：覆盖 `⌘⇧T` 闪念模式（剪贴板粘贴、工作区切换、待决问答解锁）、带代码行号 `fileAnchor` 预填 `scope`、远端节点 `peerCall` 派发与错误可恢复（失败保留用户输入不丢稿）；
   - `WorkspaceGithubPanel.test.tsx`：覆盖 `CI` 页签失败日志展示与一键唤起金手指修绿并透传 `baseBranch`。
3. **多主题真实渲染走查**：
   - 在深色、浅色窄视口、纯 TUI 三套主题下实测校验侧栏入口、Spotlight 面板、代码选区胶囊与 CI 修绿界面无遮挡、无多余框线或折行崩坏。
