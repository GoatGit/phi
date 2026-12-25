import React from "react";
import type { AppId } from "@/lib/api/types";
import type { VisibleApps } from "@/types";
import {
  ClaudeIcon,
  CodexIcon,
  GeminiIcon,
  OpenClawIcon,
} from "@/components/BrandIcons";
import { ProviderIcon } from "@/components/ProviderIcon";

export interface AppConfig {
  label: string;
  icon: React.ReactNode;
  activeClass: string;
  badgeClass: string;
}

export const APP_IDS: AppId[] = [
  "claude",
  "claude-desktop",
  "codex",
  "gemini",
  "antigravity",
  "grokbuild",
  "opencode",
  "openclaw",
  "hermes",
  "pi",
  "mcode",
  "zcode",
];

/**
 * 默认只显示三个核心 CLI；其余应用（含 coexist 模式的五个）在
 * 设置 → 通用 → 侧栏应用入口 里手动开启。老用户已保存的 visibleApps 不受影响。
 */
export const DEFAULT_VISIBLE_APPS: VisibleApps = {
  claude: true,
  "claude-desktop": true,
  codex: true,
  gemini: true,
  antigravity: true,
  grokbuild: true,
  opencode: true,
  openclaw: true,
  hermes: true,
  pi: true,
  mcode: true,
  zcode: true,
};

/** App IDs shown in Skills panels. */
export const SKILLS_APP_IDS: AppId[] = [
  "claude",
  "codex",
  "gemini",
  "antigravity",
  "grokbuild",
  "opencode",
  "hermes",
  "pi",
  "mcode",
];

export type ProxyAppId = Extract<
  AppId,
  "claude" | "codex" | "gemini" | "grokbuild"
>;

/** Apps with a complete local gateway + failover data plane. */
export const PROXY_APP_IDS: ProxyAppId[] = [
  "claude",
  "codex",
  "gemini",
  "grokbuild",
];

export function isProxyAppId(appId: string): appId is ProxyAppId {
  return (PROXY_APP_IDS as string[]).includes(appId);
}

/**
 * 路由专用应用：只接入统一路由，没有完整的应用管理页。
 * 它们会出现在侧栏应用列表里，点进去是自己的配置页，从「路由」进入路由页。
 * 与后端 `gateway::local_apps::LOCAL_APPS` 保持一致。
 */
export type LocalRoutableAppId =
  | "commandcode"
  | "crush"
  | "droid"
  | "kimi"
  | "atomcode"
  | "omo"
  | "cursorcli"
  | "cline"
  | "copilotcli"
  | "kirocli"
  | "goose"
  | "aider"
  | "qodercli"
  | "workbuddy"
  | "qwencode"
  | "deepseekcli"
  | "kilocode"
  | "ampcli"
  | "auggie"
  | "customcli";

export const LOCAL_ROUTABLE_APP_IDS: LocalRoutableAppId[] = [
  "commandcode",
  "crush",
  "droid",
  "kimi",
  "atomcode",
  "omo",
  "cursorcli",
  "cline",
  "copilotcli",
  "kirocli",
  "goose",
  "aider",
  "qodercli",
  "workbuddy",
  "qwencode",
  "deepseekcli",
  "kilocode",
  "ampcli",
  "auggie",
  "customcli",
];

export function isLocalRoutableAppId(
  appId: string,
): appId is LocalRoutableAppId {
  return (LOCAL_ROUTABLE_APP_IDS as string[]).includes(appId);
}

/**
 * 允许接入统一路由的全部应用：代理模式应用 + 以「PHI」供应商行接入的累加式应用
 * 与 Claude Desktop。与后端 `gateway::apps::ROUTING_APPS` 保持一致。
 */
export type RoutableAppId =
  | ProxyAppId
  | "claude-desktop"
  | "antigravity"
  | "opencode"
  | "openclaw"
  | "hermes"
  | "pi"
  | "mcode"
  | "typesafe"
  | LocalRoutableAppId;

export const ROUTABLE_APP_IDS: RoutableAppId[] = [
  "claude",
  "claude-desktop",
  "codex",
  "gemini",
  "antigravity",
  "grokbuild",
  "opencode",
  "openclaw",
  "hermes",
  "pi",
  "mcode",
  "typesafe",
  ...LOCAL_ROUTABLE_APP_IDS,
];

/** 路由专用应用的显示名（它们不在 APP_ICON_MAP 里）。 */
export const LOCAL_ROUTABLE_APP_LABELS: Record<string, string> = {
  commandcode: "Command Code",
  crush: "Crush",
  droid: "Droid",
  kimi: "Kimi Code",
  atomcode: "AtomCode",
  omo: "OmO",
  cursorcli: "Cursor CLI",
  cline: "Cline",
  copilotcli: "GitHub Copilot CLI",
  kirocli: "Kiro CLI",
  goose: "Goose",
  aider: "Aider",
  qodercli: "Qoder CLI",
  workbuddy: "WorkBuddy / CodeBuddy",
  qwencode: "Qwen Code",
  deepseekcli: "DeepSeek Harness",
  kilocode: "Kilocode",
  ampcli: "Amp",
  auggie: "Auggie",
  customcli: "Custom CLI",
  typesafe: "System One",
};

