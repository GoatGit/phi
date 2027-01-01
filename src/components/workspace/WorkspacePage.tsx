import { WorkspaceDock, DockSelect, useWorkspaceDock } from "./WorkspaceDock";
import { useEffect, useMemo, useRef, useState } from "react";
import { humanizeError } from "@/utils/errorUtils";
import { useTranslation } from "react-i18next";
import { Columns2, FolderX, X } from "@/components/icons/phiIconSet";
import {
  PhiFolder as Folder,
  PhiFolderGit as FolderGit2,
  PhiPlus as Plus,
  PhiTerminal as TerminalIcon,
} from "@/components/icons/PhiIcons";
import type { AppId } from "@/lib/api";
import type { BotGroup, ThreadTargetKind } from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import type { TaskWorkspace } from "@/lib/api/tasks";
import type { WorkspaceTab } from "@/lib/navigation";
import {
  getWorkspaceShellOverride,
  setWorkspaceShellOverride,
  type ShellOverride,
} from "@/lib/workspaceShell";
import { WorkspaceBotsMenu } from "./WorkspaceBotsMenu";
import { WorkspaceChatView } from "./WorkspaceChatView";
import { RepoFilesBrowser } from "./RepoFilesBrowser";
import {
  cwdBelongsToWorkspace,
  type WorkspaceBadgeCounts,
} from "@/hooks/useWorkspaces";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { AppGlyph, getAppDisplayName } from "@/components/shell/AppGlyph";
import { PageTabs } from "@/components/ui/page-tabs";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TaskBoardPage } from "@/components/tasks/TaskBoardPage";
import { SessionManagerPage } from "@/components/sessions/SessionManagerPage";
import {
  terminalAlive,
  type TerminalWorkspace,
} from "@/components/terminal/useTerminalWorkspace";
import { TerminalPane } from "@/components/terminal/TerminalPane";
import { SplitTerminalArea } from "@/components/terminal/SplitTerminalArea";
import { TerminalThemeButton } from "@/components/terminal/TerminalThemeMenu";
import {
  childPaneIds,
  navigatePane,
  type SplitDirection,
} from "@/components/terminal/splitTree";
import {
  findWorkspaceSplitOwner,
  pruneWorkspaceSplitState,
  resizeWorkspaceDivider,
  splitWorkspacePane,
  workspaceRootSessions,
  type WorkspaceSplitState,
} from "./workspaceSplitState";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

export interface WorkspacePageProps {
  visualAvailable?: boolean;
  workspace: TaskWorkspace;
  tab: WorkspaceTab;
  onTabChange: (tab: WorkspaceTab) => void;
  badges?: WorkspaceBadgeCounts;
  terminals: TerminalWorkspace;
  /** 从工作区终端页打开某个会话时，供外层同步终端可见性。 */
  activeWorkspaceTerminalId: string | null;
  onSelectWorkspaceTerminal: (sessionId: string | null) => void;
  /** 向外层注册工作区终端专属快捷键/原生动作处理器，防止 ⌘W/⌘D 误杀其他页终端。 */
  onRegisterTerminalAction?: (
    handler: ((action: string, id?: string) => boolean) | null,
  ) => void;
  onRevealWorkspace: (root: string) => void;
  onRemoveWorkspace: (root: string) => void;
  onWorkspacesChanged: () => void;
  onOpenSettingsApps: () => void;
  onStartSession: (
    root: string,
    appId: string,
    argumentsText?: string,
  ) => Promise<string>;
  onOpenSession: (appId: string, sessionId: string) => Promise<boolean>;
  onOpenWorker: (root: string, taskId: string) => Promise<boolean>;
  liveSessionIds: string[];
  /** 已登记的全部工作区（供嵌入对话视图引用）。 */
  allWorkspaces?: TaskWorkspace[];
  /** 全局 Bots & 群组：支持工作区「对话」入口页直接选人开聊，及双向查看/召唤。 */
  bots?: RouterAgent[];
  botGroups?: BotGroup[];
  onEditBot?: (bot: RouterAgent) => void;
  onEditGroup?: (group: BotGroup) => void;
  onUpdateBotEngine?: (
    bot: RouterAgent,
    appId: string,
    chatModel?: string | null,
  ) => Promise<void> | void;
  onCreateBot?: () => void;
  onCreateGroup?: () => void;
  onOpenMountedBotThread?: (
    targetKind: ThreadTargetKind,
    targetId: string,
    threadId: string,
  ) => void;
  onSummonBotForWorkspace?: (
    targetKind: ThreadTargetKind,
    targetId: string,
    workspaceRoot: string,
  ) => void;
}

