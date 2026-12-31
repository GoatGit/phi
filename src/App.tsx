import { recentWorkspaces, recordVisit } from "@/lib/recentWorkspaces";
import { useTerminalWorkspace } from "@/components/terminal/useTerminalWorkspace";
import {
  AppTerminalTabs,
  TerminalCloseDialog,
} from "@/components/terminal/AppTerminalTabs";
import { TerminalPane } from "@/components/terminal/TerminalPane";
import { SplitTerminalArea } from "@/components/terminal/SplitTerminalArea";
import { TerminalThemeMenu } from "@/components/terminal/TerminalThemeMenu";
import { TerminalLaunchDialog } from "@/components/terminal/TerminalLaunchDialog";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { toast } from "@/lib/toast";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useQueryClient } from "@tanstack/react-query";
import {
  BarChart3,
  BookOpen,
  Brain,
  Download,
  ExternalLink,
  FolderOpen,
  History,
  Home,
  MoreHorizontal,
  RefreshCw,
  Route,
  Search,
  Server,
  Settings2,
  SlidersHorizontal,
  SquareTerminal,
} from "@/components/icons/phiIconSet";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import type { Provider, Settings, VisibleApps } from "@/types";
import { KNOWN_APP_TYPES, type AppTypeFilter } from "@/types/usage";
import type { EnvConflict } from "@/types/env";
import {
  providersQueryOptions,
  proxyKeys,
  useProvidersQuery,
  useSettingsQuery,
} from "@/lib/query";
import {
  piApi,
  providersApi,
  settingsApi,
  type AppId,
  type ProviderSwitchEvent,
} from "@/lib/api";
import { checkAllEnvConflicts, checkEnvConflicts } from "@/lib/api/env";
import { useProviderActions } from "@/hooks/useProviderActions";
import { openclawKeys, useOpenClawHealth } from "@/hooks/useOpenClaw";
import { hermesKeys, useOpenHermesWebUI } from "@/hooks/useHermes";
import { hermesApi } from "@/lib/api/hermes";
import type { ProviderEditorSave } from "@/lib/api/providers";
import { useProxyStatus } from "@/hooks/useProxyStatus";
import { useUsageCacheBridge } from "@/hooks/useUsageCacheBridge";
import {
  useTrayAppPageSeen,
  useTrayNavigation,
} from "@/hooks/useTrayNavigation";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import { useLastValidValue } from "@/hooks/useLastValidValue";
import {
  extractErrorMessage,
  humanizeError,
  translatePiProviderMutationError,
} from "@/utils/errorUtils";
import { deepClone } from "@/utils/deepClone";
import { isLinux, isMac, isWindows } from "@/lib/platform";
import {
  useWorkspaces,
  workspaceBasename,
  type WorkspaceActivityItem,
} from "@/hooks/useWorkspaces";
import { WorkspacePage } from "@/components/workspace/WorkspacePage";
import { TaskInboxPage } from "@/components/tasks/TaskInboxPage";
import { GovernanceCenterPage } from "@/components/tasks/GovernanceCenterPage";
import {
  subscribeBotStatusChanged,
  subscribeRouterUpdated,
  type BotStatusChangedPayload,
} from "@/lib/routerEvents";
import { tasksApi } from "@/lib/api/tasks";
import { useRemoteNodes } from "@/hooks/useRemoteNodes";
import { DevicesHubPage } from "@/components/net/DevicesHubPage";
import { RemoteBotChatView } from "@/components/net/RemoteBotChatView";
import { RemoteGroupChatView } from "@/components/net/RemoteGroupChatView";
import { RemoteWorkspaceView } from "@/components/net/RemoteWorkspaceView";
import type {
  RemoteBotItem,
  RemoteGroupItem,
  RemoteWorkspaceItem,
} from "@/lib/api/net";
import { useBots } from "@/hooks/useBots";
import { usePluginSummaries } from "@/hooks/usePluginCatalog";
import {
  visualId,
  isVisualPanel,
  type VisualHost,
} from "@/components/plugins/visual/contract";
import { BotChatPage, stageVisualDraft } from "@/components/bots/BotChatPage";
import { dispatchComposerFileDrop } from "@/components/bots/taskCommands";
import { TuiStatusBar } from "@/components/shell/TuiStatusBar";
import { TuiKeybindLayer } from "@/components/shell/TuiKeybindLayer";
import { BotEditorDialog } from "@/components/bots/BotEditorDialog";
import { GroupEditorDialog } from "@/components/bots/GroupEditorDialog";
import { botsApi, type BotGroup, type ThreadTargetKind } from "@/lib/api/bots";
import { getLatestNotificationTarget } from "@/lib/agentPresets";
import type { RouterAgent } from "@/lib/api/superAgent";
import { sessionsApi } from "@/lib/api/sessions";
import {
  APP_STORAGE_KEY,
  appPageBelongsTo,
  botIdFromView,
  botView,
  DEFAULT_WORKSPACE_TAB,
  groupIdFromView,
  groupView,
  isAppPage,
  pluginIdFromView,
  pluginView,
  workspaceTabFromView,
  workspaceView,
  readStoredView,
  sharedFeatureAppOf,
  storeToolboxTab,
  storeView,
  toolboxTabFromView,
  toolboxView,
  type AppPage,
  type GlobalPage,
  type SettingsSection,
  type View,
} from "@/lib/navigation";
import { Sidebar } from "@/components/shell/Sidebar";
import { CommandPalette } from "@/components/shell/CommandPalette";
import { dispatchGoldenFinger } from "@/lib/goldenFinger";
import { GoldenFingerProvider } from "@/components/golden-finger/GoldenFingerModal";
import {
  formatSendToBotDraft,
  SEND_TO_BOT_EVENT,
  stashPendingBotDraft,
  type SendToBotPayload,
} from "@/lib/sendToBot";
import { isSidebarAppId } from "@/components/shell/sidebarApps";
import { useUpdate } from "@/contexts/UpdateContext";
import {
  AppPageHeader,
  WindowControlsContext,
} from "@/components/shell/AppPageHeader";
import { WindowControls } from "@/components/shell/WindowControls";
import {
  APP_DISPLAY_NAME,
  AppGlyph,
  getAppDisplayName,
} from "@/components/shell/AppGlyph";
import { ProfileSwitcher } from "@/components/profiles/ProfileSwitcher";
import { ProviderList } from "@/components/providers/ProviderList";
import { AddProviderDialog } from "@/components/providers/AddProviderDialog";
import {
  hasOpencodeDefinition,
  isNativeOpencodeConfig,
} from "@/components/providers/forms/helpers/opencodeFormUtils";
import { EditProviderDialog } from "@/components/providers/EditProviderDialog";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { discardUnsavedChanges, hasUnsavedChanges } from "@/lib/unsavedChanges";
import { releaseStuckPointerLock } from "@/lib/modalPointerLock";
import { SettingsPage } from "@/components/settings/SettingsPage";
import {
  checkToolUpdatesInBackground,
  toolNameForApp,
  toolNameForLocalApp,
  useToolManagement,
  useToolUpdatesAvailable,
} from "@/components/apps/useToolManagement";
import { UsagePage } from "@/components/usage/UsagePage";
import { ToolboxPage } from "@/components/toolbox/ToolboxPage";
import { GatewayPage } from "@/components/gateway/GatewayPages";
import type { RouteAppRequest } from "@/components/gateway/routingFlowModel";
import { EnvWarningBanner } from "@/components/env/EnvWarningBanner";
import { SwitchModePanel } from "@/components/providers/mode/SwitchModePanel";
import { DesktopAccessBar } from "@/components/providers/mode/DesktopAccessBar";
import { proxyApi } from "@/lib/api/proxy";
import { superAgentApi } from "@/lib/api/superAgent";
import type { AppMode, StartupAttachFailure } from "@/types/proxy";
import UsageScriptModal from "@/components/UsageScriptModal";
import { PROMPT_APP_IDS } from "@/lib/query/prompts";
import { DeepLinkImportDialog } from "@/components/DeepLinkImportDialog";
import { FirstRunNoticeDialog } from "@/components/FirstRunNoticeDialog";
import { FeatureGuide } from "@/components/shell/FeatureGuide";
import { WhatsNewNotice } from "@/components/WhatsNewDialog";
import { Button } from "@/components/ui/button";
import { HoverTip } from "@/components/ui/hover-tip";
import { PageTabs } from "@/components/ui/page-tabs";
import { isUpdateAvailable } from "@/lib/version";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuGroup,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PluginCenterPage } from "@/components/plugins/PluginCenterPage";
import {
  readPinnedPlugins,
  storePinnedPlugins,
  togglePinnedPlugin,
} from "@/lib/pluginPins";
import {
  useDisableCurrentOmo,
  useDisableCurrentOmoSlim,
} from "@/lib/query/omo";
import { invalidatePiProviderCaches, usePiCurrentState } from "@/lib/query/pi";
import WorkspaceFilesPanel from "@/components/workspace/WorkspaceFilesPanel";
import EnvPanel from "@/components/openclaw/EnvPanel";
import ToolsPanel from "@/components/openclaw/ToolsPanel";
import AgentsDefaultsPanel from "@/components/openclaw/AgentsDefaultsPanel";
import OpenClawHealthBanner from "@/components/openclaw/OpenClawHealthBanner";
import HermesMemoryPanel, {
  HermesMemorySaveButton,
} from "@/components/hermes/HermesMemoryPanel";
import {
  APP_IDS,
  DEFAULT_VISIBLE_APPS,
  MCP_APP_IDS,
  SKILLS_APP_IDS,
  isLocalRoutableAppId,
  isProxyAppId,
  type LocalRoutableAppId,
} from "@/config/appConfig";
import { AppHomePage, type AppHomeTile } from "@/components/app/AppHomePage";
import { ConfigDirectoryDialog } from "@/components/app/ConfigDirectoryDialog";
import type { DirectoryAppId } from "@/components/settings/DirectorySettings";
import { hasDirectoryOverride } from "@/components/settings/DirectorySettings";
import { SkillsIcon } from "@/components/BrandIcons";

type OpenClawConfigTab = "env" | "tools" | "agents";

const getInitialApp = (): AppId => {
  const saved = localStorage.getItem(APP_STORAGE_KEY) as AppId | null;
  if (saved && APP_IDS.includes(saved)) {
    return saved;
  }
  return "claude";
};

