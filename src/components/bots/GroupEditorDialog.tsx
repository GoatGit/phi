import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Crown } from "lucide-react";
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
  onOpenChange,
  onSave,
}: GroupEditorDialogProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<BotGroup>(() => createEmptyGroup());
  const [saving, setSaving] = useState(false);

  const leadBot = bots.find((b) => isLeadBot(b)) ?? null;
  const specialistBots = bots.filter((b) => !isLeadBot(b));

  useEffect(() => {
    if (open) {
      if (initialGroup) {
        const specialists = initialGroup.memberBotIds.filter(
          (id) => id !== LEAD_BOT_ID,
        );
        setDraft({
          ...initialGroup,
          leadBotId: LEAD_BOT_ID,
          memberBotIds: [LEAD_BOT_ID, ...specialists].slice(0, 8),
        });
      } else {
        const defaults = specialistBots.slice(0, 2).map((b) => b.id);
        setDraft(createEmptyGroup(defaults));
      }
    }
  }, [open, initialGroup, bots]);

  const isEditing = Boolean(initialGroup?.id);
  const selectedSpecialistIds = draft.memberBotIds.filter(
    (id) => id !== LEAD_BOT_ID,
  );

  const toggleSpecialist = (botId: string) => {
    setDraft((prev) => {
      const current = prev.memberBotIds.filter((id) => id !== LEAD_BOT_ID);
      const exists = current.includes(botId);
      // Lead Bot 固定占 1 席作为群主，专家成员最多再选 7 位（合计 ≤ 8）
      const nextSpecialists = exists
        ? current.filter((id) => id !== botId)
        : [...current, botId].slice(0, 7);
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
    ).slice(0, 8);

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
      toast.success(
        isEditing
          ? t("bots.groupEditor.updated")
          : t("bots.groupEditor.created"),
      );
      onOpenChange(false);
    } catch (error) {
      toast.error(String(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="phi-glass-popover max-w-[480px] gap-5 rounded-[20px] p-6">
        <DialogHeader className="space-y-1">
          <DialogTitle className="text-[16px] font-semibold tracking-tight text-fg-1">
            {isEditing
              ? t("bots.groupEditor.editTitle")
              : t("bots.groupEditor.newTitle")}
          </DialogTitle>
          <DialogDescription className="text-caption text-fg-3">
            {t("bots.groupEditor.subtitle")}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-5">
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
              className="h-10 rounded-xl border-border/80 bg-subtle/50 px-3.5 text-[14px] focus:border-action"
            />
          </div>

          {/* 2. 固定群主（主持人）：Lead Bot */}
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5 text-caption font-medium text-fg-2">
              <Crown className="h-3.5 w-3.5 text-action" />
              <span>{t("bots.groupEditor.leadBot")}</span>
            </div>
            <div className="flex items-center gap-2.5 rounded-xl border border-action/35 bg-subtle/60 px-3 py-2">
              <AgentAvatar
                agentId={leadBot?.id ?? LEAD_BOT_ID}
                avatar={leadBot?.avatar || "avatar-05"}
                size={26}
                className="shrink-0 rounded-full"
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-caption font-semibold text-fg-1">
                    {leadBot?.name ?? "Lead"}
                  </span>
                  <span className="rounded-full bg-action/15 px-1.5 py-px text-[10px] font-medium text-action">
                    {t("bots.leadBadge")}
                  </span>
                </div>
                <p className="truncate text-[11px] text-fg-3">
                  {t("bots.groupEditor.leadHostFixedHint")}
                </p>
              </div>
            </div>
          </div>

          {/* 3. 专家群成员多选 */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-caption font-medium text-fg-2">
                {t("bots.groupEditor.members")}
              </span>
              <span className="text-[11px] tabular-nums text-fg-3">
                {selectedSpecialistIds.length + 1} / 8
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
                  return (
                    <button
                      key={bot.id}
                      type="button"
                      onClick={() => toggleSpecialist(bot.id)}
                      className={cn(
                        "flex items-center gap-2.5 rounded-xl border px-3 py-2 text-start transition-all",
                        selected
                          ? "border-action/70 bg-subtle/80 text-fg-1 shadow-v7-xs"
                          : "border-border/70 bg-subtle/30 text-fg-2 hover:border-border-strong hover:text-fg-1",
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
                            : "border-border-strong/70",
                        )}
                      >
                        {selected && <Check className="h-2.5 w-2.5 stroke-[3]" />}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <DialogFooter className="gap-2 pt-1">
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
