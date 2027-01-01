import { useCallback, useEffect, useState } from "react";
import {
  Download,
  ExternalLink,
  Github,
  Globe,
  Info,
  Loader2,
  RefreshCw,
} from "@/components/icons/phiIconSet";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useTranslation } from "react-i18next";
import { toast } from "@/lib/toast";
import { getVersion } from "@tauri-apps/api/app";
import { settingsApi } from "@/lib/api";
import type { Settings } from "@/types";
import { useUpdate } from "@/contexts/UpdateContext";
import { Badge } from "@/components/ui/badge";
import appIcon from "@/assets/icons/phi/256x256.png";
import { extractErrorMessage } from "@/utils/errorUtils";
import { getDirtySources, hasAnyDirtySource } from "@/lib/dirtyRegistry";
import {
  SIGNED_UPDATES_ENABLED,
  computeDownloadPercent,
  formatBytesToMB,
} from "@/lib/updater";

interface AboutSectionProps {
  isPortable: boolean;
  autoDownloadUpdates?: boolean;
  onAutoSave?: (updates: Partial<Settings>) => Promise<unknown> | void;
}

// 应用自身版本（getVersion，本地毫秒级、无网络）也缓存一份，纯为重挂时免去 loading 闪烁。
let appVersionCache: string | null = null;

/**
 * 设置 → 关于：版本、便携模式、在线检查/后台自动下载/安装并重启、项目链接。
 * 命令行应用的安装与升级在侧栏「应用」页。
 */