function App() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { hasUpdate } = useUpdate();

  const [activeApp, setActiveApp] = useState<AppId>(getInitialApp);
  const sharedFeatureApp = sharedFeatureAppOf(activeApp);
  const [gatewayPolicyId, setGatewayPolicyId] = useState<string | null>(null);
  // 侧栏里的路由专用应用：有自己的配置页，点进去先落在配置页
  const [activeLocalApp, setActiveLocalApp] =
    useState<LocalRoutableAppId | null>(null);
  // 路由页当前打开「设置应用路由」的应用；保留选中态
  const [, setActiveRoutingApp] = useState<string | null>(null);
  const [routeAppRequest, setRouteAppRequest] =
    useState<RouteAppRequest | null>(null);
  const [currentView, setCurrentView] = useState<View>(readStoredView);
  const remoteNodes = useRemoteNodes();
  const [selectedRemote, setSelectedRemote] = useState<
    | { kind: "bot"; bot: RemoteBotItem }
    | { kind: "group"; group: RemoteGroupItem }
    | { kind: "workspace"; workspace: RemoteWorkspaceItem }
    | null
  >(null);
  const selectedRemoteKey = selectedRemote
    ? selectedRemote.kind === "bot"
      ? `bot:${selectedRemote.bot.nodeId}:${selectedRemote.bot.id}`
      : selectedRemote.kind === "group"
        ? `grp:${selectedRemote.group.nodeId}:${selectedRemote.group.id}`
        : `ws:${selectedRemote.workspace.nodeId}:${selectedRemote.workspace.root}`
    : null;
  // 钉在侧栏一级导航的插件：纯本地偏好，不进后端配置
  const [pinnedPlugins, setPinnedPlugins] =
    useState<string[]>(readPinnedPlugins);
  // 设置分区是页内标签：只在这一屏里记住，不参与导航与持久化
  const [settingsSection, setSettingsSection] =
    useState<SettingsSection>("general");
  // 各应用的「配置」弹窗：目录配置（全部应用）与 OpenClaw 的 env/工具/智能体
  const [configDirectoryApp, setConfigDirectoryApp] = useState<AppId | null>(
    null,
  );
  const [openclawConfigOpen, setOpenclawConfigOpen] = useState(false);
  const [openclawConfigTab, setOpenclawConfigTab] =
    useState<OpenClawConfigTab>("env");
  const [promptsApp, setPromptsApp] = useState<AppId>(() =>
    PROMPT_APP_IDS.includes(sharedFeatureApp) ? sharedFeatureApp : "claude",
  );
  const [isAddOpen, setIsAddOpen] = useState(false);
  // 供应商搜索面板：页头按钮和 ⌘F 都能打开；换应用或离开供应商页就收起
  const [providerSearchOpen, setProviderSearchOpen] = useState(false);
  useEffect(() => {
    setProviderSearchOpen(false);
  }, [activeApp, currentView]);
  // 供应商页顶部正在看的那格（直连 / 路由 / 聚合），由 SwitchModePanel 报上来。打开新增、
  // 编辑时记下当时那格，表单按它选布局：在聚合那格打开就是聚合的简化表单。
  const [providerModeView, setProviderModeView] = useState<{
    app: AppId;
    view: AppMode;
  } | null>(null);
  const [formModeView, setFormModeView] = useState<AppMode>();
  const handleProviderModeViewChange = useCallback(
    (app: AppId, view: AppMode) => setProviderModeView({ app, view }),
    [],
  );
  // 托盘里点了直连下需要路由的那家：打开应用页后弹「需要路由」对话框
  const [trayNeedsRoute, setTrayNeedsRoute] = useState<{
    app: AppId;
    providerId: string;
    nonce: number;
  } | null>(null);
  const [mcpManagementBusy, setMcpManagementBusy] = useState(false);
  const [skillsNavigationBusy, setSkillsNavigationBusy] = useState(false);
  const [promptNavigationBusy, setPromptNavigationBusy] = useState(false);
  const botsStore = useBots();
  const [botEditorOpen, setBotEditorOpen] = useState(false);
  const [editingBot, setEditingBot] = useState<RouterAgent | null>(null);
  const [groupEditorOpen, setGroupEditorOpen] = useState(false);
  const [editingGroup, setEditingGroup] = useState<BotGroup | null>(null);
  const [guideRequest, setGuideRequest] = useState(0);
  const [guideReady, setGuideReady] = useState(false);
  const [readerRequest, setReaderRequest] = useState<string | null>(null);
  const loadHistory = useCallback(
    () =>
      queryClient.fetchQuery({
        queryKey: ["sessions"],
        queryFn: () => sessionsApi.list(),
        staleTime: 30000,
      }),
    [queryClient],
  );
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [tuiHelpOpen, setTuiHelpOpen] = useState(false);
  const [inboxSummary, setInboxSummary] = useState<{
    attention: number;
    failed: number;
    needsYou: number;
    running: number;
  }>({ attention: 0, failed: 0, needsYou: 0, running: 0 });
  const handleInboxChanged = useCallback((count: number) => {
    setInboxSummary((prev) =>
      prev.attention === count ? prev : { ...prev, attention: count },
    );
  }, []);
  const [liveBotStates, setLiveBotStates] = useState<
    Record<string, BotStatusChangedPayload["state"]>
  >({});
  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    const poll = () => {
      if (document.hidden) return;
      void tasksApi
        .inbox()
        .then((items) => {
          if (cancelled) return;
          let failed = 0;
          let needsYou = 0;
          let running = 0;
          for (const it of items) {
            const st = it.run?.state ?? "idle";
            if (st === "failed") failed += 1;
            else if (st === "needs-you" || it.task.discussionHold) {
              needsYou += 1;
            } else if (st === "working" || st === "dispatched") {
              running += 1;
            }
          }
          const attention = failed + needsYou;
          setInboxSummary((prev) =>
            prev.attention === attention &&
            prev.failed === failed &&
            prev.needsYou === needsYou &&
            prev.running === running
              ? prev
              : { attention, failed, needsYou, running },
          );
        })
        .catch(() => {});
    };
    const init = window.setTimeout(poll, 1200);
    const timer = window.setInterval(poll, 60_000);
    const unsubRouter = subscribeRouterUpdated(poll);
    const unsubBot = subscribeBotStatusChanged((ev) => {
      const key = `${ev.targetKind}:${ev.targetId}`;
      setLiveBotStates((prev) => {
        if (ev.state === "done" || ev.state === "cancelled") {
          if (!(key in prev)) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        }
        if (prev[key] === ev.state) return prev;
        return { ...prev, [key]: ev.state };
      });
    });
    const onVisible = () => {
      if (!document.hidden) poll();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearTimeout(init);
      window.clearInterval(timer);
      unsubRouter();
      unsubBot();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
  const commandPaletteOpenRef = useRef(false);
  commandPaletteOpenRef.current = commandPaletteOpen;
  const [preferredBotThreadId, setPreferredBotThreadId] = useState<
    string | null
  >(null);
  const [preferredRemoteThreadId, setPreferredRemoteThreadId] = useState<
    string | null
  >(null);

  // 全局 Cmd+K / Ctrl+K 快捷命令面板（防长按抖动、修饰键误触与叠加其他弹窗）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.isComposing || e.altKey || e.shiftKey) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        if (
          !commandPaletteOpenRef.current &&
          document.querySelector('[role="dialog"], [role="alertdialog"]')
        ) {
          return;
        }
        e.preventDefault();
        setCommandPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleOpenMountedBotThread = useCallback(
    (kind: ThreadTargetKind, targetId: string, threadId: string) => {
      setPreferredBotThreadId(threadId);
      setCurrentView(
        kind === "group" ? groupView(targetId) : botView(targetId),
      );
    },
    [],
  );

  const handleSummonBotForWorkspace = useCallback(
    (kind: ThreadTargetKind, targetId: string, workspaceRoot: string) => {
      void botsApi
        .createThread(kind, targetId, "", workspaceRoot)
        .then((created) => {
          setPreferredBotThreadId(created.id);
          setCurrentView(
            kind === "group" ? groupView(targetId) : botView(targetId),
          );
        })
        .catch((err) => toast.error(String(err)));
    },
    [],
  );

  useEffect(() => {
    storeView(currentView);
    // 侧栏「工具箱」下次从别处点回来时回到同一个页签
    const toolboxTab = toolboxTabFromView(currentView);
    if (toolboxTab) storeToolboxTab(toolboxTab);
  }, [currentView]);

  useEffect(() => {
    storePinnedPlugins(pinnedPlugins);
  }, [pinnedPlugins]);

  const togglePluginPin = useCallback((pluginId: string) => {
    setPinnedPlugins((previous) => togglePinnedPlugin(previous, pluginId));
  }, []);

  const { data: settingsData } = useSettingsQuery();
  // Windows 一律去掉系统标题栏，用页头里的应用内窗口按钮；Linux 由设置决定
  const useAppWindowControls =
    isWindows() || (isLinux() && (settingsData?.useAppWindowControls ?? false));

  // 原生液态玻璃窗口仅在 Tauri 桌面端的 macOS / Windows 上启用透明透射，
  // 浏览器预览、测试环境与 Linux 自动保留不透明外壳回退。
  useEffect(() => {
    const inTauri =
      typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (inTauri && (isMac() || isWindows())) {
      document.documentElement.dataset.liquidGlass = "true";
      return () => {
        delete document.documentElement.dataset.liquidGlass;
      };
    }
    delete document.documentElement.dataset.liquidGlass;
  }, []);
  const visibleApps = useMemo<VisibleApps>(
    () => ({
      ...DEFAULT_VISIBLE_APPS,
      ...settingsData?.visibleApps,
    }),
    [settingsData?.visibleApps],
  );
  // 侧栏只列用户自己添加过的应用（默认一个都不列）。
  const sidebarApps = useMemo<string[]>(() => {
    const saved = settingsData?.sidebarApps;
    if (!Array.isArray(saved)) return [];
    return saved.filter(isSidebarAppId);
  }, [settingsData?.sidebarApps]);

  const getFirstVisibleApp = (): AppId => {
    return APP_IDS.find((app) => visibleApps[app]) ?? "claude";
  };

  useEffect(() => {
    // settings 未加载前 visibleApps 还是默认值，此时不做纠正：
    // 否则上次停留在「默认隐藏但用户已开启」应用的人会被先弹去 claude，
    // 且 settings 到位后不会弹回。
    if (!settingsData) return;
    if (!visibleApps[activeApp]) {
      setActiveApp(getFirstVisibleApp());
    }
  }, [settingsData, visibleApps, activeApp]);

  // 启动后把其他可见应用的供应商列表预取进缓存：第一次切过去直接有数据，不先画骨架
  const providersPrefetchedRef = useRef(false);
  useEffect(() => {
    if (!settingsData || providersPrefetchedRef.current) return;
    providersPrefetchedRef.current = true;
    for (const app of APP_IDS) {
      if (app !== activeApp && visibleApps[app]) {
        void queryClient.prefetchQuery(providersQueryOptions(app));
      }
    }
  }, [settingsData, visibleApps, activeApp, queryClient]);

  // 「启动时检查应用更新」（默认关）：打开了才在后台查一次，查到新版本侧栏「应用」上出现圆点
  const checkToolUpdatesOnStartup =
    settingsData?.checkToolUpdatesOnStartup ?? false;
  const toolUpdatesAvailable = useToolUpdatesAvailable();
  const { toolVersionByName } = useToolManagement();
  const startupToolCheckDoneRef = useRef(false);
  useEffect(() => {
    if (!checkToolUpdatesOnStartup || startupToolCheckDoneRef.current) return;
    startupToolCheckDoneRef.current = true;
    void checkToolUpdatesInBackground();
  }, [checkToolUpdatesOnStartup]);

  // 启动时没能接上路由 / 聚合、已退回直连的应用：在对应的应用页提示一次并给「重试」
  const [startupFailures, setStartupFailures] = useState<
    StartupAttachFailure[]
  >([]);
  useEffect(() => {
    proxyApi
      .takeStartupAttachFailures()
      .then((failures) => {
        if (failures?.length) setStartupFailures(failures);
      })
      .catch(() => undefined);
  }, []);

  // 应用专属页（工作区、记忆…）只属于它的应用；换了应用就回到供应商页
  useEffect(() => {
    if (isAppPage(currentView) && !appPageBelongsTo(currentView, activeApp)) {
      setCurrentView("providers");
    }
  }, [activeApp, currentView]);

  // 路由专用应用只在自己的配置页/路由页里有意义；跳到其他页面时清掉，
  // 避免下一个应用页误用它的状态。
  useEffect(() => {
    if (
      activeLocalApp &&
      currentView !== "home" &&
      currentView !== "routingOverview"
    ) {
      setActiveLocalApp(null);
    }
  }, [activeLocalApp, currentView]);

  const [editingProvider, setEditingProvider] = useState<Provider | null>(null);
  const [usageProvider, setUsageProvider] = useState<Provider | null>(null);
  const [confirmAction, setConfirmAction] = useState<{
    provider: Provider;
    action: "remove" | "delete";
  } | null>(null);
  const [envConflicts, setEnvConflicts] = useState<EnvConflict[]>([]);
  const [showEnvBanner, setShowEnvBanner] = useState(false);

  const effectiveEditingProvider = useLastValidValue(editingProvider);
  const effectiveUsageProvider = useLastValidValue(usageProvider);
  const mainScrollRef = useRef<HTMLElement>(null);
  const providerScrollContainerRef = useRef<HTMLDivElement>(null);

  useUsageCacheBridge();

  useLayoutEffect(() => {
    if (currentView !== "providers") return;

    for (const container of [
      mainScrollRef.current,
      providerScrollContainerRef.current,
    ]) {
      if (container) {
        container.scrollTop = 0;
        container.scrollLeft = 0;
      }
    }
  }, [activeApp, currentView]);

  const { isRunning: isProxyRunning, takeoverStatus } = useProxyStatus();
  const proxyAppId = isProxyAppId(activeApp) ? activeApp : null;
  // 换了应用、新面板还没报上来时为 undefined：表单按应用实际生效的模式
  const currentModeView =
    providerModeView?.app === activeApp ? providerModeView.view : undefined;
  const openAddProvider = (modeView: AppMode | undefined) => {
    setFormModeView(modeView);
    setIsAddOpen(true);
  };
  const currentAppUsesProxy =
    proxyAppId !== null || activeApp === "claude-desktop";
  const isCurrentAppTakeoverActive = proxyAppId
    ? takeoverStatus?.[proxyAppId] || false
    : false;

  const { data, isLoading, refetch } = useProvidersQuery(activeApp, {
    isProxyRunning: currentAppUsesProxy && isProxyRunning,
  });
  const { data: piCurrentState } = usePiCurrentState(activeApp === "pi");
  const providers = useMemo(() => data?.providers ?? {}, [data]);
  const currentProviderId = data?.currentProviderId ?? "";
  const isOpenClawView = activeApp === "openclaw" && isAppPage(currentView);
  const { data: openclawHealthWarnings = [] } =
    useOpenClawHealth(isOpenClawView);
  const {
    addProvider,
    updateProvider,
    switchProvider,
    deleteProvider,
    saveUsageScript,
    setAsDefaultModel,
  } = useProviderActions(
    activeApp,
    isProxyRunning && isCurrentAppTakeoverActive,
  );
  const handleEnablePiProvider = async (provider: Provider) => {
    try {
      await providersApi.switch(provider.id, "pi");
      await invalidatePiProviderCaches(queryClient);
      await providersApi.updateTrayMenu().catch((error) => {
        console.error(
          "Failed to update tray menu after enabling Pi provider",
          error,
        );
      });
      toast.success(
        t("pi.provider.enabled", {
          defaultValue: "已在 Pi 中启用",
        }),
        { closeButton: true },
      );
    } catch (error) {
      const detail = extractErrorMessage(error);
      toast.error(
        t("pi.provider.enableFailed", {
          defaultValue: "无法在 Pi 中启用此供应商",
        }),
        {
          description:
            translatePiProviderMutationError(detail, t) || detail || undefined,
          closeButton: true,
        },
      );
    }
  };

  const disableOmoMutation = useDisableCurrentOmo();
  const handleDisableOmo = () => {
    disableOmoMutation.mutate(undefined, {
      onSuccess: () => {
        toast.success(t("omo.disabled", { defaultValue: "OMO 已停用" }));
      },
      onError: (error: Error) => {
        toast.error(
          t("omo.disableFailed", {
            defaultValue: "停用 OMO 失败: {{error}}",
            error: extractErrorMessage(error),
          }),
        );
      },
    });
  };

  const disableOmoSlimMutation = useDisableCurrentOmoSlim();
  const handleDisableOmoSlim = () => {
    disableOmoSlimMutation.mutate(undefined, {
      onSuccess: () => {
        toast.success(t("omo.disabled", { defaultValue: "OMO 已停用" }));
      },
      onError: (error: Error) => {
        toast.error(
          t("omo.disableFailed", {
            defaultValue: "停用 OMO 失败: {{error}}",
            error: extractErrorMessage(error),
          }),
        );
      },
    });
  };

  useEffect(() => {
    let unsubscribe: (() => void) | undefined;
    let active = true;

    const setupListener = async () => {
      try {
        const off = await providersApi.onSwitched(
          async (event: ProviderSwitchEvent) => {
            if (event.appType === activeApp) {
              await refetch();
            }
            if (event.appType === "pi") {
              await invalidatePiProviderCaches(queryClient);
            }
          },
        );
        if (!active) {
          off();
          return;
        }
        unsubscribe = off;
      } catch (error) {
        console.error("[App] Failed to subscribe provider switch event", error);
      }
    };

    void setupListener();
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [activeApp, queryClient, refetch]);

  useTauriEvent("universal-provider-synced", async () => {
    await queryClient.invalidateQueries({ queryKey: ["providers"] });
    try {
      await providersApi.updateTrayMenu();
    } catch (error) {
      console.error("[App] Failed to update tray menu", error);
    }
  });

  // 应用项目后刷新相关缓存（providers 由既有 provider-switched 监听承接；
  // proxy 状态由后端直接改 DB，不走 mutation，必须显式刷新）
  useTauriEvent("profile-applied", async () => {
    await queryClient.invalidateQueries({ queryKey: ["profiles"] });
    await queryClient.invalidateQueries({ queryKey: ["mcp", "all"] });
    await queryClient.invalidateQueries({ queryKey: ["skills"] });
    await queryClient.invalidateQueries({
      queryKey: proxyKeys.takeoverStatus,
    });
    await queryClient.invalidateQueries({ queryKey: proxyKeys.status });
    await queryClient.invalidateQueries({
      queryKey: ["providers", "claude-desktop"],
    });
  });

  useTauriEvent<{ appType: string; providerName: string }>(
    "proxy-official-warning",
    (payload) => {
      toast.warning(
        t("notifications.proxyOfficialWarning", {
          name: payload.providerName,
          defaultValue: `当前供应商 ${payload.providerName} 是官方供应商，建议切换到第三方供应商后再使用代理接管`,
        }),
        { duration: 8000 },
      );
    },
  );

  useEffect(() => {
    // settingsData 未加载时跳过，避免用 fallback false 覆盖 Rust 侧已设好的装饰状态
    if (!settingsData) return;

    const syncWindowDecorations = async () => {
      try {
        await getCurrentWindow().setDecorations(!useAppWindowControls);
      } catch (error) {
        console.error("[App] Failed to update window decorations", error);
      }
    };

    void syncWindowDecorations();
  }, [useAppWindowControls, settingsData]);

  useEffect(() => {
    const checkEnvOnStartup = async () => {
      try {
        const allConflicts = await checkAllEnvConflicts();
        const flatConflicts =
          allConflicts && typeof allConflicts === "object"
            ? Object.values(allConflicts).flat()
            : [];

        if (flatConflicts.length > 0) {
          setEnvConflicts(flatConflicts);
          const dismissed = sessionStorage.getItem("env_banner_dismissed");
          if (!dismissed) {
            setShowEnvBanner(true);
          }
        }
      } catch (error) {
        console.error(
          "[App] Failed to check environment conflicts on startup:",
          error,
        );
      }
    };

    checkEnvOnStartup();
  }, []);

  useEffect(() => {
    const checkMigration = async () => {
      try {
        const migrated = await invoke<boolean>("get_migration_result");
        if (migrated) {
          toast.success(
            t("migration.success", { defaultValue: "配置迁移成功" }),
            { closeButton: true },
          );
        }
      } catch (error) {
        console.error("[App] Failed to check migration result:", error);
      }
    };

    checkMigration();
  }, [t]);

  useEffect(() => {
    const checkSkillsMigration = async () => {
      try {
        const result = await invoke<{ count: number; error?: string } | null>(
          "get_skills_migration_result",
        );
        if (result?.error) {
          toast.error(t("migration.skillsFailed"), {
            description: t("migration.skillsFailedDescription"),
            closeButton: true,
          });
          console.error("[App] Skills SSOT migration failed:", result.error);
          return;
        }
        if (result && result.count > 0) {
          toast.success(t("migration.skillsSuccess", { count: result.count }), {
            closeButton: true,
          });
          await queryClient.invalidateQueries({ queryKey: ["skills"] });
        }
      } catch (error) {
        console.error("[App] Failed to check skills migration result:", error);
      }
    };

    checkSkillsMigration();
  }, [t, queryClient]);

  useEffect(() => {
    let cancelled = false;
    const checkEnvOnSwitch = async () => {
      try {
        if (activeApp === "mcode") return;
        const conflicts = await checkEnvConflicts(activeApp);
        if (cancelled) return;

        if (Array.isArray(conflicts) && conflicts.length > 0) {
          setEnvConflicts((prev) => {
            const existingKeys = new Set(
              prev.map((c) => `${c.varName}:${c.sourcePath}`),
            );
            const newConflicts = conflicts.filter(
              (c) => !existingKeys.has(`${c.varName}:${c.sourcePath}`),
            );
            return [...prev, ...newConflicts];
          });
          const dismissed = sessionStorage.getItem("env_banner_dismissed");
          if (!dismissed) {
            setShowEnvBanner(true);
          }
        }
      } catch (error) {
        if (!cancelled)
          console.error(
            "[App] Failed to check environment conflicts on app switch:",
            error,
          );
      }
    };

    void checkEnvOnSwitch();
    return () => {
      cancelled = true;
    };
  }, [activeApp]);

  const currentViewRef = useRef(currentView);
  const managementBusy =
    mcpManagementBusy || skillsNavigationBusy || promptNavigationBusy;
  const managementBusyRef = useRef(false);
  managementBusyRef.current = managementBusy;

  useEffect(() => {
    currentViewRef.current = currentView;
  }, [currentView]);

  // 切页后解除可能残留的全局点击封锁（见 lib/modalPointerLock）。
  // 任务看板「开始会话」这类「模态层还没收完就整页换走」的路径最容易留下它：
  // 页面正常、无障碍树完整，但 WebView 里点哪儿都没反应，原生终端照常能用。
  useEffect(() => {
    releaseStuckPointerLock();
    // 模态层是等退出动画跑完才真正卸载的，可能晚于本次切页提交；再补一次。
    const timer = window.setTimeout(() => releaseStuckPointerLock(), 600);
    return () => window.clearTimeout(timer);
  }, [currentView, activeApp]);

  // ─── 导航 ───────────────────────────────────────────────────────────────
  // MCP / Skills / 提示词在进行中的操作会锁住导航（卸载面板会丢掉进行中的状态）

  // 添加 / 编辑 / 用量脚本面板只盖住内容区，侧栏还能点。离开当前页就把它们关掉：
  // 面板的 appId 跟着 activeApp 走，开着切应用会把 A 应用的供应商保存进 B 应用
  const closeProviderPanels = () => {
    setIsAddOpen(false);
    setEditingProvider(null);
    setUsageProvider(null);
  };

  // 整页编辑器里有未保存的修改：先确认，确认放弃后再执行这次导航
  const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null);
  const confirmLeave = (proceed: () => void) => {
    if (!hasUnsavedChanges()) return false;
    setPendingLeave(() => proceed);
    return true;
  };
  const [activeWorkspaceTerminalId, setActiveWorkspaceTerminalId] = useState<
    string | null
  >(null);
  const workspaceTerminalActionRef = useRef<
    ((action: string, id?: string) => boolean) | null
  >(null);
  const registerWorkspaceTerminalAction = useCallback(
    (fn: ((action: string, id?: string) => boolean) | null) => {
      workspaceTerminalActionRef.current = fn;
    },
    [],
  );
  const onWorkspaceTerminalTab = currentView === workspaceView("terminal");
  const terminals = useTerminalWorkspace(
    activeApp,
    isAppPage(currentView) || onWorkspaceTerminalTab,
    confirmLeave,
    onWorkspaceTerminalTab
      ? (action, id) => workspaceTerminalActionRef.current?.(action, id) ?? true
      : null,
  );
  const workspaceStore = useWorkspaces(terminals.sessions);
  const visualAvailable =
    usePluginSummaries().data?.plugins?.some(
      (item) => item.enabled && isVisualPanel(item),
    ) ?? false;
  useEffect(() => {
    if (!selectedRemote && !workspaceStore.loading) {
      recordVisit(
        workspaceStore.workspaces,
        workspaceStore.activeRoot,
        workspaceTabFromView(currentView),
      );
    }
  }, [
    selectedRemote,
    workspaceStore.loading,
    workspaceStore.workspaces,
    workspaceStore.activeRoot,
    currentView,
  ]);

  const selectWorkspace = (root: string) => {
    if (managementBusyRef.current) return;
    if (confirmLeave(() => selectWorkspace(root))) return;
    setSelectedRemote(null);
    closeProviderPanels();
    setActiveRoutingApp(null);
    setActiveLocalApp(null);
    setRouteAppRequest(null);
    workspaceStore.setActiveRoot(root);
    // 拍板 A1：点击左侧工作区默认统一落「智能体 / 看板」
    setCurrentView(workspaceView(DEFAULT_WORKSPACE_TAB));
  };

  // 原生文件/目录拖入窗口：直接注册为工作区并切换过去
  const addWorkspaceByPathRef = useRef(workspaceStore.addWorkspaceByPath);
  addWorkspaceByPathRef.current = workspaceStore.addWorkspaceByPath;
  const selectWorkspaceRef = useRef(selectWorkspace);
  selectWorkspaceRef.current = selectWorkspace;
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (disposed || event.payload.type !== "drop") return;
        const paths = (event.payload.paths ?? []).filter(Boolean);
        const firstPath = paths[0];
        if (!firstPath) return;
        if (
          document.querySelector(
            '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]',
          )
        )
          return;
        const pos = event.payload.position;
        if (pos && typeof document.elementFromPoint === "function") {
          const dpr = window.devicePixelRatio || 1;
          if (
            document
              .elementFromPoint(pos.x / dpr, pos.y / dpr)
              ?.closest?.("[data-bot-chat-pane]") &&
            dispatchComposerFileDrop(paths)
          ) {
            return;
          }
        }
        void addWorkspaceByPathRef
          .current(firstPath)
          .then((added) => {
            if (added && !disposed) {
              selectWorkspaceRef.current(added.root);
              toast.success(added.name || added.root);
            }
          })
          .catch((error) => {
            if (disposed) return;
            const msg = extractErrorMessage(error);
            if (msg.includes("invalid-directory")) {
              toast.error(
                "请拖入文件夹以添加工作区；如需发送图片或文件，请进入对话页拖入。",
              );
              return;
            }
            toast.error(humanizeError(error));
          });
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // 非桌面测试环境忽略
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const selectWorkspaceActivity = (
    root: string,
    item: WorkspaceActivityItem,
  ) => {
    if (managementBusyRef.current) return;
    if (confirmLeave(() => selectWorkspaceActivity(root, item))) return;
    setSelectedRemote(null);
    closeProviderPanels();
    setActiveRoutingApp(null);
    setActiveLocalApp(null);
    setRouteAppRequest(null);
    workspaceStore.setActiveRoot(root);
    if (item.kind === "terminal" && item.sessionId) {
      setActiveWorkspaceTerminalId(item.sessionId);
      setCurrentView(workspaceView("terminal"));
    } else if (item.kind === "review") {
      setCurrentView(workspaceView("review"));
    } else {
      setCurrentView(workspaceView("board"));
    }
  };

  const handleAddWorkspaceFromSidebar = async () => {
    try {
      const added = await workspaceStore.addWorkspaceByPicker();
      if (added) {
        selectWorkspace(added.root);
      }
    } catch (error) {
      toast.error(extractErrorMessage(error));
    }
  };

  const handleRemoveWorkspaceFromSidebar = async (root: string) => {
    try {
      const wasActive =
        workspaceTabFromView(currentViewRef.current) !== null &&
        workspaceStore.activeRoot === root;
      await workspaceStore.removeWorkspace(root);
      if (wasActive) {
        const remaining = workspaceStore.workspaces.find(
          (ws) => ws.root !== root,
        );
        if (remaining) {
          workspaceStore.setActiveRoot(remaining.root);
        } else {
          setCurrentView("routingOverview");
        }
      }
    } catch (error) {
      toast.error(extractErrorMessage(error));
    }
  };

  const handleRevealWorkspace = (root: string) => {
    void sessionsApi
      .revealPath(root)
      .catch((error) => toast.error(extractErrorMessage(error)));
  };

  /**
   * 进设置页并定位到某个页内标签。普通设置分区只是换标签，不涉及未保存内容；
   * 从应用页的「应用管理」入口进来时才需要确认终端未保存内容。
   */
  const openSettings = (section: SettingsSection = "general") => {
    if (managementBusyRef.current) return;
    if (confirmLeave(() => openSettings(section))) return;
    closeProviderPanels();
    setSelectedRemote(null);
    setActiveRoutingApp(null);
    setActiveLocalApp(null);
    setRouteAppRequest(null);
    setSettingsSection(section);
    setCurrentView("settings");
  };

  /** 设置页的页内标签：已经在设置页时只换标签，不重新进入。 */
  const selectSettingsSection = (section: SettingsSection) => {
    if (currentViewRef.current === "settings") {
      setSettingsSection(section);
      return;
    }
    openSettings(section);
  };

  const selectApp = (app: AppId, page: AppPage = "home") => {
    if (managementBusyRef.current) return;
    if (confirmLeave(() => selectApp(app, page))) return;
    closeProviderPanels();
    setSelectedRemote(null);
    setActiveRoutingApp(null);
    setActiveLocalApp(null);
    setRouteAppRequest(null);
    setActiveApp(app);
    localStorage.setItem(APP_STORAGE_KEY, app);
    setCurrentView(page);
  };

  /** 侧栏点了路由专用应用（Command Code / Crush / …）：先进它的配置页。 */
  const selectLocalApp = (appId: string) => {
    if (!isLocalRoutableAppId(appId)) return;
    if (managementBusyRef.current) return;
    if (confirmLeave(() => selectLocalApp(appId))) return;
    closeProviderPanels();
    setSelectedRemote(null);
    setActiveRoutingApp(null);
    setRouteAppRequest(null);
    setActiveLocalApp(appId);
    setCurrentView("home");
  };

  /** 路由专用应用配置页的「路由」宫格：进路由页并打开它的设置应用路由。 */
  const openLocalAppRouting = (appId: LocalRoutableAppId) => {
    if (managementBusyRef.current) return;
    if (confirmLeave(() => openLocalAppRouting(appId))) return;
    closeProviderPanels();
    setActiveRoutingApp(appId);
    setRouteAppRequest((previous) => ({
      appId,
      nonce: (previous?.nonce ?? 0) + 1,
    }));
    setDrillInReturn(currentViewRef.current);
    setCurrentView("routingOverview");
  };

  const openPage = (page: GlobalPage | "settings", opened?: () => void) => {
    if (page === "settings") {
      openSettings("general");
      return;
    }
    if (managementBusyRef.current) return;
    if (confirmLeave(() => openPage(page, opened))) return;
    closeProviderPanels();
    setSelectedRemote(null);
    setActiveRoutingApp(null);
    setActiveLocalApp(null);
    setRouteAppRequest(null);
    if (
      page === toolboxView("prompts") &&
      currentViewRef.current !== toolboxView("prompts")
    ) {
      // 提示词页默认选中侧栏里最后选的那个应用
      setPromptsApp(
        PROMPT_APP_IDS.includes(sharedFeatureApp) ? sharedFeatureApp : "claude",
      );
    }
    setCurrentView(page);
    opened?.();
  };
  useTrayAppPageSeen(currentView === "providers" ? activeApp : null);

  useTrayNavigation((navigation) => {
    const navigate = () => {
      setSelectedRemote(null);
      if (navigation.page) {
        if (navigation.page === "usage") setUsageAppFilter("all");
        setCurrentView(navigation.page);
        return;
      }
      if (navigation.section) {
        openSettings(navigation.section);
        return;
      }
      if (!navigation.app) return;
      selectApp(navigation.app);
      if (navigation.intent === "needsRoute") setCurrentView("providers");
      // 托盘先换应用：新应用那格还没报上来，按它实际生效的模式
      if (navigation.intent === "add") openAddProvider(undefined);
      if (navigation.intent === "needsRoute" && navigation.providerId) {
        setTrayNeedsRoute({
          app: navigation.app,
          providerId: navigation.providerId,
          nonce: Date.now(),
        });
      }
    };
    if (managementBusyRef.current) return;
    if (confirmLeave(navigate)) return;
    navigate();
  });

  // 侧栏、⌘K 进用量统计看全部应用；只有应用页 ⋯ 进来时带应用筛选
  const openPageFromNav = (page: GlobalPage | "settings") => {
    setSelectedRemote(null);
    setDrillInReturn(null);
    // 「设置」上的绿点说的是 PHI 有新版本，点进去直接到「关于」里的更新按钮
    if (page === "settings" && hasUpdate) {
      openSettings("about");
      return;
    }
    if (page === "usage") setUsageAppFilter("all");
    openPage(page);
  };

  const openSettingsRef = useRef(openSettings);
  openSettingsRef.current = openSettings;
  const [usageAppFilter, setUsageAppFilter] = useState<AppTypeFilter>("all");
  // 应用页 ⋯ 菜单下钻进全局页时记录来路，目标页顶栏据此显示返回按钮
  const [drillInReturn, setDrillInReturn] = useState<View | null>(null);
  const exitDrillIn = () => {
    const target = drillInReturn;
    setDrillInReturn(null);
    if (target) setCurrentView(target);
  };

  const botsRef = useRef(botsStore.bots);
  botsRef.current = botsStore.bots;

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (mod && event.key === ",") {
        event.preventDefault();
        openSettingsRef.current("general");
        return;
      }
      if (mod && event.altKey && event.key === "Enter") {
        event.preventDefault();
        const latest = getLatestNotificationTarget();
        if (!latest) {
          toast.info("暂无最新通知可直达");
          return;
        }
        if (latest.kind === "bot") {
          setSelectedRemote(null);
          if (latest.threadId) setPreferredBotThreadId(latest.threadId);
          setCurrentView(botView(latest.id));
        } else if (latest.kind === "group") {
          setSelectedRemote(null);
          if (latest.threadId) setPreferredBotThreadId(latest.threadId);
          setCurrentView(groupView(latest.id));
        } else if (latest.kind === "review") {
          selectWorkspaceRef.current(latest.id);
          setCurrentView(workspaceView("review"));
        } else {
          selectWorkspaceRef.current(latest.id);
        }
      }
    };

    const onSendToBot = (event: Event) => {
      const detail = (event as CustomEvent<SendToBotPayload>).detail;
      if (!detail?.title) return;
      const targetBotId =
        detail.botId ||
        botsRef.current.find((b) => b.id === "lead")?.id ||
        botsRef.current[0]?.id;
      if (!targetBotId) {
        toast.info("请先创建一个 Bot");
        return;
      }
      setSelectedRemote(null);
      stashPendingBotDraft(targetBotId, formatSendToBotDraft(detail));
      setCurrentView(botView(targetBotId));
    };
    window.addEventListener(SEND_TO_BOT_EVENT, onSendToBot);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener(SEND_TO_BOT_EVENT, onSendToBot);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  const [launchDashboardOpen, setLaunchDashboardOpen] = useState(false);
  const openHermesWebUI = useOpenHermesWebUI(() =>
    setLaunchDashboardOpen(true),
  );

  const handleOpenWebsite = async (url: string) => {
    try {
      await settingsApi.openExternal(url);
    } catch (error) {
      const detail =
        extractErrorMessage(error) ||
        t("notifications.openLinkFailed", {
          defaultValue: "链接打开失败",
        });
      toast.error(detail);
    }
  };

  const handleEditProvider = async ({
    provider,
    originalId,
    editorSave,
  }: {
    provider: Provider;
    originalId?: string;
    editorSave?: ProviderEditorSave;
  }) => {
    await updateProvider(provider, originalId, editorSave);
    setEditingProvider(null);
  };

  const handleConfirmAction = async () => {
    if (!confirmAction) return;
    const { provider, action } = confirmAction;

    if (action === "remove") {
      // Remove from live config only (for additive mode apps like OpenCode/OpenClaw)
      // Does NOT delete from database - provider remains in the list
      try {
        await providersApi.removeFromLiveConfig(provider.id, activeApp);
      } catch (error) {
        const detail = extractErrorMessage(error);
        const description =
          activeApp === "pi"
            ? translatePiProviderMutationError(detail, t) || detail
            : detail;
        if (activeApp === "pi") {
          void invalidatePiProviderCaches(queryClient).catch(() => undefined);
        }
        toast.error(t("notifications.removeFromConfigFailed"), {
          description: description || t("common.unknown"),
          closeButton: true,
        });
        return;
      }
      if (activeApp === "pi") {
        await invalidatePiProviderCaches(queryClient);
      }
      // Invalidate queries to refresh the isInConfig state
      if (activeApp === "opencode") {
        await queryClient.invalidateQueries({
          queryKey: ["opencodeLiveProviderIds"],
        });
      } else if (activeApp === "openclaw") {
        await queryClient.invalidateQueries({
          queryKey: openclawKeys.liveProviderIds,
        });
        await queryClient.invalidateQueries({
          queryKey: openclawKeys.health,
        });
      } else if (activeApp === "hermes") {
        await queryClient.invalidateQueries({
          queryKey: hermesKeys.liveProviderIds,
        });
      } else if (activeApp === "mcode") {
        await queryClient.invalidateQueries({
          queryKey: ["providers", "mcode"],
        });
      }
      toast.success(
        activeApp === "pi"
          ? t("pi.provider.removed", {
              defaultValue: "已从 Pi 移除",
            })
          : t("notifications.removeFromConfigSuccess", {
              defaultValue: "已从配置移除",
            }),
        { closeButton: true },
      );
    } else {
      try {
        await deleteProvider(provider.id);
      } catch {
        // useDeleteProviderMutation 的 onError 已经弹了错误 toast；确认框照样关掉
      }
    }
    setConfirmAction(null);
  };

  const generateUniqueProviderCopyKey = (
    originalKey: string,
    existingKeys: string[],
  ): string => {
    const baseKey = `${originalKey}-copy`;

    if (!existingKeys.includes(baseKey)) {
      return baseKey;
    }

    let counter = 2;
    while (existingKeys.includes(`${baseKey}-${counter}`)) {
      counter++;
    }
    return `${baseKey}-${counter}`;
  };

  const handleDuplicateProvider = async (provider: Provider) => {
    if (
      activeApp === "opencode" &&
      provider.category !== "omo" &&
      provider.category !== "omo-slim"
    ) {
      // A copy gets a new ID, so it cannot inherit a built-in definition.
      // Native V2 declarations name their package in `package`, not `npm`.
      const isNative = isNativeOpencodeConfig(
        JSON.stringify(provider.settingsConfig),
        provider.meta?.opencodeConfigFormat,
      );
      if (
        !hasOpencodeDefinition(
          provider.settingsConfig,
          isNative ? "package" : "npm",
        )
      ) {
        toast.error(
          t(
            isNative
              ? "opencode.duplicateRequiresNativeDefinition"
              : "opencode.duplicateRequiresDefinition",
          ),
        );
        return;
      }
    }

    const newSortIndex =
      provider.sortIndex !== undefined ? provider.sortIndex + 1 : undefined;

    const duplicatedProvider: Omit<Provider, "id" | "createdAt"> & {
      providerKey?: string;
      addToLive?: boolean;
    } = {
      name: `${provider.name} copy`,
      settingsConfig: deepClone(provider.settingsConfig),
      websiteUrl: provider.websiteUrl,
      category: provider.category,
      sortIndex: newSortIndex, // 复制原 sortIndex + 1
      meta: provider.meta ? deepClone(provider.meta) : undefined,
      icon: provider.icon,
      iconColor: provider.iconColor,
    };

    if (
      activeApp === "opencode" ||
      activeApp === "openclaw" ||
      activeApp === "hermes" ||
      activeApp === "pi"
    ) {
      let liveProviderIds: string[] = [];
      try {
        liveProviderIds =
          activeApp === "opencode"
            ? await queryClient.ensureQueryData({
                queryKey: ["opencodeLiveProviderIds"],
                queryFn: () => providersApi.getOpenCodeLiveProviderIds(),
              })
            : activeApp === "openclaw"
              ? await queryClient.ensureQueryData({
                  queryKey: openclawKeys.liveProviderIds,
                  queryFn: () => providersApi.getOpenClawLiveProviderIds(),
                })
              : activeApp === "hermes"
                ? await queryClient.ensureQueryData({
                    queryKey: hermesKeys.liveProviderIds,
                    queryFn: () => providersApi.getHermesLiveProviderIds(),
                  })
                : (
                    await queryClient.ensureQueryData({
                      queryKey: ["pi", "currentState"],
                      queryFn: () => piApi.getCurrentState(),
                    })
                  ).enabledProviderIds;
      } catch (error) {
        console.error(
          "[App] Failed to load live provider IDs for duplication",
          error,
        );
        const errorMessage = extractErrorMessage(error);
        toast.error(
          t("provider.duplicateLiveIdsLoadFailed", {
            defaultValue: "读取配置中的供应商标识失败，请先修复配置后再试",
          }) + (errorMessage ? `: ${errorMessage}` : ""),
        );
        return;
      }
      const existingKeys = Array.from(
        new Set([...Object.keys(providers), ...liveProviderIds]),
      );
      duplicatedProvider.providerKey = generateUniqueProviderCopyKey(
        provider.id,
        existingKeys,
      );
      duplicatedProvider.addToLive = false;
    } else if (activeApp === "mcode") {
      // The MCode list already includes its live custom nodes; the backend
      // rejects a key that MCode itself owns.
      duplicatedProvider.providerKey = generateUniqueProviderCopyKey(
        provider.id,
        Object.keys(providers),
      );
    }

    if (provider.sortIndex !== undefined) {
      const updates = Object.values(providers)
        .filter(
          (p) =>
            p.sortIndex !== undefined &&
            p.sortIndex >= newSortIndex! &&
            p.id !== provider.id,
        )
        .map((p) => ({
          id: p.id,
          sortIndex: p.sortIndex! + 1,
        }));

      if (updates.length > 0) {
        try {
          await providersApi.updateSortOrder(updates, activeApp);
        } catch (error) {
          console.error("[App] Failed to update sort order", error);
          toast.error(
            t("provider.sortUpdateFailed", {
              defaultValue: "排序更新失败",
            }),
          );
          return; // 如果排序更新失败，不继续添加
        }
      }
    }

    await addProvider(duplicatedProvider);
  };

  const confirmActionMessage = useMemo(() => {
    if (!confirmAction) return "";

    const message =
      confirmAction.action === "remove"
        ? t("confirm.removeProviderMessage", {
            name: confirmAction.provider.name,
          })
        : t("confirm.deleteProviderMessage", {
            name: confirmAction.provider.name,
          });
    const isPiGlobalDefault =
      activeApp === "pi" &&
      piCurrentState?.defaultProviderId === confirmAction.provider.id;

    return isPiGlobalDefault
      ? `${message}\n\n${t("confirm.piDefaultProviderWarning")}`
      : message;
  }, [activeApp, confirmAction, piCurrentState?.defaultProviderId, t]);

  const handleOpenTerminal = async (provider: Provider) => {
    try {
      const selectedDir = await settingsApi.pickDirectory();
      if (!selectedDir) {
        return;
      }

      await providersApi.openTerminal(provider.id, activeApp, {
        cwd: selectedDir,
      });
      toast.success(
        t("provider.terminalOpened", {
          defaultValue: "终端已打开",
        }),
      );
    } catch (error) {
      console.error("[App] Failed to open terminal", error);
      const errorMessage = extractErrorMessage(error);
      toast.error(
        t("provider.terminalOpenFailed", {
          defaultValue: "打开终端失败",
        }) + (errorMessage ? `: ${errorMessage}` : ""),
      );
    }
  };

  const handleImportSuccess = async () => {
    try {
      await queryClient.invalidateQueries();
      await queryClient.refetchQueries({
        queryKey: ["providers"],
        type: "all",
      });
    } catch (error) {
      console.error("[App] Failed to refresh providers after import", error);
      await refetch();
    }
    try {
      await providersApi.updateTrayMenu();
    } catch (error) {
      console.error("[App] Failed to refresh tray menu", error);
    }
  };

  /**
   * 侧栏应用列表（自定义添加）：只改左侧菜单里的快捷方式，不动应用自己的
   * 供应商与配置。先更新缓存再落盘，菜单里的增删立即生效。
   */
  const saveSidebarApps = useCallback(
    async (next: string[]) => {
      queryClient.setQueryData<Settings>(["settings"], (previous) =>
        previous ? { ...previous, sidebarApps: next } : previous,
      );
      try {
        const current = await settingsApi.get();
        await settingsApi.save({ ...current, sidebarApps: next });
      } catch (error) {
        toast.error(
          t("settings.saveFailedGeneric", { defaultValue: "保存失败，请重试" }),
          { description: extractErrorMessage(error) || undefined },
        );
      } finally {
        await queryClient.invalidateQueries({ queryKey: ["settings"] });
      }
    },
    [queryClient, t],
  );

  const handleRemoveSidebarApp = useCallback(
    (appId: string) => {
      if (!sidebarApps.includes(appId)) return;
      if (terminals.sessions.some((session) => session.appId === appId)) {
        toast.error(t("terminal.closeBeforeRemove"));
        return;
      }
      const next = sidebarApps.filter((id) => id !== appId);
      void saveSidebarApps(next);

      // 删掉的正是当前页面：换到剩下的第一个应用；一个都不剩就去用量页。
      const showing = isLocalRoutableAppId(appId)
        ? activeLocalApp === appId && currentView === "home"
        : !activeLocalApp && activeApp === appId && isAppPage(currentView);
      if (!showing) return;
      const fallback = next[0];
      if (!fallback) {
        openPage("usage");
      } else if (isLocalRoutableAppId(fallback)) {
        selectLocalApp(fallback);
      } else {
        selectApp(fallback as AppId);
      }
    },
    [
      activeApp,
      activeLocalApp,
      currentView,
      openPage,
      saveSidebarApps,
      selectApp,
      selectLocalApp,
      sidebarApps,
      t,
      terminals.sessions,
    ],
  );

  // ─── 应用页 ─────────────────────────────────────────────────────────────

  // 应用页 ⋯ →「查看此应用的用量」：带上这个应用的筛选（Claude Desktop 的流量并在 Claude 里）
  const usageAppOf = (app: AppId): AppTypeFilter | null => {
    const type = app === "claude-desktop" ? "claude" : app;
    return (KNOWN_APP_TYPES as ReadonlyArray<string>).includes(type)
      ? (type as AppTypeFilter)
      : null;
  };
  const activeUsageApp = usageAppOf(activeApp);

  /**
   * 「配置目录」入口：能改目录的应用弹窗改（写入设置、需要重启）；目录由应用自己固定的
   * （mcode / zcode / Antigravity）没有可保存的覆盖字段，直接打开那个目录，
   * 不弹一个改了也不生效的输入框。
   */
  const openConfigDirectory = (app: AppId) => {
    const target = app === "claude-desktop" ? "claude" : app;
    if (hasDirectoryOverride(target)) {
      setConfigDirectoryApp(target);
      return;
    }
    void settingsApi.openConfigFolder(target).catch((error: unknown) => {
      toast.error(t("console.openConfigFolderFailed"), {
        description: extractErrorMessage(error) || undefined,
      });
    });
  };

  const appMenu = (
    <DropdownMenu>
      <HoverTip content={t("common.more")}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="quiet"
            size="icon-compact"
            className="h-8 w-8"
            aria-label={t("appPage.moreActions", {
              name: APP_DISPLAY_NAME[activeApp],
            })}
          >
            <MoreHorizontal className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
      </HoverTip>
      <DropdownMenuContent align="end" className="min-w-[180px]">
        {terminals.current && (
          <DropdownMenuGroup>
            <TerminalThemeMenu />
            <DropdownMenuSeparator />
          </DropdownMenuGroup>
        )}
        <DropdownMenuItem
          onSelect={() => {
            setDrillInReturn(currentViewRef.current);
            openPage(toolboxView("sessions"));
          }}
        >
          {t("appPage.viewSessions")}
        </DropdownMenuItem>
        {activeUsageApp && (
          <DropdownMenuItem
            onSelect={() => {
              setDrillInReturn(currentViewRef.current);
              setUsageAppFilter(activeUsageApp);
              openPage("usage");
            }}
          >
            {t("appPage.viewUsage")}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => selectApp(activeApp, "providers")}>
          {t("gateway.providers")}
        </DropdownMenuItem>
        {activeApp !== "mcode" && (
          <DropdownMenuItem onSelect={() => openConfigDirectory(activeApp)}>
            {t("appPage.configDirectory")}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => openSettings("apps")}>
          {t("appPage.installAndUpgrade")}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={!sidebarApps.includes(activeApp)}
          onSelect={() => handleRemoveSidebarApp(activeApp)}
        >
          {t("nav.removeFromSidebar")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const appPageName =
    currentView === "home"
      ? t("appPage.home")
      : currentView === "workspace"
        ? t("appPage.workspace")
        : currentView === "hermesMemory"
          ? t("appPage.memory")
          : t("appPage.providers");

  const renderAppPageHeader = () => (
    <AppPageHeader
      variant="app"
      icon={<AppGlyph app={activeApp} size={20} badgeClassName="bg-app" />}
      title={APP_DISPLAY_NAME[activeApp]}
      subtitle={
        terminals.supported ||
        activeApp === "openclaw" ||
        activeApp === "hermes"
          ? undefined
          : appPageName
      }
      tabs={
        terminals.supported ? (
          <AppTerminalTabs app={activeApp} workspace={terminals} />
        ) : undefined
      }
      actions={
        <>
          {!terminals.current && (
            <>
              {currentView !== "home" && (
                <Button
                  variant="quiet"
                  size="icon-compact"
                  className="h-8 w-8"
                  aria-label={t("appPage.home")}
                  onClick={() => setCurrentView("home")}
                >
                  <Home className="h-4 w-4" />
                </Button>
              )}
              {currentView === "providers" &&
                activeApp !== "mcode" &&
                (settingsData?.showProfileSwitcher ?? false) && (
                  <ProfileSwitcher activeApp={activeApp} />
                )}
              {activeApp === "hermes" && (
                <Button
                  variant="quiet"
                  size="regular"
                  onClick={() => void openHermesWebUI()}
                >
                  {t("appPage.webUi")}
                  <ExternalLink className="h-3.5 w-3.5" />
                </Button>
              )}
              {currentView === "providers" &&
                (settingsData?.showProviderSearch ?? true) && (
                  <HoverTip
                    content={t("provider.searchButtonTip", {
                      shortcut: isMac() ? "⌘F" : "Ctrl+F",
                    })}
                  >
                    <Button
                      variant="quiet"
                      size="icon-compact"
                      className="h-8 w-8"
                      aria-label={t("provider.searchAriaLabel")}
                      aria-pressed={providerSearchOpen}
                      onClick={() => setProviderSearchOpen((open) => !open)}
                    >
                      <Search className="h-4 w-4" />
                    </Button>
                  </HoverTip>
                )}
              {currentView === "hermesMemory" && <HermesMemorySaveButton />}
            </>
          )}
          {appMenu}
        </>
      }
    />
  );

  // OpenClaw / Hermes 没有模式 tab，那一行放它们自己的页面导航。
  // 换整块内容的是页面导航，用下划线页签；分段控件只留给模式和页内筛选。
  const renderAppSegments = () => {
    if (activeApp === "openclaw") {
      return (
        <div className="shrink-0 px-6 pt-2">
          <PageTabs
            aria-label={APP_DISPLAY_NAME.openclaw}
            idPrefix="openclaw-page"
            value={currentView}
            onValueChange={(view) => setCurrentView(view)}
            items={[
              { value: "home", label: t("appPage.home") },
              { value: "providers", label: t("appPage.providers") },
              { value: "workspace", label: t("appPage.workspace") },
            ]}
          />
        </div>
      );
    }
    if (activeApp === "hermes") {
      return (
        <div className="shrink-0 px-6 pt-2">
          <PageTabs
            aria-label={APP_DISPLAY_NAME.hermes}
            idPrefix="hermes-page"
            value={currentView}
            onValueChange={(view) => setCurrentView(view)}
            items={[
              { value: "home", label: t("appPage.home") },
              { value: "providers", label: t("appPage.providers") },
              { value: "hermesMemory", label: t("appPage.memory") },
            ]}
          />
        </div>
      );
    }
    return null;
  };

  const listCallbacks = {
    onEdit: (provider: Provider) => {
      setFormModeView(currentModeView);
      setEditingProvider(provider);
    },
    onDelete: (provider: Provider) =>
      setConfirmAction({ provider, action: "delete" }),
    onDuplicate: handleDuplicateProvider,
    onConfigureUsage: setUsageProvider,
    onOpenWebsite: handleOpenWebsite,
    onOpenTerminal: activeApp === "claude" ? handleOpenTerminal : undefined,
    onCreate: () => openAddProvider(currentModeView),
    searchOpen: providerSearchOpen,
    onSearchOpenChange: setProviderSearchOpen,
  };

  const renderProviderList = () => {
    if (proxyAppId) {
      const startupFailure = startupFailures.find(
        (failure) => failure.appType === proxyAppId,
      );
      return (
        <SwitchModePanel
          key={proxyAppId}
          app={proxyAppId}
          providers={providers}
          currentProviderId={currentProviderId}
          isLoading={isLoading}
          scrollRef={providerScrollContainerRef}
          onSwitch={switchProvider}
          onOpenRoutingPage={() => {
            setDrillInReturn(currentViewRef.current);
            setCurrentView("routingOverview");
          }}
          needsRouteRequest={
            trayNeedsRoute?.app === proxyAppId ? trayNeedsRoute : undefined
          }
          onNeedsRouteHandled={() => setTrayNeedsRoute(null)}
          onViewChange={handleProviderModeViewChange}
          startupFailure={startupFailure}
          onDismissStartupFailure={() =>
            setStartupFailures((list) =>
              list.filter((failure) => failure.appType !== proxyAppId),
            )
          }
          {...listCallbacks}
        />
      );
    }

    return (
      <div
        ref={providerScrollContainerRef}
        id="main-content"
        className="min-h-0 flex-1 overflow-y-auto scroll-stable overflow-x-hidden px-6 pb-10 pt-4"
      >
        <div className="space-y-4">
          {activeApp === "claude-desktop" && (
            <DesktopAccessBar
              current={providers[currentProviderId]}
              onOpenGatewaySettings={() => openSettings("routing")}
            />
          )}
          <ProviderList
            {...listCallbacks}
            providers={providers}
            currentProviderId={currentProviderId}
            appId={activeApp}
            isLoading={isLoading}
            onSwitch={(provider) =>
              void (activeApp === "pi"
                ? handleEnablePiProvider(provider)
                : switchProvider(provider))
            }
            onRemoveFromConfig={
              activeApp === "opencode" ||
              activeApp === "openclaw" ||
              activeApp === "hermes" ||
              activeApp === "pi" ||
              activeApp === "mcode"
                ? (provider) => setConfirmAction({ provider, action: "remove" })
                : undefined
            }
            onDisableOmo={
              activeApp === "opencode" ? handleDisableOmo : undefined
            }
            onDisableOmoSlim={
              activeApp === "opencode" ? handleDisableOmoSlim : undefined
            }
            onSetAsDefault={
              activeApp === "openclaw"
                ? (provider, modelId) =>
                    void setAsDefaultModel(provider, modelId)
                : activeApp === "hermes"
                  ? (provider) => void switchProvider(provider)
                  : undefined
            }
          />
        </div>
      </div>
    );
  };

  // 应用首页的九宫格：按应用能力取舍宫格（路由只给网关应用、终端看支持情况等）
  const buildAppHomeTiles = (): AppHomeTile[] => {
    const toolName = toolNameForApp(activeApp);
    const toolVersion = toolName ? toolVersionByName.get(toolName) : undefined;
    // 未安装的工具后端也会返回条目（version=null + npm 最新版号）：
    // 已安装看 version 是否非空；可升级复用 AppsPage 同款语义比较。
    const appInstalled = toolName ? Boolean(toolVersion?.version) : true;
    const appUpdateAvailable = isUpdateAvailable(
      toolVersion?.version,
      toolVersion?.latest_version,
    );

    const tiles: AppHomeTile[] = [];

    // 应用未装或可升级时，装好它才是当下最该做的一步：把安装/升级推成主宫格，
    // 终端退到后面；否则终端就是这一页唯一的主宫格。
    const setupTile: AppHomeTile | null = !appInstalled
      ? {
          key: "install",
          label: t("skills.install"),
          icon: Download,
          hint: t("appPage.tiles.install"),
          primary: true,
          onSelect: () => openSettings("apps"),
        }
      : appUpdateAvailable
        ? {
            key: "update",
            label: t("skills.update"),
            icon: RefreshCw,
            hint: t("appPage.tiles.update"),
            primary: true,
            onSelect: () => openSettings("apps"),
          }
        : null;
    if (setupTile) tiles.push(setupTile);

    if (terminals.supported) {
      tiles.push({
        key: "terminal",
        label: t("provider.openTerminal"),
        icon: SquareTerminal,
        hint: t("appPage.tiles.terminal"),
        primary: setupTile === null,
        onSelect: () => terminals.newTerminal(),
      });
    }

    tiles.push({
      key: "routing",
      label: t("gateway.routing"),
      icon: Route,
      hint: t("appPage.tiles.routing"),
      onSelect: () => {
        setDrillInReturn(currentViewRef.current);
        openPage("routingOverview");
      },
    });
    if (activeApp === "openclaw") {
      tiles.push(
        {
          key: "workspace",
          label: t("appPage.workspace"),
          icon: FolderOpen,
          onSelect: () => setCurrentView("workspace"),
        },
        {
          key: "openclawConfig",
          label: t("appPage.openclawConfig"),
          icon: SlidersHorizontal,
          onSelect: () => setOpenclawConfigOpen(true),
        },
      );
    }
    if (activeApp === "hermes") {
      tiles.push({
        key: "hermesMemory",
        label: t("appPage.memory"),
        icon: Brain,
        onSelect: () => setCurrentView("hermesMemory"),
      });
    }
    const usageApp = usageAppOf(activeApp);
    if (usageApp) {
      tiles.push({
        key: "usage",
        label: t("nav.usage"),
        icon: BarChart3,
        onSelect: () => {
          setDrillInReturn(currentViewRef.current);
          setUsageAppFilter(usageApp);
          openPage("usage");
        },
      });
    }
    tiles.push({
      key: "sessions",
      label: t("nav.sessions"),
      icon: History,
      onSelect: () => {
        setDrillInReturn(currentViewRef.current);
        openPage(toolboxView("sessions"));
      },
    });
    if ((MCP_APP_IDS as string[]).includes(activeApp)) {
      tiles.push({
        key: "mcp",
        label: "MCP",
        icon: Server,
        onSelect: () => {
          setDrillInReturn(currentViewRef.current);
          openPage(toolboxView("mcp"));
        },
      });
    }
    if ((SKILLS_APP_IDS as string[]).includes(activeApp)) {
      tiles.push({
        key: "skills",
        label: "Skills",
        icon: SkillsIcon,
        onSelect: () => {
          setDrillInReturn(currentViewRef.current);
          openPage(toolboxView("skills"));
        },
      });
    }
    if (PROMPT_APP_IDS.includes(sharedFeatureApp)) {
      tiles.push({
        key: "prompts",
        label: t("nav.prompts"),
        icon: BookOpen,
        onSelect: () => {
          setDrillInReturn(currentViewRef.current);
          openPage(toolboxView("prompts"));
        },
      });
    }
    // 配置目录：能改目录的弹窗改，目录固定的（zcode / Antigravity）直接打开目录；
    // mcode 的目录就是它自己的库目录，不给入口。
    if (activeApp !== "mcode") {
      tiles.push({
        key: "config",
        label: t("appPage.configDirectory"),
        icon: Settings2,
        onSelect: () => openConfigDirectory(activeApp),
      });
    }
    return tiles;
  };

  // 路由专用应用没有供应商表/MCP 等能力，配置页只放它实际有的入口。
  const buildLocalAppHomeTiles = (
    localApp: LocalRoutableAppId,
  ): AppHomeTile[] => {
    const toolName = toolNameForLocalApp(localApp);
    const toolVersion = toolName ? toolVersionByName.get(toolName) : undefined;
    const appInstalled = toolName ? Boolean(toolVersion?.version) : true;
    const appUpdateAvailable = isUpdateAvailable(
      toolVersion?.version,
      toolVersion?.latest_version,
    );

    const tiles: AppHomeTile[] = [];
    if (toolName && !appInstalled) {
      tiles.push({
        key: "install",
        label: t("skills.install"),
        icon: Download,
        hint: t("appPage.tiles.install"),
        primary: true,
        onSelect: () => openSettings("apps"),
      });
    } else if (toolName && appUpdateAvailable) {
      tiles.push({
        key: "update",
        label: t("skills.update"),
        icon: RefreshCw,
        hint: t("appPage.tiles.update"),
        primary: true,
        onSelect: () => openSettings("apps"),
      });
    }
    tiles.push({
      key: "routing",
      label: t("gateway.routing"),
      icon: Route,
      hint: t("appPage.tiles.routing"),
      // 路由类应用没有终端可开：路由就是它们唯一的主宫格
      primary: tiles.length === 0,
      onSelect: () => openLocalAppRouting(localApp),
    });
    return tiles;
  };

  const renderLocalAppHome = (localApp: LocalRoutableAppId) => (
    <>
      <AppPageHeader
        variant="app"
        icon={<AppGlyph app={localApp} size={20} badgeClassName="bg-app" />}
        title={getAppDisplayName(localApp)}
        subtitle={t("appPage.home")}
      />
      <AppHomePage tiles={buildLocalAppHomeTiles(localApp)}>
        <p className="mx-auto mt-4 max-w-3xl text-caption text-fg-3">
          {t("appPage.routeOnlyHint")}
        </p>
      </AppHomePage>
    </>
  );

  const renderAppPage = () => {
    if (currentView === "home" && activeLocalApp) {
      return renderLocalAppHome(activeLocalApp);
    }
    const body = (() => {
      switch (currentView) {
        case "home":
          return <AppHomePage tiles={buildAppHomeTiles()} />;
        case "workspace":
          return <WorkspaceFilesPanel />;
        case "hermesMemory":
          return (
            <div
              id="main-content"
              className="min-h-0 flex-1 overflow-y-auto scroll-stable"
            >
              <HermesMemoryPanel onOpenWebUI={openHermesWebUI} />
            </div>
          );
        default:
          return renderProviderList();
      }
    })();

    return (
      <>
        {renderAppPageHeader()}
        {terminals.current ? (
          terminals.currentTree ? (
            <SplitTerminalArea
              key={terminals.current.id}
              tree={terminals.currentTree}
              sessions={terminals.currentTreeSessions}
              activePaneId={terminals.activePaneId}
              onFocusPane={terminals.focusPane}
              onRatioChange={(path, ratio) =>
                terminals.current
                  ? terminals.resizeDivider(
                      terminals.activePaneId ?? terminals.current.id,
                      path,
                      ratio,
                    )
                  : undefined
              }
              onRestart={(session) => terminals.restart(session)}
              onDirectory={() => terminals.newTerminal()}
              onInstall={() => openSettings("apps")}
            />
          ) : (
            <TerminalPane
              key={terminals.current.id}
              session={terminals.current}
              onDirectory={() => terminals.newTerminal()}
              onRestart={() => {
                if (terminals.current) terminals.restart(terminals.current);
              }}
              onInstall={() => openSettings("apps")}
            />
          )
        ) : (
          <>
            {renderAppSegments()}
            {isOpenClawView && openclawHealthWarnings.length > 0 && (
              <OpenClawHealthBanner warnings={openclawHealthWarnings} />
            )}
            {body}
          </>
        )}
      </>
    );
  };

  // ─── 全局页 ─────────────────────────────────────────────────────────────

  const renderGlobalPage = () => {
    // 插件中心：`plugin:<id>` 是插件主页，`plugins` 是它的主页（卡片列表）。
    // 两者共用同一个页面，页签高亮与「钉在侧栏」都读同一个视图值。
    const selectPlugin = (pluginId: string | null) =>
      setCurrentView(pluginId ? pluginView(pluginId) : "plugins");
    const activePluginId = pluginIdFromView(currentView);
    const pluginPageProps = {
      visualHost:
        activePluginId === visualId
          ? ({
              bots: botsStore.bots.map(({ id, name }) => ({ id, name })),
              workspaces: workspaceStore.workspaces
                .filter((ws) => ws.valid && !ws.missing)
                .map(({ root, name }) => ({ root, name })),
              async prepareDraft({ botId, root, text, png }, signal) {
                const filename = "visual-feedback.png";
                const path = png
                  ? await botsApi.saveTempAttachment(filename, png)
                  : null;
                if (signal.aborted) return;
                const thread = await botsApi.createThread(
                  "bot",
                  botId,
                  t("visual.title"),
                  root,
                );
                if (signal.aborted) return;
                stageVisualDraft(thread.id, text, path, filename);
                handleOpenMountedBotThread("bot", botId, thread.id);
              },
            } satisfies VisualHost)
          : undefined,
      onBack: drillInReturn ? exitDrillIn : undefined,
      onSelectPlugin: selectPlugin,
      pinnedPluginIds: pinnedPlugins,
      onTogglePin: togglePluginPin,
      // 任务看板把任务开成终端会话，靠的是宿主这份终端能力；
      // 页面本身已经搬进插件中心，不再单独占一个侧栏一级入口。
      terminalApps: terminals.supportedApps,
      onStartSession: async (
        root: string,
        appId: string,
        argumentsText?: string,
      ) => {
        const session = await terminals.launchSession(
          appId as AppId,
          root,
          argumentsText ?? "",
        );
        selectApp(appId as AppId);
        return session.id;
      },
      // 后台派发的会话不会自己冒到界面上：终端只是后端 registry 里的一个窗格，
      // 没有 present 就什么都看不到。任务详情靠这个入口把已有会话打开。
      onOpenSession: async (appId: string, sessionId: string) => {
        const opened = await terminals.openSession(appId as AppId, sessionId);
        if (opened) selectApp(appId as AppId);
        return opened;
      },
      // worker 可能跑在 zellij 里，那就没有一个「已存在的 phi 会话」可打开：
      // 后端会给它现开一个查看器，关掉只是断开查看，worker 继续跑。
      onOpenWorker: async (root: string, taskId: string) => {
        const opened = await superAgentApi.openWorker(root, taskId);
        const shown = await terminals.openSession(
          opened.appId as AppId,
          opened.sessionId,
        );
        if (shown) selectApp(opened.appId as AppId);
        return shown;
      },
      liveSessionIds: terminals.sessions.map((session) => session.id),
    };
    if (activePluginId) {
      return (
        <PluginCenterPage
          {...pluginPageProps}
          activePluginId={activePluginId}
        />
      );
    }

    // 工具箱：MCP / Skills / 提示词 / 会话是同一个页面里的页签，
    // 页签切的是视图（toolbox:<tab>），所以高亮、上次位置、回来时的页签共用一份状态。
    const toolboxTab = toolboxTabFromView(currentView);
    if (toolboxTab) {
      return (
        <ToolboxPage
          tab={toolboxTab}
          onSelectTab={(next) => openPage(toolboxView(next))}
          onBack={drillInReturn ? exitDrillIn : undefined}
          readerRequest={readerRequest}
          onReaderHandled={() => setReaderRequest(null)}
          sessionApp={sharedFeatureApp}
          fromApp={activeApp}
          onOpenTerminalSettings={() => openSettings("general")}
          promptsApp={promptsApp}
          promptApps={PROMPT_APP_IDS.filter(
            (app) =>
              visibleApps[app] ||
              (app === "claude" && visibleApps["claude-desktop"]) ||
              app === promptsApp,
          )}
          onPromptAppChange={setPromptsApp}
          onMcpBusyChange={setMcpManagementBusy}
          onSkillsBusyChange={setSkillsNavigationBusy}
          onPromptsBusyChange={setPromptNavigationBusy}
        />
      );
    }

    if (currentView === "devices") {
      return (
        <DevicesHubPage
          remoteNodes={remoteNodes}
          onSelectRemoteBot={(rb) =>
            setSelectedRemote({ kind: "bot", bot: rb })
          }
          onSelectRemoteGroup={(rg) =>
            setSelectedRemote({ kind: "group", group: rg })
          }
          onSelectRemoteWorkspace={(rws) =>
            setSelectedRemote({ kind: "workspace", workspace: rws })
          }
        />
      );
    }

    const activeBotId = botIdFromView(currentView);
    if (activeBotId) {
      const targetBot =
        botsStore.bots.find((b) => b.id === activeBotId) ?? null;
      if (botsStore.loading && !targetBot) {
        return (
          <div className="flex flex-1 items-center justify-center p-8 text-caption text-fg-3">
            {t("common.loading")}
          </div>
        );
      }
      return (
        <BotChatPage
          key={`bot:${activeBotId}`}
          targetKind="bot"
          bot={targetBot}
          group={null}
          allBots={botsStore.bots}
          workspaces={workspaceStore.workspaces}
          preferredThreadId={preferredBotThreadId}
          onEditBot={(b) => {
            setEditingBot(b);
            setBotEditorOpen(true);
          }}
          onEditGroup={(g) => {
            setEditingGroup(g);
            setGroupEditorOpen(true);
          }}
          onUpdateBotEngine={async (targetBot, nextAppId, nextChatModel) => {
            await botsStore.saveBot({
              ...targetBot,
              appId: nextAppId,
              model: "",
              chatModel: nextChatModel ?? null,
            });
          }}
          onOpenWorkspaceBoard={(root) => {
            workspaceStore.setActiveRoot(root);
            setCurrentView(workspaceView("board"));
          }}
          onOpenWorkspaceTerminal={(root, appId) => {
            workspaceStore.setActiveRoot(root);
            void (async () => {
              try {
                const session = await terminals.launchSession(
                  (appId as AppId) || "claude",
                  root,
                  "",
                );
                setActiveWorkspaceTerminalId(session.id);
                setCurrentView(workspaceView("terminal"));
              } catch (err) {
                toast.error(String(err));
                setCurrentView(workspaceView("terminal"));
              }
            })();
          }}
          onOpenWorker={async (root, taskId) => {
            const opened = await superAgentApi.openWorker(root, taskId);
            const shown = await terminals.openSession(
              opened.appId as AppId,
              opened.sessionId,
            );
            if (shown) {
              workspaceStore.setActiveRoot(root);
              setActiveWorkspaceTerminalId(opened.sessionId);
              setCurrentView(workspaceView("terminal"));
            }
            return shown;
          }}
        />
      );
    }

    const activeGroupId = groupIdFromView(currentView);
    if (activeGroupId) {
      const targetGroup =
        botsStore.groups.find((g) => g.id === activeGroupId) ?? null;
      if (botsStore.loading && !targetGroup) {
        return (
          <div className="flex flex-1 items-center justify-center p-8 text-caption text-fg-3">
            {t("common.loading")}
          </div>
        );
      }
      return (
        <BotChatPage
          key={`group:${activeGroupId}`}
          targetKind="group"
          bot={null}
          group={targetGroup}
          allBots={botsStore.bots}
          workspaces={workspaceStore.workspaces}
          preferredThreadId={preferredBotThreadId}
          onEditBot={(b) => {
            setEditingBot(b);
            setBotEditorOpen(true);
          }}
          onEditGroup={(g) => {
            setEditingGroup(g);
            setGroupEditorOpen(true);
          }}
          onUpdateBotEngine={async (targetBot, nextAppId, nextChatModel) => {
            await botsStore.saveBot({
              ...targetBot,
              appId: nextAppId,
              model: "",
              chatModel: nextChatModel ?? null,
            });
          }}
          onOpenWorkspaceBoard={(root) => {
            workspaceStore.setActiveRoot(root);
            setCurrentView(workspaceView("board"));
          }}
          onOpenWorkspaceTerminal={(root, appId) => {
            workspaceStore.setActiveRoot(root);
            void (async () => {
              try {
                const session = await terminals.launchSession(
                  (appId as AppId) || "claude",
                  root,
                  "",
                );
                setActiveWorkspaceTerminalId(session.id);
                setCurrentView(workspaceView("terminal"));
              } catch (err) {
                toast.error(String(err));
                setCurrentView(workspaceView("terminal"));
              }
            })();
          }}
          onOpenWorker={async (root, taskId) => {
            const opened = await superAgentApi.openWorker(root, taskId);
            const shown = await terminals.openSession(
              opened.appId as AppId,
              opened.sessionId,
            );
            if (shown) {
              workspaceStore.setActiveRoot(root);
              setActiveWorkspaceTerminalId(opened.sessionId);
              setCurrentView(workspaceView("terminal"));
            }
            return shown;
          }}
        />
      );
    }

    const workspaceTab = workspaceTabFromView(currentView);
    if (workspaceTab) {
      const activeWs =
        workspaceStore.activeWorkspace ?? workspaceStore.workspaces[0] ?? null;
      if (workspaceStore.loading && !activeWs) {
        return (
          <div className="flex flex-1 items-center justify-center p-8 text-caption text-fg-3">
            {t("common.loading")}
          </div>
        );
      }
      if (!activeWs) {
        return (
          <GatewayPage
            onBack={drillInReturn ? exitDrillIn : undefined}
            initialPolicyId={gatewayPolicyId}
            onOpenPolicy={(id) => setGatewayPolicyId(id)}
            routeAppRequest={routeAppRequest}
            onRouteAppRequestHandled={() => setRouteAppRequest(null)}
            onSelectApp={(app) => selectApp(app)}
            onSelectLocalApp={selectLocalApp}
          />
        );
      }
      return (
        <WorkspacePage
          visualAvailable={visualAvailable}
          workspace={activeWs}
          tab={workspaceTab}
          onTabChange={(nextTab) => setCurrentView(workspaceView(nextTab))}
          badges={workspaceStore.badgesByRoot[activeWs.root]}
          terminals={terminals}
          activeWorkspaceTerminalId={activeWorkspaceTerminalId}
          onSelectWorkspaceTerminal={setActiveWorkspaceTerminalId}
          onRegisterTerminalAction={registerWorkspaceTerminalAction}
          onRevealWorkspace={handleRevealWorkspace}
          onRemoveWorkspace={(root) =>
            void handleRemoveWorkspaceFromSidebar(root)
          }
          onWorkspacesChanged={() => void workspaceStore.refresh()}
          onOpenSettingsApps={() => openSettings("apps")}
          onStartSession={async (root, appId, argumentsText) => {
            const session = await terminals.launchSession(
              appId as AppId,
              root,
              argumentsText ?? "",
            );
            setActiveWorkspaceTerminalId(session.id);
            setCurrentView(workspaceView("terminal"));
            return session.id;
          }}
          onOpenSession={async (appId, sessionId) => {
            const opened = await terminals.openSession(
              appId as AppId,
              sessionId,
            );
            if (opened) {
              setActiveWorkspaceTerminalId(sessionId);
              setCurrentView(workspaceView("terminal"));
            }
            return opened;
          }}
          onOpenWorker={async (root, taskId) => {
            const opened = await superAgentApi.openWorker(root, taskId);
            const shown = await terminals.openSession(
              opened.appId as AppId,
              opened.sessionId,
            );
            if (shown) {
              setActiveWorkspaceTerminalId(opened.sessionId);
              setCurrentView(workspaceView("terminal"));
            }
            return shown;
          }}
          liveSessionIds={pluginPageProps.liveSessionIds}
          allWorkspaces={workspaceStore.workspaces}
          bots={botsStore.bots}
          botGroups={botsStore.groups}
          onEditBot={(b) => {
            setEditingBot(b);
            setBotEditorOpen(true);
          }}
          onEditGroup={(g) => {
            setEditingGroup(g);
            setGroupEditorOpen(true);
          }}
          onUpdateBotEngine={async (targetBot, nextAppId, nextChatModel) => {
            await botsStore.saveBot({
              ...targetBot,
              appId: nextAppId,
              model: "",
              chatModel: nextChatModel ?? null,
            });
          }}
          onCreateBot={() => {
            setEditingBot(null);
            setBotEditorOpen(true);
          }}
          onCreateGroup={() => {
            setEditingGroup(null);
            setGroupEditorOpen(true);
          }}
          onOpenMountedBotThread={handleOpenMountedBotThread}
          onSummonBotForWorkspace={handleSummonBotForWorkspace}
        />
      );
    }

    const renderCommandCenterHeader = (active: "inbox" | "governance") => (
      <span
        role="tablist"
        aria-label={t("taskStart.center")}
        className="inline-flex items-center gap-1 rounded-control bg-subtle p-0.5"
      >
        <button
          type="button"
          role="tab"
          aria-selected={active === "inbox"}
          onClick={() => openPageFromNav("inbox")}
          className={
            active === "inbox"
              ? "inline-flex items-center gap-1.5 rounded-[5px] bg-surface px-2.5 py-1 text-[12.5px] font-medium text-fg-1 shadow-sm"
              : "inline-flex items-center gap-1.5 rounded-[5px] px-2.5 py-1 text-[12.5px] font-normal text-fg-3 transition-colors hover:text-fg-1"
          }
        >
          <span>{t("taskStart.inbox", { defaultValue: "收件箱" })}</span>
          {inboxSummary.attention > 0 && (
            <span
              className={
                inboxSummary.failed > 0
                  ? "rounded-full bg-danger-soft px-1.5 py-0 text-[10px] font-medium tabular-nums text-danger-text"
                  : "rounded-full bg-action-soft px-1.5 py-0 text-[10px] font-medium tabular-nums text-action-text"
              }
            >
              {inboxSummary.attention}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={active === "governance"}
          onClick={() => openPageFromNav("governance")}
          className={
            active === "governance"
              ? "inline-flex items-center gap-1.5 rounded-[5px] bg-surface px-2.5 py-1 text-[12.5px] font-medium text-fg-1 shadow-sm"
              : "inline-flex items-center gap-1.5 rounded-[5px] px-2.5 py-1 text-[12.5px] font-normal text-fg-3 transition-colors hover:text-fg-1"
          }
        >
          <span>{t("commandPalette.govern")}</span>
        </button>
      </span>
    );

    switch (currentView) {
      case "governance":
        return (
          <GovernanceCenterPage
            headerTitle={renderCommandCenterHeader("governance")}
          />
        );
      case "inbox":
        return (
          <TaskInboxPage
            onCreateTask={
              workspaceStore.loading
                ? undefined
                : () => {
                    if (managementBusyRef.current) return;
                    if (!workspaceStore.workspaces.length)
                      void handleAddWorkspaceFromSidebar();
                    else
                      dispatchGoldenFinger({
                        sourceKind: "flash",
                        rawContent: "",
                      });
                  }
            }
            hasProjects={workspaceStore.workspaces.length > 0}
            onOpenGuide={() => setGuideRequest((n) => n + 1)}
            recent={recentWorkspaces(workspaceStore.workspaces).map(
              ({ root, tab }) => {
                const ws = workspaceStore.workspaces.find(
                  (item) => item.root === root,
                )!;
                return { root, tab, name: ws.projectName || ws.name || root };
              },
            )}
            headerTitle={renderCommandCenterHeader("inbox")}
            remoteNodes={remoteNodes.onlineNodeIds.map((nodeId) => {
              const name =
                remoteNodes.bots.find((b) => b.nodeId === nodeId)?.nodeName ??
                remoteNodes.workspaces.find((w) => w.nodeId === nodeId)
                  ?.nodeName ??
                remoteNodes.groups.find((g) => g.nodeId === nodeId)?.nodeName ??
                nodeId.slice(0, 8);
              return { nodeId, displayName: name };
            })}
            onOpenWorkspace={(root, tab) => {
              if (managementBusyRef.current) return;
              setSelectedRemote(null);
              closeProviderPanels();
              setActiveRoutingApp(null);
              setActiveLocalApp(null);
              setRouteAppRequest(null);
              workspaceStore.setActiveRoot(root);
              setCurrentView(workspaceView(tab ?? "board"));
            }}
            onOpenRemoteWorkspace={(nodeId, nodeName, root) => {
              setSelectedRemote({
                kind: "workspace",
                workspace: {
                  nodeId,
                  nodeName,
                  root,
                  name: workspaceBasename(root),
                  portableKey: `${nodeId}:${root}`,
                  openTasks: 0,
                  doneTasks: 0,
                },
              });
            }}
            onInboxChanged={handleInboxChanged}
          />
        );
      case "routingOverview":
        return (
          <GatewayPage
            onBack={drillInReturn ? exitDrillIn : undefined}
            initialPolicyId={gatewayPolicyId}
            onOpenPolicy={(id) => setGatewayPolicyId(id)}
            routeAppRequest={routeAppRequest}
            onRouteAppRequestHandled={() => setRouteAppRequest(null)}
            onSelectApp={(app) => selectApp(app)}
            onSelectLocalApp={selectLocalApp}
          />
        );
      case "plugins":
        return <PluginCenterPage {...pluginPageProps} activePluginId={null} />;
      case "usage":
        return (
          <UsagePage
            initialAppType={usageAppFilter}
            onBack={drillInReturn ? exitDrillIn : undefined}
          />
        );
      default:
        return null;
    }
  };

  const renderContent = () => {
    if (currentView === "settings") {
      return (
        <SettingsPage
          section={settingsSection}
          expertMode={settingsData?.expertMode ?? false}
          onSelectSection={selectSettingsSection}
          onImportSuccess={handleImportSuccess}
          onOpenApps={() => selectSettingsSection("apps")}
        />
      );
    }
    return isAppPage(currentView) ? renderAppPage() : renderGlobalPage();
  };

  return (
    <WindowControlsContext.Provider
      value={useAppWindowControls ? <WindowControls /> : null}
    >
      <GoldenFingerProvider
        localWorkspaces={workspaceStore.workspaces}
        remoteWorkspaces={remoteNodes.workspaces}
        localBots={botsStore.bots}
        activeWorkspaceRoot={workspaceStore.activeRoot}
        activeRemoteWorkspace={
          selectedRemote?.kind === "workspace"
            ? {
                nodeId: selectedRemote.workspace.nodeId,
                nodeName: selectedRemote.workspace.nodeName,
                root: selectedRemote.workspace.root,
              }
            : null
        }
        onWorkspacesChanged={() => void workspaceStore.refresh()}
        onOpenWorkspaceBoard={(wsRoot, wsNodeId) => {
          if (wsNodeId) {
            const target = remoteNodes.workspaces.find(
              (r) => r.nodeId === wsNodeId && r.root === wsRoot,
            );
            if (target) {
              setSelectedRemote({ kind: "workspace", workspace: target });
              return;
            }
            openPageFromNav("inbox");
            return;
          }
          setSelectedRemote(null);
          workspaceStore.setActiveRoot(wsRoot);
          setCurrentView(workspaceView("board"));
        }}
      >
        <div className="phi-glass-shell flex h-screen flex-col overflow-hidden text-fg-1 selection:bg-action-soft">
          <div className="flex min-h-0 flex-1 overflow-hidden">
            <Sidebar
              view={currentView}
              bots={botsStore.bots}
              botGroups={botsStore.groups}
              liveBotStates={liveBotStates}
              remoteBots={remoteNodes.bots}
              remoteGroups={remoteNodes.groups}
              remoteWorkspaces={remoteNodes.workspaces}
              selectedRemoteKey={selectedRemoteKey}
              onSelectRemoteBot={(rb) =>
                setSelectedRemote({ kind: "bot", bot: rb })
              }
              onSelectRemoteGroup={(rg) =>
                setSelectedRemote({ kind: "group", group: rg })
              }
              onSelectRemoteWorkspace={(rws) =>
                setSelectedRemote({ kind: "workspace", workspace: rws })
              }
              onSelectBot={(id) => {
                setSelectedRemote(null);
                setPreferredBotThreadId(null);
                openPageFromNav(botView(id));
              }}
              onSelectGroup={(id) => {
                setSelectedRemote(null);
                setPreferredBotThreadId(null);
                openPageFromNav(groupView(id));
              }}
              onCreateBot={() => {
                setEditingBot(null);
                setBotEditorOpen(true);
              }}
              onEditBot={(b) => {
                setEditingBot(b);
                setBotEditorOpen(true);
              }}
              onDeleteBot={(id) => {
                void botsStore
                  .deleteBot(id)
                  .then(() => {
                    if (botIdFromView(currentViewRef.current) === id) {
                      setCurrentView("routingOverview");
                    }
                    toast.success(t("bots.deleted"));
                  })
                  .catch((err) => toast.error(String(err)));
              }}
              onCreateGroup={() => {
                setEditingGroup(null);
                setGroupEditorOpen(true);
              }}
              onEditGroup={(g) => {
                setEditingGroup(g);
                setGroupEditorOpen(true);
              }}
              onDeleteGroup={(id) => {
                void botsStore
                  .deleteGroup(id)
                  .then(() => {
                    if (groupIdFromView(currentViewRef.current) === id) {
                      setCurrentView("routingOverview");
                    }
                    toast.success(t("bots.groupDeleted"));
                  })
                  .catch((err) => toast.error(String(err)));
              }}
              onOpenCommandPalette={() => setCommandPaletteOpen(true)}
              workspaces={workspaceStore.workspaces}
              activeWorkspaceRoot={workspaceStore.activeRoot}
              workspaceBadges={workspaceStore.badgesByRoot}
              workspaceActivities={workspaceStore.activitiesByRoot}
              onSelectWorkspace={selectWorkspace}
              onSelectWorkspaceActivity={selectWorkspaceActivity}
              onSelectWorkspaceThread={(root, thread) => {
                if (managementBusyRef.current) return;
                setSelectedRemote(null);
                closeProviderPanels();
                setActiveRoutingApp(null);
                setActiveLocalApp(null);
                setRouteAppRequest(null);
                workspaceStore.setActiveRoot(root);
                setPreferredBotThreadId(thread.id);
                setCurrentView(
                  thread.targetKind === "group"
                    ? groupView(thread.targetId)
                    : botView(thread.targetId),
                );
              }}
              onAddWorkspace={() => void handleAddWorkspaceFromSidebar()}
              onRemoveWorkspace={(root) =>
                void handleRemoveWorkspaceFromSidebar(root)
              }
              onRevealWorkspace={handleRevealWorkspace}
              onSelectPage={openPageFromNav}
              onlineDeviceCount={remoteNodes.onlineNodeIds.length}
              inboxAttentionCount={inboxSummary.attention}
              inboxBreakdown={inboxSummary}
              pinnedPlugins={pinnedPlugins}
              appsUpdateAvailable={
                checkToolUpdatesOnStartup && toolUpdatesAvailable
              }
            />
            <main
              ref={mainScrollRef}
              id="content-area"
              className="phi-glass-canvas relative isolate m-2 ms-0 flex min-w-0 flex-1 flex-col overflow-hidden rounded-[14px]"
            >
              {showEnvBanner && envConflicts.length > 0 && (
                <EnvWarningBanner
                  conflicts={envConflicts}
                  onDismiss={() => {
                    setShowEnvBanner(false);
                    sessionStorage.setItem("env_banner_dismissed", "true");
                  }}
                  onDeleted={async () => {
                    try {
                      const allConflicts = await checkAllEnvConflicts();
                      const flatConflicts =
                        allConflicts && typeof allConflicts === "object"
                          ? Object.values(allConflicts).flat()
                          : [];
                      setEnvConflicts(flatConflicts);
                      if (flatConflicts.length === 0) {
                        setShowEnvBanner(false);
                      }
                    } catch (error) {
                      console.error(
                        "[App] Failed to re-check conflicts after deletion:",
                        error,
                      );
                    }
                  }}
                />
              )}
              <div
                key={
                  selectedRemoteKey ??
                  (currentView === "settings"
                    ? "settings"
                    : isAppPage(currentView)
                      ? "app"
                      : workspaceTabFromView(currentView) !== null
                        ? "workspace"
                        : currentView)
                }
                className="flex min-h-0 flex-1 flex-col"
              >
                {selectedRemote?.kind === "bot" ? (
                  <RemoteBotChatView
                    bot={selectedRemote.bot}
                    remoteWorkspaces={remoteNodes.workspaces}
                    preferredThreadId={preferredRemoteThreadId}
                    onConsumedPreferredThread={() =>
                      setPreferredRemoteThreadId(null)
                    }
                  />
                ) : selectedRemote?.kind === "group" ? (
                  <RemoteGroupChatView
                    group={selectedRemote.group}
                    remoteBots={remoteNodes.bots}
                    remoteWorkspaces={remoteNodes.workspaces}
                    preferredThreadId={preferredRemoteThreadId}
                    onConsumedPreferredThread={() =>
                      setPreferredRemoteThreadId(null)
                    }
                  />
                ) : selectedRemote?.kind === "workspace" ? (
                  <RemoteWorkspaceView
                    workspace={selectedRemote.workspace}
                    onOpenThread={(th) => {
                      const nodeId = selectedRemote.workspace.nodeId;
                      if (th.targetKind === "group") {
                        const grp = remoteNodes.groups.find(
                          (g) => g.nodeId === nodeId && g.id === th.targetId,
                        );
                        if (!grp) {
                          toast.error("未找到对应的远端群组");
                          return;
                        }
                        setPreferredRemoteThreadId(th.id);
                        setSelectedRemote({ kind: "group", group: grp });
                        return;
                      }
                      const bot = remoteNodes.bots.find(
                        (b) => b.nodeId === nodeId && b.id === th.targetId,
                      );
                      if (!bot) {
                        toast.error("未找到对应的远端 Bot");
                        return;
                      }
                      setPreferredRemoteThreadId(th.id);
                      setSelectedRemote({ kind: "bot", bot });
                    }}
                  />
                ) : (
                  renderContent()
                )}
              </div>
            </main>
          </div>
          <TuiStatusBar
            currentView={currentView}
            selectedRemoteKind={selectedRemote?.kind ?? null}
            onOpenHelp={() => setTuiHelpOpen(true)}
            onOpenCommandPalette={() => setCommandPaletteOpen(true)}
          />
        </div>
        <TuiKeybindLayer
          helpOpen={tuiHelpOpen}
          onHelpOpenChange={setTuiHelpOpen}
          onOpenCommandPalette={() => setCommandPaletteOpen(true)}
          currentView={selectedRemoteKey ?? currentView}
        />
        <TerminalCloseDialog workspace={terminals} />
        <TerminalLaunchDialog workspace={terminals} />

        {configDirectoryApp && (
          <ConfigDirectoryDialog
            app={configDirectoryApp as DirectoryAppId}
            open
            onOpenChange={(open) => {
              if (!open) setConfigDirectoryApp(null);
            }}
          />
        )}

        {openclawConfigOpen && (
          <Dialog
            open={openclawConfigOpen}
            onOpenChange={setOpenclawConfigOpen}
          >
            <DialogContent
              variant="fullscreen"
              zIndex="top"
              overlayClassName="bg-[hsl(var(--background))] backdrop-blur-0"
              className="flex flex-col p-0 sm:rounded-none"
            >
              <DialogHeader className="border-b border-border">
                <DialogTitle className="flex items-center gap-2 px-6 py-4 text-page">
                  {t("appPage.openclawConfig")}
                  <span className="text-fg-2">
                    · {APP_DISPLAY_NAME.openclaw}
                  </span>
                </DialogTitle>
              </DialogHeader>
              <div className="shrink-0 px-6 pt-3">
                <PageTabs
                  size="sm"
                  aria-label={t("appPage.openclawConfig")}
                  idPrefix="openclaw-config"
                  value={openclawConfigTab}
                  onValueChange={setOpenclawConfigTab}
                  items={[
                    { value: "env", label: t("openclaw.env.title") },
                    { value: "tools", label: t("openclaw.tools.title") },
                    { value: "agents", label: t("openclaw.agents.title") },
                  ]}
                />
              </div>
              <div
                role="tabpanel"
                aria-labelledby={`openclaw-config-${openclawConfigTab}`}
                className="min-h-0 flex-1 overflow-y-auto scroll-stable"
              >
                {openclawConfigTab === "env" ? (
                  <EnvPanel />
                ) : openclawConfigTab === "tools" ? (
                  <ToolsPanel />
                ) : (
                  <AgentsDefaultsPanel />
                )}
              </div>
            </DialogContent>
          </Dialog>
        )}
        <AddProviderDialog
          open={isAddOpen}
          onOpenChange={setIsAddOpen}
          appId={activeApp}
          onSubmit={addProvider}
          modeView={formModeView}
        />

        <EditProviderDialog
          open={Boolean(editingProvider)}
          provider={effectiveEditingProvider}
          onOpenChange={(open) => {
            if (!open) {
              setEditingProvider(null);
            }
          }}
          onSubmit={handleEditProvider}
          appId={activeApp}
          isProxyTakeover={isCurrentAppTakeoverActive}
          isCurrent={effectiveEditingProvider?.id === currentProviderId}
          modeView={formModeView}
        />

        {effectiveUsageProvider && (
          <UsageScriptModal
            key={effectiveUsageProvider.id}
            provider={effectiveUsageProvider}
            appId={activeApp}
            isOpen={Boolean(usageProvider)}
            onClose={() => setUsageProvider(null)}
            onSave={(script) => {
              if (usageProvider) {
                void saveUsageScript(usageProvider, script);
              }
            }}
          />
        )}

        <ConfirmDialog
          isOpen={Boolean(confirmAction)}
          title={
            confirmAction?.action === "remove"
              ? t("confirm.removeProvider")
              : t("confirm.deleteProvider")
          }
          message={confirmActionMessage}
          // 「移除」只是从应用配置里拿掉、PHI 里还留着，可以再加回去，不用红色
          variant={confirmAction?.action === "remove" ? "info" : "destructive"}
          onConfirm={() => void handleConfirmAction()}
          onCancel={() => setConfirmAction(null)}
        />

        <ConfirmDialog
          isOpen={pendingLeave !== null}
          title={t("common.unsavedLeaveTitle")}
          message={t("common.unsavedLeaveMessage")}
          confirmText={t("common.unsavedLeaveConfirm")}
          cancelText={t("common.unsavedLeaveCancel")}
          zIndex="top"
          onConfirm={() => {
            const proceed = pendingLeave;
            setPendingLeave(null);
            discardUnsavedChanges();
            proceed?.();
          }}
          onCancel={() => setPendingLeave(null)}
        />

        <ConfirmDialog
          isOpen={launchDashboardOpen}
          title={t("hermes.webui.launchConfirmTitle")}
          message={t("hermes.webui.launchConfirmMessage")}
          confirmText={t("hermes.webui.launchConfirmAction")}
          variant="info"
          onConfirm={() => {
            setLaunchDashboardOpen(false);
            void (async () => {
              try {
                await hermesApi.launchDashboard();
                toast.success(t("hermes.webui.launching"));
              } catch (error) {
                toast.error(t("hermes.webui.launchFailed"), {
                  description: extractErrorMessage(error) || undefined,
                });
              }
            })();
          }}
          onCancel={() => setLaunchDashboardOpen(false)}
        />

        <BotEditorDialog
          open={botEditorOpen}
          initialBot={editingBot}
          workspaces={workspaceStore.workspaces}
          onOpenChange={setBotEditorOpen}
          onSave={async (draftBot) => {
            const saved = await botsStore.saveBot(draftBot);
            const wasCloneOrCreate = saved.id !== editingBot?.id;
            if (
              wasCloneOrCreate ||
              !(
                editingBot?.id &&
                workspaceTabFromView(currentViewRef.current) !== null
              )
            ) {
              openPageFromNav(botView(saved.id));
            }
            return saved;
          }}
        />

        <GroupEditorDialog
          open={groupEditorOpen}
          initialGroup={editingGroup}
          bots={botsStore.bots}
          workspaces={workspaceStore.workspaces}
          onOpenChange={setGroupEditorOpen}
          onSave={async (draftGroup) => {
            const saved = await botsStore.saveGroup(draftGroup);
            if (
              !(
                editingGroup?.id &&
                workspaceTabFromView(currentViewRef.current) !== null
              )
            ) {
              openPageFromNav(groupView(saved.id));
            }
            return saved;
          }}
        />

        <CommandPalette
          loadHistory={loadHistory}
          onOpenHistory={(key) =>
            openPage(toolboxView("sessions"), () => setReaderRequest(key))
          }
          destinations={
            commandPaletteOpen
              ? [
                  ...remoteNodes.workspaces.map((workspace) => ({
                    id: JSON.stringify([
                      "remote",
                      workspace.nodeId,
                      workspace.root,
                    ]),
                    title: workspace.name || workspace.root,
                    detail:
                      t("commandPalette.remote") +
                      " · " +
                      workspace.nodeName +
                      " · " +
                      workspace.root,
                    run: () => {
                      if (managementBusyRef.current) return;
                      const show = () =>
                        setSelectedRemote({ kind: "workspace", workspace });
                      if (!confirmLeave(show)) show();
                    },
                  })),
                  ...remoteNodes.unavailableWorkspaces.map((workspace) => ({
                    id: JSON.stringify([
                      "unavailable",
                      workspace.nodeId,
                      workspace.root,
                    ]),
                    title: workspace.name || workspace.root,
                    detail: [
                      t("commandPalette.retryHost"),
                      workspace.nodeName,
                      workspace.root,
                    ].join(" · "),
                    run: () => remoteNodes.refresh(),
                  })),
                  ...Array.from(
                    new Set(terminals.sessions.map((session) => session.appId)),
                  ).flatMap((appId) =>
                    terminals
                      .tabSessions(appId)
                      .filter(
                        (session) =>
                          session.phase === "running" ||
                          session.phase === "exited" ||
                          session.phase === "failed",
                      )
                      .map((session) => ({
                        id: "terminal:" + session.id,
                        title: session.title,
                        detail:
                          t(
                            session.phase === "running"
                              ? "commandPalette.runningCli"
                              : "commandPalette.viewOutput",
                          ) +
                          " · " +
                          appId +
                          " · " +
                          session.launchCwd,
                        run: () => {
                          if (managementBusyRef.current) return;
                          const show = () => {
                            void terminals
                              .openSession(appId, session.id)
                              .then((opened) => {
                                if (opened) selectApp(appId);
                                else toast.error(t("commandPalette.closed"));
                              })
                              .catch(() =>
                                toast.error(t("commandPalette.closed")),
                              );
                          };
                          if (!confirmLeave(show)) show();
                        },
                      })),
                  ),
                ]
              : undefined
          }
          onOpenGuide={() => setGuideRequest((n) => n + 1)}
          open={commandPaletteOpen}
          onOpenChange={setCommandPaletteOpen}
          bots={botsStore.bots}
          groups={botsStore.groups}
          workspaces={workspaceStore.workspaces}
          onSelectBot={(id) => {
            setPreferredBotThreadId(null);
            openPageFromNav(botView(id));
          }}
          onSelectGroup={(id) => {
            setPreferredBotThreadId(null);
            openPageFromNav(groupView(id));
          }}
          onSelectMessageHit={(hit) => {
            setPreferredBotThreadId(hit.threadId);
            openPageFromNav(
              hit.targetKind === "group"
                ? groupView(hit.targetId)
                : botView(hit.targetId),
            );
          }}
          onSelectWorkspace={selectWorkspace}
          onCreateBot={() => {
            setEditingBot(null);
            setBotEditorOpen(true);
          }}
          onCreateGroup={() => {
            setEditingGroup(null);
            setGroupEditorOpen(true);
          }}
          onAddWorkspace={() => void handleAddWorkspaceFromSidebar()}
          onSelectPage={openPageFromNav}
        />

        <DeepLinkImportDialog />
        <FirstRunNoticeDialog onOpenTool={(tool) => selectApp(tool)} />
        <WhatsNewNotice onReadyChange={setGuideReady} />
        <FeatureGuide
          key={guideRequest}
          manual={guideRequest > 0}
          ready={guideReady}
          onTry={(destination, opened) => {
            if (managementBusyRef.current) return;
            if (destination === "bot") {
              setEditingBot(null);
              setBotEditorOpen(true);
              opened();
            } else
              openPage(destination, () => {
                setDrillInReturn(null);
                opened();
              });
          }}
        />
      </GoldenFingerProvider>
    </WindowControlsContext.Provider>
  );
}

export default App;
