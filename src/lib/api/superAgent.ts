import { invoke } from "@tauri-apps/api/core";

/**
 * 与 `src-tauri/src/super_agent/model.rs` 一一对应的自动调度 DTO。
 *
 * 前端不参与调度判断：这里只有开关、状态、暂停/恢复/开始四个动作。
 */

/**
 * 一个可被派发的智能体。判官只在它们之间按用途选人，应用、模型与
 * 追加参数都跟着定义走，不在派发时临时猜。
 *
 * `id` 是稳定标识（允许列表与历史记录都用它），`name` 与 `description` 给人看。
 */
export interface AgentCompletion {
  /** 交付时做到什么算完。 */
  result: string;
  /** 交付前逐条自查的证据。 */
  evidence: string[];
}

export interface RouterAgent {
  /** 稳定标识：改名不改 id，卡片上的 assignee 一直有效。 */
  id: string;
  name: string;
  /**
   * 选过的头像键（`avatar-NN`）。空或缺失表示按 id 派生——老设置里没有这一项，
   * 后端存的时候也会按空串落盘。
   */
  avatar?: string;
  /** 一句话说明什么任务适合派给它，判官据此选人。 */
  description: string;
  /** 执行用的应用 id（claude / codex / ...）。 */
  appId: string;
  /** 角色提示词，拼在任务说明之前。 */
  prompt: string;
  /** 会话级模型覆盖。空 = 跟随应用。 */
  model: string;
  /** 追加给 CLI 的参数；启动必需的参数由 phi 自动附加，不能在这里覆盖。 */
  arguments: string[];
  /** 它负责的结果：接这类活要交出什么。 */
  outcome: string;
  /** 负责边界：什么不接。 */
  boundary: string;
  /** 动手前必须先问用户的情况。 */
  askUserWhen: string[];
  /** 执行步骤，按顺序。 */
  steps: string[];
  /** 必须遵守的约束。 */
  constraints: string[];
  /** 怎样才算完成。 */
  completion: AgentCompletion;
  /** 是否在左侧栏 Bots 区块常驻展示（默认 true）。 */
  pinned?: boolean;
  /** 新建单 Bot 对话时可选默认挂载的工作区根路径（null = 全局未挂载）。 */
  defaultWorkspace?: string | null;
  /** Bot 级连接器权限：null/未设置 = 继承全部已连接；[] = 禁用全部；非空 = 仅允许清单内连接器。 */
  allowedConnectorIds?: string[] | null;
  /** 对话输入框显式指定的模型覆盖（null/未设置 = 跟随底层引擎默认）。 */
  chatModel?: string | null;
  reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max" | null;
  /** 层级协作上报权限硬策略：是否允许直接向用户发起 Needs You（默认 true）。 */
  canEscalateToUser?: boolean;
  /** 直答模式（I-084）：为 true 时跳过委派与建卡，直接在对话中秒回。 */
  directReplyOnly?: boolean;
  /** Bot 级技能权限（I-041）：null/未设置 = 继承全部；[] = 禁用全部；非空 = 仅允许清单内技能。 */
  allowedSkillIds?: string[] | null;
}

/** 「指派」/「指派并开工」的结果。 */
export interface AgentAssignResult {
  assignees: string[];
  /** 是否真的起了进程；影子模式与只指派时为 false。 */
  started: boolean;
  /** 只落了指派时说明原因（如影子模式）。 */
  detail: string | null;
}

/** 工作室的一轮发言。 */
export interface AgentStudioTurn {
  role: "user" | "router";
  text: string;
}

export interface AgentStudioReply {
  reply: string;
  /** 这一轮产出的草稿；模型没给或给歪了时为 null。 */
  draft: RouterAgent | null;
}

/** 调度器提议：近 14 天同类活反复派给同一应用，但还没有对应智能体。 */
export interface AgentSuggestion {
  name: string;
  appId: string;
  summary: string;
  steps: string[];
  evidence: string[];
  completed: number;
}

