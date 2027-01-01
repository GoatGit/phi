import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Check,
  ChevronDown,
  Crown,
  Pencil,
  Plug,
  Search,
  X,
} from "@/components/icons/phiIconSet";
import { toast } from "sonner";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  AGENT_AVATAR_KEYS,
  agentAvatarKey,
  agentAvatarSource,
} from "@/components/tasks/AgentAvatar";
import { botsApi, createEmptyBot, isLeadBot } from "@/lib/api/bots";
import {
  loadAgentPresets,
  pickCrossReviewEngine,
  sanitizeBotTemplate,
  TIER_ROUTING_PRESETS,
} from "@/lib/agentPresets";
import { connectorsApi } from "@/lib/api/connectors";
import { mcpApi } from "@/lib/api/mcp";
import { taskSpecsApi, type ComposerSkillItem } from "@/lib/api/taskSpecs";
import { ConnectorLogo } from "@/components/connectors/ConnectorLogo";
import { superAgentApi, type RouterAgent } from "@/lib/api/superAgent";
import { CONNECTOR_CATALOG, getConnectorName } from "@/config/connectors";
import type { TaskWorkspace } from "@/lib/api/tasks";
import {
  BOT_PROMPT_CATEGORIES,
  BOT_PROMPT_TEMPLATES,
  FEATURED_BOT_TEMPLATE_IDS,
  filterBotPromptTemplates,
  getCategoryLabel,
  getTemplateName,
  getTemplatePrompt,
  getTemplateSummary,
  type BotPromptCategoryId,
  type BotPromptTemplate,
} from "./botPromptTemplates";
import { cn } from "@/lib/utils";

export const BOT_ENGINE_OPTIONS = [
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "gemini", label: "Gemini CLI" },
  { id: "antigravity", label: "Antigravity CLI" },
  { id: "opencode", label: "OpenCode" },
] as const;

export function botEngineLabel(appId: string | null | undefined): string {
  const matched = BOT_ENGINE_OPTIONS.find((opt) => opt.id === appId);
  return matched?.label ?? (appId?.trim() || "Claude Code");
}

/** 将历史分散字段合并为统一的提示词初值，避免旧 Bot 在极简编辑器里看到空白提示词。 */
function mergeLegacyPrompt(bot: RouterAgent): string {
  const existing = bot.prompt.trim();
  if (existing) return existing;

  const sections: string[] = [];
  if (bot.description.trim()) {
    sections.push(bot.description.trim());
  }
  if (bot.outcome.trim()) {
    sections.push(`目标：${bot.outcome.trim()}`);
  }
  if (bot.steps.length > 0) {
    sections.push(
      `步骤：\n${bot.steps.map((s, idx) => `${idx + 1}. ${s}`).join("\n")}`,
    );
  }
  const boundaries = [
    ...(bot.boundary.trim() ? [bot.boundary.trim()] : []),
    ...bot.constraints.filter((c) => c.trim()),
  ];
  if (boundaries.length > 0) {
    sections.push(
      `边界与约束：\n${boundaries.map((b) => `- ${b}`).join("\n")}`,
    );
  }
  return sections.join("\n\n");
}

interface BotEditorDialogProps {
  open: boolean;
  initialBot: RouterAgent | null;
  workspaces?: TaskWorkspace[];
  onOpenChange: (open: boolean) => void;
  onSave: (bot: RouterAgent) => Promise<RouterAgent>;
}

