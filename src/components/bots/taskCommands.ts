import type { ExecutionPattern, TriggerKind } from "@/lib/api/taskSpecs";

export interface SlashTaskCommandDef {
  command: string;
  label: string;
  hint: string;
  triggerKind: TriggerKind;
  pattern: ExecutionPattern;
}

export const SLASH_TASK_COMMANDS: SlashTaskCommandDef[] = [
  {
    command: "/task",
    label: "单次任务",
    hint: "由单个 Bot 一次性完成",
    triggerKind: "once",
    pattern: "solo",
  },
  {
    command: "/timer",
    label: "定时任务",
    hint: "单次或周期定时触发（如 every 2h / daily 09:00）",
    triggerKind: "timer",
    pattern: "solo",
  },
  {
    command: "/signal",
    label: "信号任务",
    hint: "按连接器事件触发（如 gmail / github）",
    triggerKind: "signal",
    pattern: "solo",
  },
  {
    command: "/arena",
    label: "同题竞跑",
    hint: "多个 Bot 同时作答，由 Lead 或人工选胜出方",
    triggerKind: "once",
    pattern: "arena",
  },
  {
    command: "/relay",
    label: "接力任务",
    hint: "由 Lead 分配，多个 Bot 协同接力完成",
    triggerKind: "once",
    pattern: "relay",
  },
];

export interface ParsedTaskDraft {
  triggerKind: TriggerKind;
  pattern: ExecutionPattern;
  title: string;
  prompt: string;
  scheduleExpr: string;
  signalSource: string;
  signalFilter: string;
}

/** 将开头的中文全角斜杠 `／`（U+FF0F）归一化为半角 `/`，不触碰正文参数。 */
export function normalizeLeadingSlash(input: string): string {
  return input.replace(/^(\s*)／/, "$1/");
}

export function parseSlashTaskInput(raw: string): ParsedTaskDraft | null {
  const trimmed = normalizeLeadingSlash(raw).trim();
  if (!trimmed.startsWith("/")) return null;
  const firstSpace = trimmed.search(/\s/);
  const cmdToken = (
    firstSpace >= 0 ? trimmed.slice(0, firstSpace) : trimmed
  ).toLowerCase();
  const rest = (firstSpace >= 0 ? trimmed.slice(firstSpace + 1) : "").trim();
  const def = SLASH_TASK_COMMANDS.find((c) => c.command === cmdToken);
  if (!def) return null;

  let scheduleExpr = "";
  let signalSource = "";
  let signalFilter = "";
  let prompt = rest;

  if (def.triggerKind === "timer") {
    const dailyZh = rest.match(/每天\s*(\d{1,2})[:：点](\d{0,2})/);
    const everyEn = rest.match(/^(?:every\s+)?(\d+\s*[mhd])\b\s*/i);
    const dailyEn = rest.match(/^daily\s+(\d{1,2}:\d{2})\b\s*/i);
    const onceEn = rest.match(/^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\b\s*/);
    if (dailyZh) {
      const h = dailyZh[1].padStart(2, "0");
      const m = (dailyZh[2] || "00").padStart(2, "0");
      scheduleExpr = `daily ${h}:${m}`;
      prompt = rest.replace(dailyZh[0], "").trim();
    } else if (everyEn) {
      scheduleExpr = `every ${everyEn[1].replace(/\s+/g, "").toLowerCase()}`;
      prompt = rest.slice(everyEn[0].length).trim();
    } else if (dailyEn) {
      scheduleExpr = `daily ${dailyEn[1]}`;
      prompt = rest.slice(dailyEn[0].length).trim();
    } else if (onceEn) {
      scheduleExpr = `once ${onceEn[1]}`;
      prompt = rest.slice(onceEn[0].length).trim();
    } else {
      scheduleExpr = "daily 09:00";
    }
  } else if (def.triggerKind === "signal") {
    const tokens = rest.split(/\s+/);
    const known = [
      "gmail",
      "github",
      "slack",
      "linear",
      "notion",
      "discord",
      "feishu",
      "webhook",
    ];
    const firstLower = (tokens[0] ?? "").toLowerCase();
    if (known.includes(firstLower) || firstLower.startsWith("connector:")) {
      signalSource = firstLower;
      prompt = tokens.slice(1).join(" ").trim();
    } else {
      signalSource = "gmail";
    }
    const filterMatch = prompt.match(/(?:filter|匹配|包含)[:：]\s*(\S+)/i);
    if (filterMatch) {
      signalFilter = filterMatch[1];
      prompt = prompt.replace(filterMatch[0], "").trim();
    }
  }

  return {
    triggerKind: def.triggerKind,
    pattern: def.pattern,
    title: prompt.slice(0, 32),
    prompt,
    scheduleExpr,
    signalSource,
    signalFilter,
  };
}

