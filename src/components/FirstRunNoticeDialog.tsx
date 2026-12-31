import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { getVersion } from "@tauri-apps/api/app";
import { ShieldCheck, Users } from "@/components/icons/phiIconSet";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useSettingsQuery } from "@/lib/query";
import { settingsApi } from "@/lib/api";
import { markSeen } from "@/lib/whatsNew";

/** 一条「会发生什么」：图标 + 一句结论 + 一句解释 */
function NoticePoint({
  icon,
  title,
  body,
}: {
  icon: ReactNode;
  title: string;
  body: string;
}) {
  return (
    <div className="flex items-start gap-3 rounded-panel bg-subtle px-3.5 py-3">
      <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-control bg-surface text-fg-3">
        {icon}
      </span>
      <div className="min-w-0 space-y-0.5">
        <p className="text-strong text-fg-1">{title}</p>
        <p className="text-body leading-relaxed text-fg-2">{body}</p>
      </div>
    </div>
  );
}

/** 首次运行欢迎提示：仅当后端启动阶段保留 firstRunNoticeConfirmed 为空时弹出。 */
type DetectedTool = "claude" | "codex" | "gemini";
export function FirstRunNoticeDialog({
  onOpenTool,
}: {
  onOpenTool?: (tool: DetectedTool) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [scan, setScan] = useState<"idle" | "loading" | "failed" | "ready">(
    "idle",
  );
  const [tools, setTools] = useState<
    Awaited<ReturnType<typeof settingsApi.getToolVersions>>
  >([]);
  const [checking, setChecking] = useState(false);
  type LoginState = Awaited<ReturnType<typeof settingsApi.getCliLoginState>>;
  const [login, setLogin] = useState<Record<string, LoginState>>({});
  const supported = tools.flatMap(
    ({ name, version, installed_but_broken }): Array<"claude" | "codex"> =>
      version &&
      !installed_but_broken &&
      (name === "claude" || name === "codex")
        ? [name]
        : [],
  );
  const checkingRef = useRef(false);
  const scanSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scanSeqRef.current += 1;
    };
  }, []);
  async function checkLogin() {
    if (checkingRef.current) return;
    checkingRef.current = true;
    const seq = ++scanSeqRef.current;
    setChecking(true);
    setLogin({});
    try {
      const entries = await Promise.all(
        supported.map(async (name) => {
          try {
            return [name, await settingsApi.getCliLoginState(name)] as const;
          } catch (error) {
            console.warn("[FirstRunNoticeDialog] login probe failed", {
              name,
              error: String(error),
            });
            return [name, "unknown"] as const;
          }
        }),
      );
      if (mountedRef.current && seq === scanSeqRef.current) {
        setLogin(Object.fromEntries(entries));
      }
    } finally {
      checkingRef.current = false;
      if (mountedRef.current && seq === scanSeqRef.current) {
        setChecking(false);
      }
    }
  }
  async function detect() {
    const seq = ++scanSeqRef.current;
    setLogin({});
    setScan("loading");
    try {
      const versions = await settingsApi.getToolVersions([
        "claude",
        "codex",
        "gemini",
      ]);
      if (mountedRef.current && seq === scanSeqRef.current) {
        setTools(versions);
        setScan("ready");
      }
    } catch (error) {
      console.warn("[FirstRunNoticeDialog] tool detection failed", {
        error: String(error),
      });
      if (mountedRef.current && seq === scanSeqRef.current) {
        setScan("failed");
      }
    }
  }
  const { data: settings } = useSettingsQuery();

  // 后端启动时已经决定好要不要弹：条件不满足的话字段会立即被写成 true，
  // 所以前端这里只需要判空即可——与其他既有确认标记的模式一致。
  const isOpen = settings != null && settings.firstRunNoticeConfirmed !== true;

  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const handleAcknowledge = async (tool?: DetectedTool) => {
    if (!settings || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setSaveFailed(false);
    try {
      // 新装用户看的就是新界面、新版本，「界面改版了」弹窗和更新摘要一并记成已看过
      const version = await getVersion().catch(() => undefined);
      await settingsApi.save({
        ...settings,
        firstRunNoticeConfirmed: true,
        newLayoutNoticeConfirmed: true,
        whatsNewSeenVersion: markSeen(settings.whatsNewSeenVersion, version),
      });
      await queryClient.invalidateQueries({ queryKey: ["settings"] });
      if (tool) onOpenTool?.(tool);
    } catch (error) {
      console.error("Failed to save firstRunNoticeConfirmed:", error);
      if (mountedRef.current) setSaveFailed(true);
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) void handleAcknowledge();
      }}
    >
      <DialogContent
        className="max-h-[90vh] max-w-md overflow-y-auto"
        zIndex="top"
      >
        <DialogHeader>
          <DialogTitle>{t("firstRunNotice.title")}</DialogTitle>
          <DialogDescription className="leading-relaxed">
            {t("firstRunNotice.lead")}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2 px-6 pb-5 pt-1">
          <NoticePoint
            icon={<Users className="h-4 w-4" />}
            title={t("firstRunNotice.botsTitle")}
            body={t("firstRunNotice.botsBody")}
          />
          <NoticePoint
            icon={<ShieldCheck className="h-4 w-4" />}
            title={t("firstRunNotice.keepTitle")}
            body={t("firstRunNotice.keepBody")}
          />
        </div>
        <div className="space-y-2 px-6 pb-2 text-caption text-fg-2">
          <p>{t("firstSteps.path")}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={checking || scan === "loading"}
            onClick={() => void detect()}
          >
            {t(scan === "loading" ? "firstSteps.loading" : "firstSteps.scan")}
          </Button>
          <p className="text-fg-3">{t("firstSteps.scope")}</p>
          <div aria-live="polite">
            {scan === "failed" && <p role="alert">{t("firstSteps.failed")}</p>}
            {scan === "ready" && (
              <>
                {tools.map((tool) => (
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 border-b border-border py-1.5 last:border-0"
                    key={tool.name}
                  >
                    <strong className="text-fg-1">
                      {tool.name === "claude"
                        ? "Claude Code"
                        : tool.name === "codex"
                          ? "Codex"
                          : "Gemini"}
                    </strong>
                    {tool.version && !tool.installed_but_broken && (
                      <span className="ml-auto rounded-panel bg-subtle px-1.5 py-0.5">
                        {t(
                          `firstSteps.${login[tool.name] ?? (tool.name === "gemini" ? "manual" : "unchecked")}`,
                        )}
                      </span>
                    )}
                    <span className="min-w-0 break-all text-right">
                      {tool.installed_but_broken
                        ? t("firstSteps.broken")
                        : tool.version || t("firstSteps.absent")}
                    </span>
                    {onOpenTool &&
                      ["claude", "codex", "gemini"].includes(tool.name) && (
                        <Button
                          type="button"
                          size="compact"
                          variant="outline"
                          disabled={saving || checking}
                          onClick={() =>
                            void handleAcknowledge(tool.name as DetectedTool)
                          }
                        >
                          {t(
                            !tool.version || tool.installed_but_broken
                              ? "firstSteps.setupTool"
                              : login[tool.name] === "signedIn"
                                ? "firstSteps.openTool"
                                : "firstSteps.verifyTool",
                            { tool: tool.name },
                          )}
                        </Button>
                      )}
                  </div>
                ))}
                {Object.values(login).includes("signedIn") && (
                  <p>{t("firstSteps.notTested")}</p>
                )}
                {supported.length > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="my-1"
                    disabled={checking}
                    onClick={() => void checkLogin()}
                  >
                    {t(
                      checking ? "firstSteps.loading" : "firstSteps.checkLogin",
                    )}
                  </Button>
                )}
                <p>
                  {t(
                    tools.some(
                      (tool) => tool.version && !tool.installed_but_broken,
                    )
                      ? "firstSteps.ready"
                      : "firstSteps.install",
                  )}
                </p>
              </>
            )}
          </div>
        </div>
        {saveFailed && (
          <p role="alert" className="text-caption text-danger-text">
            {t("firstRunNotice.saveFailed")}
          </p>
        )}
        <DialogFooter>
          <Button disabled={saving} onClick={() => void handleAcknowledge()}>
            {t("firstRunNotice.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