/** 路由专用应用的图标名（ProviderIcon 注册名；Droid 的官方图标叫 Factory）。 */
export const LOCAL_ROUTABLE_APP_ICONS: Record<LocalRoutableAppId, string> = {
  commandcode: "commandcode",
  crush: "crush",
  droid: "factory",
  kimi: "kimi",
  atomcode: "atomcode",
  omo: "omo",
  cursorcli: "cursor",
  cline: "cline",
  copilotcli: "githubcopilot",
  kirocli: "kiro",
  goose: "goose",
  aider: "aider",
  qodercli: "qoder",
  workbuddy: "workbuddy",
  qwencode: "qwen",
  deepseekcli: "deepseek",
  kilocode: "kilocode",
  ampcli: "amp",
  auggie: "auggie",
  customcli: "terminal",
};

export function isRoutableAppId(appId: string): appId is RoutableAppId {
  return (ROUTABLE_APP_IDS as string[]).includes(appId);
}

/** 支持 Stack 模式的应用（后端 `mode::stack::supports_stack` 的镜像）。 */
export type StackAppId = Extract<ProxyAppId, "claude" | "codex">;

export const STACK_APP_IDS: StackAppId[] = ["claude", "codex"];

export function isStackAppId(appId: string): appId is StackAppId {
  return (STACK_APP_IDS as string[]).includes(appId);
}

export type AdditiveAppId = Extract<
  AppId,
  "opencode" | "openclaw" | "hermes" | "pi" | "mcode" | "zcode"
>;

export const ADDITIVE_APP_IDS: AdditiveAppId[] = [
  "mcode",
  "opencode",
  "openclaw",
  "hermes",
  "pi",
  "zcode",
];

export function isAdditiveAppId(appId: string): appId is AdditiveAppId {
  return (ADDITIVE_APP_IDS as string[]).includes(appId);
}

/**
 * 切换只替换关键字段的应用：供应商编辑器显示「切到这个供应商之后配置文件的样子」，由后端
 * `ProviderService::editor_view` 投影。
 */
export const EDITOR_VIEW_APP_IDS: AppId[] = [
  "claude",
  "codex",
  "gemini",
  "grokbuild",
];

export function usesEditorView(appId: AppId): boolean {
  return EDITOR_VIEW_APP_IDS.includes(appId);
}

/** Claude Desktop、OpenClaw 不由 PHI 管理 MCP；Pi 1.0 起内置 MCP（`~/.pi/agent/mcp.json`），Antigravity CLI 走 `~/.gemini/config/mcp_config.json` */
export type McpAppId = Exclude<AppId, "claude-desktop" | "openclaw">;
export const MCP_APP_IDS: McpAppId[] = [
  "claude",
  "codex",
  "gemini",
  "antigravity",
  "grokbuild",
  "opencode",
  "hermes",
  "pi",
  "mcode",
];

export function isMcpAppId(appId: string): appId is McpAppId {
  return (MCP_APP_IDS as string[]).includes(appId);
}