/** 运行态。与看板列（markdown 里的 status）是两件事，不要互相推导。 */
export type RouterRunState =
  | "idle"
  | "queued"
  | "dispatched"
  | "working"
  | "done"
  | "failed"
  | "needs-you"
  | "paused";

export interface RouterSettings {
  /** 总开关。关闭时 tick 直接空跑。 */
  enabled: boolean;
  /** 影子模式：照常判断与记账，但不派发。第一次开自动调度建议先跑一段。 */
  shadow: boolean;
  /** 哪一列的卡片会被派发。 */
  triggerStatus: string;
  concurrency: number;
  dispatchesPerTick: number;
  dispatchesPerDay: number;
  judgeCallsPerDay: number;
  attentionThreshold: number;
  /** 允许被派发的智能体 id，顺序即优先级（第一个是默认）。 */
  workerApps: string[];
  /** 可被派发的智能体定义。为空时旧配置里的 workerApps 按应用 id 解释。 */
  agents: RouterAgent[];
  /** Router 自己的头像键；空 = 按固定 id 派生一张。它只管显示，不参与派发。 */
  routerAvatar: string;
  maxAttempts: number;
  /** 一次运行最多跑多久（秒），超过就当作卡死：停掉并按失败重派。0 表示不设上限。 */
  stallSeconds: number;
  /** 巡检节拍（秒）：多久看一次看板、收尾一次已结束的 worker。 */
  monitorIntervalSeconds: number;
  /** 「等你看」多久没人处理就按原卡片自动继续（秒）。0 表示一直等。 */
  needsYouSeconds: number;
  /** 退出码 0 且卡片被改过才判完成；关掉之后一律转人工确认。 */
  trustExitZero: boolean;
  /** 每个运行开一份 git 工作树（R-WT）。关掉就是旧行为：worker 直接在用户工作区里跑。 */
  worktreeEnabled: boolean;
  /** 成功的运行保留工作树与分支多少天。0 表示不自动清。 */
  worktreeKeepDays: number;
  /** 失败 / 超时 / 取消时是否连分支一起删。 */
  worktreeDeleteBranchOnFailure: boolean;
  leaseSeconds: number;
  cooldownSeconds: number;
  judgeModel: string;
  /** 后台自动化单轮 episode 步数上限（I-001，null = 默认）。 */
  episodeMaxSteps?: number | null;
  /** 后台自动化日费用熔断阈值（USD，I-001，null 或 <= 0 = 不启用）。 */
  dailyCostBudgetUsd?: number | null;
  /** worker 后端（R-LF-1）：`auto` / `zellij` / `terminal`。 */
  workerBackend: string;
  /** 让智能体反向驱动 phi（R-CT）。关闭时本地端口根本不会监听。 */
  controlEnabled: boolean;
  controlPort: number;
  /** 控制面令牌：为空时后端生成一个并落盘。界面上只读展示，不必手填。 */
  controlToken: string;
  /** 单个智能体在一次运行内的写操作上限（R-CT-6）。0 表示不限。 */
  controlWriteLimit: number;
  /** 每个智能体在这个仓库里的长期记忆（R-MEM）。 */
  memoryEnabled: boolean;
  /** `memory.md` 的字符上限，超出时最旧的归档。0 表示不注入。 */
  memoryLimitChars: number;
  /** 事件触发源（R-EV）。 */
  eventTriggers: EventTrigger[];
  /** webhook 共享密钥：为空时 `/events/webhook` 直接拒绝。 */
  eventWebhookSecret: string;
  /** 调度器自己用的模型。空 = 不用模型，只按确定性规则判断；
   * 非空时是网关认得的模型名（界面给的是路由组别名 `group/<组名>`）。 */
  episodeModel: string;
}

