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
import { createEmptyGroup, type BotGroup } from "@/lib/api/bots";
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

  useEffect(() => {
    if (open) {
      if (initialGroup) {
        setDraft({ ...initialGroup });
      } else {
        const defaults = bots.slice(0, 2).map((b) => b.id);
        setDraft(createEmptyGroup(defaults));
      }
    }
  }, [open, initialGroup, bots]);

  const isEditing = Boolean(initialGroup?.id);

  const toggleMember = (botId: string) => {
    setDraft((prev) => {
      const exists = prev.memberBotIds.includes(botId);
      const nextMembers = exists
        ? prev.memberBotIds.filter((id) => id !== botId)
        : [...prev.memberBotIds, botId].slice(0, 8);
      const nextLead =
        prev.leadBotId && nextMembers.includes(prev.leadBotId)
          ? prev.leadBotId
          : (nextMembers[0] ?? null);
      return {
        ...prev,
        memberBotIds: nextMembers,
        leadBotId: nextLead,
      };
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.name.trim()) {
      toast.error(t("bots.groupEditor.nameRequired"));
      return;
    }
    if (draft.memberBotIds.length === 0) {
      toast.error(t("bots.groupEditor.membersRequired"));
      return;
    }

    setSaving(true);
    try {
      // 协作模式改由群聊输入框按次动态选择，新建/编辑群组统一存默认 mention 避免单成员保存受限
      await onSave({
        ...draft,
        name: draft.name.trim(),
        mode: draft.memberBotIds.length < 2 ? "mention" : draft.mode,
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

  const selectedMemberBots = draft.memberBotIds
    .map((id) => bots.find((b) => b.id === id))
    .filter((b): b is RouterAgent => Boolean(b));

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

          {/* 2. 群成员多选 */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-caption font-medium text-fg-2">
                {t("bots.groupEditor.members")}
              </span>
              <span className="text-[11px] tabular-nums text-fg-3">
                {draft.memberBotIds.length} / 8
              </span>
            </div>
            {bots.length === 0 ? (
              <p className="rounded-xl border border-dashed border-border p-4 text-center text-caption text-fg-3">
                {t("bots.groupEditor.noBotsYet")}
              </p>
            ) : (
              <div className="grid max-h-48 grid-cols-2 gap-2 overflow-y-auto pr-0.5">
                {bots.map((bot) => {
                  const selected = draft.memberBotIds.includes(bot.id);
                  return (
                    <button
                      key={bot.id}
                      type="button"
                      onClick={() => toggleMember(bot.id)}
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

          {/* 3. 默认主持人 / 首棒（胶囊点选，零原生 select） */}
          {selectedMemberBots.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 text-caption font-medium text-fg-2">
                <Crown className="h-3.5 w-3.5 text-action" />
                <span>{t("bots.groupEditor.leadBot")}</span>
              </div>
              <div
                role="radiogroup"
                aria-label={t("bots.groupEditor.leadBot")}
                className="flex flex-wrap gap-1.5"
              >
                {selectedMemberBots.map((member) => {
                  const isLead = draft.leadBotId === member.id;
                  return (
                    <button
                      key={member.id}
                      type="button"
                      role="radio"
                      aria-checked={isLead}
                      onClick={() =>
                        setDraft((prev) => ({ ...prev, leadBotId: member.id }))
                      }
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-caption transition-all",
                        isLead
                          ? "phi-glass-pill border-action/60 font-medium text-fg-1"
                          : "border-border/70 bg-subtle/40 text-fg-2 hover:text-fg-1",
                      )}
                    >
                      <AgentAvatar
                        agentId={member.id}
                        avatar={member.avatar}
                        size={16}
                        className="shrink-0 rounded-full"
                      />
                      <span>{member.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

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
              disabled={saving || !draft.name.trim() || draft.memberBotIds.length === 0}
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
