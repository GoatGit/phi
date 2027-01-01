/**
 * 可命名复用的 Agent 预设（I-043）与最新通知直达目标记录（I-053）。
 */

export interface AgentPreset {
  id: string;
  name: string;
  engine: string;
  model?: string | null;
  reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max" | null;
  description?: string;
}

export const DEFAULT_AGENT_PRESETS: AgentPreset[] = [
  {
    id: "general",
    name: "通用助手",
    engine: "claude",
    model: null,
    reasoningEffort: "medium",
    description: "日常问答、代码改动与综合任务",
  },
  {
    id: "reviewer",
    name: "代码审查员",
    engine: "codex",
    model: null,
    reasoningEffort: "high",
    description: "聚焦边界条件、安全与回归风险审查",
  },
  {
    id: "researcher",
    name: "深度调研员",
    engine: "antigravity",
    model: null,
    reasoningEffort: "high",
    description: "跨文档检索、对比分析与方案归纳",
  },
];

const PRESETS_STORAGE_KEY = "phi:agent-presets:v1";

export function loadAgentPresets(): AgentPreset[] {
  try {
    const raw = localStorage.getItem(PRESETS_STORAGE_KEY);
    if (!raw) return [...DEFAULT_AGENT_PRESETS];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return [...DEFAULT_AGENT_PRESETS];
    }
    return parsed.filter(
      (item): item is AgentPreset =>
        Boolean(item) &&
        typeof item.id === "string" &&
        typeof item.name === "string" &&
        typeof item.engine === "string",
    );
  } catch {
    return [...DEFAULT_AGENT_PRESETS];
  }
}

export function upsertAgentPreset(
  presets: AgentPreset[],
  preset: AgentPreset,
): AgentPreset[] {
  const cleanId = preset.id.trim();
  const cleanName = preset.name.trim();
  const cleanEngine = preset.engine.trim();
  if (!cleanId || !cleanName || !cleanEngine) return presets;
  const normalized: AgentPreset = {
    ...preset,
    id: cleanId,
    name: cleanName,
    engine: cleanEngine,
  };
  const exists = presets.some((p) => p.id === cleanId);
  const next = exists
    ? presets.map((p) => (p.id === cleanId ? normalized : p))
    : [...presets, normalized];
  try {
    localStorage.setItem(PRESETS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 忽略配额异常
  }
  return next;
}

export interface NotificationTarget {
  kind: "bot" | "group" | "workspace" | "review";
  id: string;
  threadId?: string | null;
  atMs: number;
}

let latestNotificationTarget: NotificationTarget | null = null;

export function recordLatestNotificationTarget(
  target: Omit<NotificationTarget, "atMs">,
  atMs = Date.now(),
): void {
  if (!target.id.trim()) return;
  latestNotificationTarget = { ...target, id: target.id.trim(), atMs };
}

export function getLatestNotificationTarget(): NotificationTarget | null {
  return latestNotificationTarget;
}

export function clearLatestNotificationTarget(): void {
  latestNotificationTarget = null;
}

const MCP_INTENT_KEYWORDS: Array<{ keywords: string[]; match: string[] }> = [
  {
    keywords: ["github", "pr", "issue", "仓库", "拉取请求"],
    match: ["github"],
  },
  { keywords: ["notion", "笔记", "知识库"], match: ["notion"] },
  { keywords: ["gmail", "邮件", "email", "inbox"], match: ["gmail", "email"] },
  { keywords: ["figma", "设计稿"], match: ["figma"] },
  { keywords: ["slack", "discord", "频道"], match: ["slack", "discord"] },
  { keywords: ["linear", "jira"], match: ["linear", "jira"] },
  {
    keywords: ["sqlite", "postgres", "数据库", "sql"],
    match: ["sqlite", "postgres", "mysql", "db"],
  },
];

/** 按草稿关键词轻量推荐已启用的 MCP 服务（I-018，纯本地零模型开销）。 */
export function suggestMcpToolsForDraft(
  draft: string,
  enabledServerNames: string[],
): string[] {
  const text = draft.trim().toLowerCase();
  if (!text || enabledServerNames.length === 0) return [];
  const wanted = new Set<string>();
  for (const rule of MCP_INTENT_KEYWORDS) {
    if (rule.keywords.some((kw) => text.includes(kw))) {
      for (const m of rule.match) wanted.add(m);
    }
  }
  if (wanted.size === 0) return [];
  return enabledServerNames
    .filter((name) => {
      const lower = name.toLowerCase();
      for (const m of wanted) {
        if (lower.includes(m)) return true;
      }
      return false;
    })
    .slice(0, 3);
}

/** 零权限 Bot 模板包（I-045）：导入/导出时强制剥离凭据、MCP、技能授权与工作区绑定。 */
export interface ZeroTrustBotTemplate {
  name: string;
  description: string;
  prompt: string;
  appId: string;
  reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max" | null;
}

const ALLOWED_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

export function sanitizeBotTemplate(raw: unknown): ZeroTrustBotTemplate | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const name =
    typeof obj.name === "string" ? obj.name.trim().slice(0, 120) : "";
  const prompt =
    typeof obj.prompt === "string" ? obj.prompt.trim().slice(0, 16_000) : "";
  if (!name || !prompt) return null;
  const description =
    typeof obj.description === "string"
      ? obj.description.trim().slice(0, 400)
      : "";
  const appId =
    typeof obj.appId === "string" && obj.appId.trim()
      ? obj.appId.trim().slice(0, 32)
      : "claude";
  const effort =
    typeof obj.reasoningEffort === "string" &&
    ALLOWED_EFFORTS.has(obj.reasoningEffort)
      ? (obj.reasoningEffort as ZeroTrustBotTemplate["reasoningEffort"])
      : null;
  return { name, description, prompt, appId, reasoningEffort: effort };
}

/** 按任务复杂度 4 档路由预设与异构交叉审阅选择（I-040）。 */
export type TaskComplexityTier = "light" | "daily" | "advanced" | "frontier";

export interface TierRoutingPreset {
  tier: TaskComplexityTier;
  label: string;
  reasoningEffort: "low" | "medium" | "high" | "xhigh";
  hint: string;
}

export const TIER_ROUTING_PRESETS: TierRoutingPreset[] = [
  {
    tier: "light",
    label: "轻量",
    reasoningEffort: "low",
    hint: "格式化、简单检索与小改动",
  },
  {
    tier: "daily",
    label: "日常",
    reasoningEffort: "medium",
    hint: "常规功能开发与单测编写",
  },
  {
    tier: "advanced",
    label: "进阶",
    reasoningEffort: "high",
    hint: "跨模块重构与复杂缺陷排查",
  },
  {
    tier: "frontier",
    label: "前沿",
    reasoningEffort: "xhigh",
    hint: "架构设计、安全审计与疑难根因",
  },
];

export function pickCrossReviewEngine(
  authorEngine: string,
  availableEngines: string[],
): string | null {
  const author = authorEngine.trim().toLowerCase();
  const candidate = availableEngines
    .map((e) => e.trim())
    .find((e) => e.length > 0 && e.toLowerCase() !== author);
  return candidate ?? null;
}