export interface RouterTaskRun {
  taskId: string;
  root: string;
  state: RouterRunState;
  workerApp: string | null;
  /** 派发那一刻的智能体快照：改配置或删智能体都不改历史。 */
  agentId: string | null;
  agentName: string | null;
  agentModel: string | null;
  sessionId: string | null;
  attempts: number;
  /** 最后一次的说明：问题、失败原因或收尾结论。 */
  detail: string | null;
  cardFingerprint: string | null;
  /** 这条记录来自影子模式：只记「本来会派谁」，没有真的派发 */
  shadow: boolean;
  /** 实际干活的后端（`zellij` / `terminal`）；没派发时为空。 */
  backend: string | null;
  /** 这一轮的开始/结束时刻：重派会重置，所以耗时只算当前一轮。 */
  startedAt: number | null;
  endedAt: number | null;
  /** worker 自己的退出码。拿不到就是 null，后端不补 0。 */
  exitCode: number | null;
  /** worker 报的验证记录；未报告为 null。 */
  evidence: RunEvidence | null;
  updatedAt: number;
}

/** 一个事件触发源（R-EV-1）。 */
export interface EventTrigger {
  id: string;
  /** 哪个仓库（工作区根目录的绝对路径）。 */
  root: string;
  /** `pr-checks` / `pr-review` / `webhook`。 */
  kind: string;
  enabled: boolean;
  /** `owner/name`；为空时从 git remote 推断。 */
  repo: string;
  /** 分支前缀；支持 `feature/*`。为空表示任意分支。 */
  branch: string;
  labels: string[];
  status: string;
  agent: string;
  /** 标题 / 正文模板，支持 `{{number}}` `{{title}}` `{{branch}}` `{{url}}` `{{reason}}`。 */
  title: string;
  body: string;
  /** 去重窗口（分钟）：同一件事在窗口内只建一张卡。 */
  dedupeMinutes: number;
  /** 前置条件：卡片/PR 上必须有的标签。 */
  requireLabels: string[];
}

/** 一条行级批注（R-RV-3）。 */
export interface ReviewNote {
  id: string;
  root: string;
  taskId: string;
  file: string;
  /** 0 表示整文件。 */
  line: number;
  side: "new" | "old";
  text: string;
  createdAt: number;
  updatedAt: number;
  /** 已经发回智能体；已发的不再重复发。 */
  sent: boolean;
}

/** worker 报的一条验证记录（R-RV-2）。 */
export interface VerifyCommand {
  command: string;
  /** `pass` / `fail` / `unknown`。认不出来就是 unknown，不猜成通过。 */
  status: string;
  note: string;
}

/** 这次运行验了什么。`reported=false` 就是「未运行」。 */
export interface RunEvidence {
  reported: boolean;
  commands: VerifyCommand[];
}

export interface ReviewAcceptance {
  text: string;
  done: boolean;
}

/** 审阅队列里的一项（R-RV-5）。 */
export interface RepairTarget {
  root: string;
  taskId: string;
  sessionId: string;
  updatedAt: number;
  head: string;
}
export interface PrReport {
  number: number;
  state: "OPEN" | "CLOSED" | "MERGED";
  pending: number;
  findings: Array<{
    id: string;
    label: string;
    thread: boolean;
    blocked: boolean;
  }>;
}
export type ReviewVersion = {
  updatedAt: number;
  fingerprint: string;
  unsentNotes: number;
};

export interface ReviewItem {
  prNumber?: number | null;
  fingerprint: string;
  repairHead?: string | null;
  root: string;
  taskId: string;
  title: string;
  status: string;
  state: RouterRunState;
  detail: string | null;
  agentName: string | null;
  sessionId: string | null;
  updatedAt: number;
  durationMs: number | null;
  exitCode: number | null;
  evidence: RunEvidence | null;
  acceptance: ReviewAcceptance[];
  files: number;
  added: number;
  deleted: number;
  diffNote: string | null;
  notes: number;
  unsentNotes: number;
  /** 任务分支名；存在有效工作树时才非空，用于交付合入或提 PR。 */
  branch?: string | null;
}

/** 工作树内单个文件的只读上下文视图（G4）。 */
export interface WorktreeFileView {
  path: string;
  startLine: number;
  totalLines: number;
  lines: string[];
  truncated: boolean;
  binary: boolean;
}

/** 审阅交付模式（G3）。 */
export type DeliverMode = "merge" | "squash" | "pr";

