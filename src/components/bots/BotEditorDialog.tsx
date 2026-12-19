import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Cpu, Crown, Pencil, Sparkles } from "lucide-react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  AGENT_AVATAR_KEYS,
  agentAvatarKey,
  agentAvatarSource,
} from "@/components/tasks/AgentAvatar";
import { botsApi, createEmptyBot, isLeadBot } from "@/lib/api/bots";
import { superAgentApi, type RouterAgent } from "@/lib/api/superAgent";
import type { TaskWorkspace } from "@/lib/api/tasks";
import { cn } from "@/lib/utils";

export const BOT_ENGINE_OPTIONS = [
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "gemini", label: "Gemini CLI" },
  { id: "antigravity", label: "Antigravity" },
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
    sections.push(`边界与约束：\n${boundaries.map((b) => `- ${b}`).join("\n")}`);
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
  onOpenChange,
  onSave,
}: BotEditorDialogProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<RouterAgent>(() => createEmptyBot());
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const [engineModels, setEngineModels] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) {
      setAvatarPickerOpen(false);
      return;
    }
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
      if (catalogRes.status === "fulfilled" && Array.isArray(catalogRes.value)) {
        const entry = catalogRes.value.find((e) => e.id === engineId);
        const fromCatalog = entry?.availableModels.filter((m) => m.trim().length > 0) ?? [];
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

  const isEditing = Boolean(initialBot?.id);

  const promptTemplates = [
    {
      id: "research",
      label: t("bots.editor.templates.research"),
      text: t("bots.editor.templates.researchPrompt"),
    },
    {
      id: "review",
      label: t("bots.editor.templates.review"),
      text: t("bots.editor.templates.reviewPrompt"),
    },
    {
      id: "architect",
      label: t("bots.editor.templates.architect"),
      text: t("bots.editor.templates.architectPrompt"),
    },
    {
      id: "writer",
      label: t("bots.editor.templates.writer"),
      text: t("bots.editor.templates.writerPrompt"),
    },
  ];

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
      toast.success(
        isEditing ? t("bots.editor.updated") : t("bots.editor.created"),
      );
      onOpenChange(false);
    } catch (error) {
      toast.error(String(error));
    } finally {
      setSaving(false);
    }
  };

  const activeAvatarKey = draft.id
    ? agentAvatarKey(draft.id, draft.avatar)
    : draft.avatar || AGENT_AVATAR_KEYS[0];
  const resolvedEngineModel = engineModels[0] ?? null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="phi-glass-popover max-w-[540px] gap-5 rounded-[20px] p-6">
        <DialogHeader className="space-y-1 px-0 pb-0 pt-0">
          <DialogTitle className="flex items-center gap-2 text-[16px] font-semibold tracking-tight text-fg-1">
            <span>
              {isEditing ? t("bots.editor.editTitle") : t("bots.editor.newTitle")}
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

        <form onSubmit={handleSubmit} className="space-y-5">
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
                  className="phi-glass-popover absolute start-0 top-full z-30 mt-2 w-[236px] rounded-[16px] p-2.5"
                >
                  <div className="grid grid-cols-4 gap-2">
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
            <div className="flex items-center justify-between gap-2">
              <span className="text-caption font-medium text-fg-2">
                {t("bots.editor.engine")}
              </span>
              <span className="inline-flex min-w-0 items-center gap-1 text-[11px] text-fg-3">
                <Cpu className="h-3 w-3 shrink-0 text-action" />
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

          {/* 3. 提示词（角色定位、分工与边界统一在此编写，提供一键起手模板） */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="bot-prompt-input"
                className="text-caption font-medium text-fg-2"
              >
                {t("bots.editor.prompt")}
              </label>
              <div className="flex flex-wrap items-center gap-1">
                <Sparkles className="h-3 w-3 text-fg-3" />
                {promptTemplates.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() =>
                      setDraft((prev) => ({ ...prev, prompt: tpl.text }))
                    }
                    className="rounded-full border border-border/70 bg-subtle px-2 py-0.5 text-[11px] text-fg-2 transition-colors hover:border-action hover:text-fg-1"
                  >
                    {tpl.label}
                  </button>
                ))}
              </div>
            </div>
            <Textarea
              id="bot-prompt-input"
              rows={6}
              value={draft.prompt}
              placeholder={t("bots.editor.promptPlaceholder")}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, prompt: e.target.value }))
              }
              className="resize-none rounded-xl border-border/80 bg-subtle px-3.5 py-2.5 text-[13.5px] leading-relaxed focus:border-action"
            />
          </div>

          <DialogFooter className="gap-2 border-t-0 px-0 pb-0 pt-1">
            <Button
              type="button"
              variant="ghost"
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
