import { invoke } from "@tauri-apps/api/core";

export interface TeamBlueprintBot {
  name: string;
  description: string;
  appId: string;
  chatModel?: string | null;
  canEscalateToUser: boolean;
  defaultWorkspace?: string | null;
  avatar?: string | null;
}

export interface TeamBlueprintGroup {
  name: string;
  description: string;
  mode: "mention" | "arena" | "relay" | string;
  maxHops: number;
  memberNames: string[];
}

export interface TeamBlueprintPolicy {
  autoDigestEnabled: boolean;
  digestHour: number;
  digestMinute: number;
  digestPushMobile: boolean;
}

export interface TeamBlueprint {
  id: string;
  summary: string;
  scenario: string;
  bots: TeamBlueprintBot[];
  groups: TeamBlueprintGroup[];
  policy?: TeamBlueprintPolicy | null;
  warnings: string[];
}

export interface BlueprintApplyResult {
  createdBots: Array<{ id: string; name: string; appId: string }>;
  createdGroups: Array<{ id: string; name: string; mode: string }>;
  policyUpdated: boolean;
  skippedExistingBots: string[];
}

export interface AutogovAuditRow {
  root: string;
  taskId: string;
  callerKind: string;
  callerId: string;
  tool: string;
  summary: string;
  ok: boolean;
  error?: string | null;
  at: number;
  tier: "L0" | "L1" | "L2" | "L3" | string;
}

export const autogovApi = {
  draftBlueprint: (scenario: string, workspaceRoot?: string | null) =>
    invoke<TeamBlueprint>("autogov_draft_blueprint", {
      scenario,
      workspaceRoot: workspaceRoot ?? null,
    }),
  applyBlueprint: (blueprint: TeamBlueprint) =>
    invoke<BlueprintApplyResult>("autogov_apply_blueprint", { blueprint }),
  controlAudit: (limit = 50) =>
    invoke<AutogovAuditRow[]>("autogov_control_audit", { limit }),
};
