import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentType,
} from "react";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ShieldCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  GoldenFinger,
  MonitorSmartphone,
  Search,
} from "@/components/icons/phiIconSet";
import {
  ChevronDown,
  ChevronRight,
  FolderX,
  ListChecks,
  MoreHorizontal,
  Pencil,
  Trash2,
  X,
} from "@/components/icons/phiIconSet";
import {
  PhiBlocks as Blocks,
  PhiBot as Bot,
  PhiChartColumn as ChartColumn,
  PhiCrown as Crown,
  PhiFolder as Folder,
  PhiFolderGit as FolderGit2,
  PhiFolderOpen as FolderOpen,
  PhiFolderPlus as FolderPlus,
  PhiPlus as Plus,
  PhiRoute as Route,
  PhiSettings as Settings,
  PhiToolCase as ToolCase,
  PhiUsers as Users,
} from "@/components/icons/PhiIcons";
import type { GlobalPage, View } from "@/lib/navigation";
import {
  botIdFromView,
  groupIdFromView,
  isAppPage,
  pluginView,
  readStoredToolboxTab,
  toolboxTabFromView,
  toolboxView,
  workspaceTabFromView,
} from "@/lib/navigation";
import type { TaskWorkspace } from "@/lib/api/tasks";
import {
  botsApi,
  isLeadBot,
  type BotGroup,
  type BotThread,
} from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import { AgentAvatar } from "@/components/tasks/AgentAvatar";
import type {
  WorkspaceActivityItem,
  WorkspaceBadgeCounts,
} from "@/hooks/useWorkspaces";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useUpdate } from "@/contexts/UpdateContext";
import { sidebarWidth, useSidebarCollapsed } from "@/hooks/useSidebarCollapsed";
import {
  usePluginCenterEntries,
  type PluginCenterEntry,
} from "@/hooks/usePluginCatalog";
import { useSidebarStatus } from "@/hooks/useSidebarStatus";
import { shortMachineName } from "@/hooks/useRemoteNodes";
import type {
  RemoteBotItem,
  RemoteGroupItem,
  RemoteWorkspaceItem,
} from "@/lib/api/net";
import { fmtUsd } from "@/components/usage/format";
import { HoverTip } from "@/components/ui/hover-tip";
import { DRAG_REGION_ATTR, DRAG_REGION_STYLE, isMac } from "@/lib/platform";
import { dispatchGoldenFinger } from "@/lib/goldenFinger";
import { cn } from "@/lib/utils";
// 日间用黑 φ、夜间用白 φ：跟随主题的双版本
import phiLogoLight from "@/assets/icons/phi/phi-logo-light.png";
import phiLogoDark from "@/assets/icons/phi/phi-logo-dark.png";

const NO_DRAG = { WebkitAppRegion: "no-drag" } as React.CSSProperties;

type IconComponent = ComponentType<{ className?: string }>;

interface SidebarProps {
  view: View;
  /** 全局 Bots 列表（与 RouterAgent 共享 SSOT）。 */
  bots?: RouterAgent[];
  /** 全局 Bot 群组列表。 */
  botGroups?: BotGroup[];
  /** 已配对在线设备的远端 Bots（同级展示并带机器名徽章）。 */
  remoteBots?: RemoteBotItem[];
  /** 已配对在线设备的远端群组（同级展示并带机器名徽章）。 */
  remoteGroups?: RemoteGroupItem[];
  /** 已配对在线设备的远端工作区（同级展示并带机器名徽章）。 */
  remoteWorkspaces?: RemoteWorkspaceItem[];
  /** 当前选中的远端 Bot / 群组 / 工作区 key。 */
  selectedRemoteKey?: string | null;
  onSelectRemoteBot?: (bot: RemoteBotItem) => void;
  onSelectRemoteGroup?: (group: RemoteGroupItem) => void;
  onSelectRemoteWorkspace?: (workspace: RemoteWorkspaceItem) => void;
  /** 点击某个全局 Bot：进入该 Bot 的原生对话工作台。 */
  onSelectBot?: (botId: string) => void;
  /** 点击某个 Bot 群组：进入该群组的协作对话工作台。 */
  onSelectGroup?: (groupId: string) => void;
  /** 点击新建 Bot。 */
  onCreateBot?: () => void;
  /** 点击编辑 Bot。 */
  onEditBot?: (bot: RouterAgent) => void;
  /** 点击删除 Bot。 */
  onDeleteBot?: (botId: string) => void;
  /** 点击新建群组。 */
  onCreateGroup?: () => void;
  /** 点击编辑群组。 */
  onEditGroup?: (group: BotGroup) => void;
  /** 点击删除群组。 */
  onDeleteGroup?: (groupId: string) => void;
  /** 已登记的工作区（目录）列表，作为左侧栏中下区主体内容。 */
  workspaces: TaskWorkspace[];
  /** 当前选中的工作区根路径。 */
  activeWorkspaceRoot: string | null;
  /** 每个工作区的实时计数（运行中 Agent、待审阅、活跃终端）。 */
  workspaceBadges?: Record<string, WorkspaceBadgeCounts>;
  /** 每个工作区下可展开查看的活跃运行、待审阅与活跃终端子项。 */
  workspaceActivities?: Record<string, WorkspaceActivityItem[]>;
  /** 点击唤起全局 Cmd+K 快捷命令面板。 */
  onOpenCommandPalette?: () => void;
  /** 点击左侧栏某个工作区：进入该工作区的工作台（默认「对话」）。 */
  onSelectWorkspace: (root: string) => void;
  /** 点击工作区展开后的具体子项：直达对应页签与终端会话。 */
  onSelectWorkspaceActivity?: (
    root: string,
    item: WorkspaceActivityItem,
  ) => void;
  /** 点击工作区展开后的话题：直达对应 Bot / 群组话题。 */
  onSelectWorkspaceThread?: (root: string, thread: BotThread) => void;
  /** 点击「添加工作区」：打开系统目录选择器并登记工作区。 */
  onAddWorkspace: () => void;
  /** 从侧栏移除工作区登记（不删磁盘文件）。 */
  onRemoveWorkspace: (root: string) => void;
  /** 在系统文件管理器中显示该目录。 */
  onRevealWorkspace?: (root: string) => void;
  onSelectPage: (page: GlobalPage | "settings") => void;
  /** 在线已配对设备数（用于在左侧一级入口「设备」上显示绿色在线指示点）。 */
  onlineDeviceCount?: number;
  liveBotStates?: Record<
    string,
    "running" | "done" | "awaiting_user" | "error" | "cancelled"
  >;
  /** 全局收件箱待处理计数（待我确认 + 执行中）。 */
  inboxAttentionCount?: number;
  /** 打开了「启动时检查应用更新」并且查到了新版本 */
  appsUpdateAvailable?: boolean;
  /** 钉在侧栏一级导航的插件 id（顺序即显示顺序） */
  pinnedPlugins?: string[];
}

type DirectoryProps = SidebarProps & {
  collapsed: boolean;
};

const EMPTY_BOTS: RouterAgent[] = [];
const EMPTY_GROUPS: BotGroup[] = [];
const EMPTY_BADGES: Record<string, WorkspaceBadgeCounts> = {};
const EMPTY_ACTIVITIES: Record<string, WorkspaceActivityItem[]> = {};
const BOTS_VISIBLE_CAP = 8;

/**
 * 主导航（v9）：顶条 44 → 品牌行（PHI + 今日花费）→ 路由/插件中心/工具箱/设置 → 滚动区（工作区目录列表）。
 *
 * 原侧栏的应用配置入口已并入「路由」页第三个页签（路由 / 供应商 / 应用）；
 * 侧栏主体聚焦于工作区（本地目录），点选任意工作区即可进入该项目的智能体/看板、审阅、终端与会话。
 */
export function Sidebar(props: SidebarProps) {
  const { t } = useTranslation();
  const navRef = useRef<HTMLElement>(null);
  const { collapsed, toggle } = useSidebarCollapsed(navRef);
  const status = useSidebarStatus();

  return (
    <nav
      ref={navRef}
      data-tui-sidebar
      data-sidebar-collapsed={collapsed && isMac()}
      aria-label={t("nav.mainLabel")}
      className={cn(
        "phi-glass-sidebar relative flex h-full shrink-0 flex-col overflow-hidden whitespace-nowrap text-body text-fg-1",
      )}
      style={{ width: sidebarWidth(collapsed) }}
    >
      <a
        href="#main-content"
        className="absolute -start-[999px] top-2 z-10 rounded-control bg-surface px-2 py-1 text-caption shadow-v7-sm focus:start-2"
      >
        {t("nav.skipToContent")}
      </a>
      <SidebarTopBar
        collapsed={collapsed}
        onToggle={toggle}
        todayCost={status.todayCost}
        usageSelected={props.view === "usage"}
        onOpenUsage={() => props.onSelectPage("usage")}
      />
      <MainDirectory {...props} collapsed={collapsed} />
    </nav>
  );
}

