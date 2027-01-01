import { invoke } from "@tauri-apps/api/core";

export type TaskPlanMode = "single" | "parallel" | "pipeline" | "recurring";
export type TaskPlanGate = "auto" | "group-approval";
export type TaskPlanScheduleKind = "interval" | "daily" | "once";

export interface TaskPlanSchedule {
  kind: TaskPlanScheduleKind | string;
  expr: string;
}

export interface TaskPlanStepDraft {
  key: string;
  title: string;
  description: string;
  assigneeBotId?: string | null;
  dependsOn: string[];
  acceptance: string[];
  sharedFiles: string[];
  gate: TaskPlanGate | string;
}

export interface TaskPlanDraft {
  id: string;
  title: string;
  summary: string;
  mode: TaskPlanMode | string;
  workspaceRoot?: string | null;
  threadId?: string | null;
  schedule?: TaskPlanSchedule | null;
  steps: TaskPlanStepDraft[];
}

export interface PreflightIssue {
  severity: "error" | "warning" | string;
  code: string;
  stepKey?: string | null;
  message: string;
}

export interface TaskPlanPreflightReport {
  ok: boolean;
  issues: PreflightIssue[];
}

export interface TaskPlanStepView {
  planId: string;
  stepKey: string;
  stepOrder: number;
  title: string;
  description: string;
  assigneeBotId?: string | null;
  dependsOn: string[];
  acceptance: string[];
  sharedFiles: string[];
  gate: TaskPlanGate | string;
  currentTaskId?: string | null;
  currentCycle: number;
  gateStatus: "none" | "awaiting" | "approved" | "rejected" | string;
  gateNote?: string | null;
  runState?: string | null;
}

export interface TaskPlanView {
  id: string;
  dedupeKey?: string | null;
  title: string;
  summary: string;
  mode: TaskPlanMode | string;
  root: string;
  threadId?: string | null;
  scheduleKind?: string | null;
  scheduleExpr?: string | null;
  status: "active" | "paused" | "completed" | "cancelled" | string;
  cycle: number;
  lastCycleAt?: number | null;
  nextCycleAt?: number | null;
  createdAt: number;
  updatedAt: number;
  steps: TaskPlanStepView[];
}

export interface ApplyTaskPlanResult {
  plan: TaskPlanView;
  alreadyApplied: boolean;
  createdTaskIds: string[];
  warnings: string[];
}

export interface InlinePlanGate {
  planId: string;
  planTitle: string;
  root: string;
  stepKey: string;
  stepTitle: string;
  taskId: string;
  cycle: number;
  outcome: string;
  artifacts: Array<{ label: string; path: string }>;
  nextStepTitles: string[];
}

export const taskPlanApi = {
  preflight: (plan: TaskPlanDraft) =>
    invoke<TaskPlanPreflightReport>("task_plan_preflight", { plan }),
  apply: (plan: TaskPlanDraft, sourceMessageId?: string | null) =>
    invoke<ApplyTaskPlanResult>("task_plan_apply", {
      plan,
      sourceMessageId: sourceMessageId ?? null,
    }),
  resolveGate: (
    planId: string,
    stepKey: string,
    action: "approve" | "reject" | "cancel-cycle",
    note?: string | null,
  ) =>
    invoke<TaskPlanView>("task_plan_resolve_gate", {
      planId,
      stepKey,
      action,
      note: note ?? null,
    }),
  list: (threadId?: string | null) =>
    invoke<TaskPlanView[]>("task_plan_list", {
      threadId: threadId ?? null,
    }),
  setStatus: (
    planId: string,
    status: "active" | "paused" | "cancelled" | "completed",
  ) => invoke<TaskPlanView>("task_plan_set_status", { planId, status }),
  updateSchedule: (planId: string, schedule: TaskPlanSchedule | null) =>
    invoke<TaskPlanView>("task_plan_update_schedule", { planId, schedule }),
  triggerCycle: (planId: string) =>
    invoke<TaskPlanView>("task_plan_trigger_cycle", { planId }),
};

