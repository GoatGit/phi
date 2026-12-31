import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import type { SessionMeta } from "@/types";
import {
  getSessionKey,
  isSessionAppId,
  sortSessionsByTime,
} from "@/components/sessions/utils";
import { useTranslation } from "react-i18next";
import {
  Blocks,
  Bot,
  Folder,
  FolderGit2,
  FolderPlus,
  GoldenFinger,
  MessageSquare,
  Plus,
  Route,
  Search,
  Settings,
  Sparkles,
  ToolCase,
  Users,
} from "@/components/icons/phiIconSet";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { AgentAvatar } from "@/components/tasks/AgentAvatar";
import {
  botsApi,
  type BotGroup,
  type BotMessageSearchHit,
} from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import type { TaskWorkspace } from "@/lib/api/tasks";
import type { GlobalPage } from "@/lib/navigation";
import { visualId } from "@/components/plugins/visual/contract";
import {
  pluginView,
  readStoredToolboxTab,
  toolboxView,
} from "@/lib/navigation";
import { dispatchGoldenFinger } from "@/lib/goldenFinger";
import { isMac } from "@/lib/platform";
import { cn } from "@/lib/utils";

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bots: RouterAgent[];
  groups: BotGroup[];
  workspaces: TaskWorkspace[];
  destinations?: Array<{
    id: string;
    title: string;
    detail: string;
    run: () => void;
  }>;
  loadHistory?: () => Promise<SessionMeta[]>;
  onOpenHistory?: (key: string) => void;
  onSelectBot: (botId: string) => void;
  onSelectGroup: (groupId: string) => void;
  onSelectMessageHit?: (hit: BotMessageSearchHit) => void;
  onSelectWorkspace: (root: string) => void;
  onOpenGuide?: () => void;
  onCreateBot: () => void;
  onCreateGroup: () => void;
  onAddWorkspace: () => void;
  onSelectPage: (page: GlobalPage | "settings") => void;
}

interface PaletteEntry {
  id: string;
  section: "workspaces" | "groups" | "bots" | "messages" | "actions";
  title: string;
  subtitle?: string;
  searchText: string;
  kind: "workspace" | "group" | "bot" | "message" | "action";
  avatarId?: string;
  avatarKey?: string;
  isGitRepo?: boolean;
  actionIcon?:
    | "guide"
    | "goldenFinger"
    | "newBot"
    | "newGroup"
    | "addWorkspace"
    | "routing"
    | "plugins"
    | "toolbox"
    | "settings";
  onExecute: () => void;
}

