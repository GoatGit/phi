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

function unwrapBlueprintCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(
    /^(`{3,}|~{3,})(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?\1$/i,
  );
  return match ? match[2].trim() : trimmed;
}

function parseRawBlueprintJson(raw: string): TeamBlueprint | null {
  const cleaned = unwrapBlueprintCodeFence(raw);
  if (!cleaned) return null;
  try {
    const parsed = JSON.parse(cleaned) as Partial<TeamBlueprint>;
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

/** 计算文本中所有 CommonMark 外层围栏代码块区间（跳过其中嵌套的示例蓝图）。 */
function fencedCodeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let fence: { ch: string; len: number; start: number } | null = null;
  let offset = 0;
  for (const raw of text.split("\n")) {
    const lineStart = offset;
    offset += raw.length + 1;
    const t = raw.trimStart();
    const ch = t[0];
    if (ch === "`" || ch === "~") {
      let run = 0;
      while (t[run] === ch) run += 1;
      if (run >= 3) {
        const rest = t.slice(run);
        if (!fence) {
          if (ch === "~" || !rest.includes("`"))
            fence = { ch, len: run, start: lineStart };
        } else if (fence.ch === ch && run >= fence.len && rest.trim() === "") {
          ranges.push([fence.start, offset]);
          fence = null;
        }
      }
    }
  }
  if (fence) ranges.push([fence.start, text.length]);
  return ranges;
}

function isInsideRanges(pos: number, ranges: Array<[number, number]>): boolean {
  return ranges.some(([s, e]) => pos >= s && pos < e);
}

/** 扫描围栏代码块外的成对 `[[TEAM_BLUEPRINT]]...[[/TEAM_BLUEPRINT]]`，跳过正文内联提及，仅返回合法 JSON 块。 */
function findValidBlueprintSpans(
  text: string,
): Array<{ start: number; end: number; blueprint: TeamBlueprint }> {
  const ranges = fencedCodeRanges(text);
  const spans: Array<{ start: number; end: number; blueprint: TeamBlueprint }> =
    [];
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const start = text.indexOf(BLUEPRINT_START, searchFrom);
    if (start < 0) break;
    if (isInsideRanges(start, ranges)) {
      searchFrom = start + BLUEPRINT_START.length;
      continue;
    }
    const bodyStart = start + BLUEPRINT_START.length;
    const endTag = text.indexOf(BLUEPRINT_END, bodyStart);
    if (endTag < 0) break;
    const nestedStart = text.indexOf(BLUEPRINT_START, bodyStart);
    if (nestedStart >= 0 && nestedStart < endTag) {
      searchFrom = nestedStart;
      continue;
    }
    const blueprint = parseRawBlueprintJson(text.slice(bodyStart, endTag));
    if (blueprint) {
      spans.push({ start, end: endTag + BLUEPRINT_END.length, blueprint });
    }
    searchFrom = endTag + BLUEPRINT_END.length;
  }
  return spans;
}

/** 从 Lead Bot 回复文本中提取最后一个合法 `[[TEAM_BLUEPRINT]]{...}[[/TEAM_BLUEPRINT]]` 建队蓝图。 */
export function parseBlueprintFromText(text: string): TeamBlueprint | null {
  const spans = findValidBlueprintSpans(text);
  return spans.length > 0 ? spans[spans.length - 1].blueprint : null;
}

/** 移除展示正文中的所有合法 `[[TEAM_BLUEPRINT]]...[[/TEAM_BLUEPRINT]]` 块；保留围栏示例、内联提及与非法块。 */
export function stripBlueprintBlock(text: string): string {
  const spans = findValidBlueprintSpans(text);
  if (spans.length === 0) return text;
  let out = "";
  let cursor = 0;
  for (const s of spans) {
    out += text.slice(cursor, s.start).trimEnd() + "\n\n";
    cursor = s.end;
  }
  out += text.slice(cursor).trimStart();
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/** 流式预览时隐藏尾部尚未闭合的 `[[TEAM_BLUEPRINT]]` 协议草稿，避免界面闪烁原始 JSON。 */
export function stripStreamingBlueprintTail(text: string): string {
  const base = stripBlueprintBlock(text);
  const start = base.lastIndexOf(BLUEPRINT_START);
  if (start < 0 || base.includes(BLUEPRINT_END, start)) return base;
  return base.slice(0, start).trimEnd();
}
