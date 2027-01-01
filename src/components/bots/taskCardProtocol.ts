/**
 * 会话内嵌任务卡片协议（持久化在 `bot_messages.content` 中，无需改动表结构）。
 *
 * - `[[PHI_TASK_CARD:{...}]]`：发任务时写入的活任务卡（实时同步状态，可打开终端 / 暂停 / 重试 / 看详情）。
 * - `[[PHI_TASK_RESULT:{...}]]`：任务终态自动回流到发起会话的完成汇报卡（渲染 `## 结果` 与 `## 产物`）。
 */

export interface InlineTaskCard {
  kind: "board" | "spec";
  root?: string | null;
  taskId?: string | null;
  specId?: string | null;
  title: string;
  assignee?: string | null;
  triggerKind?: "once" | "timer" | "signal";
  pattern?: "solo" | "arena" | "relay";
}

export interface InlineTaskArtifact {
  label: string;
  path: string;
}

export interface InlineTaskResult {
  root: string;
  taskId: string;
  title: string;
  state: "done" | "needs-you" | "failed" | string;
  outcome: string;
  artifacts: InlineTaskArtifact[];
  detail?: string | null;
  attempts?: number | null;
  durationMs?: number | null;
  workerApp?: string | null;
}

const TASK_CARD_PREFIX = "[[PHI_TASK_CARD:";
const TASK_RESULT_PREFIX = "[[PHI_TASK_RESULT:";
const SUFFIX = "]]";

export function formatTaskCardMessage(card: InlineTaskCard): string {
  return `${TASK_CARD_PREFIX}${JSON.stringify(card)}${SUFFIX}`;
}

export function formatTaskResultMessage(result: InlineTaskResult): string {
  return `${TASK_RESULT_PREFIX}${JSON.stringify(result)}${SUFFIX}`;
}

export function parseTaskCardMessage(content: string): InlineTaskCard | null {
  const trimmed = content.trim();
  if (!trimmed.startsWith(TASK_CARD_PREFIX) || !trimmed.endsWith(SUFFIX)) {
    return null;
  }
  const raw = trimmed.slice(TASK_CARD_PREFIX.length, -SUFFIX.length);
  try {
    const parsed = JSON.parse(raw) as Partial<InlineTaskCard>;
    if (!parsed || typeof parsed !== "object" || !parsed.title) return null;
    if (parsed.kind !== "board" && parsed.kind !== "spec") return null;
    return {
      kind: parsed.kind,
      root: parsed.root ?? null,
      taskId: parsed.taskId ?? null,
      specId: parsed.specId ?? null,
      title: String(parsed.title),
      assignee: parsed.assignee ?? null,
      triggerKind: parsed.triggerKind,
      pattern: parsed.pattern,
    };
  } catch {
    return null;
  }
}

export function parseTaskResultMessage(
  content: string,
): InlineTaskResult | null {
  const trimmed = content.trim();
  if (!trimmed.startsWith(TASK_RESULT_PREFIX) || !trimmed.endsWith(SUFFIX)) {
    return null;
  }
  const raw = trimmed.slice(TASK_RESULT_PREFIX.length, -SUFFIX.length);
  try {
    const parsed = JSON.parse(raw) as Partial<InlineTaskResult>;
    if (!parsed || typeof parsed !== "object" || !parsed.taskId) return null;
    return {
      root: String(parsed.root ?? ""),
      taskId: String(parsed.taskId),
      title: String(parsed.title ?? parsed.taskId),
      state: String(parsed.state ?? "done"),
      outcome: String(parsed.outcome ?? ""),
      artifacts: Array.isArray(parsed.artifacts)
        ? parsed.artifacts
            .filter(
              (a): a is InlineTaskArtifact =>
                Boolean(a) && typeof a.path === "string",
            )
            .map((a) => ({
              label: String(a.label || a.path.trim()),
              path: a.path.trim(),
            }))
        : [],
      detail: parsed.detail ?? null,
      attempts: parsed.attempts ?? null,
      durationMs: parsed.durationMs ?? null,
      workerApp: parsed.workerApp ?? null,
    };
  } catch {
    return null;
  }
}

export function formatTaskCardDuration(ms?: number | null): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}
