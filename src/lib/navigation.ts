import type { AppId } from "@/lib/api";

/**
 * 主窗口的导航模型（v8）：侧栏点应用进它的首页（九宫格），首页宫格跳到各功能；
 * 设置是侧栏一级入口，分区是页内标签，高级分区由「专家模式」唤出。
 *
 * - 应用页：首页（home）、供应商页；OpenClaw 还有工作区页，Hermes 有记忆页。
 * - 全局页：路由（供应商与路由总览是它的两个页签）、用量统计、插件中心、
 *   工具箱（MCP / Skills / 提示词 / 会话 是它的四个页签，视图 `toolbox:<tab>`）。
 *   插件中心是主页（卡片列表），`plugin:<id>` 是某个插件在插件中心里的页签，
 *   也可以钉在侧栏一级导航。任务看板不再是独立的一级页，而是插件中心里的
 *   `plugin:task-board`。
 * - 设置：侧栏里的一个一级入口，分区（通用/应用/网关/数据/关于）
 *   是设置页内的标签，不再单独跳转。
 *   授权中心已取消：订阅型账号统一在「供应商 → 订阅」里登录与管理。
 */

export type AppPage = "home" | "providers" | "workspace" | "hermesMemory";

/**
 * 工具箱里的页签：MCP / Skills / 提示词 / 会话。
 *
 * 侧栏只留一个「工具箱」入口，这四项在页面里是页签。把「开的是哪个页签」
 * 编码进视图本身（和 `plugin:<id>` 同一套做法），侧栏高亮、重启后的上次位置
 * 就共用同一份状态，不需要再维护第二份「当前页签」。
 */
export const TOOLBOX_VIEW_PREFIX = "toolbox:";

export const TOOLBOX_TABS = [
  "mcp",
  "connectors",
  "skills",
  "prompts",
  "sessions",
] as const;

export type ToolboxTab = (typeof TOOLBOX_TABS)[number];

export type ToolboxView = `${typeof TOOLBOX_VIEW_PREFIX}${ToolboxTab}`;

/** 还没有记住过页签时，侧栏「工具箱」落在哪一页。 */
export const DEFAULT_TOOLBOX_TAB: ToolboxTab = "mcp";

/** 页签 → 工具箱视图。 */
export function toolboxView(tab: ToolboxTab): ToolboxView {
  return `${TOOLBOX_VIEW_PREFIX}${tab}`;
}

/** 工具箱视图 → 页签；不是工具箱页时返回 null。 */
export function toolboxTabFromView(
  view: string | null | undefined,
): ToolboxTab | null {
  if (!view || !view.startsWith(TOOLBOX_VIEW_PREFIX)) return null;
  const tab = view.slice(TOOLBOX_VIEW_PREFIX.length);
  return (TOOLBOX_TABS as readonly string[]).includes(tab)
    ? (tab as ToolboxTab)
    : null;
}

/**
 * 插件中心里的插件页：`plugin:<id>`。
 *
 * 插件中心主页是 `plugins`，打开某张插件卡片后才切到这个视图。把「开了哪个
 * 插件」编码进视图本身，侧栏的钉住入口、重启后的上次位置、页签高亮就能共用
 * 同一份状态，不需要再维护第二份「当前插件」状态。
 */
export const PLUGIN_VIEW_PREFIX = "plugin:";

export type PluginView = `${typeof PLUGIN_VIEW_PREFIX}${string}`;

/**
 * 工作区工作台页签：`workspace:<tab>`。
 *
 * 点击侧栏某个工作区（目录）后进入该工作区的工作台，默认落在「智能体 / 看板」。
 * 与 OpenClaw 专属的 `AppPage = "workspace"` 不冲突（这里带 `workspace:` 前缀）。
 */
export const WORKSPACE_VIEW_PREFIX = "workspace:";

export const WORKSPACE_TABS = [
  "chat",
  "board",
  "review",
  "files",
  "terminal",
  "sessions",
] as const;

export type WorkspaceTab = (typeof WORKSPACE_TABS)[number];

export type WorkspaceView = `${typeof WORKSPACE_VIEW_PREFIX}${WorkspaceTab}`;

/** 点击侧栏工作区默认直接进入「对话」工作台，0 门槛开聊并自动挂载当前工作区。 */
export const DEFAULT_WORKSPACE_TAB: WorkspaceTab = "chat";

export function workspaceView(tab: WorkspaceTab): WorkspaceView {
  return `${WORKSPACE_VIEW_PREFIX}${tab}`;
}