export function BotEditorDialog({
  open,
  initialBot,
  workspaces = [],
  onOpenChange,
  onSave,
}: BotEditorDialogProps) {
  const { t, i18n } = useTranslation();
  const [draft, setDraft] = useState<RouterAgent>(() => createEmptyBot());
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const [templateLibraryOpen, setTemplateLibraryOpen] = useState(false);
  const [templateCategory, setTemplateCategory] =
    useState<BotPromptCategoryId>("all");
  const [templateQuery, setTemplateQuery] = useState("");
  const [connectorQuery, setConnectorQuery] = useState("");
  const [availableSkills, setAvailableSkills] = useState<ComposerSkillItem[]>(
    [],
  );
  const [engineModels, setEngineModels] = useState<string[]>([]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    void taskSpecsApi
      .listSkills()
      .then((list) => {
        if (alive) setAvailableSkills(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (alive) setAvailableSkills([]);
      });
    return () => {
      alive = false;
    };
  }, [open]);
  const [connectedConnectors, setConnectedConnectors] = useState<
    Array<{
      id: string;
      label: string;
      category?: string;
      homepageUrl?: string | null;
      featured?: boolean;
    }>
  >([]);
  const [saving, setSaving] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void Promise.allSettled([
      mcpApi.getAllServers(),
      connectorsApi.openConnectorCatalog({ filter: "connected", limit: 200 }),
    ]).then(([mcpResult, catalogResult]) => {
      if (!active) return;
      const bySlug = new Map<
        string,
        {
          id: string;
          label: string;
          category?: string;
          homepageUrl?: string | null;
          featured?: boolean;
        }
      >();
      const canonical = (id: string) =>
        id
          .replace(/^connector-/, "")
          .trim()
          .toLowerCase();

      if (mcpResult.status === "fulfilled" && mcpResult.value) {
        for (const srv of Object.values(mcpResult.value)) {
          if (srv.source !== "connector" && !srv.id.startsWith("connector-")) {
            continue;
          }
          const def = CONNECTOR_CATALOG.find((c) => c.id === srv.id);
          const slug = canonical(srv.id);
          bySlug.set(slug, {
            id: srv.id,
            label: def
              ? getConnectorName(def, i18n.language)
              : srv.name || srv.id,
            homepageUrl: srv.homepage ?? null,
            featured: Boolean(def),
          });
        }
      }

      if (
        catalogResult.status === "fulfilled" &&
        Array.isArray(catalogResult.value?.items)
      ) {
        for (const item of catalogResult.value.items) {
          const slug = canonical(item.service);
          const existing = bySlug.get(slug);
          if (existing) {
            // 保留已有的 connector-* ID，补齐分类/官网/精选信息
            bySlug.set(slug, {
              ...existing,
              label: existing.label || item.displayName || item.service,
              category: item.categories?.[0] ?? existing.category,
              homepageUrl: item.homepageUrl ?? existing.homepageUrl,
              featured: existing.featured || Boolean(item.featured),
            });
          } else {
            const def = CONNECTOR_CATALOG.find((c) => canonical(c.id) === slug);
            bySlug.set(slug, {
              id: item.service,
              label: def
                ? getConnectorName(def, i18n.language)
                : item.displayName || item.service,
              category: item.categories?.[0],
              homepageUrl: item.homepageUrl ?? null,
              featured: Boolean(item.featured) || Boolean(def),
            });
          }
        }
      }

      const sorted = Array.from(bySlug.values()).sort((a, b) => {
        if (Boolean(a.featured) !== Boolean(b.featured)) {
          return a.featured ? -1 : 1;
        }
        return a.label.localeCompare(b.label, "zh-Hans-CN");
      });
      setConnectedConnectors(sorted);
    });
    return () => {
      active = false;
    };
  }, [open, i18n.language]);

  const filteredConnectors = useMemo(() => {
    const q = connectorQuery.trim().toLowerCase();
    if (!q) return connectedConnectors;
    return connectedConnectors.filter(
      (conn) =>
        conn.label.toLowerCase().includes(q) ||
        conn.id.toLowerCase().includes(q) ||
        (conn.category?.toLowerCase().includes(q) ?? false),
    );
  }, [connectedConnectors, connectorQuery]);

  const openSessionRef = useRef(0);

  useEffect(() => {
    if (!open) {
      openSessionRef.current += 1;
      setSaving(false);
      setAvatarPickerOpen(false);
      setTemplateLibraryOpen(false);
      setTemplateCategory("all");
      setTemplateQuery("");
      setConnectorQuery("");
      return;
    }
    openSessionRef.current += 1;
    setSaving(false);
    if (initialBot) {
      setDraft({
        ...initialBot,
        appId: initialBot.appId?.trim() || "claude",
        prompt: mergeLegacyPrompt(initialBot),
      });
    } else {
      setDraft(createEmptyBot());
    }
  }, [open, initialBot]);

  // 实时读取所选底层引擎当前生效的模型（与 Chat 页共用 engineCatalog SSOT，模型完全跟随引擎走）
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const engineId = draft.appId || "claude";
    setEngineModels([]);
    void Promise.allSettled([
      superAgentApi.agentModels(engineId),
      botsApi.engineCatalog(),
    ]).then(([modelsRes, catalogRes]) => {
      if (cancelled) return;
      const direct =
        modelsRes.status === "fulfilled"
          ? modelsRes.value.models.filter((m) => m.trim().length > 0)
          : [];
      if (direct.length > 0) {
        setEngineModels(direct);
        return;
      }
      if (
        catalogRes.status === "fulfilled" &&
        Array.isArray(catalogRes.value)
      ) {
        const entry = catalogRes.value.find((e) => e.id === engineId);
        const fromCatalog =
          entry?.availableModels.filter((m) => m.trim().length > 0) ?? [];
        if (fromCatalog.length > 0) {
          setEngineModels(fromCatalog);
        } else if (entry?.activeModel?.trim()) {
          setEngineModels([entry.activeModel.trim()]);
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open, draft.appId]);

  // 点击外部收起头像选择器
  useEffect(() => {
    if (!avatarPickerOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setAvatarPickerOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [avatarPickerOpen]);

  const isEditing = Boolean(draft.id);
  const agentPresets = useMemo(() => (open ? loadAgentPresets() : []), [open]);

  const featuredTemplates = useMemo(
    () =>
      FEATURED_BOT_TEMPLATE_IDS.map((id) =>
        BOT_PROMPT_TEMPLATES.find((tpl) => tpl.id === id),
      ).filter((tpl): tpl is BotPromptTemplate => Boolean(tpl)),
    [],
  );

  const filteredTemplates = useMemo(
    () => filterBotPromptTemplates(templateCategory, templateQuery),
    [templateCategory, templateQuery],
  );

  const applyTemplate = (tpl: BotPromptTemplate) => {
    const lang = i18n.language;
    const nextPrompt = getTemplatePrompt(tpl, lang);
    const nextName = getTemplateName(tpl, lang);
    setDraft((prev) => ({
      ...prev,
      name: prev.name.trim() ? prev.name : nextName,
      avatar: (prev.avatar ?? "").trim() ? prev.avatar : tpl.avatar,
      prompt: nextPrompt,
    }));
    setTemplateLibraryOpen(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = draft.name.trim();
    if (!trimmedName) {
      toast.error(t("bots.editor.nameRequired"));
      return;
    }
    const trimmedPrompt = draft.prompt.trim();
    const derivedSummary =
      trimmedPrompt
        .split(/\r\n?|\n/)
        .map((line) => line.trim().replace(/^#+\s*/, ""))
        .find((line) => line.length > 0)
        ?.slice(0, 120) ?? "";

    const sessionAtSubmit = openSessionRef.current;
    setSaving(true);
    try {
      // 模型严格跟随底层引擎配置，清空独立 model 覆盖
      await onSave({
        ...draft,
        name: trimmedName,
        appId: draft.appId || "claude",
        model: "",
        prompt: trimmedPrompt,
        description: derivedSummary,
        boundary: "",
        pinned: true,
      });
      if (sessionAtSubmit !== openSessionRef.current) return;
      toast.success(
        isEditing ? t("bots.editor.updated") : t("bots.editor.created"),
      );
      onOpenChange(false);
    } catch (error) {
      if (sessionAtSubmit !== openSessionRef.current) return;
      toast.error(String(error));
    } finally {
      if (sessionAtSubmit === openSessionRef.current) setSaving(false);
    }
  };

  const activeAvatarKey = draft.id
    ? agentAvatarKey(draft.id, draft.avatar)
    : draft.avatar || AGENT_AVATAR_KEYS[0];
  const resolvedEngineModel = engineModels[0] ?? null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && saving) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        className="max-w-[540px] overflow-hidden"
        onEscapeKeyDown={(e) => {
          if (avatarPickerOpen) {
            e.preventDefault();
            setAvatarPickerOpen(false);
          } else if (templateLibraryOpen) {
            e.preventDefault();
            setTemplateLibraryOpen(false);
          }
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-[16px] font-semibold tracking-tight text-fg-1">
            <span>
              {isEditing
                ? t("bots.editor.editTitle")
                : t("bots.editor.newTitle")}
            </span>
            {isLeadBot(draft) && (
              <span className="inline-flex items-center gap-1 rounded-full bg-action-soft px-2 py-0.5 text-[11px] font-medium text-action">
                <Crown className="h-3 w-3" />
                <span>{t("bots.leadBadge")}</span>
              </span>
            )}
          </DialogTitle>
          <DialogDescription className="text-caption text-fg-3">
            {t("bots.editor.subtitleSimple")}
          </DialogDescription>
        </DialogHeader>

        <form
          onSubmit={handleSubmit}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <DialogBody className="space-y-5">
            {/* 1. 身份头：大头像（点击弹选） + 名称 */}
            <div className="flex items-center gap-4">
              <div ref={pickerRef} className="relative shrink-0">
                <button
                  type="button"
                  aria-label={t("bots.editor.avatar")}
                  aria-expanded={avatarPickerOpen}
                  onClick={() => setAvatarPickerOpen((prev) => !prev)}
                  className="group relative flex h-14 w-14 items-center justify-center rounded-[28%] border border-border-strong bg-subtle p-0.5 shadow-v7-xs transition-all hover:border-action focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action"
                >
                  <img
                    src={agentAvatarSource(activeAvatarKey)}
                    alt=""
                    className="h-full w-full rounded-[24%] object-cover"
                  />
                  <span className="absolute -bottom-0.5 -end-0.5 flex h-5 w-5 items-center justify-center rounded-full border border-surface bg-action text-action-fg shadow-sm transition-transform group-hover:scale-105">
                    <Pencil className="h-2.5 w-2.5" />
                  </span>
                </button>

                {avatarPickerOpen && (
                  <div
                    role="listbox"
                    aria-label={t("bots.editor.avatar")}
                    className="phi-glass-popover absolute start-0 top-full z-30 mt-2 w-[280px] rounded-[16px] p-2.5"
                  >
                    <div className="grid grid-cols-5 gap-2">
                      {AGENT_AVATAR_KEYS.map((key) => {
                        const selected = activeAvatarKey === key;
                        return (
                          <button
                            key={key}
                            type="button"
                            role="option"
                            aria-selected={selected}
                            aria-label={key}
                            onClick={() => {
                              setDraft((prev) => ({ ...prev, avatar: key }));
                              setAvatarPickerOpen(false);
                            }}
                            className={cn(
                              "relative flex h-11 w-11 items-center justify-center rounded-[28%] p-0.5 transition-all",
                              selected
                                ? "ring-2 ring-action ring-offset-2 ring-offset-surface"
                                : "opacity-85 hover:scale-105 hover:opacity-100",
                            )}
                          >
                            <img
                              src={agentAvatarSource(key)}
                              alt=""
                              className="h-full w-full rounded-[24%] object-cover"
                            />
                            {selected && (
                              <span className="absolute -bottom-0.5 -end-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-action text-action-fg shadow-sm">
                                <Check className="h-2.5 w-2.5 stroke-[3]" />
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              <div className="min-w-0 flex-1 space-y-1.5">
                <label
                  htmlFor="bot-name-input"
                  className="text-caption font-medium text-fg-2"
                >
                  {t("bots.editor.name")}
                </label>
                <Input
                  id="bot-name-input"
                  autoFocus
                  value={draft.name}
                  maxLength={160}
                  placeholder={t("bots.editor.namePlaceholder")}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, name: e.target.value }))
                  }
                  className="h-10 rounded-xl border-border/80 bg-subtle px-3.5 text-[14px] focus:border-action"
                />
              </div>
            </div>

            {/* 2. 底层引擎（模型自动跟随引擎走，不再单独暴露模型输入框） */}
            <div className="space-y-2">
              {agentPresets.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-medium text-fg-3">
                    快捷预设：
                  </span>
                  {agentPresets.map((preset) => {
                    const matched =
                      (draft.appId || "claude") === preset.engine &&
                      (draft.reasoningEffort ?? null) ===
                        (preset.reasoningEffort ?? null);
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        title={preset.description || preset.name}
                        onClick={() =>
                          setDraft((prev) => ({
                            ...prev,
                            appId: preset.engine,
                            model: preset.model ?? "",
                            reasoningEffort: preset.reasoningEffort ?? null,
                          }))
                        }
                        className={cn(
                          "rounded-full border px-2 py-0.5 text-[11px] transition-colors",
                          matched
                            ? "border-action bg-action-soft text-action"
                            : "border-border/70 bg-subtle text-fg-2 hover:text-fg-1",
                        )}
                      >
                        {preset.name}
                      </button>
                    );
                  })}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-medium text-fg-3">
                  推理档位：
                </span>
                {TIER_ROUTING_PRESETS.map((tier) => {
                  const active =
                    (draft.reasoningEffort ?? null) === tier.reasoningEffort;
                  return (
                    <button
                      key={tier.tier}
                      type="button"
                      title={tier.hint}
                      onClick={() =>
                        setDraft((prev) => ({
                          ...prev,
                          reasoningEffort: tier.reasoningEffort,
                        }))
                      }
                      className={cn(
                        "rounded-full border px-2 py-0.5 text-[11px] transition-colors",
                        active
                          ? "border-action bg-action-soft text-action"
                          : "border-border/70 bg-subtle text-fg-2 hover:text-fg-1",
                      )}
                    >
                      {tier.label}
                    </button>
                  );
                })}
                {(() => {
                  const alt = pickCrossReviewEngine(
                    draft.appId || "claude",
                    BOT_ENGINE_OPTIONS.map((o) => o.id),
                  );
                  return alt ? (
                    <span className="ms-auto text-[10.5px] text-fg-3">
                      交叉审阅建议：{botEngineLabel(alt)}
                    </span>
                  ) : null;
                })()}
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-caption font-medium text-fg-2">
                  {t("bots.editor.engine")}
                </span>
                <span className="inline-flex min-w-0 items-center gap-1 text-[11px] text-fg-3">
                  <span className="truncate">
                    {resolvedEngineModel
                      ? t("bots.editor.modelFollowsEngine", {
                          model: resolvedEngineModel,
                        })
                      : t("bots.editor.modelFollowsEngineDefault")}
                  </span>
                </span>
              </div>
              <div
                role="radiogroup"
                aria-label={t("bots.editor.engine")}
                className="phi-glass-track flex flex-wrap items-center gap-1 rounded-[14px] p-1 sm:flex-nowrap"
              >
                {BOT_ENGINE_OPTIONS.map((opt) => {
                  const active = (draft.appId || "claude") === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() =>
                        setDraft((prev) => ({
                          ...prev,
                          appId: opt.id,
                          model: "",
                        }))
                      }
                      className={cn(
                        "flex h-8 flex-1 items-center justify-center whitespace-nowrap rounded-[10px] px-2.5 text-[11.5px] font-medium transition-all",
                        active
                          ? "phi-glass-pill text-fg-1 ring-1 ring-action"
                          : "text-fg-2 hover:text-fg-1",
                      )}
                    >
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 3. 提示词（角色定位、分工与边界统一在此编写，内置 32 套结构化角色模版库） */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="bot-prompt-input"
                  className="text-caption font-medium text-fg-2"
                >
                  {t("bots.editor.prompt")}
                </label>
                <div className="flex flex-wrap items-center gap-1">
                  {featuredTemplates.map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => applyTemplate(tpl)}
                      className="rounded-full border border-border bg-subtle px-2 py-0.5 text-[11px] text-fg-2 transition-colors hover:border-action hover:text-fg-1"
                    >
                      {getTemplateName(tpl, i18n.language)}
                    </button>
                  ))}
                  <button
                    type="button"
                    aria-expanded={templateLibraryOpen}
                    onClick={() => setTemplateLibraryOpen((prev) => !prev)}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors",
                      templateLibraryOpen
                        ? "border-action bg-action-soft text-action"
                        : "border-border bg-subtle text-fg-1 hover:border-action",
                    )}
                  >
                    <span>
                      {t("bots.editor.templateLibrary", {
                        count: BOT_PROMPT_TEMPLATES.length,
                      })}
                    </span>
                    <ChevronDown
                      className={cn(
                        "h-3 w-3 transition-transform",
                        templateLibraryOpen && "rotate-180",
                      )}
                    />
                  </button>
                </div>
              </div>

              {templateLibraryOpen && (
                <div
                  role="region"
                  aria-label={t("bots.editor.templateLibrary", {
                    count: BOT_PROMPT_TEMPLATES.length,
                  })}
                  className="space-y-2 rounded-xl border border-border bg-subtle p-2.5"
                >
                  <div className="flex items-center gap-2">
                    <div className="relative flex-1">
                      <Search className="pointer-events-none absolute start-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3" />
                      <Input
                        value={templateQuery}
                        onChange={(e) => setTemplateQuery(e.target.value)}
                        placeholder={t(
                          "bots.editor.templateSearchPlaceholder",
                          {
                            count: BOT_PROMPT_TEMPLATES.length,
                          },
                        )}
                        className="h-8 rounded-lg border-border bg-surface ps-8 text-[12px]"
                      />
                    </div>
                    <button
                      type="button"
                      aria-label={t("common.close")}
                      onClick={() => setTemplateLibraryOpen(false)}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-fg-3 transition-colors hover:bg-surface hover:text-fg-1"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-1">
                    {BOT_PROMPT_CATEGORIES.map((cat) => {
                      const active = templateCategory === cat.id;
                      const count =
                        cat.id === "all"
                          ? BOT_PROMPT_TEMPLATES.length
                          : BOT_PROMPT_TEMPLATES.filter(
                              (item) => item.category === cat.id,
                            ).length;
                      return (
                        <button
                          key={cat.id}
                          type="button"
                          onClick={() => setTemplateCategory(cat.id)}
                          className={cn(
                            "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors",
                            active
                              ? "bg-action text-action-fg"
                              : "bg-surface text-fg-2 hover:text-fg-1",
                          )}
                        >
                          <span>{getCategoryLabel(cat, i18n.language)}</span>
                          <span
                            className={cn(
                              "text-[10px] tabular-nums",
                              active ? "opacity-85" : "text-fg-3",
                            )}
                          >
                            {count}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {filteredTemplates.length === 0 ? (
                    <p className="py-6 text-center text-[12px] text-fg-3">
                      {t("bots.editor.templateEmpty")}
                    </p>
                  ) : (
                    <div className="grid max-h-[220px] grid-cols-1 gap-1.5 overflow-y-auto pe-0.5 sm:grid-cols-2">
                      {filteredTemplates.map((tpl) => (
                        <button
                          key={tpl.id}
                          type="button"
                          onClick={() => applyTemplate(tpl)}
                          className="flex items-start gap-2.5 rounded-lg border border-border bg-surface p-2 text-start transition-colors hover:border-action"
                        >
                          <img
                            src={agentAvatarSource(tpl.avatar)}
                            alt=""
                            aria-hidden="true"
                            className="mt-0.5 h-7 w-7 shrink-0 rounded-[24%] border border-border object-cover"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[12px] font-medium text-fg-1">
                              {getTemplateName(tpl, i18n.language)}
                            </span>
                            <span className="mt-0.5 line-clamp-2 block text-[11px] leading-snug text-fg-3">
                              {getTemplateSummary(tpl, i18n.language)}
                            </span>
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <Textarea
                id="bot-prompt-input"
                rows={7}
                value={draft.prompt}
                placeholder={t("bots.editor.promptPlaceholder")}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, prompt: e.target.value }))
                }
                className="resize-none rounded-xl border-border bg-subtle px-3.5 py-2.5 text-[13px] leading-relaxed focus:border-action"
              />
            </div>

            {/* 4. Bot 级连接器权限（可搜索、可多选列表，汇总 MCP + 内嵌 + 托管池所有已激活连接器） */}
            {(connectedConnectors.length > 0 ||
              Array.isArray(draft.allowedConnectorIds)) && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-caption font-medium text-fg-2">
                    <Plug className="h-3.5 w-3.5 text-fg-3" />
                    <span>
                      {i18n.language.toLowerCase().startsWith("zh")
                        ? "可用连接器"
                        : "Allowed Connectors"}
                    </span>
                    {connectedConnectors.length > 0 && (
                      <span className="rounded-md bg-subtle px-1.5 py-0.5 text-[10px] font-medium text-fg-3">
                        {draft.allowedConnectorIds == null
                          ? `${connectedConnectors.length}`
                          : `${draft.allowedConnectorIds.length}/${connectedConnectors.length}`}
                      </span>
                    )}
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      aria-pressed={draft.allowedConnectorIds == null}
                      onClick={() =>
                        setDraft((prev) => ({
                          ...prev,
                          allowedConnectorIds: null,
                        }))
                      }
                      className={cn(
                        "rounded-full border px-2 py-0.5 text-[11px] transition-colors",
                        draft.allowedConnectorIds == null
                          ? "border-action bg-action-soft text-action"
                          : "border-border bg-subtle text-fg-2 hover:text-fg-1",
                      )}
                    >
                      {i18n.language.toLowerCase().startsWith("zh")
                        ? "全部已连接"
                        : "All connected"}
                    </button>
                    <button
                      type="button"
                      aria-pressed={
                        Array.isArray(draft.allowedConnectorIds) &&
                        draft.allowedConnectorIds.length === 0
                      }
                      onClick={() =>
                        setDraft((prev) => ({
                          ...prev,
                          allowedConnectorIds: [],
                        }))
                      }
                      className={cn(
                        "rounded-full border px-2 py-0.5 text-[11px] transition-colors",
                        Array.isArray(draft.allowedConnectorIds) &&
                          draft.allowedConnectorIds.length === 0
                          ? "border-danger bg-danger-soft text-danger-text"
                          : "border-border bg-subtle text-fg-2 hover:text-fg-1",
                      )}
                    >
                      {i18n.language.toLowerCase().startsWith("zh")
                        ? "禁用全部"
                        : "None"}
                    </button>
                  </div>
                </div>
                {connectedConnectors.length > 0 && (
                  <div className="space-y-2 rounded-xl border border-border bg-subtle p-2">
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3" />
                      <input
                        type="text"
                        value={connectorQuery}
                        onChange={(e) => setConnectorQuery(e.target.value)}
                        placeholder={
                          i18n.language.toLowerCase().startsWith("zh")
                            ? `搜索已激活连接器（共 ${connectedConnectors.length} 个）...`
                            : `Search active connectors (${connectedConnectors.length})...`
                        }
                        aria-label={
                          i18n.language.toLowerCase().startsWith("zh")
                            ? "搜索可用连接器"
                            : "Search allowed connectors"
                        }
                        className="h-8 w-full rounded-lg border border-border bg-surface pl-8 pr-7 text-[12px] text-fg-1 placeholder:text-fg-3 focus:border-action focus:outline-none"
                      />
                      {connectorQuery && (
                        <button
                          type="button"
                          onClick={() => setConnectorQuery("")}
                          aria-label={
                            i18n.language.toLowerCase().startsWith("zh")
                              ? "清空搜索"
                              : "Clear search"
                          }
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-fg-3 hover:text-fg-1"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                    {filteredConnectors.length === 0 ? (
                      <div className="py-4 text-center text-[12px] text-fg-3">
                        {i18n.language.toLowerCase().startsWith("zh")
                          ? "未找到匹配的连接器"
                          : "No matching connectors"}
                      </div>
                    ) : (
                      <div className="grid max-h-[168px] grid-cols-1 gap-1.5 overflow-y-auto pr-0.5 sm:grid-cols-2">
                        {filteredConnectors.map((conn) => {
                          const inheritedAll =
                            draft.allowedConnectorIds == null;
                          const checked =
                            inheritedAll ||
                            (draft.allowedConnectorIds?.includes(conn.id) ??
                              false);
                          return (
                            <button
                              key={conn.id}
                              type="button"
                              aria-pressed={checked}
                              onClick={() =>
                                setDraft((prev) => {
                                  const current =
                                    prev.allowedConnectorIds == null
                                      ? connectedConnectors.map((c) => c.id)
                                      : prev.allowedConnectorIds;
                                  const next = current.includes(conn.id)
                                    ? current.filter((id) => id !== conn.id)
                                    : [...current, conn.id];
                                  return { ...prev, allowedConnectorIds: next };
                                })
                              }
                              className={cn(
                                "flex min-w-0 items-center justify-between gap-2 rounded-lg border px-2 py-1.5 text-left transition-colors",
                                checked
                                  ? "border-action bg-action-soft text-fg-1"
                                  : "border-border bg-surface text-fg-2 hover:border-border-strong hover:text-fg-1",
                              )}
                            >
                              <span className="flex min-w-0 items-center gap-2">
                                <ConnectorLogo
                                  id={conn.id}
                                  name={conn.label}
                                  homepageUrl={conn.homepageUrl}
                                  size="sm"
                                  className="h-6 w-6 rounded-md text-[9px]"
                                />
                                <span className="min-w-0">
                                  <span className="block truncate text-[12px] font-medium leading-tight">
                                    {conn.label}
                                  </span>
                                  {conn.category && (
                                    <span className="block truncate text-[10px] leading-tight text-fg-3">
                                      {conn.category}
                                    </span>
                                  )}
                                </span>
                              </span>
                              <span
                                className={cn(
                                  "flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors",
                                  checked
                                    ? "border-action bg-action text-white"
                                    : "border-border-strong bg-transparent",
                                )}
                              >
                                {checked && <Check className="h-3 w-3" />}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Bot 级技能白名单（I-041）：避免非开发 Bot 被编程技能污染上下文 */}
            {(availableSkills.length > 0 ||
              Array.isArray(draft.allowedSkillIds)) && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-caption font-medium text-fg-2">
                    {i18n.language.toLowerCase().startsWith("zh")
                      ? "可用技能（Skills）"
                      : "Allowed Skills"}
                    {availableSkills.length > 0 && (
                      <span className="ms-1.5 rounded-md bg-subtle px-1.5 py-0.5 text-[10px] font-medium text-fg-3">
                        {draft.allowedSkillIds == null
                          ? `${availableSkills.length}`
                          : `${draft.allowedSkillIds.length}/${availableSkills.length}`}
                      </span>
                    )}
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      aria-pressed={draft.allowedSkillIds == null}
                      onClick={() =>
                        setDraft((prev) => ({ ...prev, allowedSkillIds: null }))
                      }
                      className={cn(
                        "rounded-full border px-2 py-0.5 text-[11px] transition-colors",
                        draft.allowedSkillIds == null
                          ? "border-action bg-action-soft text-action"
                          : "border-border bg-subtle text-fg-2 hover:text-fg-1",
                      )}
                    >
                      {i18n.language.toLowerCase().startsWith("zh")
                        ? "全部继承"
                        : "All"}
                    </button>
                    <button
                      type="button"
                      aria-pressed={
                        Array.isArray(draft.allowedSkillIds) &&
                        draft.allowedSkillIds.length === 0
                      }
                      onClick={() =>
                        setDraft((prev) => ({ ...prev, allowedSkillIds: [] }))
                      }
                      className={cn(
                        "rounded-full border px-2 py-0.5 text-[11px] transition-colors",
                        Array.isArray(draft.allowedSkillIds) &&
                          draft.allowedSkillIds.length === 0
                          ? "border-danger bg-danger-soft text-danger-text"
                          : "border-border bg-subtle text-fg-2 hover:text-fg-1",
                      )}
                    >
                      {i18n.language.toLowerCase().startsWith("zh")
                        ? "禁用全部"
                        : "None"}
                    </button>
                  </div>
                </div>
                {availableSkills.length > 0 && (
                  <div className="flex max-h-[120px] flex-wrap gap-1.5 overflow-y-auto rounded-xl border border-border bg-subtle p-2">
                    {availableSkills.map((skill) => {
                      const inheritedAll = draft.allowedSkillIds == null;
                      const checked =
                        inheritedAll ||
                        (draft.allowedSkillIds?.includes(skill.id) ?? false);
                      return (
                        <button
                          key={skill.id}
                          type="button"
                          aria-pressed={checked}
                          title={skill.description || skill.id}
                          onClick={() =>
                            setDraft((prev) => {
                              const current =
                                prev.allowedSkillIds == null
                                  ? availableSkills.map((s) => s.id)
                                  : prev.allowedSkillIds;
                              const next = current.includes(skill.id)
                                ? current.filter((id) => id !== skill.id)
                                : [...current, skill.id];
                              return { ...prev, allowedSkillIds: next };
                            })
                          }
                          className={cn(
                            "rounded-full border px-2.5 py-0.5 text-[11px] transition-colors",
                            checked
                              ? "border-action bg-action-soft text-action"
                              : "border-border bg-surface text-fg-2 hover:text-fg-1",
                          )}
                        >
                          {skill.name || skill.id}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {workspaces.length > 0 && (
              <div className="space-y-1.5">
                <span className="text-caption font-medium text-fg-2">
                  {i18n.language.toLowerCase().startsWith("zh")
                    ? "默认工作区（新建话题自动挂载）"
                    : "Default Workspace"}
                </span>
                <select
                  aria-label="默认工作区"
                  value={draft.defaultWorkspace ?? ""}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      defaultWorkspace: e.target.value || null,
                    }))
                  }
                  className="h-9 w-full rounded-xl border border-border bg-subtle px-3 text-caption text-fg-1 focus:border-border-strong focus:outline-none"
                >
                  <option value="">不自动挂载</option>
                  {workspaces.map((ws) => (
                    <option key={ws.root} value={ws.root}>
                      {ws.name} ({ws.root})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* 层级协作上报权限硬策略（I-003）：Lead Bot 始终允许直接上报 */}
            {!isLeadBot(draft.id) && (
              <label className="flex items-start justify-between gap-3 rounded-xl border border-border bg-subtle px-3 py-2.5">
                <span className="min-w-0">
                  <span className="block text-[12.5px] font-medium text-fg-1">
                    {i18n.language.toLowerCase().startsWith("zh")
                      ? "允许直接上报用户（Needs You）"
                      : "Allow direct escalation (Needs You)"}
                  </span>
                  <span className="mt-0.5 block text-[11px] leading-relaxed text-fg-3">
                    {i18n.language.toLowerCase().startsWith("zh")
                      ? "关闭后，该 Bot 遇阻仅上报 Lead Bot 汇总，不直接打扰用户"
                      : "When off, blockers route to Lead Bot instead of prompting you directly"}
                  </span>
                </span>
                <Switch
                  checked={draft.canEscalateToUser ?? true}
                  size="sm"
                  aria-label={
                    i18n.language.toLowerCase().startsWith("zh")
                      ? "允许直接上报用户"
                      : "Allow direct escalation"
                  }
                  onCheckedChange={(checked) =>
                    setDraft((prev) => ({
                      ...prev,
                      canEscalateToUser: checked,
                    }))
                  }
                />
              </label>
            )}
            <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-border bg-subtle px-3 py-2.5">
              <span className="min-w-0">
                <span className="block text-[12.5px] font-medium text-fg-1">
                  {i18n.language.toLowerCase().startsWith("zh")
                    ? "直答模式（跳过委派与建卡）"
                    : "Direct reply only (skip delegation & tasks)"}
                </span>
                <span className="mt-0.5 block text-[11px] leading-relaxed text-fg-3">
                  {i18n.language.toLowerCase().startsWith("zh")
                    ? "开启后仅在对话中直接回复，不派发子任务、不创建任务卡，适合轻量日常问答"
                    : "Reply directly in chat without dispatching workers or creating task cards"}
                </span>
              </span>
              <Switch
                checked={draft.directReplyOnly ?? false}
                size="sm"
                aria-label={
                  i18n.language.toLowerCase().startsWith("zh")
                    ? "直答模式"
                    : "Direct reply only"
                }
                onCheckedChange={(checked) =>
                  setDraft((prev) => ({
                    ...prev,
                    directReplyOnly: checked,
                  }))
                }
              />
            </label>
          </DialogBody>

          <DialogFooter className="gap-2 border-t border-border">
            <div className="me-auto flex items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                title="复制脱敏零权限模板 JSON（不含凭据、MCP、技能与工作区）"
                onClick={() => {
                  const clean = sanitizeBotTemplate({
                    name: draft.name,
                    description: draft.description,
                    prompt: draft.prompt,
                    appId: draft.appId,
                    reasoningEffort: draft.reasoningEffort ?? null,
                  });
                  if (!clean) {
                    toast.error("请先填写 Bot 名称和提示词");
                    return;
                  }
                  void navigator.clipboard
                    ?.writeText(JSON.stringify(clean, null, 2))
                    .then(() => toast.success("已复制零权限 Bot 模板"))
                    .catch(() => toast.error("复制失败"));
                }}
                className="rounded-full px-2.5 text-[11px] text-fg-3 hover:text-fg-1"
              >
                复制模板
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                title="从剪贴板导入零权限 Bot 模板 JSON"
                onClick={() => {
                  void navigator.clipboard
                    ?.readText()
                    .then((raw) => {
                      const parsed = sanitizeBotTemplate(JSON.parse(raw));
                      if (!parsed) {
                        toast.error("剪贴板内容不是有效的 Bot 模板 JSON");
                        return;
                      }
                      setDraft((prev) => ({
                        ...prev,
                        name: parsed.name,
                        description: parsed.description,
                        prompt: parsed.prompt,
                        appId: parsed.appId,
                        reasoningEffort: parsed.reasoningEffort ?? null,
                      }));
                      toast.success(`已导入模板：${parsed.name}`);
                    })
                    .catch(() => toast.error("读取或解析模板 JSON 失败"));
                }}
                className="rounded-full px-2.5 text-[11px] text-fg-3 hover:text-fg-1"
              >
                导入模板
              </Button>
              {isEditing && !isLeadBot(draft.id) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  title="保留当前配置（含连接器、技能与默认工作区）另存为新 Bot"
                  onClick={() => {
                    setDraft((prev) => ({
                      ...prev,
                      id: "",
                      name: `${prev.name.trim() || "Bot"} 副本`,
                    }));
                    toast.success("已转为新建副本，修改名称后保存即可");
                  }}
                  className="rounded-full px-2.5 text-[11px] text-action hover:text-fg-1"
                >
                  克隆 Bot
                </Button>
              )}
            </div>
            <Button
              type="button"
              variant="ghost"
              disabled={saving}
              onClick={() => onOpenChange(false)}
              className="rounded-full px-4"
            >
              {t("common.cancel")}
            </Button>
            <Button
              type="submit"
              disabled={saving || !draft.name.trim()}
              className="phi-glass-btn-solid rounded-full px-5"
            >
              {saving ? t("common.saving") : t("common.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