const TASK_PLAN_START = "[[TASK_PLAN]]";
const TASK_PLAN_END = "[[/TASK_PLAN]]";
const PLAN_GATE_PREFIX = "[[PHI_PLAN_GATE:";

function unwrapCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(
    /^(`{3,}|~{3,})(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?\1$/i,
  );
  return match ? match[2].trim() : trimmed;
}

function fencedCodeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let fence: { ch: string; len: number } | null = null;
  let openStart: number | null = null;
  let offset = 0;
  for (const line of text.split(/\r?\n/)) {
    const lineStart = offset;
    offset += line.length;
    if (text.startsWith("\r\n", offset)) offset += 2;
    else if (text.startsWith("\n", offset)) offset += 1;

    const trimmed = line.trimStart();
    const first = trimmed[0];
    if (first === "`" || first === "~") {
      let run = 0;
      while (trimmed[run] === first) run += 1;
      if (run >= 3) {
        const rest = trimmed.slice(run);
        if (!fence) {
          if (first === "~" || !rest.includes("`")) {
            fence = { ch: first, len: run };
            openStart = lineStart;
          }
          continue;
        }
        if (fence.ch === first && run >= fence.len && rest.trim() === "") {
          if (openStart !== null) ranges.push([openStart, offset]);
          fence = null;
          openStart = null;
          continue;
        }
      }
    }
  }
  if (openStart !== null) ranges.push([openStart, text.length]);
  return ranges;
}

function parseRawTaskPlanJson(raw: string): TaskPlanDraft | null {
  const cleaned = unwrapCodeFence(raw);
  if (!cleaned) return null;
  try {
    const parsed = JSON.parse(cleaned) as Partial<TaskPlanDraft>;
    if (!parsed || typeof parsed !== "object") return null;
    const title = typeof parsed.title === "string" ? parsed.title.trim() : "";
    if (!title || !Array.isArray(parsed.steps)) return null;
    const steps: TaskPlanStepDraft[] = (
      parsed.steps as Array<Partial<TaskPlanStepDraft>>
    )
      .filter(
        (s): s is Partial<TaskPlanStepDraft> & { title: string } =>
          Boolean(s) &&
          typeof s === "object" &&
          typeof s.title === "string" &&
          s.title.trim().length > 0,
      )
      .slice(0, 12)
      .map((s, idx) => ({
        key:
          typeof s.key === "string" && s.key.trim()
            ? s.key.trim()
            : `s${idx + 1}`,
        title: s.title.trim(),
        description:
          typeof s.description === "string" ? s.description.trim() : "",
        assigneeBotId:
          typeof s.assigneeBotId === "string" && s.assigneeBotId.trim()
            ? s.assigneeBotId.trim()
            : null,
        dependsOn: Array.isArray(s.dependsOn)
          ? s.dependsOn.filter(
              (d): d is string => typeof d === "string" && d.trim().length > 0,
            )
          : [],
        acceptance: Array.isArray(s.acceptance)
          ? s.acceptance
              .filter((a): a is string => typeof a === "string")
              .map((a) => a.trim())
              .filter(Boolean)
          : [],
        sharedFiles: Array.isArray(s.sharedFiles)
          ? s.sharedFiles
              .filter((f): f is string => typeof f === "string")
              .map((f) => f.trim())
              .filter(Boolean)
          : [],
        gate: s.gate === "group-approval" ? "group-approval" : "auto",
      }));
    if (steps.length === 0) return null;
    const schedule =
      parsed.schedule &&
      typeof parsed.schedule === "object" &&
      typeof parsed.schedule.kind === "string" &&
      typeof parsed.schedule.expr === "string" &&
      parsed.schedule.expr.trim()
        ? {
            kind: parsed.schedule.kind.trim(),
            expr: parsed.schedule.expr.trim(),
          }
        : null;
    return {
      id:
        typeof parsed.id === "string" && parsed.id.trim()
          ? parsed.id.trim()
          : `plan-${Math.random().toString(36).slice(2, 10)}`,
      title,
      summary: typeof parsed.summary === "string" ? parsed.summary.trim() : "",
      mode:
        typeof parsed.mode === "string" && parsed.mode.trim()
          ? parsed.mode.trim()
          : schedule
            ? "recurring"
            : steps.length === 1
              ? "single"
              : "pipeline",
      workspaceRoot:
        typeof parsed.workspaceRoot === "string" && parsed.workspaceRoot.trim()
          ? parsed.workspaceRoot.trim()
          : null,
      threadId:
        typeof parsed.threadId === "string" && parsed.threadId.trim()
          ? parsed.threadId.trim()
          : null,
      schedule,
      steps,
    };
  } catch {
    return null;
  }
}