function SidebarTopBar({
  collapsed,
  onToggle,
  todayCost,
  usageSelected,
  onOpenUsage,
}: {
  collapsed: boolean;
  onToggle: () => void;
  todayCost: number;
  usageSelected: boolean;
  onOpenUsage: () => void;
}) {
  const { t } = useTranslation();

  const label = t(collapsed ? "nav.expandSidebar" : "nav.collapseSidebar");
  const toggleButton = (
    <HoverTip
      content={label}
      side={collapsed ? "right" : "left"}
      disableHoverableContent
    >
      <button
        type="button"
        onClick={onToggle}
        aria-label={label}
        aria-expanded={!collapsed}
        style={NO_DRAG}
        className="phi-glass-nav-item flex h-6 w-6 items-center justify-center rounded-control text-fg-2 transition-[background-color,color,scale] hover:text-fg-1 active:scale-[0.96]"
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 256 256"
          className="size-[16px]"
          fill="currentColor"
        >
          <path d="M216 40H40a16 16 0 0 0-16 16v144a16 16 0 0 0 16 16h176a16 16 0 0 0 16-16V56a16 16 0 0 0-16-16M40 56h40v144H40Zm176 144H96V56h120z" />
        </svg>
      </button>
    </HoverTip>
  );

  const brand = (
    <span className="pointer-events-none me-auto flex min-w-0 items-center gap-1.5">
      <img
        src={phiLogoLight}
        alt=""
        draggable={false}
        className="size-[16px] shrink-0 dark:hidden"
      />
      <img
        src={phiLogoDark}
        alt=""
        draggable={false}
        className="hidden size-[16px] shrink-0 dark:block"
      />
      <span className="text-[13px] font-semibold leading-none tracking-[0.06em] text-fg-1">
        PHI
      </span>
    </span>
  );

  const todayLabel = t("nav.todayCost", { cost: fmtUsd(todayCost, 2) });
  const usageTip = `${t("nav.usage")} · ${todayLabel}`;

  const usageIconButton = (
    <HoverTip
      content={usageTip}
      side={collapsed ? "right" : "bottom"}
      disableHoverableContent
    >
      <button
        type="button"
        onClick={onOpenUsage}
        aria-current={usageSelected ? "page" : undefined}
        aria-label={usageTip}
        style={NO_DRAG}
        className={cn(
          "flex h-6 w-6 items-center justify-center rounded-control text-fg-3 transition-[background-color,box-shadow,color,scale] hover:text-fg-1 active:scale-[0.96]",
          usageSelected ? "phi-glass-pill text-fg-1" : "phi-glass-nav-item",
        )}
      >
        <ChartColumn aria-hidden className="h-[15px] w-[15px]" />
      </button>
    </HoverTip>
  );

  const usageRail = (
    <HoverTip content={usageTip} side="right" disableHoverableContent>
      <button
        type="button"
        onClick={onOpenUsage}
        aria-label={usageTip}
        aria-current={usageSelected ? "page" : undefined}
        style={NO_DRAG}
        className={cn(
          "flex h-7 w-7 items-center justify-center rounded-control text-fg-3 transition-[background-color,box-shadow,color] hover:text-fg-1",
          usageSelected ? "phi-glass-pill text-fg-1" : "phi-glass-nav-item",
        )}
      >
        <ChartColumn aria-hidden className="h-[18px] w-[18px]" />
      </button>
    </HoverTip>
  );

  if (isMac()) {
    return (
      <>
        <div
          className="h-[36px] shrink-0"
          {...DRAG_REGION_ATTR}
          style={DRAG_REGION_STYLE as React.CSSProperties}
        />
        {collapsed ? (
          <>
            <div className="flex h-8 shrink-0 items-center justify-center">
              {toggleButton}
            </div>
            <div className="mb-2 flex h-8 shrink-0 items-center justify-center">
              {usageRail}
            </div>
          </>
        ) : (
          <div
            className="mb-[14px] flex h-[28px] shrink-0 items-center gap-1 pe-[7px] ps-[12px]"
            {...DRAG_REGION_ATTR}
            style={DRAG_REGION_STYLE as React.CSSProperties}
          >
            {brand}
            {usageIconButton}
            {toggleButton}
          </div>
        )}
      </>
    );
  }

  return (
    <>
      <div
        className={cn(
          "flex h-[46px] shrink-0 items-center gap-0.5 px-2.5",
          collapsed ? "justify-center" : "justify-end",
        )}
        {...DRAG_REGION_ATTR}
        style={DRAG_REGION_STYLE as React.CSSProperties}
      >
        {!collapsed && brand}
        {!collapsed && usageIconButton}
        {toggleButton}
      </div>
      {collapsed && (
        <div className="mb-1 flex h-8 shrink-0 items-center justify-center">
          {usageRail}
        </div>
      )}
    </>
  );
}

// ─── 主目录 ────────────────────────────────────────────────────────────────