/** 一次交付的结果（G3）。 */
export interface DeliverResult {
  mode: DeliverMode | string;
  branch: string;
  targetBranch: string | null;
  commit: string | null;
  prUrl: string | null;
  /** Full source commit pinned by the delivering host (absent on older hosts). */
  sourceCommit?: string;
  worktreeCleaned: boolean;
}

/** 审阅交付前自动生成的提交说明与 PR 描述草稿。 */
export interface DeliveryDraft {
  commitMessage: string;
  prTitle: string;
  prBody: string;
  inferredType: string;
  filesChanged: number;
  added: number;
  deleted: number;
}

export interface ArenaCandidateSpec {
  candidateId: string;
  agentId: string;
  model: string;
}

export interface ArenaCandidateRecord {
  candidateId: string;
  agentId: string;
  model: string;
  worktree: string;
  branch: string;
  base: string;
  status: string;
  estimatedCostUsd: number | null;
  durationMs: number | null;
  exitCode: number | null;
  summary: string | null;
}

export interface ArenaSession {
  taskId: string;
  root: string;
  cardFile: string;
  createdAt: number;
  winnerId: string | null;
  candidates: ArenaCandidateRecord[];
}

export interface ArenaCandidateView {
  candidate: ArenaCandidateRecord;
  diff: RunDiff;
}

export interface ArenaComparison {
  session: ArenaSession;
  candidates: ArenaCandidateView[];
}

export interface ArenaPickResult {
  winnerId: string;
  winnerBranch: string;
  winnerWorktree: string;
  winnerBase: string;
  cleanedLosers: string[];
}

/** 一个智能体在这个仓库里的记忆（R-MEM）。 */
export interface AgentMemory {
  persona: string;
  memory: string;
  /** 归档里的字符数：说明「旧的条目被挤到归档了」。 */
  archiveChars: number;
  dir: string;
}

/** 事件日志的一行（R-EV）：外部事件处理成了什么。 */
export interface EventRecord {
  root: string;
  triggerId: string;
  kind: string;
  fingerprint: string;
  taskId: string | null;
  /** `created` / `reused` / `duplicate` / `skipped:...` / `failed:...`。 */
  detail: string | null;
  at: number;
}

/** 控制面的一笔调用（R-CT-3）：这张卡是哪个智能体改的。 */
export interface ControlAuditEntry {
  root: string | null;
  taskId: string | null;
  callerKind: string;
  callerId: string;
  tool: string;
  summary: string;
  ok: boolean;
  error: string | null;
  at: number;
}

/** 人工确认：继续排队、确认完成或暂停；后端校验运行版本和卡片指纹。 */
export type RouterHumanDecision = "continue" | "complete" | "pause";

export type RouterAction = "dispatch" | "ask" | "skip";

export interface RouterDecision {
  taskId: string;
  action: RouterAction;
  appId?: string;
  reason?: string;
  question?: string;
}

export interface RouterFiltered {
  taskId: string;
  reason: string;
}

export interface RouterTrace {
  id: string;
  root: string | null;
  createdAt: number;
  trigger: string;
  candidates: number;
  narrowed: boolean;
  degraded: string[];
  decisions: RouterDecision[];
  judgeCalls: number;
  durationMs: number;
  unfinished: boolean;
  shadow: boolean;
}

export interface RouterTickReport {
  traceId: string;
  at: number;
  trigger: string;
  /** 空跑原因：disabled / no-tasks / no-candidates / dispatch-quota-used / concurrency-full / no-capacity */
  skipped: string | null;
  scanned: number;
  candidates: number;
  filtered: RouterFiltered[];
  narrowed: boolean;
  degraded: string[];
  decisions: RouterDecision[];
  dispatched: string[];
  needsYou: string[];
  judgeCalls: number;
  durationMs: number;
  shadow: boolean;
}

export interface RouterQuotaUsage {
  dispatches: number;
  judgeCalls: number;
}

export interface RouterStatus {
  settings: RouterSettings;
  runs: RouterTaskRun[];
  traces: RouterTrace[];
  today: RouterQuotaUsage;
}