export function CommandPalette({
  open,
  onOpenChange,
  bots,
  groups,
  workspaces,
  destinations,
  loadHistory,
  onOpenHistory,
  onSelectBot,
  onSelectGroup,
  onSelectMessageHit,
  onSelectWorkspace,
  onOpenGuide,
  onCreateBot,
  onCreateGroup,
  onAddWorkspace,
  onSelectPage,
}: CommandPaletteProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [messageHits, setMessageHits] = useState<BotMessageSearchHit[]>([]);
  const [searchState, setSearchState] = useState<"idle" | "loading" | "error">(
    "idle",
  );
  const [retry, setRetry] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
      setMessageHits([]);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  // 跨 Bot / 群组聊天全局搜索（I-006）：输入 >= 2 字符时防抖查询，防旧请求覆盖新结果
  const hasMessageSearch = Boolean(onSelectMessageHit);
  useEffect(() => {
    const q = query.trim();
    setMessageHits([]);
    if (!open || !hasMessageSearch || q.length < 2) {
      setSearchState("idle");
      return;
    }
    setSearchState("loading");
    let alive = true;
    const timer = setTimeout(() => {
      void botsApi
        .searchMessages(q, 8)
        .then((hits) => {
          if (!alive) return;
          setMessageHits(hits);
          setSearchState("idle");
        })
        .catch(() => {
          if (alive) setSearchState("error");
        });
    }, 180);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [open, query, hasMessageSearch, retry]);

  const [history, setHistory] = useState<SessionMeta[]>([]);
  const [historyError, setHistoryError] = useState(false);
  const searchHistory = open && query.trim().length >= 2;
  useEffect(() => {
    setHistory([]);
    setHistoryError(false);
    if (!searchHistory || !loadHistory) return;
    let alive = true;
    const timer = setTimeout(() => {
      void loadHistory()
        .then((items) => {
          if (alive)
            setHistory(
              sortSessionsByTime(
                items.filter(
                  (s) => s.sourcePath && isSessionAppId(s.providerId),
                ),
              ),
            );
        })
        .catch(() => {
          if (alive) setHistoryError(true);
        });
    }, 220);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [loadHistory, searchHistory, retry]);
  const allEntries = useMemo<PaletteEntry[]>(() => {
    const items: PaletteEntry[] = [];

    for (const ws of workspaces) {
      const name = ws.projectName?.trim() || ws.name || ws.root;
      items.push({
        id: `ws:${ws.root}`,
        section: "workspaces",
        title: name,
        subtitle: ws.root,
        searchText: `${name} ${ws.name} ${ws.root}`.toLowerCase(),
        kind: "workspace",
        isGitRepo: ws.isGitRepo,
        onExecute: () => onSelectWorkspace(ws.root),
      });
    }

    for (const item of destinations ?? []) {
      items.push({
        id: item.id,
        title: item.title,
        subtitle: item.detail,
        searchText: (item.title + " " + item.detail).toLowerCase(),
        section: "workspaces",
        kind: "workspace",
        onExecute: item.run,
      });
    }
    for (const grp of groups) {
      items.push({
        id: `grp:${grp.id}`,
        section: "groups",
        title: grp.name,
        subtitle: grp.description || `${grp.memberBotIds.length} Bots`,
        searchText: `${grp.name} ${grp.description} ${grp.id}`.toLowerCase(),
        kind: "group",
        onExecute: () => onSelectGroup(grp.id),
      });
    }

    for (const bot of bots) {
      items.push({
        id: `bot:${bot.id}`,
        section: "bots",
        title: bot.name,
        subtitle: bot.description || bot.model || bot.appId,
        searchText:
          `${bot.name} ${bot.description} ${bot.id} ${bot.appId}`.toLowerCase(),
        kind: "bot",
        avatarId: bot.id,
        avatarKey: bot.avatar,
        onExecute: () => onSelectBot(bot.id),
      });
    }

    const actions: Array<{
      id: string;
      title: string;
      subtitle?: string;
      extraSearch?: string;
      icon: PaletteEntry["actionIcon"];
      run: () => void;
    }> = [
      {
        id: "act:golden-finger",
        title: t("commandPalette.distill"),
        subtitle: isMac() ? "⌘⇧T" : "Ctrl+Shift+T",
        extraSearch: "golden finger distill task 提炼为任务 闪念 金手指",
        icon: "goldenFinger",
        run: () => dispatchGoldenFinger(),
      },
      {
        id: "act:new-bot",
        title: t("bots.newBot"),
        icon: "newBot",
        run: onCreateBot,
      },
      {
        id: "act:new-group",
        title: t("bots.newGroup"),
        icon: "newGroup",
        run: onCreateGroup,
      },
      {
        id: "act:add-ws",
        title: t("nav.addWorkspace"),
        icon: "addWorkspace",
        run: onAddWorkspace,
      },
      {
        id: "act:inbox",
        title: t("commandPalette.attention"),
        extraSearch: "inbox attention failed needs-you 异常 收件箱 审批",
        icon: "routing",
        run: () => onSelectPage("inbox"),
      },
      {
        id: "act:governance",
        title: t("commandPalette.govern"),
        extraSearch:
          "governance company brain scorecard digest rsi finops 治理 日报 记分卡 记忆",
        icon: "routing",
        run: () => onSelectPage("governance"),
      },
      {
        id: "act:routing",
        title: t("gateway.routing"),
        icon: "routing",
        run: () => onSelectPage("routingOverview"),
      },
      {
        id: "act:usage",
        title: t("usage.title"),
        extraSearch: "usage cost ledger billing token 用量 账本 花费 成本",
        icon: "routing",
        run: () => onSelectPage("usage"),
      },
      {
        id: "act:devices",
        title: t("commandPalette.peers"),
        extraSearch: "devices hub mesh p2p mobile phone 多端 设备 手机 直连",
        icon: "routing",
        run: () => onSelectPage("devices"),
      },
      {
        id: "act:plugins",
        title: t("pluginCenter.title"),
        icon: "plugins",
        run: () => onSelectPage("plugins"),
      },
      {
        id: "act:toolbox",
        title: t("nav.toolbox"),
        icon: "toolbox",
        run: () => onSelectPage(toolboxView(readStoredToolboxTab())),
      },
      {
        id: "act:settings",
        title: t("nav.settings"),
        icon: "settings",
        run: () => onSelectPage("settings"),
      },
    ];

    if (onOpenGuide)
      actions.push({
        id: "act:guide",
        title: t("featureGuide.title"),
        extraSearch: "guide tour help 功能引导 新手 教程 指南 幫助 引導 ガイド",
        icon: "guide",
        run: onOpenGuide,
      });

    // 深层入口仅搜索时展示，保持默认列表简短。
    if (query.trim()) {
      const tools = [
        ["mcp", "MCP", "mcp servers"],
        ["connectors", t("nav.connectors"), "connectors integrations"],
        ["skills", "Skills", "skills 技能"],
        ["prompts", t("nav.prompts"), "prompts 提示词"],
        ["sessions", t("nav.sessions"), "sessions 历史会话"],
      ] as const;
      for (const [tab, title, extraSearch] of tools) {
        actions.push({
          id: "jump:" + tab,
          title,
          extraSearch,
          subtitle: t("nav.toolbox"),
          icon: "toolbox",
          run: () => onSelectPage(toolboxView(tab)),
        });
      }
      actions.push({
        id: "jump:" + visualId,
        title: t("visual.title"),
        extraSearch: "visual studio design mode 截图 视觉工作台",
        subtitle: t("pluginCenter.title"),
        icon: "plugins",
        run: () => onSelectPage(pluginView(visualId)),
      });
    }
    for (const act of actions) {
      items.push({
        id: act.id,
        section: "actions",
        title: act.title,
        subtitle: act.subtitle,
        searchText: `${act.title} ${act.extraSearch ?? ""}`.toLowerCase(),
        kind: "action",
        actionIcon: act.icon,
        onExecute: act.run,
      });
    }

    return items;
  }, [
    query,
    destinations,
    workspaces,
    groups,
    bots,
    onSelectWorkspace,
    onSelectGroup,
    onSelectBot,
    onOpenGuide,
    onCreateBot,
    onCreateGroup,
    onAddWorkspace,
    onSelectPage,
    t,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const base = !q
      ? allEntries
      : allEntries.filter((entry) =>
          q
            .split(/\s+/)
            .filter(Boolean)
            .every((tok) => entry.searchText.includes(tok)),
        );
    if (searchHistory && onOpenHistory) {
      const tokens = q.split(/\s+/);
      let count = 0;
      for (const session of history) {
        const title = session.title?.trim() || session.sessionId;
        const subtitle = [
          t("commandPalette.history"),
          session.providerId,
          session.projectDir,
        ]
          .filter(Boolean)
          .join(" · ");
        const searchText = (title + " " + subtitle).toLowerCase();
        if (!tokens.every((token) => searchText.includes(token))) continue;
        const key = getSessionKey(session);
        base.push({
          id: "history:" + key,
          section: "messages",
          kind: "message",
          title,
          subtitle,
          searchText,
          onExecute: () => onOpenHistory(key),
        });
        if (++count >= 12) break;
      }
    }
    if (!onSelectMessageHit || messageHits.length === 0) return base;
    const msgEntries: PaletteEntry[] = messageHits.map((hit) => ({
      id: `msg:${hit.messageId}`,
      section: "messages",
      kind: "message",
      title: hit.threadTitle || hit.senderName || t("commandPalette.message"),
      subtitle: t("commandPalette.topic") + " · " + hit.snippet,
      searchText:
        `${hit.threadTitle} ${hit.senderName} ${hit.snippet}`.toLowerCase(),
      onExecute: () => onSelectMessageHit(hit),
    }));
    return [...base, ...msgEntries];
  }, [
    allEntries,
    query,
    messageHits,
    onSelectMessageHit,
    t,
    history,
    searchHistory,
    onOpenHistory,
  ]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  // 列表收缩时同步钳位 activeIndex，避免越界失焦
  useEffect(() => {
    setActiveIndex((idx) =>
      filtered.length === 0 ? 0 : Math.min(idx, filtered.length - 1),
    );
  }, [filtered.length]);

  const safeIndex =
    filtered.length > 0 ? Math.min(activeIndex, filtered.length - 1) : 0;

  useEffect(() => {
    if (!open || filtered.length === 0) return;
    document
      .getElementById(`phi-cp-opt-${safeIndex}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [open, safeIndex, filtered.length]);

  const executeEntry = (entry: PaletteEntry | undefined) => {
    if (!entry) return;
    onOpenChange(false);
    entry.onExecute();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // 放行中文/日文 IME 组词阶段按键，避免按 Enter 上屏或 Esc 取消组词时误触发命令
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (filtered.length > 0) {
        setActiveIndex(
          (idx) => (Math.min(idx, filtered.length - 1) + 1) % filtered.length,
        );
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (filtered.length > 0) {
        setActiveIndex(
          (idx) =>
            (Math.min(idx, filtered.length - 1) - 1 + filtered.length) %
            filtered.length,
        );
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      executeEntry(filtered[safeIndex] ?? filtered[0]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onOpenChange(false);
    }
  };

  const renderIcon = (entry: PaletteEntry) => {
    if (entry.kind === "bot" && entry.avatarId) {
      return (
        <AgentAvatar
          agentId={entry.avatarId}
          avatar={entry.avatarKey}
          size={18}
          className="shrink-0 rounded-full"
        />
      );
    }
    if (entry.kind === "group") {
      return <Users className="h-4 w-4 shrink-0 text-fg-2" />;
    }
    if (entry.kind === "message") {
      return <MessageSquare className="h-4 w-4 shrink-0 text-fg-2" />;
    }
    if (entry.kind === "workspace") {
      return entry.isGitRepo ? (
        <FolderGit2 className="h-4 w-4 shrink-0 text-fg-2" />
      ) : (
        <Folder className="h-4 w-4 shrink-0 text-fg-2" />
      );
    }
    switch (entry.actionIcon) {
      case "guide":
        return <Sparkles className="h-4 w-4 shrink-0 text-action" />;
      case "goldenFinger":
        return <GoldenFinger className="h-4 w-4 shrink-0 text-action" />;
      case "newBot":
        return <Bot className="h-4 w-4 shrink-0 text-fg-2" />;
      case "newGroup":
        return <Plus className="h-4 w-4 shrink-0 text-fg-2" />;
      case "addWorkspace":
        return <FolderPlus className="h-4 w-4 shrink-0 text-fg-2" />;
      case "routing":
        return <Route className="h-4 w-4 shrink-0 text-fg-2" />;
      case "plugins":
        return <Blocks className="h-4 w-4 shrink-0 text-fg-2" />;
      case "toolbox":
        return <ToolCase className="h-4 w-4 shrink-0 text-fg-2" />;
      default:
        return <Settings className="h-4 w-4 shrink-0 text-fg-2" />;
    }
  };

  const sectionTitle = (section: PaletteEntry["section"]) => {
    switch (section) {
      case "workspaces":
        return t("nav.workspacesGroup");
      case "groups":
        return t("workspace.chat.groupsSection");
      case "bots":
        return t("workspace.chat.botsSection");
      case "messages":
        return t("commandPalette.messagesSection", {
          defaultValue: "聊天记录",
        });
      case "actions":
        return t("commandPalette.actionsSection");
    }
  };

  let lastSection: PaletteEntry["section"] | null = null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-describedby={undefined}
        onInteractOutside={() => onOpenChange(false)}
        className="phi-glass-popover max-w-lg overflow-hidden p-0 gap-0"
      >
        <DialogTitle className="sr-only">
          {t("commandPalette.title")}
        </DialogTitle>
        <div className="flex shrink-0 items-center gap-2.5 border-b border-border/70 px-3.5 py-2.5">
          <Search className="h-4 w-4 shrink-0 text-fg-3" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="phi-command-palette-list"
            aria-activedescendant={
              filtered.length > 0 ? `phi-cp-opt-${safeIndex}` : undefined
            }
            aria-label={t("commandPalette.placeholder")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t("commandPalette.placeholder")}
            className="min-w-0 flex-1 bg-transparent text-body text-fg-1 placeholder:text-fg-3 focus:outline-none"
          />
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            aria-label={t("common.close")}
            className="shrink-0 rounded border border-border bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-fg-3 transition-colors hover:text-fg-1"
          >
            ESC
          </button>
        </div>

        <div
          id="phi-command-palette-list"
          role="listbox"
          aria-busy={searchState === "loading"}
          className="min-h-0 max-h-80 overflow-y-auto p-1.5"
        >
          {filtered.length === 0 && searchState === "idle" ? (
            <div className="py-10 text-center text-caption text-fg-3">
              {t("commandPalette.empty")}
            </div>
          ) : (
            filtered.map((entry, idx) => {
              const showHeader = entry.section !== lastSection;
              lastSection = entry.section;
              const selected = idx === safeIndex;
              return (
                <div key={entry.id}>
                  {showHeader && (
                    <div className="px-2.5 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wide text-fg-3">
                      {sectionTitle(entry.section)}
                    </div>
                  )}
                  <button
                    id={`phi-cp-opt-${idx}`}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={selected}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => executeEntry(entry)}
                    className={cn(
                      "flex w-full items-center gap-2.5 rounded-control px-2.5 py-2 text-start transition-colors",
                      selected
                        ? "bg-subtle text-fg-1"
                        : "text-fg-2 hover:bg-subtle",
                    )}
                  >
                    {renderIcon(entry)}
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-caption font-medium text-fg-1">
                        {entry.title}
                      </div>
                      {entry.subtitle && (
                        <div
                          title={entry.subtitle}
                          className="truncate text-[11px] leading-5 text-fg-2"
                        >
                          {entry.subtitle}
                        </div>
                      )}
                    </div>
                  </button>
                </div>
              );
            })
          )}
        </div>
        {historyError && (
          <button
            type="button"
            className="p-2 text-caption text-warning-text"
            onClick={() => setRetry((n) => n + 1)}
          >
            {t("commandPalette.historyRetry")}
          </button>
        )}
        {searchState !== "idle" && (
          <div
            role="status"
            className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-3.5 py-2 text-caption text-fg-2"
          >
            {searchState === "loading" ? (
              t("commandPalette.searching")
            ) : (
              <>
                {t("commandPalette.searchFailed")}
                <button
                  type="button"
                  className="shrink-0 rounded-control px-2 py-1 font-medium text-action hover:bg-subtle"
                  onClick={() => {
                    inputRef.current?.focus();
                    setRetry((n) => n + 1);
                  }}
                >
                  {t("common.retry")}
                </button>
              </>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
