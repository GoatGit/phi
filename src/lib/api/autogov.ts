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

const BLUEPRINT_START = "[[TEAM_BLUEPRINT]]";
const BLUEPRINT_END = "[[/TEAM_BLUEPRINT]]";

/** 从 Lead Bot 回复文本中提取 `[[TEAM_BLUEPRINT]]{...}[[/TEAM_BLUEPRINT]]` 建队蓝图。 */
export function parseBlueprintFromText(text: string): TeamBlueprint | null {
  const start = text.indexOf(BLUEPRINT_START);
  if (start < 0) return null;
  const body = text.slice(start + BLUEPRINT_START.length);
  const end = body.indexOf(BLUEPRINT_END);
  if (end < 0) return null;
  const raw = body.slice(0, end).trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<TeamBlueprint>;
    if (!parsed || typeof parsed !== "object") return null;
    const bots = Array.isArray(parsed.bots)
      ? parsed.bots
          .filter(
            (b): b is TeamBlueprintBot =>
              Boolean(b) &&
              typeof b.name === "string" &&
              b.name.trim().length > 0,
          )
          .slice(0, 12)
          .map((b) => ({
            name: b.name.trim(),
            description:
              typeof b.description === "string" ? b.description.trim() : "",
            appId:
              typeof b.appId === "string" && b.appId.trim()
                ? b.appId.trim()
                : "claude",
            chatModel: typeof b.chatModel === "string" ? b.chatModel : null,
            canEscalateToUser: Boolean(b.canEscalateToUser),
            defaultWorkspace:
              typeof b.defaultWorkspace === "string"
                ? b.defaultWorkspace
                : null,
            avatar: typeof b.avatar === "string" ? b.avatar : null,
          }))
      : [];
    const groups = Array.isArray(parsed.groups)
      ? parsed.groups
          .filter(
            (g): g is TeamBlueprintGroup =>
              Boolean(g) &&
              typeof g.name === "string" &&
              g.name.trim().length > 0,
          )
          .slice(0, 4)
          .map((g) => ({
            name: g.name.trim(),
            description:
              typeof g.description === "string" ? g.description.trim() : "",
            mode: typeof g.mode === "string" ? g.mode : "relay",
            maxHops:
              typeof g.maxHops === "number" && Number.isFinite(g.maxHops)
                ? Math.max(1, Math.min(5, Math.trunc(g.maxHops)))
                : 3,
            memberNames: Array.isArray(g.memberNames)
              ? g.memberNames.filter((m): m is string => typeof m === "string")
              : [],
          }))
      : [];
    const policy =
      parsed.policy && typeof parsed.policy === "object"
        ? {
            autoDigestEnabled: Boolean(parsed.policy.autoDigestEnabled),
            digestHour:
              typeof parsed.policy.digestHour === "number"
                ? Math.max(
                    0,
                    Math.min(23, Math.trunc(parsed.policy.digestHour)),
                  )
                : 18,
            digestMinute:
              typeof parsed.policy.digestMinute === "number"
                ? Math.max(
                    0,
                    Math.min(59, Math.trunc(parsed.policy.digestMinute)),
                  )
                : 0,
            digestPushMobile: Boolean(parsed.policy.digestPushMobile),
          }
        : null;
    if (bots.length === 0 && groups.length === 0 && !policy) return null;
    return {
      id:
        typeof parsed.id === "string" && parsed.id.trim()
          ? parsed.id.trim()
          : `bp-${Date.now()}`,
      summary:
        typeof parsed.summary === "string" && parsed.summary.trim()
          ? parsed.summary.trim()
          : "AI 自动治理建队方案",
      scenario: typeof parsed.scenario === "string" ? parsed.scenario : "",
      bots,
      groups,
      policy,
      warnings: Array.isArray(parsed.warnings)
        ? parsed.warnings.filter((w): w is string => typeof w === "string")
        : [],
    };
  } catch {
    return null;
  }
}

/** 移除展示正文中的原始 `[[TEAM_BLUEPRINT]]...[[/TEAM_BLUEPRINT]]` JSON 块。 */
export function stripBlueprintBlock(text: string): string {
  const start = text.indexOf(BLUEPRINT_START);
  if (start < 0) return text;
  const endIdx = text.indexOf(BLUEPRINT_END, start + BLUEPRINT_START.length);
  if (endIdx < 0) return text;
  const before = text.slice(0, start).trimEnd();
  const after = text.slice(endIdx + BLUEPRINT_END.length).trimStart();
  return [before, after].filter(Boolean).join("\n\n");
}
