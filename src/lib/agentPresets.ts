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