export function workspaceTabFromView(
  view: string | null | undefined,
): WorkspaceTab | null {
  if (!view || !view.startsWith(WORKSPACE_VIEW_PREFIX)) return null;
  const tab = view.slice(WORKSPACE_VIEW_PREFIX.length);
  return (WORKSPACE_TABS as readonly string[]).includes(tab)
    ? (tab as WorkspaceTab)
    : null;
}

/**
 * 全局 Bot 与群组对话视图：`bot:<id>` / `group:<id>`。
 *
 * 与工作区解耦：点击侧栏任意 Bot 或群组即进入独立原生对话工作台，可按需动态挂载工作区。
 */
export const BOT_VIEW_PREFIX = "bot:";
export const GROUP_VIEW_PREFIX = "group:";

export type BotView = `${typeof BOT_VIEW_PREFIX}${string}`;
export type GroupView = `${typeof GROUP_VIEW_PREFIX}${string}`;

export function botView(botId: string): BotView {
  return `${BOT_VIEW_PREFIX}${botId}`;
}

export function groupView(groupId: string): GroupView {
  return `${GROUP_VIEW_PREFIX}${groupId}`;
}

export function botIdFromView(view: string | null | undefined): string | null {
  if (!view || !view.startsWith(BOT_VIEW_PREFIX)) return null;
  const id = view.slice(BOT_VIEW_PREFIX.length);
  return id || null;
}

export function groupIdFromView(
  view: string | null | undefined,
): string | null {
  if (!view || !view.startsWith(GROUP_VIEW_PREFIX)) return null;
  const id = view.slice(GROUP_VIEW_PREFIX.length);
  return id || null;
}

export function isBotChatView(
  view: string | null | undefined,
): view is BotView | GroupView {
  return botIdFromView(view) !== null || groupIdFromView(view) !== null;
}

export type GlobalPage =
  | "inbox"
  | "governance"
  | "routingOverview"
  | "plugins"
  | "devices"
  | "usage"
  | ToolboxView
  | PluginView
  | WorkspaceView
  | BotView
  | GroupView;

export type View = AppPage | GlobalPage | "settings";

/** 插件 id → 插件页视图。 */
export function pluginView(pluginId: string): PluginView {
  return `${PLUGIN_VIEW_PREFIX}${pluginId}`;
}

/** 插件页视图 → 插件 id；不是插件页时返回 null。 */
export function pluginIdFromView(
  view: string | null | undefined,
): string | null {
  if (!view || !view.startsWith(PLUGIN_VIEW_PREFIX)) return null;
  const pluginId = view.slice(PLUGIN_VIEW_PREFIX.length);
  return pluginId || null;
}

export type SettingsSection =
  | "general"
  | "apps"
  | "routing"
  | "devices"
  | "network"
  | "data"
  | "about";

export const SETTINGS_SECTIONS: SettingsSection[] = [
  "general",
  "apps",
  "routing",
  "devices",
  "network",
  "data",
  "about",
];

/**
 * 非专家模式下设置页显示的标签。network（全局代理）
 * 属于高级功能，由「专家模式」开关唤出（见 GeneralSection）。
 * 原「配置目录」分区已并入各应用首页的配置弹窗，不再是独立分区。
 */
const DEFAULT_SETTINGS_SECTIONS: SettingsSection[] = [
  "general",
  "apps",
  "routing",
  "devices",
  "data",
  "about",
];

export function visibleSettingsSections(
  expertMode: boolean,
): SettingsSection[] {
  return expertMode ? SETTINGS_SECTIONS : DEFAULT_SETTINGS_SECTIONS;
}

const APP_PAGES: AppPage[] = ["home", "providers", "workspace", "hermesMemory"];

const GLOBAL_PAGES: Exclude<
  GlobalPage,
  PluginView | ToolboxView | WorkspaceView | BotView | GroupView
>[] = ["inbox", "governance", "routingOverview", "plugins", "devices", "usage"];

export const VIEW_STORAGE_KEY = "phi-last-view";
export const APP_STORAGE_KEY = "phi-last-app";

/**
 * 旧版视图名 → 新视图（OpenClaw 的三个配置页合成了一个；配置改为弹窗）。
 * 供应商页并进了路由页的「供应商」页签，旧视图名回落到路由页。
 */
const LEGACY_VIEWS: Record<string, View> = {
  auth: "settings",
  apps: "settings",
  providerCatalog: "routingOverview",
  openclawEnv: "workspace",
  openclawTools: "workspace",
  openclawAgents: "workspace",
  openclawConfig: "providers",
  appConfig: "settings",
  // 成绩单曾经是侧栏一级页，现在是插件中心里的一张卡片。
  reportCard: pluginView("report-card"),
  // 任务看板同理：旧链接与上次停留的 "tasks" 落到插件中心的任务看板页签。
  tasks: pluginView("task-board"),
  // 工具箱的五个子页收进了同一个页面：旧视图名落到对应的页签。
  mcp: toolboxView("mcp"),
  connectors: toolboxView("connectors"),
  skills: toolboxView("skills"),
  // 「发现」是 Skills 页签里的二级页签，旧链接只能落到 Skills 页签。
  skillsDiscovery: toolboxView("skills"),
  prompts: toolboxView("prompts"),
  sessions: toolboxView("sessions"),
};