/** 规划 DAG 的节点。`plan_task` 的产物，规则版 episode 目前不拆任务。 */
export interface RouterPlanNode {
  taskId: string;
  nodeId: string;
  title: string;
  workerApp: string | null;
  dependsOn: string[];
  state: string;
}

/**
 * 「打开 worker 的终端」的结果。
 *
 * 两个后端说法不同：托管终端的 worker 本身就是 phi 的一个会话，直接交回 id；
 * 跑在 zellij 里的 worker 不在终端表里，后端会现开一个查看器窗格挂上去。
 * `appId` 是应该切到哪个应用页签（就是 worker 自己那个 CLI）。
 */
export interface OpenedWorker {
  sessionId: string;
  appId: string;
}

/** 一个 worker 自己的状态；`unknown` 是「查不到」，不能当成「还在跑」。 */
export interface WorkerSnapshot {
  state: "alive" | "exited" | "unknown";
  exitCode: number | null;
}

/** 智能体编辑器里能选的执行模型。 */
export interface AgentModelChoices {
  /** 现在可以按会话指定的模型 id；带 Stack 前缀的 id 由网关落到具体那家。 */
  models: string[];
  /** 这个应用支不支持按会话指定模型（`--model` / `-m`）。 */
  overridable: boolean;
}

/** 一次运行改动的一个文件。 */
export interface RunDiffFile {
  path: string;
  added: number;
  deleted: number;
  /** 新增但还没被 git 跟踪：`git diff` 看不到，后端单独补的。 */
  untracked: boolean;
}

/**
 * 一次运行相对**基线提交**的改动（R-RV）。
 *
 * `note` 为空才有东西可看；否则它说明为什么没有：
 * `no-worktree`（这次运行没有独立工作树）、`no-base`（没记下基线提交）、
 * `empty`（树里没有任何改动）、`git-failed:...`。
 */
export interface RunDiff {
  base: string | null;
  files: RunDiffFile[];
  patch: string;
  added: number;
  deleted: number;
  truncated: boolean;
  note: string | null;
}

