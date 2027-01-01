/**
 * 从各种错误对象中提取错误信息
 * @param error 错误对象
 * @returns 提取的错误信息字符串
 */
export const extractErrorMessage = (error: unknown): string => {
  if (!error) return "";
  if (typeof error === "string") {
    return error;
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }

  if (typeof error === "object") {
    const errObject = error as Record<string, unknown>;

    const candidate = errObject.message ?? errObject.error ?? errObject.detail;
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate;
    }

    const payload = errObject.payload;
    if (typeof payload === "string" && payload.trim()) {
      return payload;
    }
    if (payload && typeof payload === "object") {
      const payloadObj = payload as Record<string, unknown>;
      const payloadCandidate =
        payloadObj.message ?? payloadObj.error ?? payloadObj.detail;
      if (typeof payloadCandidate === "string" && payloadCandidate.trim()) {
        return payloadCandidate;
      }
    }
  }

  return "";
};

export const translatePiProviderMutationError = (
  message: string,
  t: (key: string, options?: Record<string, unknown>) => string,
): string => {
  if (!message) return "";

  if (
    message.includes("models.json changed") ||
    message.includes("changed outside PHI") ||
    message.includes("no longer present in models.json") ||
    message.includes("another value now owns the key")
  ) {
    return t("pi.provider.writeConflict");
  }

  if (message.includes("Pi provider") && message.includes("already exists")) {
    return t("pi.form.providerKeyDuplicate");
  }

  return "";
};

/**
 * 将已知的 MCP 相关后端错误（通常为中文硬编码）映射为 i18n 文案
 * 采用包含式匹配，尽量稳健地覆盖不同上下文的相似消息。
 * 若无法识别，返回空字符串以便调用方回退到原始 detail 或默认 i18n。
 */
export const translateMcpBackendError = (
  message: string,
  t: (key: string, opts?: any) => string,
): string => {
  if (!message) return "";
  const msg = String(message).trim();

  // 基础字段与结构校验相关
  if (msg.includes("MCP 服务器 ID 不能为空")) {
    return t("mcp.error.idRequired");
  }
  if (
    msg.includes("MCP 服务器定义必须为 JSON 对象") ||
    msg.includes("MCP 服务器条目必须为 JSON 对象") ||
    msg.includes("MCP 服务器条目缺少 server 字段") ||
    msg.includes("MCP 服务器 server 字段必须为 JSON 对象") ||
    msg.includes("MCP 服务器连接定义必须为 JSON 对象") ||
    msg.includes("MCP 服务器 '" /* 不是对象 */) ||
    msg.includes("不是对象") ||
    msg.includes("服务器配置必须是对象") ||
    msg.includes("MCP 服务器 name 必须为字符串") ||
    msg.includes("MCP 服务器 description 必须为字符串") ||
    msg.includes("MCP 服务器 homepage 必须为字符串") ||
    msg.includes("MCP 服务器 docs 必须为字符串") ||
    msg.includes("MCP 服务器 tags 必须为字符串数组") ||
    msg.includes("MCP 服务器 enabled 必须为布尔值")
  ) {
    return t("mcp.error.jsonInvalid");
  }
  if (msg.includes("MCP 服务器 type 必须是")) {
    return t("mcp.error.jsonInvalid");
  }

  // 必填字段
  if (
    msg.includes("stdio 类型的 MCP 服务器缺少 command 字段") ||
    msg.includes("必须包含 command 字段")
  ) {
    return t("mcp.error.commandRequired");
  }
  if (
    msg.includes("http 类型的 MCP 服务器缺少 url 字段") ||
    msg.includes("sse 类型的 MCP 服务器缺少 url 字段") ||
    msg.includes("必须包含 url 字段") ||
    msg === "URL 不能为空"
  ) {
    return t("mcp.wizard.urlRequired");
  }

  // 文件解析/序列化
  if (
    msg.includes("解析 ~/.claude.json 失败") ||
    msg.includes("解析 config.toml 失败") ||
    msg.includes("无法识别的 TOML 格式") ||
    msg.includes("TOML 内容不能为空")
  ) {
    return t("mcp.error.tomlInvalid");
  }
  if (msg.includes("序列化 config.toml 失败")) {
    return t("mcp.error.tomlInvalid");
  }

  return "";
};

