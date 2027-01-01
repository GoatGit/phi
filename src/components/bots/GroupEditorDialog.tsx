import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Crown } from "@/components/icons/phiIconSet";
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
import { AgentAvatar } from "@/components/tasks/AgentAvatar";
import {
  createEmptyGroup,
  isLeadBot,
  LEAD_BOT_ID,
  type BotGroup,
} from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import type { TaskWorkspace } from "@/lib/api/tasks";
import { cn } from "@/lib/utils";

interface GroupEditorDialogProps {
  open: boolean;
  initialGroup: BotGroup | null;
  bots: RouterAgent[];
  workspaces?: TaskWorkspace[];
  onOpenChange: (open: boolean) => void;
  onSave: (group: BotGroup) => Promise<BotGroup>;
}

export function GroupEditorDialog({
  open,
  initialGroup,
  bots,
  workspaces = [],
  onOpenChange,
  onSave,
}: GroupEditorDialogProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<BotGroup>(() => createEmptyGroup());
  const [saving, setSaving] = useState(false);

  const leadBot = bots.find((b) => isLeadBot(b)) ?? null;
  const specialistBots = bots.filter((b) => !isLeadBot(b));

  const specialistBotsRef = useRef(specialistBots);
  specialistBotsRef.current = specialistBots;
  const openSessionRef = useRef(0);

  useEffect(() => {
    if (open) {
      openSessionRef.current += 1;
      setSaving(false);
      if (initialGroup) {
        const hasLoadedBots = specialistBotsRef.current.length > 0;
        const validIds = new Set(specialistBotsRef.current.map((b) => b.id));
        const specialists = Array.from(
          new Set(
            initialGroup.memberBotIds.filter(
              (id) =>
                id !== LEAD_BOT_ID && (!hasLoadedBots || validIds.has(id)),
            ),
          ),
        );
        setDraft({
          ...initialGroup,
          leadBotId: LEAD_BOT_ID,
          memberBotIds: [LEAD_BOT_ID, ...specialists].slice(0, 32),
        });
      } else {
        const defaults = specialistBotsRef.current.slice(0, 2).map((b) => b.id);
        setDraft(createEmptyGroup(defaults));
      }
    } else {
      openSessionRef.current += 1;
      setSaving(false);
    }
  }, [open, initialGroup]);

  const isEditing = Boolean(initialGroup?.id);
  const selectedSpecialistIds = Array.from(
    new Set(draft.memberBotIds.filter((id) => id !== LEAD_BOT_ID)),
  );

  const toggleSpecialist = (botId: string) => {
    setDraft((prev) => {
      const current = prev.memberBotIds.filter((id) => id !== LEAD_BOT_ID);
      const exists = current.includes(botId);
      // Lead Bot 固定占 1 席作为群主，专家成员支持更大编制（最多 32 人，@all 并发扇出仍由后端限流保护）
      const nextSpecialists = exists
        ? current.filter((id) => id !== botId)
        : [...current, botId].slice(0, 31);
      return {
        ...prev,
        leadBotId: LEAD_BOT_ID,
        memberBotIds: [LEAD_BOT_ID, ...nextSpecialists],
      };
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.name.trim()) {
      toast.error(t("bots.groupEditor.nameRequired"));
      return;
    }

    const finalMembers = Array.from(
      new Set([LEAD_BOT_ID, ...selectedSpecialistIds]),
    ).slice(0, 32);

    const sessionAtSubmit = openSessionRef.current;
    setSaving(true);
    try {
      // 所有群组统一由 Lead Bot 担任群主（主持人），协作模式由输入框按次动态选择
      await onSave({
        ...draft,
        name: draft.name.trim(),
        leadBotId: LEAD_BOT_ID,
        memberBotIds: finalMembers,
        mode: finalMembers.length < 2 ? "mention" : draft.mode,
      });
      if (sessionAtSubmit !== openSessionRef.current) return;
      toast.success(
        isEditing
          ? t("bots.groupEditor.updated")
          : t("bots.groupEditor.created"),
      );
      onOpenChange(false);
    } catch (error) {
      if (sessionAtSubmit !== openSessionRef.current) return;
      toast.error(String(error));
    } finally {
      if (sessionAtSubmit === openSessionRef.current) {
        setSaving(false);
      }
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && saving) return;
        onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-[480px] overflow-hidden">
        <DialogHeader>
          <DialogTitle className="text-[16px] font-semibold tracking-tight text-fg-1">
            {isEditing
              ? t("bots.groupEditor.editTitle")
              : t("bots.groupEditor.newTitle")}
          </DialogTitle>
          <DialogDescription className="text-caption text-fg-3">
            {t("bots.groupEditor.subtitle")}
          </DialogDescription>
        </DialogHeader>

        <form
          onSubmit={handleSubmit}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <DialogBody className="space-y-5">
            {/* 1. 群组名称 */}
            <div className="space-y-1.5">
              <label
                htmlFor="group-name-input"
                className="text-caption font-medium text-fg-2"
              >
                {t("bots.groupEditor.name")}
              </label>
              <Input
                id="group-name-input"
                autoFocus
                value={draft.name}
                maxLength={120}
                placeholder={t("bots.groupEditor.namePlaceholder")}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, name: e.target.value }))
                }
                className="h-10 rounded-xl border-border/80 bg-subtle px-3.5 text-[14px] focus:border-action"
              />
            </div>

            {/* 2. 专家群成员多选（Lead Bot 固定担任群主，压缩为顶部轻量锁定徽章） */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-caption font-medium text-fg-2">
                    {t("bots.groupEditor.members")}
                  </span>
                  <span
                    title={t("bots.groupEditor.leadHostFixedHint")}
                    className="inline-flex items-center gap-1 rounded-full bg-action-soft px-2 py-0.5 text-[11px] font-medium text-action"
                  >
                    <Crown className="h-3 w-3" />
                    <span>{leadBot?.name ?? "Lead"}</span>
                    <span className="opacity-75">· {t("bots.leadBadge")}</span>
                  </span>
                </div>
                <span className="text-[11px] tabular-nums text-fg-3">
                  {selectedSpecialistIds.length + 1} / 32
                </span>
              </div>
              {specialistBots.length === 0 ? (
                <p className="rounded-xl border border-dashed border-border p-4 text-center text-caption text-fg-3">
                  {t("bots.groupEditor.noBotsYet")}
                </p>
              ) : (
                <div className="grid max-h-48 grid-cols-2 gap-2 overflow-y-auto pr-0.5">
                  {specialistBots.map((bot) => {
                    const selected = selectedSpecialistIds.includes(bot.id);
                    const atMax =
                      !selected && selectedSpecialistIds.length >= 31;
                    return (
                      <button
                        key={bot.id}
                        type="button"
                        aria-pressed={selected}
                        disabled={atMax}
                        title={atMax ? "已达群编制上限 (32/32)" : undefined}
                        onClick={() => toggleSpecialist(bot.id)}
                        className={cn(
                          "flex items-center gap-2.5 rounded-xl border px-3 py-2 text-start transition-all disabled:cursor-not-allowed disabled:opacity-50",
                          selected
                            ? "border-action bg-subtle text-fg-1 shadow-v7-xs"
                            : "border-border/70 bg-subtle text-fg-2 hover:border-border-strong hover:text-fg-1",
                        )}
                      >
                        <AgentAvatar
                          agentId={bot.id}
                          avatar={bot.avatar}
                          size={24}
                          className="shrink-0 rounded-full"
                        />
                        <span className="min-w-0 flex-1 truncate text-caption font-medium">
                          {bot.name}
                        </span>
                        <span
                          className={cn(
                            "flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors",
                            selected
                              ? "border-action bg-action text-action-fg"
                              : "border-border-strong",
                          )}
                        >
                          {selected && (
                            <Check className="h-2.5 w-2.5 stroke-[3]" />
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            {workspaces.length > 0 && (
              <div className="space-y-1.5">
                <span className="text-caption font-medium text-fg-2">
                  默认工作区（新建群话题自动挂载）
                </span>
                <select
                  aria-label="群组默认工作区"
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
                  {workspaces.map((ws) => {
                    const shortPath = ws.root
                      .split(/[\\/]/)
                      .filter(Boolean)
                      .slice(-2)
                      .join("/");
                    return (
                      <option key={ws.root} value={ws.root} title={ws.root}>
                        {ws.name} ({shortPath || ws.root})
                      </option>
                    );
                  })}
                </select>
              </div>
            )}
          </DialogBody>

          <DialogFooter className="gap-2 border-t border-border">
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
