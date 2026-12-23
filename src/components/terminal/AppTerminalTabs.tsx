import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Columns2, Rows2 } from "@/components/icons/phiIconSet";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { AppId } from "@/lib/api";
import type { TerminalWorkspace } from "./useTerminalWorkspace";
import {
  pickSmartSplitDirection,
  type SplitDirection,
} from "./splitTree";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export function AppTerminalTabs({
  app,
  workspace,
}: {
  app: AppId;
  workspace: TerminalWorkspace;
}) {
  const { t } = useTranslation();
  const rail = useRef<HTMLDivElement>(null);
  // 分屏产生的子窗格不是标签页；页签栏只列各树的根会话
  const sessions = workspace.tabSessions(app);
  const splitTarget = workspace.activePaneId ?? workspace.current?.id ?? null;
  const split = (direction: SplitDirection) => {
    if (splitTarget) workspace.splitPane(splitTarget, direction);
  };
  useEffect(() => {
    // 只滚标签轨自己：scrollIntoView 会连页头（甚至窗口）一起横向拉走
    const active = rail.current?.querySelector<HTMLElement>(
      '[aria-selected="true"]',
    );
    if (!rail.current || !active) return;
    const strip = active.parentElement ?? active;
    const railBox = rail.current.getBoundingClientRect();
    const stripBox = strip.getBoundingClientRect();
    if (stripBox.left < railBox.left)
      rail.current.scrollLeft -= railBox.left - stripBox.left;
    else if (stripBox.right > railBox.right)
      rail.current.scrollLeft += stripBox.right - railBox.right;
  }, [workspace.current?.id, sessions.length]);
  return (
    <div
      // 三层都按内容取宽、只收缩不扩张：＋紧跟标签；剩余空间交给页头的占位条。
      className="flex min-w-0 flex-initial items-center gap-1"
      style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
    >
      {/* 空间不足时收缩标签轨，配置、新建和分屏按钮保持可见。 */}
      <div
        className="flex min-w-0 flex-initial items-center gap-1"
        role="tablist"
        aria-label={t("terminal.tabs")}
      >
        {/* 没有终端会话时页面本身就是配置视图，这个页签只在有会话可切回时出现 */}
        {sessions.length > 0 && (
          <button
            type="button"
            role="tab"
            aria-selected={!workspace.current}
            className={cn(
              "h-8 shrink-0 rounded-control px-3 text-body text-fg-3 hover:bg-subtle",
              !workspace.current && "bg-subtle text-fg-1",
            )}
            onClick={() => workspace.select(undefined)}
          >
            {t("terminal.config")}
          </button>
        )}
        <div
          ref={rail}
          className="flex min-w-0 flex-initial items-center gap-1 overflow-x-auto"
        >
          {sessions.map((session) => (
            <div
              key={session.id}
              className={cn(
                "flex h-8 max-w-[170px] shrink-0 items-center rounded-control text-fg-3 hover:bg-subtle",
                workspace.current?.id === session.id && "bg-subtle text-fg-1",
              )}
            >
              <button
                type="button"
                role="tab"
                aria-selected={workspace.current?.id === session.id}
                className="flex h-full min-w-0 items-center gap-2 ps-3 pe-1 text-body"
                title={`会话 ${session.id.slice(0, 8)} · ${session.appId} · ${session.launchCwd} · ${t(`terminal.phase.${session.phase}`)}${session.phase === "running" ? "（活跃进程运行中，退出或关闭页签后回收）" : ""}`}
                onClick={() => workspace.select(session.id)}
              >
                <span
                  aria-label={t(`terminal.phase.${session.phase}`)}
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    session.phase === "running"
                      ? "bg-success"
                      : session.phase === "exited"
                        ? "bg-fg-3"
                        : "bg-warning",
                  )}
                />
                <span className="truncate">{session.title}</span>
              </button>
              <Button
                variant="quiet"
                size="icon-compact"
                className="shrink-0"
                aria-label={t("terminal.closeLabel", { title: session.title })}
                onClick={() => workspace.requestClose(session, true)}
              >
                ×
              </Button>
            </div>
          ))}
        </div>
      </div>
      {/* ＋ 贴着最后一个标签，标签多到横向滚动时才被顶到轨道右端 */}
      <Button
        variant="quiet"
        size="icon-compact"
        className="shrink-0"
        aria-label={t("terminal.new")}
        title={`${t("terminal.new")} (⌘T)`}
        onClick={() => workspace.newTerminal()}
      >
        ＋
      </Button>
      {workspace.sessions.length >= 16 && (
        <span
          title="当前活跃终端 PTY 会话数 / 上限（32）"
          className={cn(
            "shrink-0 rounded-full px-2 py-0.5 font-mono text-[10.5px] font-medium",
            workspace.sessions.length >= 28
              ? "bg-danger-soft text-danger-text"
              : "bg-warning-soft text-warning-text",
          )}
        >
          PTY {workspace.sessions.length}/32
        </span>
      )}
      {/* 没有可分屏的窗格时整个下拉不渲染：悬空的禁用按钮在页头上是个噪音 */}
      {splitTarget && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="quiet"
              size="icon-compact"
              className="shrink-0"
              aria-label={t("terminal.split.title")}
              title={t("terminal.split.title")}
            >
              <Columns2 className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem onSelect={() => split("right")}>
              <Columns2 className="h-4 w-4" />
              {t("terminal.split.right")}
              <span className="ms-auto text-caption text-fg-3">⌘D</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => split("down")}>
              <Rows2 className="h-4 w-4" />
              {t("terminal.split.down")}
              <span className="ms-auto text-caption text-fg-3">⇧⌘D</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => split("left")}>
              <Columns2 className="h-4 w-4 -scale-x-100" />
              {t("terminal.split.left")}
              <span className="ms-auto text-caption text-fg-3">⌥⌘D</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                const box = rail.current?.getBoundingClientRect();
                split(
                  pickSmartSplitDirection(
                    box?.width || window.innerWidth,
                    window.innerHeight,
                  ),
                );
              }}
            >
              <Columns2 className="h-4 w-4 text-action" />
              智能分屏（按宽高比）
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => split("up")}>
              <Rows2 className="h-4 w-4 -scale-y-100" />
              {t("terminal.split.up")}
              <span className="ms-auto text-caption text-fg-3">⌥⇧⌘D</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

export function TerminalCloseDialog({
  workspace,
}: {
  workspace: TerminalWorkspace;
}) {
  const { t } = useTranslation();
  return (
    <Dialog
      open={!!workspace.closeTarget}
      onOpenChange={(open) => {
        if (!open && !workspace.closing) workspace.setCloseTarget(null);
      }}
    >
      <DialogContent
        onEscapeKeyDown={(event) => {
          if (workspace.closing) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t("terminal.closeTitle")}</DialogTitle>
          <DialogDescription>
            {t("terminal.closeDescription", {
              title: workspace.closeTarget?.title,
            })}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="neutral"
            disabled={workspace.closing}
            onClick={() => workspace.setCloseTarget(null)}
          >
            {t("common.cancel")}
          </Button>
          <Button
            variant="destructive"
            disabled={workspace.closing}
            onClick={() => {
              if (workspace.closeTarget)
                void workspace.close(
                  workspace.closeTarget,
                  true,
                  workspace.closeTargetWholeTree.current,
                );
            }}
          >
            {t("terminal.closeConfirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