export type ComposerAttachmentKind = "file" | "folder" | "skill" | "image";

export interface ComposerAttachment {
  id: string;
  kind: ComposerAttachmentKind;
  name: string;
  /** 文件/文件夹/图片路径，或技能 directory/id */
  value: string;
  /** 技能描述或可选说明 */
  meta?: string;
}

export function formatAttachmentsForPrompt(
  attachments: ComposerAttachment[],
): string {
  if (attachments.length === 0) return "";
  const lines = attachments.map((att) => {
    switch (att.kind) {
      case "file":
        return `- [文件] ${att.name} (${att.value})`;
      case "folder":
        return `- [文件夹] ${att.name} (${att.value})`;
      case "skill":
        return `- [技能] ${att.name}${att.value ? ` (${att.value})` : ""}`;
      case "image":
        return `- [图片] ${att.name} (${att.value})`;
    }
  });
  return `引用上下文：\n${lines.join("\n")}`;
}

export function triggerLabel(kind: TriggerKind): string {
  switch (kind) {
    case "once":
      return "单次";
    case "timer":
      return "定时";
    case "signal":
      return "信号";
  }
}

export function patternLabel(pattern: ExecutionPattern): string {
  switch (pattern) {
    case "solo":
      return "单 Bot";
    case "arena":
      return "同题竞跑";
    case "relay":
      return "接力";
  }
}

export type SyncedGroupMode = "mention" | "arena" | "relay";

/** 斜杠指令 → 群聊底部协作模式映射（/timer 与 /signal 保留当前模式以支持组合） */
export function groupModeForSlashCommand(
  input: string,
): SyncedGroupMode | null {
  const token =
    normalizeLeadingSlash(input).trimStart().split(/\s+/)[0]?.toLowerCase() ??
    "";
  if (token === "/arena") return "arena";
  if (token === "/relay") return "relay";
  if (token === "/task") return "mention";
  return null;
}

/** 底部模式按钮切换时，同步更新草稿开头已有的模式指令前缀 */
export function syncDraftPrefixForGroupMode(
  draft: string,
  nextMode: SyncedGroupMode,
): string {
  const match = draft.match(/^(\s*)[/／](arena|relay|task)(\s|$)/i);
  if (!match) return draft;
  const nextCmd =
    nextMode === "arena" ? "/arena" : nextMode === "relay" ? "/relay" : "/task";
  return `${match[1]}${nextCmd}${match[3]}${draft.slice(match[0].length)}`;
}

const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "heic",
  "heif",
  "bmp",
]);
export function pathBasename(path: string): string {
  const clean = path.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}
export function isImagePath(path: string): boolean {
  const base = pathBasename(path);
  const dot = base.lastIndexOf(".");
  return (
    dot >= 0 &&
    dot < base.length - 1 &&
    IMAGE_EXTENSIONS.has(base.slice(dot + 1).toLowerCase())
  );
}
export function pathsToComposerAttachments(
  paths: string[],
  defaultKind: "file" | "folder" = "file",
): ComposerAttachment[] {
  const now = Date.now();
  return paths
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p, idx) => {
      const kind: ComposerAttachmentKind = isImagePath(p)
        ? "image"
        : defaultKind;
      return {
        id: `${kind}-${now}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
        kind,
        name: pathBasename(p),
        value: p,
      };
    });
}
let activeComposerDropHandler: ((paths: string[]) => void) | null = null;
export function registerComposerFileDropHandler(
  handler: (paths: string[]) => void,
): () => void {
  activeComposerDropHandler = handler;
  return () => {
    if (activeComposerDropHandler === handler) activeComposerDropHandler = null;
  };
}
export function dispatchComposerFileDrop(paths: string[]): boolean {
  if (!activeComposerDropHandler || paths.length === 0) return false;
  activeComposerDropHandler(paths);
  return true;
}
/** 延迟到 Radix DropdownMenu 退场动画（100ms）与焦点陷阱释放后再执行原生弹窗，防 macOS 彩虹球卡顿。 */
export function deferAfterMenuClose(fn: () => void, delayMs = 150): void {
  window.setTimeout(fn, delayMs);
}