const HUMAN_ERROR_CODES: Record<string, string> = {
  "invalid-directory": "目录不存在或无法访问，请检查路径或重新选择文件夹。",
  "invalid-arguments": "启动参数格式有误，请检查引号或参数配置。",
  "unsupported-platform": "当前操作系统暂不支持此操作。",
  "zellij-missing": "未检测到 zellij，请先安装或切换执行后端。",
  "zellij-timeout": "操作 zellij 会话超时，请稍后重试。",
  "terminal-limit": "终端数量已达上限，请先关闭部分闲置终端。",
  "terminal-still-running": "终端仍在运行中，请先停止后再试。",
  "terminal-access-denied": "没有权限访问该终端会话。",
  "terminal-engine-unavailable": "内置终端引擎当前不可用。",
  "no-worktree": "该任务尚未创建独立工作树。",
  "main-worktree-dirty": "主工作区存在未提交改动，请先提交或暂存后再合并。",
  "nothing-to-deliver": "当前分支没有可合并的新改动。",
  "path-outside-worktree": "文件路径超出当前工作树范围。",
  "path-outside-workspace": "文件路径超出当前工作区范围。",
  "path-forbidden": "该路径受保护，不允许访问。",
  "file-not-found": "目标文件不存在。",
  "not-a-git-repo": "当前目录不是 Git 仓库。",
  "invalid-path": "路径格式无效。",
  "p2p-paused": "多端 P2P 同步已暂停，请先在「多端中心」恢复连接。",
  cancelled: "操作已取消。",
  "thread-not-found": "对话话题不存在或已被删除。",
  "bot-not-found": "找不到对应的 Bot。",
  "group-not-found": "找不到对应的协作群组。",
  "task-spec-not-found": "找不到对应的任务规则。",
  "empty-attachment": "附件内容为空，无法添加。",
  "attachment-too-large": "附件超过 10MB 大小限制。",
  "invalid-attachment-name": "附件文件名无效。",
  "gh-cli-missing": "未检测到 GitHub CLI（gh），请先安装并登录。",
  "missing-cli": "未检测到所需的命令行工具。",
  "daemon-lock-busy": "后台守护进程正在操作中，请稍后重试。",
  "daemon-start-timeout": "后台守护进程启动超时。",
  "invalid-link": "链接格式无效。",
  "artifact-not-found": "未找到对应的产物文件。",
  "git-timeout": "Git 操作超时，请检查仓库状态后重试。",
  "workspace-not-dir": "工作区路径不是有效目录。",
  "workspace-not-registered": "该目录尚未注册为工作区。",
  "no-branch": "未找到对应的分支。",
  "worktree-branch-changed":
    "任务工作树的分支或提交已变化，请重新核对改动后再交付。",
  "same-branch": "源分支与目标分支相同，无需合并。",
  "main-detached-head": "主仓库当前处于游离 HEAD 状态，请先切回分支。",
  "empty-prompt": "消息内容不能为空。",
  "message-content-empty": "消息内容不能为空。",
  "message-content-too-long": "消息内容过长，请精简后再发送。",
};

/** 将后端原始 kebab-case 错误码或引擎前缀转为可读中文提示。 */
export function humanizeError(error: unknown): string {
  const raw = (extractErrorMessage(error) || String(error ?? "")).trim();
  if (!raw) return "操作失败，请稍后重试。";
  if (HUMAN_ERROR_CODES[raw]) return HUMAN_ERROR_CODES[raw];
  for (const prefix of [
    "agy-empty-reply:",
    "agy-not-found:",
    "agy-failed:",
    "agy-spawn-failed:",
    "router-sidecar-missing:",
  ]) {
    if (raw.startsWith(prefix)) {
      return raw.slice(prefix.length).trim() || "模型调用失败，请稍后重试。";
    }
  }
  if (raw.startsWith("permission-denied:")) {
    return `远端设备未授予所需权限（${raw.slice("permission-denied:".length).trim()}）。`;
  }
  if (raw.startsWith("cli-not-found:")) {
    return `未在本机检测到 CLI 工具：${raw.slice("cli-not-found:".length).trim()}。`;
  }
  return raw;
}
