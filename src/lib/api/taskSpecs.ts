import { invoke } from "@tauri-apps/api/core";

export type TriggerKind = "once" | "timer" | "signal";
export type ExecutionPattern = "solo" | "arena" | "relay";

export interface TaskSpec {
  id: string;
  title: string;
  prompt: string;
  triggerKind: TriggerKind;
  pattern: ExecutionPattern;
  targetKind: "bot" | "group";
  targetId: string;
  participantBotIds: string[];
  workspaceRoot: string | null;
  boardTaskId: string | null;
  maxHops: number | null;
  threadPolicy: "reuse" | "new";
  missedPolicy: "skip" | "run_once";
  scheduleExpr: string | null;
  signalSource: string | null;
  signalFilter: string | null;
  enabled: boolean;
  activeRunId: string | null;
  nextRunAt: number | null;
  lastRunAt: number | null;
  runCount: number;
  lastStatus: string | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TaskSpecRun {
  id: string;
  specId: string;
  threadId: string | null;
  boardTaskId: string | null;
  status: string;
  summary: string;
  error: string | null;
  errorKind: string | null;
  triggerReason: string;
  attempt: number;
  idempotencyKey: string | null;
  checkpointJson: string | null;
  durationMs: number | null;
  startedAt: number | null;
  updatedAt: number | null;
  finishedAt: number | null;
  createdAt: number;
}

export interface CreateTaskSpecInput {
  title: string;
  prompt: string;
  triggerKind: TriggerKind;
  pattern: ExecutionPattern;
  targetKind: "bot" | "group";
  targetId: string;
  participantBotIds?: string[];
  workspaceRoot?: string | null;
  boardTaskId?: string | null;
  maxHops?: number | null;
  threadPolicy?: "reuse" | "new";
  missedPolicy?: "skip" | "run_once";
  syncToBoard?: boolean;
  scheduleExpr?: string | null;
  signalSource?: string | null;
  signalFilter?: string | null;
}

export interface ComposerSkillItem {
  id: string;
  name: string;
  description?: string;
  directory?: string;
}

export const taskSpecsApi = {
  async list(
    params: {
      nodeId?: string;
      targetKind?: "bot" | "group";
      targetId?: string;
    } = {},
  ): Promise<TaskSpec[]> {
    if (params.nodeId) {
      return await invoke("net_remote_task_specs", {
        nodeId: params.nodeId,
        targetKind: params.targetKind ?? null,
        targetId: params.targetId ?? null,
      });
    }
    return await invoke("task_spec_list", {
      targetKind: params.targetKind ?? null,
      targetId: params.targetId ?? null,
    });
  },

  async create(
    input: CreateTaskSpecInput,
    nodeId?: string,
  ): Promise<TaskSpec> {
    if (nodeId) {
      return await invoke("net_remote_task_spec_create", {
        nodeId,
        input,
      });
    }
    return await invoke("task_spec_create", { input });
  },

  async toggle(
    id: string,
    enabled: boolean,
    nodeId?: string,
  ): Promise<TaskSpec> {
    if (nodeId) {
      return await invoke("net_remote_task_spec_toggle", {
        nodeId,
        id,
        enabled,
      });
    }
    return await invoke("task_spec_toggle", { id, enabled });
  },

  async remove(id: string, nodeId?: string): Promise<boolean> {
    if (nodeId) {
      return await invoke("net_remote_task_spec_delete", { nodeId, id });
    }
    return await invoke("task_spec_delete", { id });
  },

  async runNow(
    id: string,
    nodeId?: string,
    requestId?: string,
  ): Promise<TaskSpecRun> {
    if (nodeId) {
      return await invoke("net_remote_task_spec_run", {
        nodeId,
        id,
        requestId: requestId ?? null,
      });
    }
    return await invoke("task_spec_run_now", { id });
  },

  async resumeRun(runId: string, nodeId?: string): Promise<TaskSpecRun> {
    if (nodeId) {
      return await invoke("net_remote_task_spec_resume", { nodeId, runId });
    }
    return await invoke("task_spec_resume", { runId });
  },

  async runs(
    specId: string,
    limit = 15,
    nodeId?: string,
  ): Promise<TaskSpecRun[]> {
    if (nodeId) {
      return await invoke("net_remote_task_spec_runs", {
        nodeId,
        specId,
        limit,
      });
    }
    return await invoke("task_spec_runs", { specId, limit });
  },

  async fireSignal(source: string, detail: string): Promise<number> {
    return await invoke("task_spec_fire_signal", { source, detail });
  },

  async listSkills(nodeId?: string): Promise<ComposerSkillItem[]> {
    if (nodeId) {
      return await invoke("net_remote_skills", { nodeId });
    }
    const raw = await invoke<
      Array<{
        id: string;
        name: string;
        description?: string;
        directory?: string;
      }>
    >("get_installed_skills");
    return (raw ?? []).map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      directory: s.directory,
    }));
  },
};
