export interface ParsedPairing {
  code: string;
  origin?: string;
  name?: string;
  nodeId?: string;
}

/** 与 Rust `is_allowed_broker_origin` 对齐：仅允许 `https://` 或本地回环 `http://`。 */
export function isAllowedBrokerOrigin(raw: string): boolean {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return false;
  if (trimmed.startsWith("https://")) {
    const authority = trimmed.slice("https://".length).split(/[/?#]/)[0] ?? "";
    return Boolean(authority) && !authority.includes("@") && !authority.includes("\\");
  }
  if (trimmed.startsWith("http://")) {
    const authority = trimmed.slice("http://".length).split(/[/?#]/)[0] ?? "";
    if (!authority || authority.includes("@") || authority.includes("\\")) return false;
    let host = "";
    if (authority.startsWith("[")) {
      const end = authority.indexOf("]");
      if (end < 0) return false;
      const tail = authority.slice(end + 1);
      if (tail && !/^:\d+$/.test(tail)) return false;
      host = authority.slice(1, end);
    } else {
      host = authority.split(":")[0] ?? "";
    }
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  }
  return false;
}

/** 解析 6 位数字配对码或 `phi://pair?...` 二维码链接（与 Rust `PairingPayload` 对齐）。 */
export function parsePairingInput(input: string): ParsedPairing | null {
  const trimmed = input.trim();
  if (/^\d{6}$/.test(trimmed)) {
    return { code: trimmed };
  }
  const match = trimmed.match(/^phi:\/\/pair\?(.+)$/i);
  if (!match) return null;
  const params = new URLSearchParams(match[1]);
  const code = (params.get("code") ?? "").trim();
  if (!/^\d{6}$/.test(code)) return null;
  const originRaw = (params.get("origin") ?? "").trim().replace(/\/+$/, "");
  const origin = isAllowedBrokerOrigin(originRaw) ? originRaw : undefined;
  const name = (params.get("name") ?? "").trim() || undefined;
  const nodeId = (params.get("node") ?? params.get("nodeId") ?? "").trim() || undefined;
  return { code, origin, name, nodeId };
}

export function hasAwaitUserSignal(text: string): boolean {
  return text.includes("[[AWAIT_USER]]");
}

/** 渲染消息气泡时隐藏内部的 `[[AWAIT_USER]]` 信号标记。 */
export function stripAwaitUserMarker(text: string): string {
  return text.replace(/\[\[AWAIT_USER\]\]/g, "").trim();
}

export interface ApprovalSummary {
  summary: string;
  command?: string;
  highRisk: boolean;
}

const HIGH_RISK_PATTERN =
  /\b(rm\s+-rf|git\s+push\s+--force|git\s+reset\s+--hard|sudo|drop\s+table|chmod\s+777|mkfs)\b/i;

/** 从带 `[[AWAIT_USER]]` 信号的消息中提取结构化审批摘要与待执行命令。 */
export function parseApprovalPrompt(text: string): ApprovalSummary {
  const clean = stripAwaitUserMarker(text);
  const fenced = clean.match(/```(?:sh|bash|zsh|shell|cmd|powershell)?\s*\n([\s\S]*?)```/i);
  let command: string | undefined;
  if (fenced && fenced[1].trim()) {
    command = fenced[1].trim().split(/\r?\n/).slice(0, 3).join("\n");
  } else {
    const inline = clean.match(/`([^`\n]{3,140})`/);
    if (inline) command = inline[1].trim();
  }
  const summaryLines = clean
    .replace(/```[\s\S]*?```/g, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const summary = (summaryLines[0] ?? "需要确认是否继续执行当前步骤").slice(0, 140);
  const highRisk = HIGH_RISK_PATTERN.test(command ?? "") || HIGH_RISK_PATTERN.test(clean);
  return { summary, command, highRisk };
}

export interface DiffLine {
  kind: "add" | "del" | "hunk" | "meta" | "ctx";
  text: string;
}

export function parseUnifiedDiff(raw: string): DiffLine[] {
  if (!raw.trim()) return [];
  return raw.split(/\r?\n/).map((line) => {
    if (line.startsWith("@@")) return { kind: "hunk", text: line };
    if (line.startsWith("\\ No newline")) {
      return { kind: "meta", text: "无文件尾换行符 (No newline at end of file)" };
    }
    if (
      line.startsWith("diff --git ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ")
    ) {
      return { kind: "meta", text: line };
    }
    if (line.startsWith("+")) return { kind: "add", text: line };
    if (line.startsWith("-")) return { kind: "del", text: line };
    return { kind: "ctx", text: line };
  });
}

export interface GitStatusFile {
  status: string;
  path: string;
}

function decodeGitQuotedToken(token: string): string {
  if (token.length < 2 || !token.startsWith('"') || !token.endsWith('"')) {
    return token;
  }
  const inner = token.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (/^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
        bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
        i += 3;
        continue;
      }
      if (next === "n") {
        bytes.push(0x0a);
      } else if (next === "t") {
        bytes.push(0x09);
      } else if (next === "r") {
        bytes.push(0x0d);
      } else {
        bytes.push(...new TextEncoder().encode(next));
      }
      i += 1;
    } else {
      bytes.push(...new TextEncoder().encode(ch));
    }
  }
  return new TextDecoder("utf-8", { fatal: false })
    .decode(new Uint8Array(bytes))
    .normalize("NFC");
}

/** 去掉 git status --short 对路径加的引号并解码八进制 UTF-8 转义及重命名箭头。 */
export function unquoteGitPath(raw: string): string {
  const t = raw.trim();
  const singleQuoted = t.match(/^"(?:\\.|[^"\\])*"$/);
  if (singleQuoted) return decodeGitQuotedToken(t);
  const renameMatch = t.match(/^("(?:\\.|[^"\\])*"|[^"\s]\S*)\s+->\s+("(?:\\.|[^"\\])*"|[^"\s]\S*)$/);
  if (renameMatch) {
    return `${decodeGitQuotedToken(renameMatch[1])} -> ${decodeGitQuotedToken(renameMatch[2])}`;
  }
  return decodeGitQuotedToken(t);
}

/** 将消息中的内部 `@agent-xxx` Bot ID 替换为可读的 `@BotName`（不影响邮箱或更长 ID）。 */
export function resolveBotMentions(
  text: string,
  bots: Array<{ id: string; name: string }>,
): string {
  if (!text.includes("@") || bots.length === 0) return text;
  const byId = new Map<string, string>();
  for (const b of bots) {
    if (b.id && b.name) byId.set(b.id, b.name);
  }
  if (byId.size === 0) return text;
  return text.replace(/(^|[\s([（，。；：、！？"'“‘])@([A-Za-z0-9_-]+)/g, (full, lead: string, id: string) => {
    const name = byId.get(id);
    return name ? `${lead}@${name}` : full;
  });
}

export interface UserMessageAttachment {
  kind: "file" | "skill" | "image";
  label: string;
}

/** 从用户消息开头拆出 `[引用文件: ...]` / `[引用图片: ...]` / `[引用技能: ...]` 标签，便于渲染为精简气泡徽章。 */
export function splitUserMessageAttachments(text: string): {
  attachments: UserMessageAttachment[];
  body: string;
} {
  const lines = text.split(/\r?\n/);
  const attachments: UserMessageAttachment[] = [];
  let i = 0;
  while (i < lines.length) {
    const m = lines[i].match(/^\[(引用文件|引用图片|引用技能):\s*(.*?)\s*\]\s*$/);
    if (!m || !m[2].trim()) break;
    const rawLabel = m[2].trim();
    const kind: UserMessageAttachment["kind"] =
      m[1] === "引用文件" ? "file" : m[1] === "引用图片" ? "image" : "skill";
    const label =
      kind === "image" ? rawLabel.split(/[\\/]/).pop() || rawLabel : rawLabel;
    attachments.push({ kind, label });
    i++;
  }
  if (attachments.length === 0) return { attachments: [], body: text };
  while (i < lines.length && !lines[i].trim()) i++;
  return { attachments, body: lines.slice(i).join("\n") };
}

/** 解析 `git status --short --branch` 输出为简洁的变更文件列表。 */
export function parseGitStatusFiles(raw?: string): GitStatusFile[] {
  if (!raw?.trim()) return [];
  const files: GitStatusFile[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith("## ")) continue;
    const m = line.match(/^([MADRCU?! ]{2})\s+(.+)$/);
    if (m) files.push({ status: m[1].trim() || "M", path: unquoteGitPath(m[2]) });
  }
  return files;
}

/** 将内部错误码映射为用户可读的中文提示。 */
export function formatMobileError(err: unknown): string {
  const raw = (err instanceof Error ? err.message : String(err ?? "")).trim();
  if (!raw) return "操作失败，请稍后重试";
  if (raw.includes("unsupported-op:")) return "PC 端版本过旧，暂不支持该操作，请升级桌面端 PHI";
  if (raw.includes("permission-denied:chat")) return "该 PC 未授予对话权限，请在桌面端「设置 → 设备」开启";
  if (raw.includes("permission-denied:tasks")) return "该 PC 未授予任务权限，请在桌面端「设置 → 设备」开启";
  if (raw.includes("permission-denied:terminal")) return "该 PC 未授予终端权限，请在桌面端「设置 → 设备」开启";
  if (raw.includes("permission-denied:connectors")) return "该 PC 未授予连接器权限，请在桌面端「设置 → 设备」开启";
  if (raw.includes("remote-app-not-ready")) return "PC 端仍在启动中，请稍后再试";
  if (raw.includes("untrusted-node")) return "尚未获得该 PC 信任授权，请重新配对";
  if (raw.includes("request-in-flight")) return "上一条请求仍在执行中，请稍候";
  if (raw.includes("timeout") || raw.includes("timed out")) return "连接 PC 端超时，请检查对端是否在线";
  if (raw.includes("code_expired_or_not_found")) return "配对码不存在或已过期，请重新生成";
  if (raw.includes("code_already_used")) return "该配对码已被使用，请重新生成";
  return raw;
}

export function generateRequestId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function shortNodeId(id: string): string {
  if (!id || id.length <= 12) return id;
  return `${id.slice(0, 6)}…${id.slice(-4)}`;
}

export type CanonicalTaskStatus = "To Do" | "In Progress" | "In Review" | "Done";

/** 将桌面端小写 slug（backlog/todo/in_progress/review/done）与移动端 Title Case 统一归一。 */
export function normalizeTaskStatus(raw?: string): CanonicalTaskStatus {
  const key = (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  switch (key) {
    case "in_progress":
    case "doing":
    case "active":
    case "running":
      return "In Progress";
    case "in_review":
    case "review":
      return "In Review";
    case "done":
    case "completed":
      return "Done";
    case "todo":
    case "to_do":
    case "backlog":
    case "blocked":
    default:
      return "To Do";
  }
}