function MainDirectory({
  collapsed,
  view,
  bots = EMPTY_BOTS,
  botGroups = EMPTY_GROUPS,
  remoteBots = [],
  remoteGroups = [],
  remoteWorkspaces = [],
  selectedRemoteKey = null,
  onSelectRemoteBot,
  onSelectRemoteGroup,
  onSelectRemoteWorkspace,
  onSelectBot,
  onSelectGroup,
  onCreateBot,
  onEditBot,
  onDeleteBot,
  onCreateGroup,
  onEditGroup,
  onDeleteGroup,
  workspaces,
  activeWorkspaceRoot,
  workspaceBadges = EMPTY_BADGES,
  workspaceActivities = EMPTY_ACTIVITIES,
  onSelectWorkspace,
  onSelectWorkspaceActivity,
  onSelectWorkspaceThread,
  onAddWorkspace,
  onRemoveWorkspace,
  onRevealWorkspace,
  onSelectPage,
  onOpenCommandPalette,
  onlineDeviceCount = 0,
  liveBotStates,
  inboxAttentionCount = 0,
  appsUpdateAvailable = false,
  pinnedPlugins = [],
}: DirectoryProps) {
  const { t } = useTranslation();
  const { hasUpdate, isReadyToInstall } = useUpdate();
  const pluginEntries = usePluginCenterEntries();
  const pinnedPluginEntries = useMemo(
    () =>
      pinnedPlugins
        .map((id) => pluginEntries.find((entry) => entry.id === id))
        .filter((entry): entry is PluginCenterEntry => Boolean(entry)),
    [pinnedPlugins, pluginEntries],
  );
  const workspaceListId = useId();
  const botsListId = useId();
  const [expandedRoots, setExpandedRoots] = useState<Record<string, boolean>>(
    {},
  );
  const [showAllBots, setShowAllBots] = useState(false);
  const [botQuery, setBotQuery] = useState("");
  const toggleWorkspaceExpand = (root: string) =>
    setExpandedRoots((prev) => ({ ...prev, [root]: !prev[root] }));
  const toolboxTab = toolboxTabFromView(view);
  const onWorkspacePage = workspaceTabFromView(view) !== null;
  const activeBotId = botIdFromView(view);
  const activeGroupId = groupIdFromView(view);
  // 单个应用详情页从「路由 → 应用」下钻进入，因此路由项保持高亮。
  const routingSelected = view === "routingOverview" || isAppPage(view);

  const orderedEntities = useMemo(() => {
    // 群主（Lead Bot）始终置顶，与其余单聊 Bot 归在一起；群组统一排在 Bots 下方，避免单 Bot 与群组交错打断视觉节奏
    const leadBots = bots.filter((b) => isLeadBot(b));
    const regularBots = bots.filter((b) => !isLeadBot(b));
    const pinnedBots = regularBots.filter((b) => b.pinned !== false);
    const otherBots = regularBots.filter((b) => b.pinned === false);
    const pinnedGroups = botGroups.filter((g) => g.pinned !== false);
    const otherGroups = botGroups.filter((g) => g.pinned === false);
    const items: Array<
      { kind: "group"; group: BotGroup } | { kind: "bot"; bot: RouterAgent }
    > = [
      ...leadBots.map((bot) => ({ kind: "bot" as const, bot })),
      ...pinnedBots.map((bot) => ({ kind: "bot" as const, bot })),
      ...otherBots.map((bot) => ({ kind: "bot" as const, bot })),
      ...pinnedGroups.map((group) => ({ kind: "group" as const, group })),
      ...otherGroups.map((group) => ({ kind: "group" as const, group })),
    ];
    return items;
  }, [botGroups, bots]);

  const normalizedBotQuery = botQuery.trim().toLowerCase();
  const filteredEntities = useMemo(() => {
    if (!normalizedBotQuery) return orderedEntities;
    return orderedEntities.filter((item) => {
      const name = item.kind === "bot" ? item.bot.name : item.group.name;
      const desc =
        item.kind === "bot" ? item.bot.description : item.group.description;
      return (
        name.toLowerCase().includes(normalizedBotQuery) ||
        desc.toLowerCase().includes(normalizedBotQuery)
      );
    });
  }, [orderedEntities, normalizedBotQuery]);

  const visibleEntities =
    normalizedBotQuery ||
    showAllBots ||
    filteredEntities.length <= BOTS_VISIBLE_CAP
      ? filteredEntities
      : filteredEntities.slice(0, BOTS_VISIBLE_CAP);
  const hiddenBotCount = Math.max(
    0,
    filteredEntities.length - visibleEntities.length,
  );

  return (
    <>
      {/* 侧栏主体滚动区：上段 Bots & 群组 + 下段工作区目录 */}
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col overflow-y-auto scroll-stable overflow-x-hidden pb-2 pt-0.5",
          collapsed && "no-scrollbar",
        )}
      >
        {/* ── 快捷命令面板入口（⌘K） + 金手指全局提炼入口（⌘⇧T） ───────── */}
        {!collapsed && (
          <div className="mb-1.5 flex shrink-0 items-center gap-1 px-2">
            {onOpenCommandPalette && (
              <button
                type="button"
                onClick={onOpenCommandPalette}
                className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-control border border-border bg-subtle px-2.5 text-[11.5px] text-fg-3 transition-colors hover:border-border-strong hover:text-fg-1"
              >
                <Search aria-hidden className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">
                  {t("nav.commandPalette", { defaultValue: "搜索或执行命令…" })}
                </span>
                <kbd className="ms-auto rounded border border-border bg-subtle px-1 py-0 text-[10px] font-mono text-fg-3">
                  {isMac() ? "⌘K" : "Ctrl+K"}
                </kbd>
              </button>
            )}
            <HoverTip
              content={`金手指：选中内容、语音或剪贴板一键转任务 (${isMac() ? "⌘⇧T" : "Ctrl+Shift+T"})`}
              side="right"
              disableHoverableContent
            >
              <button
                type="button"
                aria-label="金手指：一键提炼为任务"
                onClick={() => dispatchGoldenFinger()}
                className="group flex h-7 shrink-0 items-center gap-1 rounded-control border border-border bg-subtle px-2 text-[11.5px] text-fg-2 transition-colors hover:border-action hover:bg-action-soft hover:text-action"
              >
                <GoldenFinger
                  aria-hidden
                  className="h-3.5 w-3.5 shrink-0 text-action"
                />
                <span className="font-medium">金手指</span>
              </button>
            </HoverTip>
          </div>
        )}

        {/* ── 一屏全局舰队脉搏（Fleet Pulse，F-065）：有活跃/告警任务时置顶显示 ── */}
        {!collapsed &&
          (() => {
            const totals = Object.values(workspaceBadges).reduce(
              (acc, b) => ({
                failed: acc.failed + (b.failed ?? 0),
                needsYou: acc.needsYou + (b.needsYou ?? 0),
                running: acc.running + (b.running ?? 0),
              }),
              { failed: 0, needsYou: 0, running: 0 },
            );
            if (
              totals.failed === 0 &&
              totals.needsYou === 0 &&
              totals.running === 0
            ) {
              return null;
            }
            return (
              <button
                type="button"
                data-testid="fleet-pulse-strip"
                onClick={() => onSelectPage("inbox")}
                className="mx-2 mb-1.5 flex shrink-0 items-center justify-between gap-1.5 rounded-control border border-border bg-subtle px-2.5 py-1 text-[10.5px] transition-colors hover:border-border-strong"
              >
                <span className="truncate font-medium text-fg-2">舰队脉搏</span>
                <span className="flex shrink-0 items-center gap-1.5 font-mono tabular-nums">
                  {totals.failed > 0 && (
                    <span className="text-danger-text">败 {totals.failed}</span>
                  )}
                  {totals.needsYou > 0 && (
                    <span className="text-warning-text">
                      等 {totals.needsYou}
                    </span>
                  )}
                  {totals.running > 0 && (
                    <span className="text-action">跑 {totals.running}</span>
                  )}
                </span>
              </button>
            );
          })()}
        {/* ── 全局任务收件箱（跨工作区聚合视图） ────────────────────── */}
        {collapsed ? (
          <div className="mb-1.5 flex shrink-0 flex-col items-center gap-1">
            <HoverTip
              content={`金手指 · 一键转任务 (${isMac() ? "⌘⇧T" : "Ctrl+Shift+T"})`}
              side="right"
              disableHoverableContent
            >
              <button
                type="button"
                onClick={() => dispatchGoldenFinger()}
                aria-label="金手指：一键提炼为任务"
                className="phi-glass-nav-item flex h-8 w-10 items-center justify-center rounded-control text-action transition-[background-color,box-shadow] hover:bg-action-soft"
              >
                <GoldenFinger aria-hidden className="h-4 w-4 shrink-0" />
              </button>
            </HoverTip>
            <HoverTip
              content={
                inboxAttentionCount > 0
                  ? `收件箱（${inboxAttentionCount}）`
                  : "收件箱"
              }
              side="right"
              disableHoverableContent
            >
              <button
                type="button"
                onClick={() => onSelectPage("inbox")}
                aria-label="收件箱"
                aria-current={view === "inbox" ? "page" : undefined}
                className={cn(
                  "relative flex h-8 w-10 items-center justify-center rounded-control transition-[background-color,box-shadow]",
                  view === "inbox"
                    ? "phi-glass-pill text-fg-1"
                    : "phi-glass-nav-item text-fg-2 hover:text-fg-1",
                )}
              >
                <ListChecks aria-hidden className="h-4 w-4 shrink-0" />
                {inboxAttentionCount > 0 && (
                  <span
                    aria-hidden="true"
                    className="absolute end-1.5 top-1 h-2 w-2 rounded-full bg-action"
                  />
                )}
              </button>
            </HoverTip>
            <HoverTip content="治理中心" side="right" disableHoverableContent>
              <button
                type="button"
                onClick={() => onSelectPage("governance")}
                aria-label="治理中心"
                aria-current={view === "governance" ? "page" : undefined}
                className={cn(
                  "flex h-8 w-10 items-center justify-center rounded-control transition-[background-color,box-shadow]",
                  view === "governance"
                    ? "phi-glass-pill text-fg-1"
                    : "phi-glass-nav-item text-fg-2 hover:text-fg-1",
                )}
              >
                <ShieldCheck aria-hidden className="h-4 w-4 shrink-0" />
              </button>
            </HoverTip>
          </div>
        ) : (
          <div className="mb-2 shrink-0 px-2">
            <button
              type="button"
              onClick={() => onSelectPage("inbox")}
              aria-current={view === "inbox" ? "page" : undefined}
              className={cn(
                "flex h-7 w-full items-center gap-2 rounded-control px-2.5 text-[12px] transition-colors",
                view === "inbox"
                  ? "bg-selected font-medium text-fg-1"
                  : "text-fg-2 hover:bg-subtle hover:text-fg-1",
              )}
            >
              <ListChecks aria-hidden className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">收件箱</span>
              {inboxAttentionCount > 0 && (
                <span className="ms-auto rounded-full bg-action-soft px-1.5 py-0 text-[10.5px] font-medium tabular-nums text-action-text">
                  {inboxAttentionCount}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => onSelectPage("governance")}
              aria-current={view === "governance" ? "page" : undefined}
              className={cn(
                "mt-0.5 flex h-7 w-full items-center gap-2 rounded-control px-2.5 text-[12px] transition-colors",
                view === "governance"
                  ? "bg-selected font-medium text-fg-1"
                  : "text-fg-2 hover:bg-subtle hover:text-fg-1",
              )}
            >
              <ShieldCheck aria-hidden className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">治理中心</span>
            </button>
          </div>
        )}
        {/* ── 中上区：全局 Bots & 群组 ──────────────────────────────── */}
        {!collapsed && (
          <div className="mb-1 flex shrink-0 items-center justify-between pe-[7px] ps-[12px]">
            <span className="text-[11px] font-medium text-fg-3">
              {t("nav.botsGroup")}
            </span>
            {(onCreateBot || onCreateGroup) && (
              <DropdownMenu>
                <HoverTip content={t("nav.addBotOrGroup")} side="right">
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label={t("nav.addBotOrGroup")}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-fg-3 transition-colors hover:bg-subtle hover:text-fg-1"
                    >
                      <Plus aria-hidden className="h-3.5 w-3.5" />
                    </button>
                  </DropdownMenuTrigger>
                </HoverTip>
                <DropdownMenuContent align="end" side="right" className="w-40">
                  {onCreateBot && (
                    <DropdownMenuItem onSelect={onCreateBot}>
                      <Bot className="h-3.5 w-3.5" />
                      <span>{t("bots.newBot")}</span>
                    </DropdownMenuItem>
                  )}
                  {onCreateGroup && (
                    <DropdownMenuItem onSelect={onCreateGroup}>
                      <Users className="h-3.5 w-3.5" />
                      <span>{t("bots.newGroup")}</span>
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        )}

        <div
          id={botsListId}
          role="group"
          aria-label={t("nav.botsGroup")}
          className="flex shrink-0 flex-col gap-0.5"
        >
          {orderedEntities.length === 0 && !collapsed && (
            <p className="mx-3 mb-1.5 mt-0.5 whitespace-normal text-caption leading-relaxed text-fg-3">
              {t("nav.botsEmptyHint")}
            </p>
          )}
          {!collapsed && orderedEntities.length > BOTS_VISIBLE_CAP && (
            <div className="px-2.5 pb-1">
              <input
                type="search"
                value={botQuery}
                onChange={(e) => setBotQuery(e.target.value)}
                placeholder="筛选 Bot / 群组…"
                aria-label="筛选 Bot 或群组"
                className="h-6 w-full rounded-control border border-border bg-surface px-2 text-[11px] text-fg-1 placeholder:text-fg-3 focus:border-border-strong focus:outline-none"
              />
            </div>
          )}
          {!collapsed &&
            normalizedBotQuery &&
            filteredEntities.length === 0 && (
              <p className="mx-3 py-1 text-[11px] text-fg-3">
                无匹配 Bot / 群组
              </p>
            )}
          {visibleEntities.map((item) =>
            item.kind === "group" ? (
              <BotGroupNavItem
                key={`grp:${item.group.id}`}
                group={item.group}
                bots={bots}
                collapsed={collapsed}
                selected={!selectedRemoteKey && activeGroupId === item.group.id}
                liveState={liveBotStates?.[`group:${item.group.id}`]}
                onSelect={() => onSelectGroup?.(item.group.id)}
                onEdit={onEditGroup ? () => onEditGroup(item.group) : undefined}
                onDelete={
                  onDeleteGroup ? () => onDeleteGroup(item.group.id) : undefined
                }
              />
            ) : (
              <BotNavItem
                key={`bot:${item.bot.id}`}
                bot={item.bot}
                collapsed={collapsed}
                selected={!selectedRemoteKey && activeBotId === item.bot.id}
                liveState={liveBotStates?.[`bot:${item.bot.id}`]}
                onSelect={() => onSelectBot?.(item.bot.id)}
                onEdit={onEditBot ? () => onEditBot(item.bot) : undefined}
                onDelete={
                  onDeleteBot && !isLeadBot(item.bot)
                    ? () => onDeleteBot(item.bot.id)
                    : undefined
                }
              />
            ),
          )}
          {!collapsed &&
            filteredEntities.length > BOTS_VISIBLE_CAP &&
            !normalizedBotQuery && (
              <button
                type="button"
                onClick={() => setShowAllBots((v) => !v)}
                className="mx-2.5 mt-0.5 flex h-7 items-center gap-1.5 rounded-control px-2 text-start text-[11px] text-fg-3 transition-colors hover:bg-subtle hover:text-fg-1"
              >
                <ChevronDown
                  aria-hidden
                  className={cn(
                    "h-3 w-3 transition-transform",
                    showAllBots && "rotate-180",
                  )}
                />
                <span className="truncate">
                  {showAllBots
                    ? t("bots.showLess")
                    : t("bots.showMore", { count: hiddenBotCount })}
                </span>
              </button>
            )}
          {remoteBots.map((rb) => {
            const key = `bot:${rb.nodeId}:${rb.id}`;
            const machine = shortMachineName(rb.nodeName);
            const selected = selectedRemoteKey === key;
            const title = `${rb.name} · ${machine}`;
            if (collapsed) {
              return (
                <HoverTip
                  key={key}
                  content={title}
                  side="right"
                  disableHoverableContent
                >
                  <button
                    type="button"
                    onClick={() => onSelectRemoteBot?.(rb)}
                    aria-label={title}
                    aria-current={selected ? "page" : undefined}
                    className={cn(
                      "mx-auto flex h-10 w-10 shrink-0 items-center justify-center rounded-control transition-[background-color,box-shadow]",
                      selected ? "phi-glass-pill" : "phi-glass-nav-item",
                    )}
                  >
                    <AgentAvatar
                      agentId={rb.id}
                      avatar={rb.avatar}
                      size={30}
                      className="rounded-[24%]"
                    />
                  </button>
                </HoverTip>
              );
            }
            return (
              <div
                key={key}
                className={cn(
                  "mx-1.5 flex h-10 shrink-0 items-center rounded-control transition-[background-color,box-shadow]",
                  selected
                    ? "phi-glass-pill font-medium"
                    : "phi-glass-nav-item",
                )}
              >
                <button
                  type="button"
                  onClick={() => onSelectRemoteBot?.(rb)}
                  title={title}
                  aria-current={selected ? "page" : undefined}
                  className="flex h-full min-w-0 flex-1 items-center gap-2 px-1.5 text-start"
                >
                  <span className="flex w-[38px] shrink-0 items-center">
                    <AgentAvatar
                      agentId={rb.id}
                      avatar={rb.avatar}
                      size={32}
                      className="shrink-0 rounded-[24%]"
                    />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[13px] text-fg-1">
                    {rb.name}
                  </span>
                  <span className="inline-flex h-[18px] shrink-0 items-center rounded-full bg-subtle px-1.5 text-[10px] font-normal text-fg-3">
                    {machine}
                  </span>
                </button>
              </div>
            );
          })}
          {remoteGroups.map((rg) => {
            const key = `grp:${rg.nodeId}:${rg.id}`;
            const machine = shortMachineName(rg.nodeName);
            const selected = selectedRemoteKey === key;
            const title = `${rg.name} (${rg.memberBotIds.length}) · ${machine}`;
            const memberAvatars = rg.memberBotIds
              .map((id) =>
                remoteBots.find((b) => b.nodeId === rg.nodeId && b.id === id),
              )
              .filter((b): b is RemoteBotItem => Boolean(b))
              .slice(0, 3);
            if (collapsed) {
              return (
                <HoverTip
                  key={key}
                  content={title}
                  side="right"
                  disableHoverableContent
                >
                  <button
                    type="button"
                    onClick={() => onSelectRemoteGroup?.(rg)}
                    aria-label={title}
                    aria-current={selected ? "page" : undefined}
                    className={cn(
                      "mx-auto flex h-8 w-10 shrink-0 items-center justify-center rounded-control text-fg-2 transition-[background-color,box-shadow] hover:text-fg-1",
                      selected
                        ? "phi-glass-pill text-fg-1"
                        : "phi-glass-nav-item",
                    )}
                  >
                    <Users aria-hidden className="h-[18px] w-[18px]" />
                  </button>
                </HoverTip>
              );
            }
            return (
              <div
                key={key}
                className={cn(
                  "mx-1.5 flex h-10 shrink-0 items-center rounded-control transition-[background-color,box-shadow]",
                  selected
                    ? "phi-glass-pill font-medium"
                    : "phi-glass-nav-item",
                )}
              >
                <button
                  type="button"
                  onClick={() => onSelectRemoteGroup?.(rg)}
                  title={title}
                  aria-current={selected ? "page" : undefined}
                  className="flex h-full min-w-0 flex-1 items-center gap-2 px-1.5 text-start"
                >
                  <span className="flex w-[38px] shrink-0 items-center">
                    {memberAvatars.length > 0 ? (
                      <span className="flex shrink-0 items-center -space-x-[14px]">
                        {memberAvatars.map((m) => (
                          <AgentAvatar
                            key={m.id}
                            agentId={m.id}
                            avatar={m.avatar}
                            size={22}
                            className="rounded-full ring-[1.5px] ring-surface"
                          />
                        ))}
                      </span>
                    ) : (
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-subtle text-fg-2">
                        <Users aria-hidden className="h-4 w-4" />
                      </span>
                    )}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[13px] text-fg-1">
                    {rg.name}
                  </span>
                  <span className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-subtle px-1.5 text-[10px] font-medium tabular-nums text-fg-3">
                    {rg.memberBotIds.length}
                  </span>
                  <span className="inline-flex h-[18px] shrink-0 items-center rounded-full bg-subtle px-1.5 text-[10px] font-normal text-fg-3">
                    {machine}
                  </span>
                </button>
              </div>
            );
          })}
        </div>

        {/* ── 中下区：工作区（目录）列表 ────────────────────────────── */}
        <div className="mx-[12px] my-2.5 shrink-0 border-t border-border" />
        {!collapsed && (
          <div className="mb-1 flex shrink-0 items-center justify-between pe-[7px] ps-[12px]">
            <span
              className="text-[11px] font-medium text-fg-3"
              title="工作区用于绑定代码仓库、任务看板、审阅与终端；Bot/群组用于跨工作区长期对话与记忆"
            >
              {t("nav.workspacesGroup")}
            </span>
            <HoverTip content={t("nav.addWorkspace")} side="right">
              <button
                type="button"
                aria-label={t("nav.addWorkspace")}
                onClick={onAddWorkspace}
                className="flex h-6 w-6 items-center justify-center rounded-md text-fg-3 transition-colors hover:bg-subtle hover:text-fg-1"
              >
                <FolderPlus aria-hidden className="h-3.5 w-3.5" />
              </button>
            </HoverTip>
          </div>
        )}

        <div
          id={workspaceListId}
          role="group"
          aria-label={t("nav.workspacesGroup")}
          className="flex shrink-0 flex-col gap-0.5"
        >
          {workspaces.length === 0 && !collapsed && (
            <p className="mx-3 mb-2 mt-1 whitespace-normal text-caption leading-relaxed text-fg-3">
              {t("nav.workspacesEmptyHint")}
            </p>
          )}
          {workspaces.map((ws) => (
            <WorkspaceNavItem
              key={ws.root}
              workspace={ws}
              collapsed={collapsed}
              selected={
                !selectedRemoteKey &&
                onWorkspacePage &&
                activeWorkspaceRoot === ws.root
              }
              badges={workspaceBadges[ws.root]}
              activities={workspaceActivities[ws.root]}
              expanded={Boolean(expandedRoots[ws.root])}
              onToggleExpand={() => toggleWorkspaceExpand(ws.root)}
              onSelect={() => onSelectWorkspace(ws.root)}
              onSelectActivity={(item) =>
                onSelectWorkspaceActivity?.(ws.root, item)
              }
              onSelectThread={
                onSelectWorkspaceThread
                  ? (thread) => onSelectWorkspaceThread(ws.root, thread)
                  : undefined
              }
              onRemove={() => onRemoveWorkspace(ws.root)}
              onReveal={
                onRevealWorkspace ? () => onRevealWorkspace(ws.root) : undefined
              }
            />
          ))}
          {remoteWorkspaces.map((rws) => {
            const key = `ws:${rws.nodeId}:${rws.root}`;
            const machine = shortMachineName(rws.nodeName);
            const selected = selectedRemoteKey === key;
            const title = `${rws.name} · ${machine}`;
            if (collapsed) {
              return (
                <HoverTip
                  key={key}
                  content={title}
                  side="right"
                  disableHoverableContent
                >
                  <button
                    type="button"
                    onClick={() => onSelectRemoteWorkspace?.(rws)}
                    aria-label={title}
                    aria-current={selected ? "page" : undefined}
                    className={cn(
                      "mx-auto flex h-8 w-10 shrink-0 items-center justify-center rounded-control text-fg-2 transition-[background-color,box-shadow] hover:text-fg-1",
                      selected
                        ? "phi-glass-pill text-fg-1"
                        : "phi-glass-nav-item",
                    )}
                  >
                    <FolderGit2 className="h-4 w-4" strokeWidth={1.6} />
                  </button>
                </HoverTip>
              );
            }
            return (
              <div
                key={key}
                className={cn(
                  "mx-1.5 flex h-11 shrink-0 items-center rounded-control transition-[background-color,box-shadow]",
                  selected
                    ? "phi-glass-pill font-medium"
                    : "phi-glass-nav-item",
                )}
              >
                <button
                  type="button"
                  onClick={() => onSelectRemoteWorkspace?.(rws)}
                  title={title}
                  aria-current={selected ? "page" : undefined}
                  className="flex h-full min-w-0 flex-1 items-center gap-2 px-2 text-start"
                >
                  <span className="flex w-[38px] shrink-0 items-center">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[24%] border border-border bg-subtle text-fg-2">
                      <FolderGit2 className="h-4 w-4" strokeWidth={1.6} />
                    </span>
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[13px] text-fg-1">
                    {rws.name}
                  </span>
                  {rws.openTasks > 0 && (
                    <span className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-warning-soft px-1.5 text-[10px] font-medium tabular-nums text-warning-text">
                      {rws.openTasks}
                    </span>
                  )}
                  <span className="inline-flex h-[18px] shrink-0 items-center rounded-full bg-subtle px-1.5 text-[10px] font-normal text-fg-3">
                    {machine}
                  </span>
                </button>
              </div>
            );
          })}
        </div>

        {(workspaces.length === 0 || collapsed) && (
          <SidebarAddWorkspace collapsed={collapsed} onAdd={onAddWorkspace} />
        )}
      </div>

      {/* ── 底部固定区：系统基础能力紧凑 Dock ───────────────────────── */}
      <div className="mx-[12px] shrink-0 border-t border-border/60" />
      <div className="shrink-0 pb-2 pt-1.5">
        {pinnedPluginEntries.length > 0 && (
          <div className="mb-1 flex flex-col gap-0.5">
            {pinnedPluginEntries.map((entry) => (
              <NavItem
                key={entry.id}
                collapsed={collapsed}
                selected={view === pluginView(entry.id)}
                icon={entry.icon}
                label={entry.title}
                onClick={() => onSelectPage(pluginView(entry.id))}
              />
            ))}
          </div>
        )}
        {collapsed ? (
          <div className="flex flex-col gap-0.5">
            <NavItem
              collapsed
              selected={routingSelected}
              icon={Route}
              label={t("gateway.routing")}
              onClick={() => onSelectPage("routingOverview")}
            />
            <NavItem
              collapsed
              selected={view === "plugins"}
              icon={Blocks}
              label={t("pluginCenter.title")}
              onClick={() => onSelectPage("plugins")}
            />
            <NavItem
              collapsed
              selected={toolboxTab !== null}
              icon={ToolCase}
              label={t("nav.toolbox")}
              onClick={() =>
                onSelectPage(toolboxView(toolboxTab ?? readStoredToolboxTab()))
              }
            />
            <NavItem
              collapsed
              selected={view === "devices"}
              icon={MonitorSmartphone}
              label={
                onlineDeviceCount > 0
                  ? `多端中心 · ${onlineDeviceCount} 台在线`
                  : "多端中心"
              }
              dot={onlineDeviceCount > 0}
              dotTone="success"
              onClick={() => onSelectPage("devices")}
            />
            <NavItem
              collapsed
              selected={view === "settings"}
              icon={Settings}
              label={t("nav.settings")}
              title={
                isReadyToInstall
                  ? t("nav.settingsUpdateReady")
                  : hasUpdate
                    ? t("nav.settingsHasUpdate")
                    : t("nav.settings")
              }
              dot={hasUpdate || appsUpdateAvailable}
              dotTone={hasUpdate ? "success" : "neutral"}
              onClick={() => onSelectPage("settings")}
            />
          </div>
        ) : (
          <div className="mx-1.5 grid grid-cols-5 gap-1">
            <DockButton
              selected={routingSelected}
              icon={Route}
              label={t("gateway.routing")}
              onClick={() => onSelectPage("routingOverview")}
            />
            <DockButton
              selected={view === "plugins"}
              icon={Blocks}
              label={t("pluginCenter.title")}
              onClick={() => onSelectPage("plugins")}
            />
            <DockButton
              selected={toolboxTab !== null}
              icon={ToolCase}
              label={t("nav.toolbox")}
              onClick={() =>
                onSelectPage(toolboxView(toolboxTab ?? readStoredToolboxTab()))
              }
            />
            <DockButton
              selected={view === "devices"}
              icon={MonitorSmartphone}
              label="多端中心"
              title={
                onlineDeviceCount > 0
                  ? `多端中心 · ${onlineDeviceCount} 台在线`
                  : "多端中心"
              }
              dot={onlineDeviceCount > 0}
              dotTone="success"
              onClick={() => onSelectPage("devices")}
            />
            <DockButton
              selected={view === "settings"}
              icon={Settings}
              label={t("nav.settings")}
              title={
                isReadyToInstall
                  ? t("nav.settingsUpdateReady")
                  : hasUpdate
                    ? t("nav.settingsHasUpdate")
                    : t("nav.settings")
              }
              dot={hasUpdate || appsUpdateAvailable}
              dotTone={hasUpdate ? "success" : "neutral"}
              onClick={() => onSelectPage("settings")}
            />
          </div>
        )}
      </div>
    </>
  );
}

function DockButton({
  selected,
  icon: Icon,
  label,
  title,
  dot = false,
  dotTone = "neutral",
  onClick,
}: {
  selected: boolean;
  icon: IconComponent;
  label: string;
  title?: string;
  dot?: boolean;
  dotTone?: "neutral" | "success";
  onClick: () => void;
}) {
  const dotFill = dotTone === "success" ? "bg-success" : "bg-fg-1";
  return (
    <HoverTip content={title ?? label} side="top" disableHoverableContent>
      <button
        type="button"
        onClick={onClick}
        aria-label={label}
        aria-current={selected ? "page" : undefined}
        className={cn(
          "relative flex h-8 items-center justify-center rounded-control text-fg-2 transition-[background-color,box-shadow,color] hover:text-fg-1",
          selected ? "phi-glass-pill text-fg-1" : "phi-glass-nav-item",
        )}
      >
        <Icon aria-hidden className="h-[17px] w-[17px]" />
        {dot && (
          <span
            aria-hidden
            className={cn(
              "absolute end-1.5 top-1 h-1.5 w-1.5 rounded-full ring-2 ring-sidebar",
              dotFill,
            )}
          />
        )}
      </button>
    </HoverTip>
  );
}

function BotNavItem({
  bot,
  collapsed,
  selected,
  liveState,
  onSelect,
  onEdit,
  onDelete,
}: {
  bot: RouterAgent;
  collapsed: boolean;
  selected: boolean;
  liveState?: "running" | "done" | "awaiting_user" | "error" | "cancelled";
  onSelect: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
}) {
  const { t } = useTranslation();
  const title = bot.description ? `${bot.name} · ${bot.description}` : bot.name;

  if (collapsed) {
    return (
      <HoverTip content={title} side="right" disableHoverableContent>
        <button
          type="button"
          onClick={onSelect}
          aria-label={bot.name}
          aria-current={selected ? "page" : undefined}
          className={cn(
            "mx-auto flex h-10 w-10 shrink-0 items-center justify-center rounded-control transition-[background-color,box-shadow]",
            selected ? "phi-glass-pill" : "phi-glass-nav-item",
          )}
        >
          <AgentAvatar
            agentId={bot.id}
            avatar={bot.avatar}
            size={30}
            className="rounded-[24%]"
          />
        </button>
      </HoverTip>
    );
  }

  return (
    <div
      className={cn(
        "group relative mx-1.5 flex h-10 shrink-0 items-center rounded-control transition-[background-color,box-shadow]",
        selected ? "phi-glass-pill font-medium" : "phi-glass-nav-item",
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        title={title}
        aria-current={selected ? "page" : undefined}
        className="flex h-full min-w-0 flex-1 items-center gap-2 px-1.5 text-start"
      >
        <span className="flex w-[38px] shrink-0 items-center">
          <span className="relative">
            <AgentAvatar
              agentId={bot.id}
              avatar={bot.avatar}
              size={32}
              className="shrink-0 rounded-[24%]"
            />
            {(liveState === "running" ||
              liveState === "awaiting_user" ||
              liveState === "error") && (
              <span
                role="img"
                aria-label={
                  liveState === "error"
                    ? "执行失败"
                    : liveState === "awaiting_user"
                      ? "等待确认"
                      : "运行中"
                }
                className={cn(
                  "absolute -bottom-0.5 -end-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-sidebar",
                  liveState === "error"
                    ? "bg-danger"
                    : liveState === "awaiting_user"
                      ? "bg-warning"
                      : "bg-action motion-safe:animate-pulse",
                )}
              />
            )}
          </span>
        </span>
        <span className="min-w-0 flex-1 truncate text-[13px] text-fg-1">
          {bot.name}
        </span>
        {isLeadBot(bot) && (
          <span
            title={t("bots.leadBadge")}
            className={cn(
              "inline-flex h-[18px] shrink-0 items-center gap-0.5 rounded-full bg-action-soft px-1.5 text-[10px] font-medium text-action transition-opacity",
              (onEdit || onDelete) &&
                "group-hover:opacity-0 group-focus-within:opacity-0",
            )}
          >
            <Crown aria-hidden className="h-2.5 w-2.5" />
            <span>{t("bots.leadBadge")}</span>
          </span>
        )}
      </button>
      {(onEdit || onDelete) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t("bots.moreActions", { name: bot.name })}
              onClick={(e) => e.stopPropagation()}
              className="pointer-events-none absolute end-1.5 top-1/2 z-10 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md bg-subtle text-fg-2 opacity-0 transition-opacity hover:bg-surface hover:text-fg-1 focus:pointer-events-auto focus:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 data-[state=open]:pointer-events-auto data-[state=open]:opacity-100"
            >
              <MoreHorizontal aria-hidden className="h-3.5 w-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" side="right" className="w-36">
            {onEdit && (
              <DropdownMenuItem onSelect={onEdit}>
                <Pencil className="h-3.5 w-3.5" />
                <span>{t("common.edit")}</span>
              </DropdownMenuItem>
            )}
            {onDelete && (
              <DropdownMenuItem
                onSelect={onDelete}
                className="text-danger-text focus:text-danger-text"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{t("common.delete")}</span>
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

function BotGroupNavItem({
  group,
  bots,
  collapsed,
  selected,
  liveState,
  onSelect,
  onEdit,
  onDelete,
}: {
  group: BotGroup;
  bots: RouterAgent[];
  collapsed: boolean;
  selected: boolean;
  liveState?: "running" | "done" | "awaiting_user" | "error" | "cancelled";
  onSelect: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
}) {
  const { t } = useTranslation();
  const memberCount = group.memberBotIds.length;
  const memberAvatars = group.memberBotIds
    .map((id) => bots.find((b) => b.id === id))
    .filter((b): b is RouterAgent => Boolean(b))
    .slice(0, 3);
  const tip = group.description
    ? `${group.name} (${memberCount}) · ${group.description}`
    : `${group.name} (${memberCount})`;

  if (collapsed) {
    return (
      <HoverTip content={tip} side="right" disableHoverableContent>
        <button
          type="button"
          onClick={onSelect}
          aria-label={group.name}
          aria-current={selected ? "page" : undefined}
          className={cn(
            "mx-auto flex h-8 w-10 shrink-0 items-center justify-center rounded-control text-fg-2 transition-[background-color,box-shadow] hover:text-fg-1",
            selected ? "phi-glass-pill text-fg-1" : "phi-glass-nav-item",
          )}
        >
          <Users aria-hidden className="h-[18px] w-[18px]" />
        </button>
      </HoverTip>
    );
  }

  return (
    <div
      className={cn(
        "group relative mx-1.5 flex h-10 shrink-0 items-center rounded-control transition-[background-color,box-shadow]",
        selected ? "phi-glass-pill font-medium" : "phi-glass-nav-item",
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        title={tip}
        aria-current={selected ? "page" : undefined}
        className="flex h-full min-w-0 flex-1 items-center gap-2 px-1.5 text-start"
      >
        <span className="flex w-[38px] shrink-0 items-center">
          {memberAvatars.length > 0 ? (
            <span className="flex shrink-0 items-center -space-x-[14px]">
              {memberAvatars.map((member) => (
                <AgentAvatar
                  key={member.id}
                  agentId={member.id}
                  avatar={member.avatar}
                  size={22}
                  className="rounded-full ring-[1.5px] ring-surface"
                />
              ))}
            </span>
          ) : (
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-subtle text-fg-2">
              <Users aria-hidden className="h-4 w-4" />
            </span>
          )}
        </span>
        <span className="min-w-0 flex-1 truncate text-[13px] text-fg-1">
          {group.name}
        </span>
        {(liveState === "running" ||
          liveState === "awaiting_user" ||
          liveState === "error") && (
          <span
            role="img"
            aria-label={
              liveState === "error"
                ? "执行失败"
                : liveState === "awaiting_user"
                  ? "等待确认"
                  : "运行中"
            }
            className={cn(
              "h-2 w-2 shrink-0 rounded-full",
              liveState === "error"
                ? "bg-danger"
                : liveState === "awaiting_user"
                  ? "bg-warning"
                  : "bg-action motion-safe:animate-pulse",
            )}
          />
        )}
        <span
          className={cn(
            "inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-subtle px-1.5 text-[10px] font-medium tabular-nums text-fg-3 transition-opacity",
            (onEdit || onDelete) &&
              "group-hover:opacity-0 group-focus-within:opacity-0",
          )}
        >
          {memberCount}
        </span>
      </button>
      {(onEdit || onDelete) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t("bots.moreActions", { name: group.name })}
              onClick={(e) => e.stopPropagation()}
              className="pointer-events-none absolute end-1.5 top-1/2 z-10 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md bg-subtle text-fg-2 opacity-0 transition-opacity hover:bg-surface hover:text-fg-1 focus:pointer-events-auto focus:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 data-[state=open]:pointer-events-auto data-[state=open]:opacity-100"
            >
              <MoreHorizontal aria-hidden className="h-3.5 w-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" side="right" className="w-36">
            {onEdit && (
              <DropdownMenuItem onSelect={onEdit}>
                <Pencil className="h-3.5 w-3.5" />
                <span>{t("common.edit")}</span>
              </DropdownMenuItem>
            )}
            {onDelete && (
              <DropdownMenuItem
                onSelect={onDelete}
                className="text-danger-text focus:text-danger-text"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{t("common.delete")}</span>
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

function SidebarAddWorkspace({
  collapsed,
  onAdd,
}: {
  collapsed: boolean;
  onAdd: () => void;
}) {
  const { t } = useTranslation();
  const label = t("nav.addWorkspace");

  if (collapsed) {
    return (
      <HoverTip content={label} side="right" disableHoverableContent>
        <button
          type="button"
          onClick={onAdd}
          aria-label={label}
          className="phi-glass-nav-item mx-auto mt-1 flex h-8 w-10 shrink-0 items-center justify-center rounded-control text-fg-3 transition-colors hover:text-fg-1"
        >
          <FolderPlus aria-hidden className="h-4 w-4" />
        </button>
      </HoverTip>
    );
  }

  return (
    <button
      type="button"
      onClick={onAdd}
      className="phi-glass-nav-item mx-2.5 mt-1.5 flex h-9 shrink-0 items-center gap-2 rounded-control border border-dashed border-border px-2 text-start text-caption text-fg-3 transition-colors hover:text-fg-1"
    >
      <span className="flex w-[38px] shrink-0 items-center">
        <span className="flex h-7 w-7 items-center justify-center rounded-[24%] bg-subtle">
          <FolderPlus aria-hidden className="h-3.5 w-3.5 shrink-0" />
        </span>
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );
}

const WORKSPACE_ACCENT_DOTS = [
  "bg-blue-500",
  "bg-emerald-500",
  "bg-amber-500",
  "bg-violet-500",
  "bg-rose-500",
  "bg-cyan-500",
  "bg-orange-500",
  "bg-teal-500",
] as const;

function workspaceAccentClass(key: string): string {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return WORKSPACE_ACCENT_DOTS[hash % WORKSPACE_ACCENT_DOTS.length];
}

function WorkspaceNavItem({
  workspace,
  collapsed,
  selected,
  badges,
  expanded,
  onToggleExpand,
  onSelect,
  onSelectThread,
  onRemove,
  onReveal,
}: {
  workspace: TaskWorkspace;
  collapsed: boolean;
  selected: boolean;
  badges?: WorkspaceBadgeCounts;
  activities?: WorkspaceActivityItem[];
  expanded: boolean;
  onToggleExpand: () => void;
  onSelect: () => void;
  onSelectActivity: (item: WorkspaceActivityItem) => void;
  onSelectThread?: (thread: BotThread) => void;
  onRemove: () => void;
  onReveal?: () => void;
}) {
  const { t } = useTranslation();
  const [showAllThreads, setShowAllThreads] = useState(false);
  const [threads, setThreads] = useState<BotThread[] | null>(null);
  const displayName =
    workspace.projectName?.trim() || workspace.name || workspace.root;
  const running = badges?.running ?? 0;
  const review = badges?.review ?? 0;
  const failed = badges?.failed ?? 0;
  const needsYou = badges?.needsYou ?? 0;
  const terminals = badges?.terminals ?? 0;
  const isMissing = Boolean(workspace.missing);
  const canExpand = !isMissing;

  useEffect(() => {
    if (!expanded || isMissing) return;
    let cancelled = false;
    const refresh = () => {
      void botsApi
        .listThreadsForWorkspace(workspace.root)
        .then((list) => {
          if (!cancelled) setThreads(list);
        })
        .catch(() => {
          if (!cancelled) setThreads([]);
        });
    };
    refresh();
    let unlisten: (() => void) | null = null;
    if (isTauri()) {
      void listen("bot:thread-updated", () => {
        if (!cancelled) refresh();
      }).then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      });
    }
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [expanded, isMissing, workspace.root]);

  const statusParts: string[] = [displayName];
  if (isMissing) statusParts.push(t("nav.workspaceMissing"));
  if (running > 0)
    statusParts.push(t("nav.workspaceRunning", { count: running }));
  if (review > 0) statusParts.push(t("nav.workspaceReview", { count: review }));
  if (terminals > 0)
    statusParts.push(t("terminal.runningCount", { count: terminals }));
  const tip = `${statusParts.join(" · ")}\n${workspace.root}`;

  const Icon = isMissing ? FolderX : workspace.isGitRepo ? FolderGit2 : Folder;

  if (collapsed) {
    const initial = displayName.trim().slice(0, 1).toUpperCase() || "W";
    return (
      <HoverTip content={tip} side="right" disableHoverableContent>
        <button
          type="button"
          onClick={onSelect}
          aria-label={statusParts.join(" · ")}
          aria-current={selected ? "page" : undefined}
          className={cn(
            "mx-auto flex h-8 w-10 shrink-0 items-center justify-center rounded-control transition-[background-color,box-shadow]",
            selected ? "phi-glass-pill" : "phi-glass-nav-item",
          )}
        >
          <span className="relative flex h-6 w-6 items-center justify-center rounded-md border border-border bg-surface text-[11px] font-semibold text-fg-1">
            {initial}
            {(isMissing ||
              failed > 0 ||
              needsYou > 0 ||
              running > 0 ||
              review > 0) && (
              <span
                aria-hidden="true"
                className={cn(
                  "absolute -end-1 -top-1 h-2.5 w-2.5 rounded-full border-2",
                  selected ? "border-selected" : "border-sidebar",
                  isMissing || failed > 0
                    ? "bg-danger"
                    : needsYou > 0 || review > 0
                      ? "bg-warning"
                      : "bg-success",
                )}
              />
            )}
          </span>
        </button>
      </HoverTip>
    );
  }

  return (
    <div className="flex flex-col">
      <div
        className={cn(
          "group relative mx-1.5 flex h-11 shrink-0 items-center rounded-control transition-[background-color,box-shadow]",
          selected ? "phi-glass-pill font-medium" : "phi-glass-nav-item",
        )}
      >
        <button
          type="button"
          onClick={onSelect}
          title={workspace.root}
          aria-current={selected ? "page" : undefined}
          className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-control px-2 text-start"
        >
          <span className="flex w-[38px] shrink-0 items-center">
            <span
              className={cn(
                "relative flex h-8 w-8 shrink-0 items-center justify-center rounded-[24%] border border-border bg-subtle",
                isMissing ? "text-danger-text" : "text-fg-2",
              )}
            >
              <Icon aria-hidden="true" className="h-4 w-4" strokeWidth={1.6} />
              {!isMissing && (
                <span
                  aria-hidden="true"
                  className={cn(
                    "absolute -bottom-0.5 -end-0.5 h-2 w-2 rounded-full ring-2 ring-sidebar",
                    workspaceAccentClass(workspace.root),
                  )}
                />
              )}
            </span>
          </span>
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-[13px]",
              isMissing && "text-fg-3 line-through",
            )}
          >
            {displayName}
          </span>
          <span className="flex shrink-0 items-center gap-1 transition-opacity group-hover:opacity-0 group-focus-within:opacity-0">
            {failed > 0 && (
              <span
                className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-danger-soft px-1.5 text-[10px] font-medium tabular-nums text-danger-text"
                title={`失败任务：${failed}`}
              >
                {failed}
              </span>
            )}
            {needsYou > 0 && (
              <span
                className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-warning-soft px-1.5 text-[10px] font-medium tabular-nums text-warning-text"
                title={`待确认：${needsYou}`}
              >
                !{needsYou}
              </span>
            )}
            {running > 0 && (
              <span
                className="flex shrink-0 items-center gap-1 text-[11px] tabular-nums text-success-text"
                title={t("nav.workspaceRunning", { count: running })}
              >
                <span className="h-1.5 w-1.5 rounded-full bg-success" />
                {running}
              </span>
            )}
            {review > 0 && (
              <span
                className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-warning-soft px-1.5 text-[10px] font-medium tabular-nums text-warning-text"
                title={t("nav.workspaceReview", { count: review })}
              >
                {review}
              </span>
            )}
            {running === 0 && review === 0 && terminals > 0 && (
              <span
                className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-subtle px-1.5 text-[10px] font-medium tabular-nums text-fg-3"
                title={t("terminal.runningCount", { count: terminals })}
              >
                {terminals}
              </span>
            )}
          </span>
        </button>

        <div className="pointer-events-none absolute end-1.5 top-1/2 z-10 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100">
          {canExpand && (
            <button
              type="button"
              aria-label={t(
                expanded ? "nav.collapseWorkspace" : "nav.expandWorkspace",
                { name: displayName },
              )}
              aria-expanded={expanded}
              onClick={(event) => {
                event.stopPropagation();
                onToggleExpand();
              }}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-subtle text-fg-2 hover:bg-surface hover:text-fg-1"
            >
              <ChevronRight
                aria-hidden
                className={cn(
                  "h-3.5 w-3.5 transition-transform",
                  expanded && "rotate-90",
                )}
              />
            </button>
          )}
          <DropdownMenu>
            <HoverTip content={t("common.more")} align="end">
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t("nav.workspaceActions", { name: displayName })}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-subtle text-fg-2 transition-colors hover:bg-surface hover:text-fg-1 data-[state=open]:pointer-events-auto data-[state=open]:opacity-100"
                >
                  <MoreHorizontal aria-hidden className="h-3.5 w-3.5" />
                </button>
              </DropdownMenuTrigger>
            </HoverTip>
            <DropdownMenuContent align="end" className="min-w-[200px]">
              {onReveal && !isMissing && (
                <DropdownMenuItem onSelect={onReveal} className="gap-2">
                  <FolderOpen aria-hidden className="h-4 w-4 shrink-0" />
                  <span>{t("tasks.worktree.reveal")}</span>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={onRemove} className="gap-2 py-2">
                <X aria-hidden className="h-4 w-4 shrink-0 self-start" />
                <span className="flex min-w-0 flex-col">
                  <span>{t("nav.removeWorkspace")}</span>
                  <span className="text-caption text-fg-3">
                    {t("nav.removeWorkspaceHint")}
                  </span>
                </span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {canExpand && expanded && (
        <div className="ms-5 me-2 mt-0.5 flex flex-col gap-0.5 border-s border-border ps-2">
          {threads === null ? (
            <div className="px-1.5 py-1 text-[11px] text-fg-3">
              {t("common.loading", "加载中…")}
            </div>
          ) : (
            <>
              {(showAllThreads ? threads : threads.slice(0, 4)).map(
                (thread) => {
                  const ThreadIcon =
                    thread.targetKind === "group" ? Users : Bot;
                  return (
                    <button
                      key={thread.id}
                      type="button"
                      onClick={() => {
                        if (onSelectThread) onSelectThread(thread);
                        else onSelect();
                      }}
                      title={thread.title || "未命名话题"}
                      className="flex h-6 w-full items-center gap-1.5 rounded-control px-1.5 text-start text-caption text-fg-2 transition-colors hover:bg-subtle hover:text-fg-1"
                    >
                      <ThreadIcon
                        aria-hidden
                        className="h-3 w-3 shrink-0 text-fg-3"
                      />
                      <span className="min-w-0 flex-1 truncate">
                        {thread.title || "未命名话题"}
                      </span>
                    </button>
                  );
                },
              )}
              {threads.length > 4 && (
                <button
                  type="button"
                  onClick={() => setShowAllThreads((prev) => !prev)}
                  className="flex h-6 w-full items-center rounded-control px-1.5 text-start text-[11px] font-medium text-fg-3 transition-colors hover:bg-subtle hover:text-fg-1"
                >
                  {showAllThreads
                    ? t("bots.showLess", "收起")
                    : `更多话题 (${threads.length - 4})`}
                </button>
              )}
              <button
                type="button"
                onClick={onSelect}
                className="flex h-6 w-full items-center gap-1.5 rounded-control px-1.5 text-start text-[11px] text-fg-3 transition-colors hover:bg-subtle hover:text-fg-1"
              >
                <Plus aria-hidden className="h-3 w-3 shrink-0" />
                <span>新建话题</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function AlertGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={3.5}
      strokeLinecap="round"
      className={className}
    >
      <path d="M12 4v10" />
      <path d="M12 20h.01" />
    </svg>
  );
}

function NavItem({
  collapsed,
  selected,
  icon: Icon,
  label,
  title,
  trailing,
  alert,
  dot = false,
  dotTone = "neutral",
  endDot = false,
  inset = false,
  onClick,
}: {
  collapsed: boolean;
  selected: boolean;
  icon: IconComponent;
  label: string;
  title?: string;
  trailing?: string;
  alert?: string;
  dot?: boolean;
  dotTone?: "neutral" | "success";
  endDot?: boolean;
  inset?: boolean;
  onClick: () => void;
}) {
  const ring = selected ? "border-selected" : "border-sidebar";
  const dotFill = dotTone === "success" ? "bg-success" : "bg-fg-1";
  const accessibleName = [label, trailing, alert].filter(Boolean).join(" · ");
  const glyph = (size: number) => (
    <span aria-hidden="true" className="relative flex shrink-0 text-fg-2">
      <Icon className={size === 20 ? "h-5 w-5" : "h-[18px] w-[18px]"} />
      {dot && (collapsed || !endDot) && (
        <span
          className={cn(
            "absolute -end-1 -top-[3px] h-2.5 w-2.5 rounded-full border-2",
            dotFill,
            ring,
          )}
        />
      )}
      {collapsed && alert && (
        <span
          className={cn(
            "absolute -end-[7px] -top-1.5 flex h-3.5 w-3.5 items-center justify-center rounded-full border-2 bg-danger text-action-fg",
            ring,
          )}
        >
          <AlertGlyph className="h-2 w-2" />
        </span>
      )}
    </span>
  );

  if (collapsed) {
    return (
      <HoverTip
        content={title ?? accessibleName}
        side="right"
        disableHoverableContent
      >
        <button
          type="button"
          onClick={onClick}
          aria-label={title ?? accessibleName}
          aria-current={selected ? "page" : undefined}
          className={cn(
            "mx-auto flex h-8 w-10 shrink-0 items-center justify-center rounded-control transition-[background-color,box-shadow]",
            selected ? "phi-glass-pill" : "phi-glass-nav-item",
          )}
        >
          {glyph(20)}
        </button>
      </HoverTip>
    );
  }

  return (
    <HoverTip
      content={title !== label ? title : undefined}
      side="right"
      disableHoverableContent
    >
      <button
        type="button"
        onClick={onClick}
        aria-current={selected ? "page" : undefined}
        className={cn(
          "flex h-7 shrink-0 items-center gap-2 rounded-control px-2 text-start transition-[background-color,box-shadow]",
          inset ? "ms-6 me-2.5" : "mx-2.5",
          selected ? "phi-glass-pill font-medium" : "phi-glass-nav-item",
        )}
      >
        {glyph(18)}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {trailing && (
          <span className="shrink-0 text-caption tabular-nums text-fg-3">
            {trailing}
          </span>
        )}
        {alert && (
          <span
            role="img"
            aria-label={alert}
            title={alert}
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger"
          />
        )}
        {dot && endDot && (
          <span
            aria-hidden="true"
            className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dotFill)}
          />
        )}
      </button>
    </HoverTip>
  );
}

export type { SidebarProps };