export const superAgentApi = {
  settings: () => invoke<RouterSettings>("router_settings"),
  /**
   * 某个应用现在可以按会话指定的模型；不支持的应用 `overridable` 为 false，
   * 前端把下拉置灰，不展示一个兼现不了的选项。
   */
  agentModels: (appId: string) =>
    invoke<AgentModelChoices>("router_agent_models", { appId }),
  saveSettings: (settings: RouterSettings) =>
    invoke<RouterSettings>("router_save_settings", { settings }),
  status: () => invoke<RouterStatus>("router_status"),
  /** 手动跑一次 tick，行为与定时 tick 一致（同样的开关、配额、影子模式）。 */
  tick: (trigger?: string) =>
    invoke<RouterTickReport>("router_tick", { trigger: trigger ?? null }),
  plan: (taskId: string) => invoke<RouterPlanNode[]>("router_plan", { taskId }),
  /** 这次运行改了什么：只给仓库与卡号，工作树与基线都在卡片里。 */
  runDiff: (root: string, taskId: string) =>
    invoke<RunDiff>("router_run_diff", { root, taskId }),
  /** 读取工作树内单个文件的只读上下文（G4）。 */
  reviewFile: (
    root: string,
    taskId: string,
    path: string,
    startLine?: number,
    lineCount?: number,
  ) =>
    invoke<WorktreeFileView>("router_review_file", {
      root,
      taskId,
      path,
      startLine: startLine ?? null,
      lineCount: lineCount ?? null,
    }),
  /**
   * 手动「开始会话」要交给 CLI 的参数：与自动派发同一句指令，且已由 Rust 侧转义。
   * 前端不自己拼任务描述，否则两条入口的说法迟早会分叉。
   */
  sessionArguments: (root: string, taskId: string) =>
    invoke<string>("task_session_arguments", { root, taskId }),
  pause: (root: string, taskId: string) =>
    invoke<void>("router_pause_task", { root, taskId }),
  resume: (root: string, taskId: string) =>
    invoke<void>("router_resume_task", { root, taskId }),
  resolve: (
    root: string,
    taskId: string,
    decision: RouterHumanDecision,
    expectedUpdatedAt: number,
    fingerprint: string,
  ) =>
    invoke<void>("router_resolve_task", {
      root,
      taskId,
      decision,
      expectedUpdatedAt,
      fingerprint,
    }),
  /** 立刻开始：跳过冷却与配额，仍受 worker 白名单与租约约束。 */
  start: (root: string, taskId: string) =>
    invoke<void>("router_start_task", { root, taskId }),
  /**
   * 指派（可选立即开工）。
   *
   * `agentId` 为 null 是清掉指派。`start` 才是第二个动作「指派并开工」：
   * 拖放只做指派，改归属与授权起跑是两件事。
   */
  assign: (
    root: string,
    taskId: string,
    agentId: string | null,
    start: boolean,
    fingerprint: string,
  ) =>
    invoke<AgentAssignResult>("router_assign_task", {
      root,
      taskId,
      agentId,
      start,
      fingerprint,
    }),
  /** 工作室一轮对话：只产出可编辑草稿，保存仍要人点。 */
  /**
   * 工作室的一轮对话。
   *
   * `current` 是右栏此刻那一版：模型据此接着改，而不是只凭对话记忆重写一遍。
   */
  agentDraft: (
    appId: string,
    history: AgentStudioTurn[],
    message: string,
    current: RouterAgent | null,
  ) =>
    invoke<AgentStudioReply>("router_agent_draft", {
      appId,
      history,
      message,
      current,
    }),
  /**
   * 调度器提议：只提议，不落库。
   *
   * 看板不再展示这条提议（它占着头条位置、又经常对不上人正在做的事），
   * 后端能力保留，将来要挪到设置里或改成按需触发时直接用这里。
   */
  agentSuggestions: () => invoke<AgentSuggestion[]>("router_agent_suggestions"),
  /**
   * 打开这次运行的 worker。
   *
   * 关掉打开的终端只是断开查看：worker 跑在 zellij 里，不会跟着退出。
   */
  openWorker: (root: string, taskId: string) =>
    invoke<OpenedWorker>("task_open_worker", { root, taskId }),
  /** 绑定看板任务与其发起会话，供任务终态自动回流汇报。 */
  linkOriginThread: (root: string, taskId: string, threadId: string) =>
    invoke<void>("task_link_origin_thread", { root, taskId, threadId }),
  /** 在指定会话线程写入一条持久化任务卡片消息并广播刷新。 */
  postTaskCard: (threadId: string, content: string, senderName?: string) =>
    invoke<unknown>("bot_post_task_card", {
      threadId,
      content,
      senderName: senderName ?? null,
    }),
  /**
   * 查一个 worker 自己的状态。
   *
   * 查看器窗格自己会一直开着（它是 zellij 客户端），所以它活着不能当任务在跑。
   */
  workerState: (sessionId: string) =>
    invoke<WorkerSnapshot>("router_worker_state", { sessionId }),
  /** 强制结束（R-LF-4）：连不上 worker 也要收尾，并把工作树清掉。 */
  forceEnd: (root: string, taskId: string) =>
    invoke<void>("router_force_end_task", { root, taskId }),
  /** 批量调度动作（百人并发减负）：返回成功数与逐项失败清单。 */
  batchAction: (
    items: Array<{ root: string; taskId: string; expected?: ReviewVersion }>,
    action: "pause" | "requeue" | "accept" | "assign",
    agentId?: string | null,
  ) =>
    invoke<{
      okCount: number;
      failed: Array<{ root: string; taskId: string; error: string }>;
    }>("router_batch_action", {
      items,
      action,
      agentId: agentId ?? null,
    }),
  /** 审阅队列（R-RV-5）。 */
  repairCheck: (request: RepairTarget & { check: number }) =>
    invoke<void>("router_repair_check", { request }),
  prFindings: (target: RepairTarget) =>
    invoke<PrReport>("router_pr_findings", { target }),
  repairPr: (
    target: RepairTarget,
    selection: { id: string; number: number; context?: string },
  ) => invoke<void>("router_repair_pr", { target, selection }),
  reviewQueue: () => invoke<ReviewItem[]>("router_review_queue"),
  reviewNotes: (root: string, taskId: string) =>
    invoke<ReviewNote[]>("router_review_notes", { root, taskId }),
  addReviewNote: (
    root: string,
    taskId: string,
    file: string,
    line: number,
    side: "new" | "old",
    text: string,
  ) =>
    invoke<ReviewNote>("router_review_note_add", {
      root,
      taskId,
      file,
      line,
      side,
      text,
    }),
  updateReviewNote: (root: string, taskId: string, id: string, text: string) =>
    invoke<ReviewNote>("router_review_note_update", { root, taskId, id, text }),
  deleteReviewNote: (root: string, taskId: string, id: string) =>
    invoke<void>("router_review_note_delete", { root, taskId, id }),
  /** 在审阅队列里直接收下 / 退回 / 挂起（R-RV-5）。 */
  resolveReview: (
    root: string,
    taskId: string,
    action: "accept" | "reject" | "park",
    expected: ReviewVersion,
  ) =>
    invoke<void>("router_review_resolve", { root, taskId, action, expected }),
  /** 基于 RunDiff、卡片目标与验收标准自动起草提交说明与 PR 描述。 */
  draftDelivery: (root: string, taskId: string) =>
    invoke<DeliveryDraft>("router_review_draft_delivery", { root, taskId }),
  /** 启动同卡多模型竞技场，并行创建隔离候选工作树。 */
  arenaStart: (
    root: string,
    taskId: string,
    candidates: ArenaCandidateSpec[],
  ) => invoke<ArenaSession>("router_arena_start", { root, taskId, candidates }),
  /** 读取同卡竞技场的并排 Diff / 成本对比视图。 */
  arenaCompare: (root: string, taskId: string) =>
    invoke<ArenaComparison | null>("router_arena_compare", { root, taskId }),
  /** 采纳竞技场胜出方案并清理落选工作树与分支。 */
  arenaPick: (root: string, taskId: string, winnerId: string) =>
    invoke<ArenaPickResult>("router_arena_pick", { root, taskId, winnerId }),
  /** 在审阅队列里直接交付分支：本地合入 / 压缩合入 / 推送并建 PR（G3）。 */
  practiceProject: () => invoke<string>("router_practice_project"),
  pendingDeliveries: () =>
    invoke<[string, string, string][]>("router_review_pending"),
  retryWriteback: (root: string, taskId: string) =>
    invoke<void>("router_review_writeback", { root, taskId }),
  deliverReview: (
    root: string,
    taskId: string,
    mode: DeliverMode,
    commitMessage?: string,
    cleanupWorktree?: boolean,
    prTitle?: string,
    prBody?: string,
  ) =>
    invoke<DeliverResult>("router_review_deliver", {
      root,
      taskId,
      mode,
      commitMessage: commitMessage ?? null,
      cleanupWorktree: cleanupWorktree ?? null,
      prTitle: prTitle ?? null,
      prBody: prBody ?? null,
    }),
  /** 把未发出的批注写回卡片并让这张卡重新排一次（R-RV-4）。 */
  sendReview: (
    root: string,
    taskId: string,
    route: "requeue" | "resume" | "rework" = "requeue",
  ) => invoke<number>("router_review_send", { root, taskId, route }),
  /** 一个智能体在这个仓库里的记忆。 */
  agentMemory: (root: string, agentId: string) =>
    invoke<AgentMemory>("router_agent_memory", { root, agentId }),
  saveAgentMemory: (
    root: string,
    agentId: string,
    persona: string,
    memory: string,
  ) =>
    invoke<void>("router_save_agent_memory", {
      root,
      agentId,
      persona,
      memory,
    }),
  /** 最近的事件处理记录。 */
  eventLog: (limit?: number) =>
    invoke<EventRecord[]>("router_event_log", { limit: limit ?? null }),
  /** 这张卡被谁改过（控制面审计）。 */
  taskAudit: (root: string, taskId: string, limit?: number) =>
    invoke<ControlAuditEntry[]>("control_task_audit", {
      root,
      taskId,
      limit: limit ?? null,
    }),
  /** 扫描工作区 `.worktrees/` 磁盘占用与状态（I-005 / I-033 TTL 缓存防风暴）。 */
  worktreeUsage: (root: string) =>
    cachedWorktreeCall(`usage:${root}`, () =>
      invoke<WorktreeUsage[]>("router_worktree_usage", { root }),
    ),
  /** 安全清理过期且干净的 `phi/` 工作树（I-005）。 */
  worktreeCleanup: async (
    root: string,
    keepNames?: string[],
    deleteDirty = false,
  ) => {
    invalidateWorktreeCache(root);
    return invoke<WorktreeCleanupReport>("router_worktree_cleanup", {
      root,
      keepNames: keepNames ?? null,
      deleteDirty,
    });
  },
  /** 检测并行工作树的同文件碰撞（I-024 / I-033）。 */
  worktreeOverlaps: (root: string) =>
    cachedWorktreeCall(`overlaps:${root}`, () =>
      invoke<WorktreeOverlap[]>("router_worktree_overlaps", { root }),
    ),
  worktreeBehind: (root: string) =>
    cachedWorktreeCall(`behind:${root}`, () =>
      invoke<number | null>("router_worktree_behind", { root }),
    ),
  worktreeBranches: (root: string) =>
    cachedWorktreeCall(`branches:${root}`, () =>
      invoke<string[]>("router_worktree_branches", { root }),
    ),
  worktreeCreateFromBranch: async (
    root: string,
    branch: string,
    name: string,
  ) => {
    invalidateWorktreeCache(root);
    return invoke<string>("router_worktree_create_from_branch", {
      root,
      branch,
      name,
    });
  },
  worktreeCheckpointCreate: async (root: string, label: string) => {
    invalidateWorktreeCache(root);
    return invoke<string>("router_worktree_checkpoint_create", { root, label });
  },
  worktreeCheckpoints: (root: string) =>
    invoke<Array<[string, string]>>("router_worktree_checkpoints", { root }),
  worktreeCheckpointRestore: (root: string, oid: string) =>
    invoke<void>("router_worktree_checkpoint_restore", { root, oid }),
};

