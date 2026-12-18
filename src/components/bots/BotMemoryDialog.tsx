import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Folder, Globe } from "lucide-react";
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
import { Textarea } from "@/components/ui/textarea";
import { botsApi, type BotDualMemory } from "@/lib/api/bots";
import { cn } from "@/lib/utils";

interface BotMemoryDialogProps {
  open: boolean;
  botId: string;
  botName: string;
  workspaceRoot: string | null;
  onOpenChange: (open: boolean) => void;
}

export function BotMemoryDialog({
  open,
  botId,
  botName,
  workspaceRoot,
  onOpenChange,
}: BotMemoryDialogProps) {
  const { t } = useTranslation();
  const [scope, setScope] = useState<"global" | "workspace">("global");
  const [data, setData] = useState<BotDualMemory | null>(null);
  const [persona, setPersona] = useState("");
  const [memory, setMemory] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || !botId) return;
    let active = true;
    setLoading(true);
    void botsApi
      .getMemory(botId, workspaceRoot)
      .then((res) => {
        if (!active) return;
        setData(res);
        setScope("global");
        setPersona(res.globalPersona);
        setMemory(res.globalMemory);
      })
      .catch((err) => toast.error(String(err)))
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, botId, workspaceRoot]);

  const switchScope = (next: "global" | "workspace") => {
    if (next === "workspace" && !workspaceRoot) return;
    setScope(next);
    if (!data) return;
    if (next === "global") {
      setPersona(data.globalPersona);
      setMemory(data.globalMemory);
    } else {
      setPersona(data.workspacePersona);
      setMemory(data.workspaceMemory);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const updated = await botsApi.saveMemory(
        botId,
        scope,
        workspaceRoot,
        persona,
        memory,
      );
      setData(updated);
      toast.success(t("bots.memory.saved"));
    } catch (err) {
      toast.error(String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {t("bots.memory.title", { name: botName })}
          </DialogTitle>
          <DialogDescription>{t("bots.memory.subtitle")}</DialogDescription>
        </DialogHeader>

        <div className="flex gap-1.5 rounded-control bg-subtle p-1">
          <button
            type="button"
            onClick={() => switchScope("global")}
            className={cn(
              "flex flex-1 items-center justify-center gap-1.5 rounded-control px-3 py-1.5 text-caption font-medium transition-colors",
              scope === "global"
                ? "phi-glass-pill text-fg-1"
                : "text-fg-3 hover:text-fg-1",
            )}
          >
            <Globe className="h-3.5 w-3.5" />
            <span>{t("bots.memory.globalTab")}</span>
          </button>
          <button
            type="button"
            disabled={!workspaceRoot}
            onClick={() => switchScope("workspace")}
            className={cn(
              "flex flex-1 items-center justify-center gap-1.5 rounded-control px-3 py-1.5 text-caption font-medium transition-colors",
              scope === "workspace"
                ? "phi-glass-pill text-fg-1"
                : "text-fg-3 hover:text-fg-1",
              !workspaceRoot && "cursor-not-allowed opacity-50",
            )}
          >
            <Folder className="h-3.5 w-3.5" />
            <span>{t("bots.memory.workspaceTab")}</span>
          </button>
        </div>

        <p className="text-[11px] text-fg-3 font-mono truncate">
          {scope === "global"
            ? (data?.globalDir ?? "~/.phi/bots/...")
            : (data?.workspaceDir ?? t("bots.memory.workspaceNotMounted"))}
        </p>

        {loading ? (
          <div className="py-8 text-center text-caption text-fg-3">
            {t("common.loading")}
          </div>
        ) : (
          <div className="space-y-3">
            <div className="space-y-1">
              <label className="text-caption font-medium text-fg-2">
                {t("bots.memory.personaLabel")}
              </label>
              <Textarea
                rows={4}
                value={persona}
                placeholder={t("bots.memory.personaPlaceholder")}
                onChange={(e) => setPersona(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <label className="text-caption font-medium text-fg-2">
                {t("bots.memory.memoryLabel")}
              </label>
              <Textarea
                rows={6}
                value={memory}
                placeholder={t("bots.memory.memoryPlaceholder")}
                onChange={(e) => setMemory(e.target.value)}
              />
            </div>
          </div>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            onClick={() => onOpenChange(false)}
          >
            {t("common.close")}
          </Button>
          <Button type="button" disabled={saving || loading} onClick={handleSave}>
            {saving ? t("common.saving") : t("common.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
