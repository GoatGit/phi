import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AtSign, Swords, Workflow } from "lucide-react";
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
  type BotGroup,
  type GroupMode,
} from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import type { TaskWorkspace } from "@/lib/api/tasks";
import { cn } from "@/lib/utils";

interface GroupEditorDialogProps {
  open: boolean;
  initialGroup: BotGroup | null;
  bots: RouterAgent[];
  workspaces: TaskWorkspace[];
  onOpenChange: (open: boolean) => void;
  onSave: (group: BotGroup) => Promise<BotGroup>;
}

const MODE_META: Array<{
  mode: GroupMode;
  icon: typeof AtSign;
  titleKey: string;
  descKey: string;
}> = [
  {
    mode: "mention",
    icon: AtSign,
    titleKey: "bots.modes.mention",
    descKey: "bots.modes.mentionDesc",
  },
  {
    mode: "arena",
    icon: Swords,
    titleKey: "bots.modes.arena",
    descKey: "bots.modes.arenaDesc",
  },
  {
    mode: "relay",
    icon: Workflow,
    titleKey: "bots.modes.relay",
    descKey: "bots.modes.relayDesc",
  },
];

export function GroupEditorDialog({
  open,
  initialGroup,
  bots,
  workspaces,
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
    if (draft.mode === "arena" && draft.memberBotIds.length < 2) {
      toast.error(t("bots.groupEditor.arenaNeedsTwo"));
      return;
    }

    setSaving(true);
    try {
      await onSave(draft);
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
      <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {isEditing
              ? t("bots.groupEditor.editTitle")
              : t("bots.groupEditor.newTitle")}
          </DialogTitle>
          <DialogDescription>
            {t("bots.groupEditor.subtitle")}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1">
            <label
              htmlFor="group-name-input"
              className="text-caption font-medium text-fg-2"
            >
              {t("bots.groupEditor.name")}
            </label>
            <Input
              id="group-name-input"
              value={draft.name}
              maxLength={120}
              placeholder={t("bots.groupEditor.namePlaceholder")}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, name: e.target.value }))
              }
            />
          </div>

          <div className="space-y-1">
            <label
              htmlFor="group-desc-input"
              className="text-caption font-medium text-fg-2"
            >
              {t("bots.groupEditor.description")}
            </label>
            <Input
              id="group-desc-input"
              value={draft.description}
              maxLength={400}
              placeholder={t("bots.groupEditor.descriptionPlaceholder")}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, description: e.target.value }))
              }
            />
          </div>

          {/* 协作模式选择 */}
          <div className="space-y-1.5">
            <span className="text-caption font-medium text-fg-2">
              {t("bots.groupEditor.mode")}
            </span>
            <div className="grid grid-cols-3 gap-2">
              {MODE_META.map(({ mode, icon: Icon, titleKey, descKey }) => {
                const active = draft.mode === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setDraft((prev) => ({ ...prev, mode }))}
                    className={cn(
                      "flex flex-col items-start gap-1 rounded-card border p-2.5 text-start transition-all",
                      active
                        ? "border-action bg-subtle shadow-v7-xs"
                        : "border-border hover:bg-subtle/60",
                    )}
                  >
                    <div className="flex items-center gap-1.5 text-caption font-semibold text-fg-1">
                      <Icon className="h-3.5 w-3.5 text-fg-2" />
                      <span>{t(titleKey)}</span>
                    </div>
                    <p className="text-[11px] leading-snug text-fg-3">
                      {t(descKey)}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 群成员多选 */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-caption font-medium text-fg-2">
                {t("bots.groupEditor.members")}
              </span>
              <span className="text-[11px] text-fg-3">
                {draft.memberBotIds.length} / 8
              </span>
            </div>
            {bots.length === 0 ? (
              <p className="rounded-control border border-dashed border-border p-3 text-caption text-fg-3">
                {t("bots.groupEditor.noBotsYet")}
              </p>
            ) : (
              <div className="grid grid-cols-2 gap-1.5">
                {bots.map((bot) => {
                  const selected = draft.memberBotIds.includes(bot.id);
                  return (
                    <button
                      key={bot.id}
                      type="button"
                      onClick={() => toggleMember(bot.id)}
                      className={cn(
                        "flex items-center gap-2 rounded-control border px-2.5 py-1.5 text-start transition-colors",
                        selected
                          ? "border-action bg-subtle text-fg-1"
                          : "border-border text-fg-2 hover:bg-subtle/50",
                      )}
                    >
                      <AgentAvatar
                        agentId={bot.id}
                        avatar={bot.avatar}
                        size={20}
                        className="shrink-0 rounded-full"
                      />
                      <span className="min-w-0 flex-1 truncate text-caption font-medium">
                        {bot.name}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Relay / Mention 主持人与跳数上限 */}
          {(draft.mode === "relay" || draft.mode === "mention") &&
            draft.memberBotIds.length > 0 && (
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label
                    htmlFor="group-lead-select"
                    className="text-caption font-medium text-fg-2"
                  >
                    {t("bots.groupEditor.leadBot")}
                  </label>
                  <select
                    id="group-lead-select"
                    value={draft.leadBotId ?? ""}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        leadBotId: e.target.value || null,
                      }))
                    }
                    className="h-9 w-full rounded-control border border-border bg-surface px-2.5 text-body text-fg-1 focus:border-action focus:outline-none"
                  >
                    {draft.memberBotIds.map((id) => {
                      const b = bots.find((item) => item.id === id);
                      return (
                        <option key={id} value={id}>
                          {b?.name ?? id}
                        </option>
                      );
                    })}
                  </select>
                </div>

                {draft.mode === "relay" && (
                  <div className="space-y-1">
                    <label
                      htmlFor="group-max-hops"
                      className="text-caption font-medium text-fg-2"
                    >
                      {t("bots.groupEditor.maxHops")} ({draft.maxHops})
                    </label>
                    <input
                      id="group-max-hops"
                      type="range"
                      min={1}
                      max={5}
                      step={1}
                      value={draft.maxHops}
                      onChange={(e) =>
                        setDraft((prev) => ({
                          ...prev,
                          maxHops: Number(e.target.value),
                        }))
                      }
                      className="mt-2 w-full"
                    />
                  </div>
                )}
              </div>
            )}

          <div className="space-y-1">
            <label
              htmlFor="group-default-ws"
              className="text-caption font-medium text-fg-2"
            >
              {t("bots.editor.defaultWorkspace")}
            </label>
            <select
              id="group-default-ws"
              value={draft.defaultWorkspace ?? ""}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  defaultWorkspace: e.target.value || null,
                }))
              }
              className="h-9 w-full rounded-control border border-border bg-surface px-2.5 text-body text-fg-1 focus:border-action focus:outline-none"
            >
              <option value="">{t("bots.workspaceUnmounted")}</option>
              {workspaces.map((ws) => (
                <option key={ws.root} value={ws.root}>
                  {ws.projectName ?? ws.name}
                </option>
              ))}
            </select>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
            >
              {t("common.cancel")}
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? t("common.saving") : t("common.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