const WORKTREE_CACHE_TTL_MS = 4000;
const worktreeValueCache = new Map<
  string,
  { expiresAt: number; value: unknown }
>();
const worktreeInFlight = new Map<string, Promise<unknown>>();

function cachedWorktreeCall<T>(
  key: string,
  loader: () => Promise<T>,
): Promise<T> {
  const now = Date.now();
  const hit = worktreeValueCache.get(key);
  if (hit && hit.expiresAt > now) {
    return Promise.resolve(hit.value as T);
  }
  const pending = worktreeInFlight.get(key);
  if (pending) return pending as Promise<T>;
  const promise = loader()
    .then((value) => {
      worktreeValueCache.set(key, {
        expiresAt: Date.now() + WORKTREE_CACHE_TTL_MS,
        value,
      });
      return value;
    })
    .finally(() => {
      worktreeInFlight.delete(key);
    });
  worktreeInFlight.set(key, promise);
  return promise;
}

function invalidateWorktreeCache(root: string): void {
  const suffix = `:${root}`;
  for (const key of Array.from(worktreeValueCache.keys())) {
    if (key.endsWith(suffix)) worktreeValueCache.delete(key);
  }
}

/** 并行工作树同文件碰撞条目（I-024）。 */
export interface WorktreeOverlap {
  file: string;
  worktrees: string[];
}

/** 单棵工作树的磁盘占用快照（I-005）。 */
export interface WorktreeUsage {
  name: string;
  path: string;
  branch: string | null;
  sizeBytes: number;
  dirty: boolean;
}

/** 清理过期工作树后的汇总报告（I-005）。 */
export interface WorktreeCleanupReport {
  removed: string[];
  skippedActive: string[];
  skippedDirty: string[];
  skippedForeign: string[];
  reclaimedBytes: number;
  errors: string[];
}
