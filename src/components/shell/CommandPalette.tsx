import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  Blocks,
  Bot,
  Folder,
  FolderGit2,
  FolderPlus,
  Plus,
  Route,
  Search,
  Settings,
  ToolCase,
  Users,
} from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { AgentAvatar } from "@/components/tasks/AgentAvatar";
import type { BotGroup } from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import type { TaskWorkspace } from "@/lib/api/tasks";
import type { GlobalPage } from "@/lib/navigation";
import { readStoredToolboxTab, toolboxView } from "@/lib/navigation";
import { cn } from "@/lib/utils";

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bots: RouterAgent[];
  groups: BotGroup[];
  workspaces: TaskWorkspace[];
  onSelectBot: (botId: string) => void;
  onSelectGroup: (groupId: string) => void;
  onSelectWorkspace: (root: string) => void;
  onCreateBot: () => void;
  onCreateGroup: () => void;
  onAddWorkspace: () => void;
  onSelectPage: (page: GlobalPage | "settings") => void;
}

interface PaletteEntry {
  id: string;
  section: "workspaces" | "groups" | "bots" | "actions";
  title: string;
  subtitle?: string;
  searchText: string;
  kind: "workspace" | "group" | "bot" | "action";
  avatarId?: string;
  avatarKey?: string;
  isGitRepo?: boolean;
  actionIcon?:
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
  onSelectBot,
  onSelectGroup,
  onSelectWorkspace,
  onCreateBot,
  onCreateGroup,
  onAddWorkspace,
  onSelectPage,
}: CommandPaletteProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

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
      icon: PaletteEntry["actionIcon"];
      run: () => void;
    }> = [
      { id: "act:new-bot", title: t("bots.newBot"), icon: "newBot", run: onCreateBot },
      { id: "act:new-group", title: t("bots.newGroup"), icon: "newGroup", run: onCreateGroup },
      { id: "act:add-ws", title: t("nav.addWorkspace"), icon: "addWorkspace", run: onAddWorkspace },
      {
        id: "act:routing",
        title: t("gateway.routing"),
        icon: "routing",
        run: () => onSelectPage("routingOverview"),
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

    for (const act of actions) {
      items.push({
        id: act.id,
        section: "actions",
        title: act.title,
        searchText: act.title.toLowerCase(),
        kind: "action",
        actionIcon: act.icon,
        onExecute: act.run,
      });
    }

    return items;
  }, [
    workspaces,
    groups,
    bots,
    onSelectWorkspace,
    onSelectGroup,
    onSelectBot,
    onCreateBot,
    onCreateGroup,
    onAddWorkspace,
    onSelectPage,
    t,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allEntries;
    const tokens = q.split(/\s+/).filter(Boolean);
    return allEntries.filter((entry) =>
      tokens.every((tok) => entry.searchText.includes(tok)),
    );
  }, [allEntries, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  const executeEntry = (entry: PaletteEntry | undefined) => {
    if (!entry) return;
    onOpenChange(false);
    entry.onExecute();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (filtered.length > 0) {
        setActiveIndex((idx) => (idx + 1) % filtered.length);
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (filtered.length > 0) {
        setActiveIndex((idx) => (idx - 1 + filtered.length) % filtered.length);
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      executeEntry(filtered[activeIndex] ?? filtered[0]);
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
    if (entry.kind === "workspace") {
      return entry.isGitRepo ? (
        <FolderGit2 className="h-4 w-4 shrink-0 text-fg-2" />
      ) : (
        <Folder className="h-4 w-4 shrink-0 text-fg-2" />
      );
    }
    switch (entry.actionIcon) {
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
      case "actions":
        return t("commandPalette.actionsSection");
    }
  };

  let lastSection: PaletteEntry["section"] | null = null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-describedby={undefined}
        className="phi-glass-popover max-w-lg overflow-hidden p-0 gap-0"
      >
        <DialogTitle className="sr-only">
          {t("commandPalette.title")}
        </DialogTitle>
        <div className="flex items-center gap-2.5 border-b border-border/70 px-3.5 py-2.5">
          <Search className="h-4 w-4 shrink-0 text-fg-3" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="phi-command-palette-list"
            aria-label={t("commandPalette.placeholder")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t("commandPalette.placeholder")}
            className="flex-1 bg-transparent text-body text-fg-1 placeholder:text-fg-3 focus:outline-none"
          />
          <kbd className="rounded border border-border bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-fg-3">
            ESC
          </kbd>
        </div>

        <div
          id="phi-command-palette-list"
          role="listbox"
          className="max-h-80 overflow-y-auto p-1.5"
        >
          {filtered.length === 0 ? (
            <div className="py-10 text-center text-caption text-fg-3">
              {t("commandPalette.empty")}
            </div>
          ) : (
            filtered.map((entry, idx) => {
              const showHeader = entry.section !== lastSection;
              lastSection = entry.section;
              const selected = idx === activeIndex;
              return (
                <div key={entry.id}>
                  {showHeader && (
                    <div className="px-2.5 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wide text-fg-3">
                      {sectionTitle(entry.section)}
                    </div>
                  )}
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => executeEntry(entry)}
                    className={cn(
                      "flex w-full items-center gap-2.5 rounded-control px-2.5 py-2 text-start transition-colors",
                      selected
                        ? "bg-subtle text-fg-1"
                        : "text-fg-2 hover:bg-subtle/60",
                    )}
                  >
                    {renderIcon(entry)}
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-caption font-medium text-fg-1">
                        {entry.title}
                      </div>
                      {entry.subtitle && (
                        <div className="truncate text-[11px] text-fg-3">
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
      </DialogContent>
    </Dialog>
  );
}