export const APP_ICON_MAP: Record<AppId, AppConfig> = {
  claude: {
    label: "Claude",
    icon: <ClaudeIcon size={14} />,
    activeClass:
      "bg-orange-500/10 ring-1 ring-orange-500/20 hover:bg-orange-500/20 text-orange-600 dark:text-orange-400",
    badgeClass:
      "bg-orange-500/10 text-orange-700 dark:text-orange-300 hover:bg-orange-500/20 border-0 gap-1.5",
  },
  "claude-desktop": {
    label: "Claude Desktop",
    icon: <ClaudeIcon size={14} />,
    activeClass:
      "bg-amber-500/10 ring-1 ring-amber-500/20 hover:bg-amber-500/20 text-amber-700 dark:text-amber-300",
    badgeClass:
      "bg-amber-500/10 text-amber-700 dark:text-amber-300 hover:bg-amber-500/20 border-0 gap-1.5",
  },
  codex: {
    label: "Codex",
    icon: <CodexIcon size={14} />,
    activeClass:
      "bg-green-500/10 ring-1 ring-green-500/20 hover:bg-green-500/20 text-green-600 dark:text-green-400",
    badgeClass:
      "bg-green-500/10 text-green-700 dark:text-green-300 hover:bg-green-500/20 border-0 gap-1.5",
  },
  gemini: {
    label: "Gemini",
    icon: <GeminiIcon size={14} />,
    activeClass:
      "bg-blue-500/10 ring-1 ring-blue-500/20 hover:bg-blue-500/20 text-blue-600 dark:text-blue-400",
    badgeClass:
      "bg-blue-500/10 text-blue-700 dark:text-blue-300 hover:bg-blue-500/20 border-0 gap-1.5",
  },
  // Antigravity CLI 是 Gemini CLI 的继任者，图标用它与众不同的配色，避免与 Gemini 混淆。
  antigravity: {
    label: "Antigravity",
    icon: (
      <ProviderIcon
        icon="antigravity"
        name="Antigravity"
        size={14}
        showFallback={false}
      />
    ),
    activeClass:
      "bg-teal-500/10 ring-1 ring-teal-500/20 hover:bg-teal-500/20 text-teal-700 dark:text-teal-300",
    badgeClass:
      "bg-teal-500/10 text-teal-700 dark:text-teal-300 hover:bg-teal-500/20 border-0 gap-1.5",
  },
  grokbuild: {
    label: "Grok Build",
    icon: (
      <ProviderIcon
        icon="grok"
        name="Grok Build"
        size={14}
        showFallback={false}
      />
    ),
    activeClass:
      "bg-cyan-500/10 ring-1 ring-cyan-500/20 hover:bg-cyan-500/20 text-cyan-700 dark:text-cyan-300",
    badgeClass:
      "bg-cyan-500/10 text-cyan-700 dark:text-cyan-300 hover:bg-cyan-500/20 border-0 gap-1.5",
  },
  opencode: {
    label: "OpenCode",
    icon: (
      <ProviderIcon
        icon="opencode"
        name="OpenCode"
        size={14}
        showFallback={false}
      />
    ),
    activeClass:
      "bg-indigo-500/10 ring-1 ring-indigo-500/20 hover:bg-indigo-500/20 text-indigo-600 dark:text-indigo-400",
    badgeClass:
      "bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-500/20 border-0 gap-1.5",
  },
  openclaw: {
    label: "OpenClaw",
    icon: <OpenClawIcon size={14} />,
    activeClass:
      "bg-rose-500/10 ring-1 ring-rose-500/20 hover:bg-rose-500/20 text-rose-600 dark:text-rose-400",
    badgeClass:
      "bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-500/20 border-0 gap-1.5",
  },
  hermes: {
    label: "Hermes",
    icon: (
      <ProviderIcon
        icon="hermes"
        name="Hermes"
        size={14}
        showFallback={false}
      />
    ),
    activeClass:
      "bg-violet-500/10 ring-1 ring-violet-500/20 hover:bg-violet-500/20 text-violet-600 dark:text-violet-400",
    badgeClass:
      "bg-violet-500/10 text-violet-700 dark:text-violet-300 hover:bg-violet-500/20 border-0 gap-1.5",
  },
  zcode: {
    label: "ZCode",
    icon: (
      <ProviderIcon icon="zcode" name="ZCode" size={14} showFallback={false} />
    ),
    activeClass: "bg-sky-500/10 text-sky-600 dark:text-sky-400",
    badgeClass: "bg-sky-500/10 text-sky-700 dark:text-sky-300 border-0 gap-1.5",
  },
  mcode: {
    label: "MiniMax Code",
    icon: <ProviderIcon icon="minimax" name="MiniMax Code" size={14} />,
    activeClass: "bg-orange-500/10 text-orange-600 dark:text-orange-400",
    badgeClass:
      "bg-orange-500/10 text-orange-700 dark:text-orange-300 border-0 gap-1.5",
  },
  pi: {
    label: "Pi",
    icon: <ProviderIcon icon="pi" name="Pi" size={14} showFallback={false} />,
    activeClass:
      "bg-fuchsia-500/10 ring-1 ring-fuchsia-500/20 hover:bg-fuchsia-500/20 text-fuchsia-600 dark:text-fuchsia-400",
    badgeClass:
      "bg-fuchsia-500/10 text-fuchsia-700 dark:text-fuchsia-300 hover:bg-fuchsia-500/20 border-0 gap-1.5",
  },
};

/**
 * 应用图标名（ProviderIcon 注册名）。路由流程图等只按 id 渲染图标的地方用它。
 * 应用 id 不等于图标名：Claude Desktop 用 Claude 的标，Grok Build 用 Grok 的标。
 */
const APP_ICON_NAMES: Record<string, string> = {
  "claude-desktop": "claude",
  grokbuild: "grok",
  mcode: "minimax",
};

export function getAppIconName(appId: string): string | null {
  if (isLocalRoutableAppId(appId)) return LOCAL_ROUTABLE_APP_ICONS[appId];
  if (APP_ICON_NAMES[appId]) return APP_ICON_NAMES[appId];
  return appId in APP_ICON_MAP ? appId : null;
}

export function getAppLabel(appId: string): string {
  return (
    LOCAL_ROUTABLE_APP_LABELS[appId] ??
    APP_ICON_MAP[appId as AppId]?.label ??
    appId
  );
}