/**
 * 工作区工作台：点击左侧栏目录进入，聚合该项目的「智能体 / 看板」「审阅」「终端」「会话」。
 *
 * 默认落在「智能体 / 看板」（A1 拍板），不强制要求目录初始化 `backlog/`——
 * 普通目录可以直接在「终端」和「会话」里使用，进看板时按需一步初始化。
 */
export function WorkspacePage({
  visualAvailable = false,
  workspace,
  tab,
  onTabChange,
  badges,
  terminals,
  activeWorkspaceTerminalId,
  onSelectWorkspaceTerminal,
  onRegisterTerminalAction,
  onRevealWorkspace,
  onRemoveWorkspace,
  onWorkspacesChanged,
  onOpenSettingsApps,
  onStartSession,
  onOpenSession,
  onOpenWorker,
  liveSessionIds,
  allWorkspaces,
  bots = [],
  botGroups = [],
  onEditBot,
  onEditGroup,
  onUpdateBotEngine,
  onCreateBot,
  onCreateGroup,
  onOpenMountedBotThread,
  onSummonBotForWorkspace,
}: WorkspacePageProps) {
  const { t } = useTranslation();
  const dock = useWorkspaceDock(workspace.root);
  const [launching, setLaunching] = useState(false);
  const [shellCfg, setShellCfg] = useState(() =>
    getWorkspaceShellOverride(workspace.root),
  );
  useEffect(() => {
    setShellCfg(getWorkspaceShellOverride(workspace.root));
  }, [workspace.root]);
  const [splitState, setSplitState] = useState<WorkspaceSplitState>({
    trees: {},
    activePaneByRoot: {},
  });

  const displayName =
    workspace.projectName?.trim() || workspace.name || workspace.root;
  const isMissing = Boolean(workspace.missing);
  const Icon = isMissing ? FolderX : workspace.isGitRepo ? FolderGit2 : Folder;

  // 属于当前工作区（含 .worktrees 子目录）的所有终端会话，跨 CLI 统一列出。
  const workspaceSessions = useMemo(
    () =>
      terminals.sessions.filter((session) =>
        cwdBelongsToWorkspace(session.launchCwd, workspace.root),
      ),
    [terminals.sessions, workspace.root],
  );

  // 当会话真正退出或确认关闭后，按全局会话集合裁剪分屏树（切换工作区不清空其他工作区的分屏布局）。
  useEffect(() => {
    const ids = new Set(terminals.sessions.map((s) => s.id));
    setSplitState((prev) => pruneWorkspaceSplitState(prev, ids));
  }, [terminals.sessions]);

  // 标签栏只列各分屏树的根会话，子窗格归属到对应根的分屏视图中。
  const rootSessions = useMemo(
    () => workspaceRootSessions(workspaceSessions, splitState.trees),
    [workspaceSessions, splitState.trees],
  );

  // 若侧栏点中了某个分屏子窗格，解析其归属的分屏树根并单向同步聚焦该子窗格（不反向回弹）。
  const selectedSplitOwner = useMemo(
    () => findWorkspaceSplitOwner(splitState.trees, activeWorkspaceTerminalId),
    [splitState.trees, activeWorkspaceTerminalId],
  );

  useEffect(() => {
    if (!selectedSplitOwner || !activeWorkspaceTerminalId) return;
    setSplitState((prev) =>
      prev.activePaneByRoot[selectedSplitOwner] === activeWorkspaceTerminalId
        ? prev
        : {
            ...prev,
            activePaneByRoot: {
              ...prev.activePaneByRoot,
              [selectedSplitOwner]: activeWorkspaceTerminalId,
            },
          },
    );
  }, [selectedSplitOwner, activeWorkspaceTerminalId]);

  const activeTerminal = useMemo(() => {
    if (rootSessions.length === 0) return null;
    const targetRootId = selectedSplitOwner ?? activeWorkspaceTerminalId;
    return (
      rootSessions.find((s) => s.id === targetRootId) ??
      rootSessions.find((s) => terminalAlive(s)) ??
      rootSessions[0] ??
      null
    );
  }, [rootSessions, selectedSplitOwner, activeWorkspaceTerminalId]);

  const activeTree = activeTerminal
    ? (splitState.trees[activeTerminal.id] ?? null)
    : null;
  const focusedPaneId = activeTerminal
    ? (splitState.activePaneByRoot[activeTerminal.id] ?? activeTerminal.id)
    : null;

  useEffect(() => {
    if (tab !== "terminal") return;
    if (selectedSplitOwner && activeTerminal?.id === selectedSplitOwner) return;
    const nextId = activeTerminal?.id ?? null;
    if (nextId !== activeWorkspaceTerminalId) {
      onSelectWorkspaceTerminal(nextId);
    }
  }, [
    tab,
    selectedSplitOwner,
    activeTerminal,
    activeWorkspaceTerminalId,
    onSelectWorkspaceTerminal,
  ]);

  const latestRootRef = useRef(workspace.root);
  latestRootRef.current = workspace.root;

  const handleLaunchCli = async (appId: AppId) => {
    if (launching) return;
    const originRoot = workspace.root;
    setLaunching(true);
    try {
      const session = await terminals.launchSession(appId, originRoot);
      if (latestRootRef.current === originRoot) {
        onSelectWorkspaceTerminal(session.id);
      }
    } catch (error) {
      toast.error(humanizeError(error));
    } finally {
      setLaunching(false);
    }
  };

  /** 在当前工作区活动窗格旁以任意 CLI 开新窗格，组成跨 CLI 多窗格分屏树。 */
  const handleSplitCli = async (appId: AppId, direction: SplitDirection) => {
    if (!activeTerminal || launching) return;
    const originRoot = workspace.root;
    const rootId = activeTerminal.id;
    const target = focusedPaneId ?? rootId;
    setLaunching(true);
    try {
      const created = await terminals.launchSession(appId, originRoot);
      if (latestRootRef.current === originRoot) {
        setSplitState((prev) =>
          splitWorkspacePane(prev, rootId, target, direction, created.id),
        );
        onSelectWorkspaceTerminal(created.id);
      }
    } catch (error) {
      toast.error(humanizeError(error));
    } finally {
      setLaunching(false);
    }
  };

  const handleCloseWorkspaceSession = (
    session: (typeof workspaceSessions)[number],
  ) => {
    const tree = splitState.trees[session.id] ?? null;
    const extraChildren = childPaneIds(session.id, tree)
      .map((cid) => workspaceSessions.find((s) => s.id === cid))
      .filter((s): s is (typeof workspaceSessions)[number] => Boolean(s));
    terminals.requestClose(session, extraChildren.length > 0, extraChildren);
  };

  const actionContextRef = useRef({
    tab,
    supportedApps: terminals.supportedApps,
    activeTerminal,
    activeTree,
    focusedPaneId,
    workspaceSessions,
    rootSessions,
    handleLaunchCli,
    handleSplitCli,
    handleCloseWorkspaceSession,
    onSelectWorkspaceTerminal,
    requestClose: terminals.requestClose,
  });
  actionContextRef.current = {
    tab,
    supportedApps: terminals.supportedApps,
    activeTerminal,
    activeTree,
    focusedPaneId,
    workspaceSessions,
    rootSessions,
    handleLaunchCli,
    handleSplitCli,
    handleCloseWorkspaceSession,
    onSelectWorkspaceTerminal,
    requestClose: terminals.requestClose,
  };

  useEffect(() => {
    if (!onRegisterTerminalAction) return;
    const handle = (action: string, id?: string): boolean => {
      const ctx = actionContextRef.current;
      if (ctx.tab !== "terminal" || action === "quit") return false;
      const targetId = id ?? ctx.focusedPaneId ?? ctx.activeTerminal?.id;
      const target = targetId
        ? ctx.workspaceSessions.find((s) => s.id === targetId)
        : ctx.activeTerminal;
      if (action === "new") {
        const defaultApp = ctx.activeTerminal?.appId ?? ctx.supportedApps?.[0];
        if (defaultApp) void ctx.handleLaunchCli(defaultApp);
        return true;
      }
      if (action === "close") {
        if (target) ctx.handleCloseWorkspaceSession(target);
        return true;
      }
      if (action.startsWith("split:")) {
        const dir = action.slice(6) as SplitDirection;
        const splitApp = target?.appId ?? ctx.supportedApps?.[0];
        if (splitApp && ctx.activeTerminal)
          void ctx.handleSplitCli(splitApp, dir);
        return true;
      }
      if (action === "focus" && target) {
        if (ctx.activeTerminal) {
          setSplitState((prev) => ({
            ...prev,
            activePaneByRoot: {
              ...prev.activePaneByRoot,
              [ctx.activeTerminal!.id]: target.id,
            },
          }));
        }
        ctx.onSelectWorkspaceTerminal(target.id);
        return true;
      }
      if (
        (action === "pane-previous" || action === "pane-next") &&
        ctx.activeTree &&
        target
      ) {
        const nextId = navigatePane(
          ctx.activeTree,
          target.id,
          action === "pane-next" ? 1 : -1,
        );
        if (nextId && ctx.activeTerminal) {
          setSplitState((prev) => ({
            ...prev,
            activePaneByRoot: {
              ...prev.activePaneByRoot,
              [ctx.activeTerminal!.id]: nextId,
            },
          }));
          ctx.onSelectWorkspaceTerminal(nextId);
        }
        return true;
      }
      if (
        (action === "previous" || action === "next") &&
        ctx.rootSessions.length > 1
      ) {
        const idx = ctx.rootSessions.findIndex(
          (s) => s.id === ctx.activeTerminal?.id,
        );
        const delta = action === "next" ? 1 : -1;
        const next =
          ctx.rootSessions[
            (Math.max(idx, 0) + delta + ctx.rootSessions.length) %
              ctx.rootSessions.length
          ];
        if (next) ctx.onSelectWorkspaceTerminal(next.id);
        return true;
      }
      return true;
    };
    onRegisterTerminalAction(handle);
    return () => onRegisterTerminalAction(null);
  }, [onRegisterTerminalAction]);

  const reviewCount = badges?.review ?? 0;
  const terminalCount = badges?.terminals ?? 0;

  const leading = (
    <div className="flex min-w-0 items-center gap-2 pe-2">
      <Icon
        aria-hidden="true"
        className={cn(
          "h-4 w-4 shrink-0",
          isMissing ? "text-danger-text" : "text-fg-2",
        )}
        strokeWidth={1.6}
      />
      <span
        className="max-w-[180px] truncate text-body font-medium text-fg-1"
        title={workspace.root}
      >
        {displayName}
      </span>
    </div>
  );

  const renderMissingNotice = () => (
    <div className="flex min-h-0 flex-1 items-center justify-center p-8">
      <div className="max-w-md space-y-3 text-center">
        <FolderX
          aria-hidden="true"
          strokeWidth={1.5}
          className="mx-auto size-8 text-danger-text"
        />
        <h2 className="m-0 text-section font-medium text-fg-1">
          {t("workspace.missingTitle")}
        </h2>
        <p className="m-0 break-all font-mono text-caption text-fg-3">
          {workspace.root}
        </p>
        <p className="m-0 text-caption leading-relaxed text-fg-2">
          {t("workspace.missingHint")}
        </p>
        <Button
          variant="outline"
          size="compact"
          onClick={() => onRemoveWorkspace(workspace.root)}
        >
          {t("nav.removeWorkspace")}
        </Button>
      </div>
    </div>
  );

  const renderTerminalTab = () => {
    const supportedApps =
      terminals.supportedApps ??
      Array.from(new Set(terminals.sessions.map((s) => s.appId)));
    const canSpawn = supportedApps.length > 0;
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="phi-glass-header flex h-10 shrink-0 items-center gap-1.5 border-b border-border/60 px-3">
          <div
            role="tablist"
            aria-label={t("terminal.tabs")}
            className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
          >
            {rootSessions.map((session) => {
              const selected = activeTerminal?.id === session.id;
              const alive = terminalAlive(session);
              return (
                <div
                  key={session.id}
                  className={cn(
                    "flex h-7 max-w-[190px] shrink-0 items-center rounded-control text-caption transition-colors",
                    selected
                      ? "bg-selected font-medium text-fg-1"
                      : "text-fg-2 hover:bg-subtle hover:text-fg-1",
                  )}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    title={`${getAppDisplayName(session.appId)} · ${session.launchCwd}`}
                    onClick={() => onSelectWorkspaceTerminal(session.id)}
                    className="flex h-full min-w-0 items-center gap-1.5 ps-2 pe-1"
                  >
                    <AppGlyph app={session.appId} size={14} />
                    <span className="truncate">
                      {session.title || getAppDisplayName(session.appId)}
                    </span>
                    {alive && (
                      <span
                        aria-hidden="true"
                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-success"
                      />
                    )}
                  </button>
                  <button
                    type="button"
                    aria-label={t("common.close")}
                    onClick={() => handleCloseWorkspaceSession(session)}
                    className="me-1 flex h-4 w-4 shrink-0 items-center justify-center rounded text-fg-3 hover:bg-subtle hover:text-fg-1"
                  >
                    <X aria-hidden className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
          </div>

          {canSpawn && activeTerminal && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="compact"
                  disabled={launching}
                  className="shrink-0"
                  aria-label={t("workspace.splitRight")}
                >
                  <Columns2 data-icon className="h-3.5 w-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-[180px]">
                {supportedApps.map((appId) => (
                  <DropdownMenuItem
                    key={`right-${appId}`}
                    onSelect={() => void handleSplitCli(appId, "right")}
                    className="gap-2"
                  >
                    <Columns2 aria-hidden className="h-3.5 w-3.5 text-fg-3" />
                    <AppGlyph app={appId} size={14} />
                    <span>{getAppDisplayName(appId)}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {canSpawn && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  size="compact"
                  disabled={launching}
                  className="shrink-0"
                >
                  <Plus data-icon className="h-3.5 w-3.5" />
                  {t("workspace.newTerminal")}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-[180px]">
                {supportedApps.map((appId) => (
                  <DropdownMenuItem
                    key={appId}
                    onSelect={() => void handleLaunchCli(appId)}
                    className="gap-2"
                  >
                    <AppGlyph app={appId} size={16} />
                    <span>{getAppDisplayName(appId)}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {activeTerminal && <TerminalThemeButton />}
        </div>

        {activeTerminal ? (
          activeTree ? (
            <SplitTerminalArea
              key={activeTerminal.id}
              tree={activeTree}
              sessions={workspaceSessions}
              activePaneId={focusedPaneId}
              onFocusPane={(paneId) => {
                setSplitState((prev) => ({
                  ...prev,
                  activePaneByRoot: {
                    ...prev.activePaneByRoot,
                    [activeTerminal.id]: paneId,
                  },
                }));
                onSelectWorkspaceTerminal(paneId);
              }}
              onRatioChange={(path, ratio) =>
                setSplitState((prev) =>
                  resizeWorkspaceDivider(prev, activeTerminal.id, path, ratio),
                )
              }
              onRestart={(session) => terminals.restart(session)}
              onDirectory={() => void handleLaunchCli(activeTerminal.appId)}
              onInstall={onOpenSettingsApps}
            />
          ) : (
            <TerminalPane
              key={activeTerminal.id}
              session={activeTerminal}
              onDirectory={() => void handleLaunchCli(activeTerminal.appId)}
              onRestart={() => terminals.restart(activeTerminal)}
              onInstall={onOpenSettingsApps}
            />
          )
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center p-8">
            <div className="max-w-md space-y-3 text-center">
              <TerminalIcon
                aria-hidden="true"
                strokeWidth={1.5}
                className="mx-auto size-8 text-fg-3"
              />
              <h2 className="m-0 text-section font-medium text-fg-1">
                {canSpawn
                  ? t("workspace.terminalEmptyTitle")
                  : t("workspace.terminalUnsupportedTitle")}
              </h2>
              <p className="m-0 text-caption leading-relaxed text-fg-2">
                {canSpawn
                  ? t("workspace.terminalEmptyHint", { name: displayName })
                  : t("workspace.terminalUnsupportedHint")}
              </p>
              {canSpawn && (
                <div className="flex flex-wrap justify-center gap-2 pt-1">
                  {terminals.hasSavedLayout && (
                    <Button
                      type="button"
                      variant="solid"
                      size="compact"
                      disabled={launching}
                      onClick={() => void terminals.restoreSavedLayout()}
                    >
                      恢复上次布局
                    </Button>
                  )}
                  {supportedApps.slice(0, 6).map((appId) => (
                    <Button
                      key={appId}
                      variant="outline"
                      size="compact"
                      disabled={launching}
                      onClick={() => void handleLaunchCli(appId)}
                    >
                      <AppGlyph app={appId} size={14} />
                      {getAppDisplayName(appId)}
                    </Button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderPanel = (tab: WorkspaceTab) =>
    isMissing ? (
      renderMissingNotice()
    ) : tab === "chat" ? (
      <WorkspaceChatView
        key={workspace.root}
        workspace={workspace}
        workspaces={allWorkspaces ?? [workspace]}
        bots={bots}
        groups={botGroups}
        onEditBot={(b) => onEditBot?.(b)}
        onEditGroup={(g) => onEditGroup?.(g)}
        onUpdateBotEngine={onUpdateBotEngine}
        onCreateBot={onCreateBot}
        onCreateGroup={onCreateGroup}
        onOpenBoardTab={() => onTabChange("board")}
        onOpenFilesTab={() => onTabChange("files")}
        onOpenTerminal={(appId) => {
          void onStartSession(workspace.root, appId || "claude", "").catch(
            (err) => toast.error(humanizeError(err)),
          );
        }}
      />
    ) : tab === "board" ? (
      <TaskBoardPage
        embedded
        controlledRoot={workspace.root}
        defaultViewMode="board"
        hideReviewInSwitch
        hidePluginGuide
        terminalApps={terminals.supportedApps}
        onStartSession={onStartSession}
        onOpenSession={onOpenSession}
        onOpenWorker={onOpenWorker}
        liveSessionIds={liveSessionIds}
        onWorkspacesChanged={onWorkspacesChanged}
      />
    ) : tab === "review" ? (
      <TaskBoardPage
        embedded
        controlledRoot={workspace.root}
        controlledViewMode="review"
        hidePluginGuide
        terminalApps={terminals.supportedApps}
        onStartSession={onStartSession}
        onOpenSession={onOpenSession}
        onOpenWorker={onOpenWorker}
        liveSessionIds={liveSessionIds}
        onWorkspacesChanged={onWorkspacesChanged}
      />
    ) : tab === "files" ? (
      <RepoFilesBrowser
        root={workspace.root}
        onRevealWorkspace={isMissing ? undefined : onRevealWorkspace}
        bots={bots}
        onWorkspacesChanged={onWorkspacesChanged}
        onOpenTerminal={() => onTabChange("terminal")}
      />
    ) : tab === "terminal" ? (
      renderTerminalTab()
    ) : (
      <SessionManagerPage
        appId="claude"
        workspaceRoot={workspace.root}
        onOpenTerminalSettings={onOpenSettingsApps}
      />
    );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AppPageHeader
        leading={leading}
        title={null}
        tabs={
          <PageTabs
            size="lg"
            className="h-full border-b-0"
            aria-label={displayName}
            idPrefix="workspace-tab"
            controls="workspace-tabpanel"
            value={tab}
            onValueChange={(value) => onTabChange(value as WorkspaceTab)}
            items={[
              { value: "chat", label: t("workspace.tabChat") },
              { value: "board", label: t("workspace.tabBoard") },
              {
                value: "review",
                label:
                  reviewCount > 0
                    ? `${t("workspace.tabReview")} (${reviewCount})`
                    : t("workspace.tabReview"),
              },
              { value: "files", label: t("dock.files") },
              {
                value: "terminal",
                label:
                  terminalCount > 0
                    ? `${t("workspace.tabTerminal")} (${terminalCount})`
                    : t("workspace.tabTerminal"),
              },
            ]}
          />
        }
        actions={
          <div className="flex items-center gap-1.5">
            {!isMissing && (
              <DockSelect layout={dock} browser={visualAvailable} />
            )}
            {tab === "terminal" && (
              <>
                <select
                  aria-label="工作区 Shell"
                  value={shellCfg.shell}
                  onChange={(e) => {
                    const nextShell = e.target.value as ShellOverride;
                    const next = {
                      shell: nextShell,
                      ...(nextShell === "wsl" && shellCfg.wslDistro
                        ? { wslDistro: shellCfg.wslDistro }
                        : {}),
                    };
                    try {
                      setWorkspaceShellOverride(workspace.root, next);
                      setShellCfg(next);
                    } catch (err) {
                      toast.error(
                        err instanceof Error ? err.message : String(err),
                      );
                    }
                  }}
                  className="h-7 rounded-control border border-border bg-surface px-1.5 text-caption text-fg-2 focus:border-border-strong focus:outline-none"
                >
                  <option value="auto">Shell: 自动</option>
                  <option value="wsl">WSL2</option>
                  <option value="powershell">PowerShell</option>
                  <option value="cmd">CMD</option>
                  <option value="sh">sh</option>
                </select>
                {shellCfg.shell === "wsl" && (
                  <input
                    type="text"
                    aria-label="WSL 发行版"
                    value={shellCfg.wslDistro ?? ""}
                    onChange={(e) => {
                      const val = e.target.value;
                      setShellCfg((prev) => ({ ...prev, wslDistro: val }));
                      try {
                        setWorkspaceShellOverride(workspace.root, {
                          shell: "wsl",
                          wslDistro: val,
                        });
                      } catch {
                        // 等待输入合法名称后再持久化
                      }
                    }}
                    placeholder="默认发行版"
                    className="h-7 w-24 rounded-control border border-border bg-surface px-1.5 font-mono text-[11px] text-fg-1 placeholder:text-fg-3 focus:border-border-strong focus:outline-none"
                  />
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => onTabChange("sessions")}
                  className="h-7 px-2 text-caption text-fg-2 hover:text-fg-1"
                >
                  {t("workspace.tabSessions")}
                </Button>
              </>
            )}
            {!isMissing &&
            tab !== "chat" &&
            onOpenMountedBotThread &&
            onSummonBotForWorkspace ? (
              <WorkspaceBotsMenu
                workspaceRoot={workspace.root}
                bots={bots}
                groups={botGroups}
                onOpenMountedThread={onOpenMountedBotThread}
                onSummonForWorkspace={onSummonBotForWorkspace}
              />
            ) : null}
          </div>
        }
      />

      <div
        id="workspace-tabpanel"
        role="tabpanel"
        aria-labelledby={`workspace-tab-${tab}`}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <WorkspaceDock
          root={workspace.root}
          layout={dock}
          tab={tab}
          browser={visualAvailable}
          render={renderPanel}
        >
          {renderPanel(tab)}
        </WorkspaceDock>
      </div>
    </div>
  );
}
