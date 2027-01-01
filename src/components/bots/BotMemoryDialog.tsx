import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, Folder, Globe } from "@/components/icons/phiIconSet";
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
import { Textarea } from "@/components/ui/textarea";
import { botsApi, type BotDualMemory } from "@/lib/api/bots";
import { formatRemotePeerError, netApi } from "@/lib/api/net";
import { cn } from "@/lib/utils";

const DEFAULT_INJECT_LIMIT = 4000;

interface BotMemoryDialogProps {
  open: boolean;
  botId: string;
  botName: string;
  workspaceRoot: string | null;
  nodeId?: string | null;
  onOpenChange: (open: boolean) => void;
}

export function BotMemoryDialog({
  open,
  botId,
  botName,
  workspaceRoot,
  nodeId = null,
  onOpenChange,
}: BotMemoryDialogProps) {
  const { t } = useTranslation();
  const [scope, setScope] = useState<"global" | "workspace">("global");
  const [data, setData] = useState<BotDualMemory | null>(null);
  // 双层草稿独立保存，切换页签绝不静默丢弃未保存编辑
  const [globalPersona, setGlobalPersona] = useState("");
  const [globalMemory, setGlobalMemory] = useState("");
  const [workspacePersona, setWorkspacePersona] = useState("");
  const [workspaceMemory, setWorkspaceMemory] = useState("");
  const [showPersona, setShowPersona] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const sessionSeqRef = useRef(0);

  useEffect(() => {
    const seq = ++sessionSeqRef.current;
    // 切换 Bot/工作区或关闭弹窗时立即清空旧数据，严防加载失败导致跨 Bot 串写
    setData(null);
    setLoadError(null);
    setScope("global");
    setGlobalPersona("");
    setGlobalMemory("");
    setWorkspacePersona("");
    setWorkspaceMemory("");
    setShowPersona(false);
    setSaving(false);

    if (!open || !botId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const loadPromise = nodeId
      ? netApi
          .peerCall<{ memory: BotDualMemory }>(nodeId, "bot.memory.get", {
            botId,
            workspaceRoot,
          })
          .then((r) => r.memory)
      : botsApi.getMemory(botId, workspaceRoot);
    void loadPromise
      .then((res) => {
        if (sessionSeqRef.current !== seq) return;
        const gp = res?.globalPersona ?? "";
        const gm = res?.globalMemory ?? "";
        const wp = res?.workspacePersona ?? "";
        const wm = res?.workspaceMemory ?? "";
        setData({
          ...res,
          globalPersona: gp,
          globalMemory: gm,
          workspacePersona: wp,
          workspaceMemory: wm,
        });
        setGlobalPersona(gp);
        setGlobalMemory(gm);
        setWorkspacePersona(wp);
        setWorkspaceMemory(wm);
        setShowPersona(Boolean(gp.trim() || wp.trim()));
      })
      .catch((err) => {
        if (sessionSeqRef.current !== seq) return;
        const msg = formatRemotePeerError(err, "加载记忆失败");
        setLoadError(msg);
        toast.error(msg);
      })
      .finally(() => {
        if (sessionSeqRef.current === seq) setLoading(false);
      });
    return () => {
      sessionSeqRef.current += 1;
    };
  }, [open, botId, workspaceRoot, nodeId]);

  const isRemoteGlobal = Boolean(nodeId) && scope === "global";
  const globalDirty =
    !nodeId &&
    data !== null &&
    (globalPersona !== data.globalPersona ||
      globalMemory !== data.globalMemory);
  const workspaceDirty =
    data !== null &&
    Boolean(workspaceRoot) &&
    (workspacePersona !== data.workspacePersona ||
      workspaceMemory !== data.workspaceMemory);
  const hasAnyDirty = globalDirty || workspaceDirty;

  const activeMemory =
    (scope === "global" ? globalMemory : workspaceMemory) ?? "";
  const activePersona =
    (scope === "global" ? globalPersona : workspacePersona) ?? "";
  const injectLimit = data?.injectLimit ?? DEFAULT_INJECT_LIMIT;
  const memoryCharCount = Array.from(activeMemory).length;
  const personaCharCount = Array.from(activePersona).length;
  const isOverLimit = memoryCharCount > injectLimit;
  const isPersonaOverLimit = personaCharCount > injectLimit;

  const handleSave = async () => {
    if (!data || saving) return;
    const seq = sessionSeqRef.current;
    setSaving(true);
    try {
      const saveGlobal =
        !nodeId && (globalDirty || (!workspaceDirty && scope === "global"));
      const saveWorkspace =
        Boolean(workspaceRoot) &&
        (workspaceDirty || (!globalDirty && scope === "workspace"));

      if (saveGlobal) {
        const saved = nodeId
          ? (
              await netApi.peerCall<{ memory: BotDualMemory }>(
                nodeId,
                "bot.memory.save",
                {
                  botId,
                  scope: "global",
                  workspaceRoot,
                  persona: globalPersona,
                  memory: globalMemory,
                },
              )
            ).memory
          : await botsApi.saveMemory(
              botId,
              "global",
              workspaceRoot,
              globalPersona,
              globalMemory,
            );
        if (sessionSeqRef.current !== seq) return;
        const gp = saved?.globalPersona ?? "";
        const gm = saved?.globalMemory ?? "";
        setGlobalPersona(gp);
        setGlobalMemory(gm);
        setData((prev) =>
          prev
            ? {
                ...prev,
                globalPersona: gp,
                globalMemory: gm,
              }
            : { ...saved, globalPersona: gp, globalMemory: gm },
        );
      }
      if (saveWorkspace) {
        const saved = nodeId
          ? (
              await netApi.peerCall<{ memory: BotDualMemory }>(
                nodeId,
                "bot.memory.save",
                {
                  botId,
                  scope: "workspace",
                  workspaceRoot,
                  persona: workspacePersona,
                  memory: workspaceMemory,
                },
              )
            ).memory
          : await botsApi.saveMemory(
              botId,
              "workspace",
              workspaceRoot,
              workspacePersona,
              workspaceMemory,
            );
        if (sessionSeqRef.current !== seq) return;
        const wp = saved?.workspacePersona ?? "";
        const wm = saved?.workspaceMemory ?? "";
        setWorkspacePersona(wp);
        setWorkspaceMemory(wm);
        setData((prev) =>
          prev
            ? {
                ...prev,
                workspacePersona: wp,
                workspaceMemory: wm,
              }
            : { ...saved, workspacePersona: wp, workspaceMemory: wm },
        );
      }
      if (sessionSeqRef.current === seq) {
        toast.success(t("bots.memory.saved"));
      }
    } catch (err) {
      if (sessionSeqRef.current === seq) {
        toast.error(String(err));
      }
    } finally {
      if (sessionSeqRef.current === seq) {
        setSaving(false);
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[560px] overflow-hidden">
        <DialogHeader>
          <DialogTitle className="text-[16px] font-semibold tracking-tight text-fg-1">
            {t("bots.memory.title", { name: botName })}
          </DialogTitle>
          <DialogDescription className="text-caption text-fg-3">
            {t("bots.memory.subtitle")}
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="space-y-4">
          <div
            role="tablist"
            aria-label={t("bots.memory.button")}
            className="phi-glass-track flex gap-1 rounded-[14px] p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={scope === "global"}
              onClick={() => setScope("global")}
              className={cn(
                "flex flex-1 items-center justify-center gap-1.5 rounded-[10px] px-3 py-1.5 text-caption font-medium transition-all",
                scope === "global"
                  ? "phi-glass-pill text-fg-1"
                  : "text-fg-3 hover:text-fg-1",
              )}
            >
              <Globe className="h-3.5 w-3.5" />
              <span>{t("bots.memory.globalTab")}</span>
              {globalDirty && (
                <span
                  aria-hidden
                  className="h-1.5 w-1.5 rounded-full bg-action"
                />
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={scope === "workspace"}
              disabled={!workspaceRoot}
              onClick={() => {
                if (workspaceRoot) setScope("workspace");
              }}
              className={cn(
                "flex flex-1 items-center justify-center gap-1.5 rounded-[10px] px-3 py-1.5 text-caption font-medium transition-all",
                scope === "workspace"
                  ? "phi-glass-pill text-fg-1"
                  : "text-fg-3 hover:text-fg-1",
                !workspaceRoot && "cursor-not-allowed opacity-45",
              )}
            >
              <Folder className="h-3.5 w-3.5" />
              <span>{t("bots.memory.workspaceTab")}</span>
              {workspaceDirty && (
                <span
                  aria-hidden
                  className="h-1.5 w-1.5 rounded-full bg-action"
                />
              )}
            </button>
          </div>

          <p className="text-[11.5px] leading-relaxed text-fg-3">
            {scope === "global"
              ? nodeId
                ? "远端全局记忆为只读，仅工作区记忆支持远程微调。"
                : t("bots.memory.globalScopeHint")
              : workspaceRoot
                ? t("bots.memory.workspaceScopeHint")
                : t("bots.memory.workspaceNotMounted")}
          </p>

          {loading ? (
            <div className="py-10 text-center text-caption text-fg-3">
              {t("common.loading")}
            </div>
          ) : loadError && !data ? (
            <div
              role="alert"
              className="rounded-xl border border-danger bg-danger-soft px-4 py-5 text-center text-caption text-danger-text"
            >
              {loadError}
            </div>
          ) : (
            <div className="space-y-3.5">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="bot-memory-textarea"
                    className="text-caption font-medium text-fg-2"
                  >
                    {t("bots.memory.memoryLabel")}
                  </label>
                  <span
                    className={cn(
                      "font-mono text-[11px] tabular-nums",
                      isOverLimit ? "text-warning-text" : "text-fg-3",
                    )}
                  >
                    {memoryCharCount} / {injectLimit}
                  </span>
                </div>
                <Textarea
                  id="bot-memory-textarea"
                  rows={7}
                  readOnly={isRemoteGlobal}
                  value={activeMemory}
                  placeholder={t("bots.memory.memoryPlaceholder")}
                  onChange={(e) => {
                    if (isRemoteGlobal) return;
                    const val = e.target.value;
                    if (scope === "global") setGlobalMemory(val);
                    else setWorkspaceMemory(val);
                  }}
                  className="resize-none rounded-xl border-border/80 bg-subtle px-3.5 py-2.5 text-[13px] leading-relaxed focus:border-action"
                />
                {isOverLimit && (
                  <p className="text-[11px] text-warning-text">
                    {t("bots.memory.overLimitHint", { limit: injectLimit })}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <button
                  type="button"
                  aria-expanded={showPersona}
                  onClick={() => setShowPersona((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11.5px] font-medium text-fg-3 transition-colors hover:text-fg-1"
                >
                  <ChevronDown
                    className={cn(
                      "h-3.5 w-3.5 transition-transform",
                      !showPersona && "-rotate-90",
                    )}
                  />
                  <span>{t("bots.memory.advancedPersonaToggle")}</span>
                </button>
                {showPersona && (
                  <div className="space-y-1">
                    <div className="flex justify-end">
                      <span
                        className={cn(
                          "font-mono text-[10.5px] tabular-nums",
                          isPersonaOverLimit
                            ? "text-warning-text"
                            : "text-fg-3",
                        )}
                      >
                        {personaCharCount} / {injectLimit}
                      </span>
                    </div>
                    <Textarea
                      id="bot-persona-textarea"
                      rows={3}
                      readOnly={isRemoteGlobal}
                      value={activePersona}
                      placeholder={t("bots.memory.personaPlaceholder")}
                      onChange={(e) => {
                        if (isRemoteGlobal) return;
                        const val = e.target.value;
                        if (scope === "global") setGlobalPersona(val);
                        else setWorkspacePersona(val);
                      }}
                      className="resize-none rounded-xl border-border/80 bg-subtle px-3.5 py-2 text-[12.5px] leading-relaxed focus:border-action"
                    />
                    {isPersonaOverLimit && (
                      <p className="text-[11px] text-warning-text">
                        {t("bots.memory.overLimitHint", { limit: injectLimit })}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </DialogBody>

        <DialogFooter className="gap-2 border-t border-border">
          <Button
            type="button"
            variant="ghost"
            onClick={() => onOpenChange(false)}
            className="rounded-full px-4"
          >
            {t("common.close")}
          </Button>
          <Button
            type="button"
            disabled={saving || loading || !data || !hasAnyDirty}
            onClick={handleSave}
            className="phi-glass-btn-solid rounded-full px-5"
          >
            {saving ? t("common.saving") : t("common.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