function findValidTaskPlanBlocks(
  text: string,
): Array<{ start: number; end: number; plan: TaskPlanDraft }> {
  const ranges = fencedCodeRanges(text);
  const blocks: Array<{ start: number; end: number; plan: TaskPlanDraft }> = [];
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const start = text.indexOf(TASK_PLAN_START, searchFrom);
    if (start < 0) break;
    if (ranges.some(([s, e]) => start >= s && start < e)) {
      searchFrom = start + TASK_PLAN_START.length;
      continue;
    }
    const bodyStart = start + TASK_PLAN_START.length;
    const endTag = text.indexOf(TASK_PLAN_END, bodyStart);
    if (endTag < 0) break;
    const nested = text.indexOf(TASK_PLAN_START, bodyStart);
    if (nested >= 0 && nested < endTag) {
      searchFrom = nested;
      continue;
    }
    const plan = parseRawTaskPlanJson(text.slice(bodyStart, endTag));
    if (plan) {
      blocks.push({ start, end: endTag + TASK_PLAN_END.length, plan });
    }
    searchFrom = endTag + TASK_PLAN_END.length;
  }
  return blocks;
}

export function parseTaskPlanFromText(text: string): TaskPlanDraft | null {
  const blocks = findValidTaskPlanBlocks(text);
  return blocks.length > 0 ? blocks[blocks.length - 1].plan : null;
}

export function stripTaskPlanBlock(text: string): string {
  const blocks = findValidTaskPlanBlocks(text);
  if (blocks.length === 0) return text;
  let out = "";
  let cursor = 0;
  for (const b of blocks) {
    out += text.slice(cursor, b.start);
    cursor = b.end;
  }
  out += text.slice(cursor);
  return out.trim();
}

export function stripIncompleteTaskPlanTail(text: string): string {
  const start = text.lastIndexOf(TASK_PLAN_START);
  if (start < 0) return text;
  const end = text.indexOf(TASK_PLAN_END, start + TASK_PLAN_START.length);
  if (end >= 0) return text;
  const ranges = fencedCodeRanges(text);
  if (ranges.some(([s, e]) => start >= s && start < e)) return text;
  return text.slice(0, start).trimEnd();
}

export function parseInlinePlanGate(text: string): InlinePlanGate | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(PLAN_GATE_PREFIX) || !trimmed.endsWith("]]")) {
    return null;
  }
  const raw = trimmed.slice(PLAN_GATE_PREFIX.length, -2);
  try {
    const parsed = JSON.parse(raw) as Partial<InlinePlanGate>;
    if (
      !parsed ||
      typeof parsed.planId !== "string" ||
      typeof parsed.stepKey !== "string" ||
      typeof parsed.taskId !== "string"
    ) {
      return null;
    }
    return {
      planId: parsed.planId,
      planTitle: parsed.planTitle ?? "任务计划",
      root: parsed.root ?? "",
      stepKey: parsed.stepKey,
      stepTitle: parsed.stepTitle ?? parsed.stepKey,
      taskId: parsed.taskId,
      cycle: typeof parsed.cycle === "number" ? parsed.cycle : 1,
      outcome: typeof parsed.outcome === "string" ? parsed.outcome : "",
      artifacts: Array.isArray(parsed.artifacts) ? parsed.artifacts : [],
      nextStepTitles: Array.isArray(parsed.nextStepTitles)
        ? parsed.nextStepTitles
        : [],
    };
  } catch {
    return null;
  }
}
