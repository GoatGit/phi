/**
 * 终端与消息文本中的文件路径提取工具（I-021）。
 *
 * 显式处理 CJK 全角括号与标点边界（`【】`、`（）`、`「」`、`《》`、`，`、`。`、`、`、`；`、`：` 等），
 * 避免在中文输出如 `【src/main.rs:42】` 或 `（src/app.ts）` 中将括号并入路径或截断行号。
 */

export interface FilePathLinkMatch {
  raw: string;
  path: string;
  line?: number;
  column?: number;
  start: number;
  end: number;
}

const CJK_BOUNDARY_RE =
  /(?:^|[\s([{"'【（「《，。、；：])((?:\.{1,2}\/|\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.[A-Za-z0-9]{1,12})(?::(\d+)(?::(\d+))?)?(?=$|[\s)\]}"'】）」》，。、；：])/g;

export function extractFilePathLinks(text: string): FilePathLinkMatch[] {
  if (!text) return [];
  const matches: FilePathLinkMatch[] = [];
  CJK_BOUNDARY_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CJK_BOUNDARY_RE.exec(text)) !== null) {
    const full = m[0];
    const path = m[1];
    const line = m[2] ? Number(m[2]) : undefined;
    const column = m[3] ? Number(m[3]) : undefined;
    const pathOffset = full.indexOf(path);
    const start = m.index + (pathOffset >= 0 ? pathOffset : 0);
    const raw =
      line !== undefined
        ? column !== undefined
          ? `${path}:${line}:${column}`
          : `${path}:${line}`
        : path;
    matches.push({
      raw,
      path,
      line,
      column,
      start,
      end: start + raw.length,
    });
  }
  return matches;
}

/**
 * 生成唯一的临时附件/截图文件名（I-059），包含毫秒时间戳与随机后缀，
 * 避免连续截图复用同一临时名覆盖历史图片。
 */
export function uniqueAttachmentFilename(
  prefix = "attachment",
  ext = "png",
  nowMs = Date.now(),
): string {
  const safePrefix =
    prefix
      .trim()
      .replace(/[^A-Za-z0-9_-]/g, "")
      .slice(0, 24) || "attachment";
  const safeExt =
    ext
      .trim()
      .replace(/^\.+/, "")
      .replace(/[^A-Za-z0-9]/g, "")
      .toLowerCase()
      .slice(0, 8) || "bin";
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(16).slice(2, 10);
  return `${safePrefix}-${nowMs}-${rand}.${safeExt}`;
}