export function AboutSection({
  isPortable,
  autoDownloadUpdates,
  onAutoSave,
}: AboutSectionProps) {
  const { t } = useTranslation();
  // 惰性初始化自模块缓存：重挂时首帧即渲染上次的值，避免 loading 闪烁；首次挂载缓存
  // 为空则回退到原始初值（null / loading）。
  const [version, setVersion] = useState<string | null>(() => appVersionCache);
  const [isLoadingVersion, setIsLoadingVersion] = useState(
    () => appVersionCache === null,
  );
  const {
    hasUpdate,
    updateInfo,
    checkUpdate,
    cancelDownload,
    installUpdate,
    isChecking,
    isDownloading,
    isReadyToInstall,
    isInstalling,
    downloadStatus,
    downloadProgress,
    downloadError,
    autoDownloadEnabled,
    setAutoDownloadEnabled,
  } = useUpdate();

  const resolvedAutoDownload = autoDownloadUpdates ?? autoDownloadEnabled;
  const percent = computeDownloadPercent(downloadProgress);

  useEffect(() => {
    let active = true;
    const loadAppVersion = async () => {
      try {
        const appVersion = await getVersion();
        appVersionCache = appVersion;
        if (active) {
          setVersion(appVersion);
        }
      } catch (error) {
        console.error("[AboutSection] Failed to load app version", error);
        if (active) {
          setVersion(null);
        }
      } finally {
        if (active) {
          setIsLoadingVersion(false);
        }
      }
    };

    void loadAppVersion();
    return () => {
      active = false;
    };
  }, []);

  const handleOpenReleaseNotes = useCallback(async () => {
    try {
      const targetVersion = updateInfo?.availableVersion ?? version ?? "";
      const displayVersion = targetVersion.startsWith("v")
        ? targetVersion
        : targetVersion
          ? `v${targetVersion}`
          : "";

      if (!displayVersion) {
        await settingsApi.openExternal(
          "https://github.com/GoatGit/phi/releases",
        );
        return;
      }

      await settingsApi.openExternal(
        `https://github.com/GoatGit/phi/releases/tag/${displayVersion}`,
      );
    } catch (error) {
      console.error("[AboutSection] Failed to open release notes", error);
      toast.error(t("settings.openReleaseNotesFailed"));
    }
  }, [t, updateInfo?.availableVersion, version]);

  const handleOpenGithub = useCallback(() => {
    void settingsApi
      .openExternal("https://github.com/GoatGit/phi")
      .catch((error) => {
        console.error("[AboutSection] Failed to open GitHub", error);
        toast.error(t("settings.openReleaseNotesFailed"));
      });
  }, [t]);

  const handleOpenWebsite = useCallback(() => {
    void settingsApi.openExternal("https://usephi.dev").catch((error) => {
      console.error("[AboutSection] Failed to open website", error);
      toast.error(t("settings.openReleaseNotesFailed"));
    });
  }, [t]);

  const handleOpenFeedback = useCallback(() => {
    void settingsApi
      .openExternal("https://github.com/GoatGit/phi/issues")
      .catch((error) => {
        console.error("[AboutSection] Failed to open feedback", error);
        toast.error(t("settings.openReleaseNotesFailed"));
      });
  }, [t]);

  const handleToggleAutoDownload = useCallback(
    (checked: boolean) => {
      setAutoDownloadEnabled(checked);
      if (onAutoSave) {
        void onAutoSave({ autoDownloadUpdates: checked });
      }
    },
    [onAutoSave, setAutoDownloadEnabled],
  );

  const handleCheckUpdate = useCallback(async () => {
    if (!SIGNED_UPDATES_ENABLED) {
      try {
        await settingsApi.checkUpdates();
      } catch (error) {
        toast.error(t("settings.checkUpdateFailed"), {
          description: extractErrorMessage(error),
        });
      }
      return;
    }

    if (hasUpdate) {
      if (isPortable) {
        // 便携版无法原地替换可执行文件，仅在用户主动点击时打开手动下载页
        try {
          await settingsApi.checkUpdates();
        } catch (error) {
          console.error("[AboutSection] Portable update failed", error);
          toast.error(t("settings.checkUpdateFailed"), {
            description: extractErrorMessage(error) || undefined,
            closeButton: true,
          });
        }
        return;
      }

      try {
        if (hasAnyDirtySource()) {
          const sources = getDirtySources().join("、");
          const ok = window.confirm(
            `当前仍有未保存或未发送的内容（${sources}），确定立即更新并重启吗？`,
          );
          if (!ok) return;
        }
        const installed = await installUpdate();
        if (!installed) {
          toast.success(t("settings.upToDate"), { closeButton: true });
        }
      } catch (error) {
        console.error("[AboutSection] Update failed", error);
        toast.error(t("settings.updateFailed"), {
          description: extractErrorMessage(error) || undefined,
          closeButton: true,
        });
      }
      return;
    }

    try {
      const available = await checkUpdate();
      if (!available) {
        toast.success(t("settings.upToDate"), { closeButton: true });
      }
    } catch (error) {
      console.error("[AboutSection] Check update failed", error);
      toast.error(t("settings.checkUpdateFailed"), {
        description: extractErrorMessage(error) || undefined,
        closeButton: true,
      });
    }
  }, [checkUpdate, hasUpdate, installUpdate, isPortable, t]);

  const displayVersion = version ?? t("common.unknown");
  const buttonDisabled = isChecking || isDownloading || isInstalling;

  return (
    <div className="divide-y divide-border overflow-hidden rounded-panel border border-border bg-surface">
      <div className="flex flex-wrap items-center gap-4 px-5 py-4">
        <img src={appIcon} alt="" className="h-10 w-10 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="text-title text-fg-1">PHI</div>
          <div className="flex flex-wrap items-center gap-2 text-caption text-fg-2">
            {isLoadingVersion ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <span className="tabular-nums">{`${t("common.version")} V${displayVersion}`}</span>
            )}
            {isPortable && (
              <Badge
                variant="secondary"
                className="gap-1 px-1.5 py-0 text-badge"
              >
                <Info className="h-3 w-3" />
                {t("settings.portableMode")}
              </Badge>
            )}
          </div>
        </div>
        <Button
          type="button"
          variant={hasUpdate ? "solid" : "neutral"}
          size="regular"
          onClick={handleCheckUpdate}
          disabled={buttonDisabled}
        >
          {isInstalling ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t("settings.updating")}
            </>
          ) : isDownloading ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {percent !== null
                ? t("settings.downloadingPercent", { percent })
                : t("settings.downloading")}
            </>
          ) : hasUpdate && isPortable ? (
            <>
              <ExternalLink className="h-3.5 w-3.5" />
              {t("settings.manualDownload")}
            </>
          ) : hasUpdate && isReadyToInstall ? (
            <>
              <Download className="h-3.5 w-3.5" />
              {t("settings.restartToUpdate", {
                version: updateInfo?.availableVersion ?? "",
              })}
            </>
          ) : hasUpdate ? (
            <>
              <Download className="h-3.5 w-3.5" />
              {t("settings.updateTo", {
                version: updateInfo?.availableVersion ?? "",
              })}
            </>
          ) : isChecking ? (
            <>
              <RefreshCw className="h-3.5 w-3.5 animate-spin" />
              {t("settings.checking")}
            </>
          ) : (
            <>
              <RefreshCw className="h-3.5 w-3.5" />
              {t("settings.checkForUpdates")}
            </>
          )}
        </Button>
      </div>

      {hasUpdate && updateInfo && (
        <div className="space-y-2 px-5 py-4 text-body">
          <p className="font-medium text-fg-1">
            {t("settings.updateAvailable", {
              version: updateInfo.availableVersion,
            })}
          </p>
          {updateInfo.notes && (
            <p className="line-clamp-3 text-fg-2">{updateInfo.notes}</p>
          )}
          {isDownloading && (
            <div className="space-y-1.5 pt-1">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-subtle">
                <div
                  className={`h-full rounded-full bg-action transition-all duration-200 ${
                    percent === null ? "w-1/3 animate-pulse" : ""
                  }`}
                  style={
                    percent === null ? undefined : { width: `${percent}%` }
                  }
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                {downloadProgress ? (
                  <p className="text-caption tabular-nums text-fg-2">
                    {formatBytesToMB(downloadProgress.downloaded)} MB
                    {downloadProgress.total
                      ? ` / ${formatBytesToMB(downloadProgress.total)} MB`
                      : ""}
                  </p>
                ) : (
                  <span />
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="compact"
                  onClick={() => void cancelDownload()}
                >
                  {t("common.cancel", { defaultValue: "取消" })}
                </Button>
              </div>
            </div>
          )}
          {isReadyToInstall && !isPortable && (
            <p className="text-caption text-success-text">
              {t("settings.updateReadyHint")}
            </p>
          )}
          {downloadStatus === "error" && downloadError && (
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-caption text-danger-text">{downloadError}</p>
              {downloadError.includes("请重启应用") && (
                <Button
                  type="button"
                  variant="outline"
                  size="compact"
                  onClick={() => {
                    void settingsApi.restart().catch((err) => {
                      toast.error(t("settings.restartFailed"), {
                        description: extractErrorMessage(err) || undefined,
                      });
                    });
                  }}
                >
                  {t("settings.restartNow", { defaultValue: "立即重启" })}
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {!isPortable && (
        <div className="flex items-center justify-between gap-4 px-5 py-3.5">
          <div className="min-w-0">
            <div className="text-body text-fg-1">
              {t("settings.autoDownloadUpdates")}
            </div>
            <p className="text-caption text-fg-2">
              {t("settings.autoDownloadUpdatesHint")}
            </p>
          </div>
          <Switch
            checked={resolvedAutoDownload}
            onCheckedChange={handleToggleAutoDownload}
            aria-label={t("settings.autoDownloadUpdates")}
          />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 px-5 py-4">
        <Button
          type="button"
          variant="neutral"
          size="compact"
          onClick={handleOpenGithub}
        >
          <Github className="h-3.5 w-3.5" />
          {t("settings.github")}
        </Button>
        <Button
          type="button"
          variant="neutral"
          size="compact"
          onClick={handleOpenWebsite}
        >
          <Globe className="h-3.5 w-3.5" />
          {t("settings.officialWebsite")}
        </Button>
        <Button
          type="button"
          variant="neutral"
          size="compact"
          onClick={handleOpenReleaseNotes}
        >
          <ExternalLink className="h-3.5 w-3.5" />
          {t("settings.releaseNotes")}
        </Button>
        <Button
          type="button"
          variant="neutral"
          size="compact"
          onClick={handleOpenFeedback}
        >
          <ExternalLink className="h-3.5 w-3.5" />
          {t("settings.feedbackRoadmap", { defaultValue: "路线图 / 社区反馈" })}
        </Button>
      </div>
    </div>
  );
}
