import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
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
  agentAvatarSource,
} from "@/components/tasks/AgentAvatar";
import { createEmptyBot } from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";
import type { TaskWorkspace } from "@/lib/api/tasks";
import { cn } from "@/lib/utils";

const ENGINE_OPTIONS = [
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "gemini", label: "Gemini CLI" },
  { id: "antigravity", label: "Antigravity" },
  { id: "opencode", label: "OpenCode" },
] as const;

interface BotEditorDialogProps {
  open: boolean;
  initialBot: RouterAgent | null;
  workspaces: TaskWorkspace[];
  onOpenChange: (open: boolean) => void;
  onSave: (bot: RouterAgent) => Promise<RouterAgent>;
}

export function BotEditorDialog({
  open,
  initialBot,
  workspaces,
  onOpenChange,
  onSave,
}: BotEditorDialogProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<RouterAgent>(() => createEmptyBot());
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) {
      setDraft(initialBot ? { ...initialBot } : createEmptyBot());
    }
  }, [open, initialBot]);

  const isEditing = Boolean(initialBot?.id);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.name.trim()) {
      toast.error(t("bots.editor.nameRequired"));
      return;
    }
    setSaving(true);
    try {
      await onSave(draft);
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

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {isEditing ? t("bots.editor.editTitle") : t("bots.editor.newTitle")}
          </DialogTitle>
          <DialogDescription>{t("bots.editor.subtitle")}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label className="text-caption font-medium text-fg-2">
              {t("bots.editor.avatar")}
            </label>
            <div className="grid grid-cols-8 gap-1.5">
              {AGENT_AVATAR_KEYS.map((key) => {
                const selected = draft.avatar === key;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setDraft((prev) => ({ ...prev, avatar: key }))}
                    className={cn(
                      "flex h-9 w-9 items-center justify-center rounded-full border p-0.5 transition-all",
                      selected
                        ? "border-action ring-2 ring-action/30 scale-105"
                        : "border-transparent hover:border-border",
                    )}
                    aria-label={key}
                  >
                    <img
                      src={agentAvatarSource(key)}
                      alt=""
                      className="h-full w-full rounded-full object-cover"
                    />
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label
                htmlFor="bot-name-input"
                className="text-caption font-medium text-fg-2"
              >
                {t("bots.editor.name")}
              </label>
              <Input
                id="bot-name-input"
                value={draft.name}
                maxLength={160}
                placeholder={t("bots.editor.namePlaceholder")}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, name: e.target.value }))
                }
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="bot-engine-select"
                className="text-caption font-medium text-fg-2"
              >
                {t("bots.editor.engine")}
              </label>
              <select
                id="bot-engine-select"
                value={draft.appId || "claude"}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, appId: e.target.value }))
                }
                className="h-9 w-full rounded-control border border-border bg-surface px-2.5 text-body text-fg-1 focus:border-action focus:outline-none"
              >
                {ENGINE_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="space-y-1">
            <label
              htmlFor="bot-desc-input"
              className="text-caption font-medium text-fg-2"
            >
              {t("bots.editor.description")}
            </label>
            <Input
              id="bot-desc-input"
              value={draft.description}
              maxLength={400}
              placeholder={t("bots.editor.descriptionPlaceholder")}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, description: e.target.value }))
              }
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label
                htmlFor="bot-model-input"
                className="text-caption font-medium text-fg-2"
              >
                {t("bots.editor.model")}
              </label>
              <Input
                id="bot-model-input"
                value={draft.model}
                placeholder={t("bots.editor.modelPlaceholder")}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, model: e.target.value }))
                }
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="bot-default-ws"
                className="text-caption font-medium text-fg-2"
              >
                {t("bots.editor.defaultWorkspace")}
              </label>
              <select
                id="bot-default-ws"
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
          </div>

          <div className="space-y-1">
            <label
              htmlFor="bot-prompt-input"
              className="text-caption font-medium text-fg-2"
            >
              {t("bots.editor.prompt")}
            </label>
            <Textarea
              id="bot-prompt-input"
              rows={4}
              value={draft.prompt}
              placeholder={t("bots.editor.promptPlaceholder")}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, prompt: e.target.value }))
              }
            />
          </div>

          <div className="space-y-1">
            <label
              htmlFor="bot-boundary-input"
              className="text-caption font-medium text-fg-2"
            >
              {t("bots.editor.boundary")}
            </label>
            <Input
              id="bot-boundary-input"
              value={draft.boundary}
              placeholder={t("bots.editor.boundaryPlaceholder")}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, boundary: e.target.value }))
              }
            />
          </div>

          <label className="flex items-center gap-2 text-caption text-fg-2">
            <input
              type="checkbox"
              checked={draft.pinned !== false}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, pinned: e.target.checked }))
              }
              className="rounded border-border"
            />
            <span>{t("bots.editor.pinnedInSidebar")}</span>
          </label>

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