export function isAppPage(view: View): view is AppPage {
  return (APP_PAGES as string[]).includes(view);
}

export function isGlobalPage(view: View): view is GlobalPage {
  return (
    pluginIdFromView(view) !== null ||
    toolboxTabFromView(view) !== null ||
    workspaceTabFromView(view) !== null ||
    isBotChatView(view) ||
    (GLOBAL_PAGES as string[]).includes(view)
  );
}

export function parseView(value: string | null | undefined): View | null {
  if (!value) return null;
  if (value in LEGACY_VIEWS) return LEGACY_VIEWS[value];
  if (value === "settings") return "settings";
  if ((APP_PAGES as string[]).includes(value)) return value as AppPage;
  if ((GLOBAL_PAGES as string[]).includes(value)) return value as GlobalPage;
  const toolboxTab = toolboxTabFromView(value);
  if (toolboxTab) return toolboxView(toolboxTab);
  const pluginId = pluginIdFromView(value);
  if (pluginId) return pluginView(pluginId);
  const wsTab = workspaceTabFromView(value);
  if (wsTab) return workspaceView(wsTab);
  const botId = botIdFromView(value);
  if (botId) return botView(botId);
  const groupId = groupIdFromView(value);
  if (groupId) return groupView(groupId);
  return null;
}

/** 应用专属页只对它所属的应用成立；换了应用就回到首页。 */
export function appPageBelongsTo(page: AppPage, app: AppId): boolean {
  switch (page) {
    case "home":
    case "providers":
      return true;
    case "workspace":
      return app === "openclaw";
    case "hermesMemory":
      return app === "hermes";
  }
}

export function readStoredView(): View {
  try {
    return parseView(localStorage.getItem(VIEW_STORAGE_KEY)) ?? "providers";
  } catch {
    return "providers";
  }
}

export function storeView(view: View) {
  try {
    localStorage.setItem(VIEW_STORAGE_KEY, view);
  } catch {
    // 存不了就算了：下次启动回到供应商页
  }
}

const TOOLBOX_TAB_STORAGE_KEY = "phi-toolbox-tab";

/** 侧栏「工具箱」从别处点回来时落在上次那个页签，没记过就用默认页签。 */
export function readStoredToolboxTab(): ToolboxTab {
  try {
    const tab = localStorage.getItem(TOOLBOX_TAB_STORAGE_KEY);
    return tab && (TOOLBOX_TABS as readonly string[]).includes(tab)
      ? (tab as ToolboxTab)
      : DEFAULT_TOOLBOX_TAB;
  } catch {
    return DEFAULT_TOOLBOX_TAB;
  }
}

export function storeToolboxTab(tab: ToolboxTab) {
  try {
    localStorage.setItem(TOOLBOX_TAB_STORAGE_KEY, tab);
  } catch {
    // 存不了就算了：下次点「工具箱」回到默认页签
  }
}

export const WORKSPACE_ROOT_STORAGE_KEY = "phi-last-workspace";

export function readStoredWorkspaceRoot(): string | null {
  try {
    return localStorage.getItem(WORKSPACE_ROOT_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function storeWorkspaceRoot(root: string | null) {
  try {
    if (root) localStorage.setItem(WORKSPACE_ROOT_STORAGE_KEY, root);
    else localStorage.removeItem(WORKSPACE_ROOT_STORAGE_KEY);
  } catch {
    // 存不了就算了：本次会话内仍保持当前工作区
  }
}

/**
 * 旧的设置页签名 → 新的设置分组。
 */
export function normalizeSettingsSection(
  tab: string | null | undefined,
): SettingsSection {
  switch (tab) {
    case "proxy":
    case "routing":
      return "routing";
    case "advanced":
    case "data":
      return "data";
    // 已取消的授权中心分区：旧链接 / 旧存储值回落到通用
    case "auth":
      return "general";
    case "apps":
    case "network":
    case "devices":
    case "about":
    case "general":
      return tab;
    default:
      return "general";
  }
}

/** 提示词、会话页在 Claude Desktop 上看的是 Claude Code 的内容（两者共用）。 */
export function sharedFeatureAppOf(app: AppId): AppId {
  return app === "claude-desktop" ? "claude" : app;
}
