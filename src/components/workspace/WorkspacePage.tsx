import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Folder,
  FolderGit2,
  FolderOpen,
  FolderX,
  Plus,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import type { AppId } from "@/lib/api";
import type { TaskWorkspace } from "@/lib/api/tasks";
import type { WorkspaceTab } from "@/lib/navigation";
import {
  cwdBelongsToWorkspace,
  type WorkspaceBadgeCounts,
} from "@/hooks/useWorkspaces";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { AppGlyph, getAppDisplayName } from "@/components/shell/AppGlyph";
import { PageTabs } from "@/components/ui/page-tabs";
import { Button } from "@/components/ui/button";
import { HoverTip } from "@/components/ui/hover-tip";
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
import { TerminalThemeMenu } from "@/components/terminal/TerminalThemeMenu";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

export interface WorkspacePageProps {
  workspace: TaskWorkspace;
  tab: WorkspaceTab;
  onTabChange: (tab: WorkspaceTab) => void;
  badges?: WorkspaceBadgeCounts;
  terminals: TerminalWorkspace;
  /** 从工作区终端页打开某个会话时，供外层同步终端可见性。 */
  activeWorkspaceTerminalId: string | null;
  onSelectWorkspaceTerminal: (sessionId: string | null) => void;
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
}

/**
 * 工作区工作台：点击左侧栏目录进入，聚合该项目的「智能体 / 看板」「审阅」「终端」「会话」。
 *
 * 默认落在「智能体 / 看板」（A1 拍板），不强制要求目录初始化 `backlog/`——
 * 普通目录可以直接在「终端」和「会话」里使用，进看板时按需一步初始化。
 */
export function WorkspacePage({
  workspace,
  tab,
  onTabChange,
  badges,
  terminals,
  activeWorkspaceTerminalId,
  onSelectWorkspaceTerminal,
  onRevealWorkspace,
  onRemoveWorkspace,
  onWorkspacesChanged,
  onOpenSettingsApps,
  onStartSession,
  onOpenSession,
  onOpenWorker,
  liveSessionIds,
}: WorkspacePageProps) {
  const { t } = useTranslation();
  const [launching, setLaunching] = useState(false);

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

  const activeTerminal = useMemo(() => {
    if (workspaceSessions.length === 0) return null;
    return (
      workspaceSessions.find((s) => s.id === activeWorkspaceTerminalId) ??
      workspaceSessions.find((s) => terminalAlive(s)) ??
      workspaceSessions[0] ??
      null
    );
  }, [workspaceSessions, activeWorkspaceTerminalId]);

  useEffect(() => {
    if (tab !== "terminal") return;
    const nextId = activeTerminal?.id ?? null;
    if (nextId !== activeWorkspaceTerminalId) {
      onSelectWorkspaceTerminal(nextId);
    }
  }, [
    tab,
    activeTerminal,
    activeWorkspaceTerminalId,
    onSelectWorkspaceTerminal,
  ]);

  const handleLaunchCli = async (appId: AppId) => {
    if (launching) return;
    setLaunching(true);
    try {
      const session = await terminals.launchSession(appId, workspace.root);
      onSelectWorkspaceTerminal(session.id);
    } catch (error) {
      toast.error(String(error));
    } finally {
      setLaunching(false);
    }
  };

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
      {!isMissing && (
        <HoverTip content={`${t("tasks.worktree.reveal")} · ${workspace.root}`}>
          <button
            type="button"
            aria-label={t("tasks.worktree.reveal")}
            onClick={() => onRevealWorkspace(workspace.root)}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-fg-3 transition-colors hover:bg-subtle hover:text-fg-1"
          >
            <FolderOpen aria-hidden className="h-3.5 w-3.5" />
          </button>
        </HoverTip>
      )}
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
    const canSpawn = terminals.supportedApps.length > 0;
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-border bg-surface px-3">
          <div
            role="tablist"
            aria-label={t("terminal.tabs")}
            className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
          >
            {workspaceSessions.map((session) => {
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
                    onClick={() => terminals.requestClose(session)}
                    className="me-1 flex h-4 w-4 shrink-0 items-center justify-center rounded text-fg-3 hover:bg-subtle hover:text-fg-1"
                  >
                    <X aria-hidden className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
          </div>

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
                {terminals.supportedApps.map((appId) => (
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
          {activeTerminal && <TerminalThemeMenu />}
        </div>

        {activeTerminal ? (
          <TerminalPane
            key={activeTerminal.id}
            session={activeTerminal}
            onDirectory={() => void handleLaunchCli(activeTerminal.appId)}
            onRestart={() => terminals.restart(activeTerminal)}
            onInstall={onOpenSettingsApps}
          />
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
                  {terminals.supportedApps.slice(0, 6).map((appId) => (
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

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AppPageHeader
        leading={leading}
        title={null}
        tabs={
          <PageTabs
            size="lg"
            className="self-end -mb-px"
            aria-label={displayName}
            idPrefix="workspace-tab"
            controls="workspace-tabpanel"
            value={tab}
            onValueChange={(value) => onTabChange(value as WorkspaceTab)}
            items={[
              { value: "board", label: t("workspace.tabBoard") },
              {
                value: "review",
                label:
                  reviewCount > 0
                    ? `${t("workspace.tabReview")} (${reviewCount})`
                    : t("workspace.tabReview"),
              },
              {
                value: "terminal",
                label:
                  terminalCount > 0
                    ? `${t("workspace.tabTerminal")} (${terminalCount})`
                    : t("workspace.tabTerminal"),
              },
              { value: "sessions", label: t("workspace.tabSessions") },
            ]}
          />
        }
      />

      <div
        id="workspace-tabpanel"
        role="tabpanel"
        aria-labelledby={`workspace-tab-${tab}`}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {isMissing ? (
          renderMissingNotice()
        ) : tab === "board" ? (
          <TaskBoardPage
            embedded
            controlledRoot={workspace.root}
            hideReviewInSwitch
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
            terminalApps={terminals.supportedApps}
            onStartSession={onStartSession}
            onOpenSession={onOpenSession}
            onOpenWorker={onOpenWorker}
            liveSessionIds={liveSessionIds}
            onWorkspacesChanged={onWorkspacesChanged}
          />
        ) : tab === "terminal" ? (
          renderTerminalTab()
        ) : (
          <SessionManagerPage
            appId="claude"
            workspaceRoot={workspace.root}
            onOpenTerminalSettings={onOpenSettingsApps}
          />
        )}
      </div>
    </div>
  );
}
