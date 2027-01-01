import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
} from "react";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useTranslation } from "react-i18next";
import { UpdateReadyDialog } from "@/components/UpdateReadyDialog";
import type {
  UpdateDownloadProgress,
  UpdateDownloadStatus,
  UpdateInfo,
  UpdateStateSnapshot,
} from "../lib/updater";
import {
  UPDATE_STATE_CHANGED_EVENT,
  cancelAppUpdate,
  checkForUpdate,
  downloadAppUpdate,
  getAppUpdateState,
} from "../lib/updater";
import { settingsApi } from "../lib/api";
import { toast } from "../lib/toast";
import { extractErrorMessage } from "../utils/errorUtils";

const DISMISSED_VERSION_KEY = "phi:update:dismissedVersion";
const LEGACY_DISMISSED_KEY = "dismissedUpdateVersion"; // 兼容旧键
/** 启动后延迟检查更新，避免抢占首屏启动资源。 */
const AUTO_CHECK_INITIAL_DELAY_MS = 1500;
/** 应用常驻运行期间定时检查更新的间隔（4 小时）。 */
const AUTO_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
/** 后台下载完成提示的停留时长（毫秒）。 */
const READY_TOAST_DURATION_MS = 8000;
/** 唤醒或网络恢复时触发自动检查的最小冷却时间（10 分钟）。 */
const WAKE_CHECK_COOLDOWN_MS = 10 * 60 * 1000;

interface UpdateContextValue {
  // 更新状态
  hasUpdate: boolean;
  updateInfo: UpdateInfo | null;
  isChecking: boolean;
  error: string | null;

  // 后台下载与安装状态
  downloadStatus: UpdateDownloadStatus;
  downloadProgress: UpdateDownloadProgress | null;
  downloadError: string | null;
  isDownloading: boolean;
  isReadyToInstall: boolean;
  isInstalling: boolean;
  isPortable: boolean;
  autoDownloadEnabled: boolean;

  // 提示状态
  isDismissed: boolean;
  dismissUpdate: () => void;

  // 操作方法
  checkUpdate: () => Promise<boolean>;
  downloadUpdate: (version?: string) => Promise<boolean>;
  cancelDownload: () => Promise<void>;
  installUpdate: () => Promise<boolean>;
  setAutoDownloadEnabled: (enabled: boolean) => void;
  resetDismiss: () => void;
}

const UpdateContext = createContext<UpdateContextValue | undefined>(undefined);

function readDismissedVersion(): string | null {
  let dismissedVersion = localStorage.getItem(DISMISSED_VERSION_KEY);
  if (!dismissedVersion) {
    const legacy = localStorage.getItem(LEGACY_DISMISSED_KEY);
    if (legacy) {
      localStorage.setItem(DISMISSED_VERSION_KEY, legacy);
      localStorage.removeItem(LEGACY_DISMISSED_KEY);
      dismissedVersion = legacy;
    }
  }
  return dismissedVersion;
}

export function UpdateProvider({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation();

  const [hasUpdate, setHasUpdate] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [isChecking, setIsChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isDismissed, setIsDismissed] = useState(false);

  const [downloadStatus, setDownloadStatus] =
    useState<UpdateDownloadStatus>("idle");
  const [downloadProgress, setDownloadProgress] =
    useState<UpdateDownloadProgress | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [isInstalling, setIsInstalling] = useState(false);
  const [isPortable, setIsPortable] = useState(false);
  const [autoDownloadEnabled, setAutoDownloadEnabledState] = useState(true);

  const isCheckingRef = useRef(false);
  const isDownloadingRef = useRef(false);
  const isInstallingRef = useRef(false);
  const isPortableRef = useRef(false);
  const autoDownloadRef = useRef(true);
  const downloadSeqRef = useRef(0);
  const notifiedReadyVersionRef = useRef<string | null>(null);
  const installUpdateRef = useRef<() => Promise<boolean>>(async () => false);
  const lastCheckAtRef = useRef<number>(0);
  const updateInfoRef = useRef<UpdateInfo | null>(null);
  updateInfoRef.current = updateInfo;

  // 从 localStorage 读取已关闭的版本
  useEffect(() => {
    const current = updateInfo?.availableVersion;
    if (!current) return;
    setIsDismissed(readDismissedVersion() === current);
  }, [updateInfo?.availableVersion]);

  const applySnapshot = useCallback(
    (snapshot: UpdateStateSnapshot) => {
      setDownloadStatus(snapshot.status);
      if (snapshot.downloaded > 0 || snapshot.total !== null) {
        setDownloadProgress({
          downloaded: snapshot.downloaded,
          total: snapshot.total,
        });
      } else if (
        snapshot.status === "idle" ||
        snapshot.status === "available"
      ) {
        setDownloadProgress(null);
      }

      if (snapshot.status === "error") {
        setDownloadError(snapshot.error ?? null);
      } else if (
        snapshot.status === "downloading" ||
        snapshot.status === "ready" ||
        snapshot.status === "idle"
      ) {
        setDownloadError(null);
      }

      if (snapshot.status === "ready" && snapshot.version) {
        isDownloadingRef.current = false;
        setUpdateInfo((prev) =>
          prev && prev.availableVersion === snapshot.version
            ? { ...prev, isDownloaded: true }
            : prev,
        );
        if (
          notifiedReadyVersionRef.current !== snapshot.version &&
          readDismissedVersion() !== snapshot.version
        ) {
          notifiedReadyVersionRef.current = snapshot.version;
          toast.info(
            t("settings.updateReadyToast", {
              version: snapshot.version,
              defaultValue:
                "新版本 v{{version}} 已在后台下载完成，可在设置 → 关于中重启安装。",
            }),
            {
              duration: READY_TOAST_DURATION_MS,
              closeButton: true,
              action: {
                label: t("settings.restartNow", { defaultValue: "立即重启" }),
                onClick: () => {
                  void installUpdateRef.current().catch((err) => {
                    toast.error(
                      t("settings.updateFailed", {
                        defaultValue: "更新安装失败，请检查网络后重试。",
                      }),
                      { description: extractErrorMessage(err) || undefined },
                    );
                  });
                },
              },
            },
          );
        }
      } else if (snapshot.status === "downloading") {
        isDownloadingRef.current = true;
      } else if (
        snapshot.status === "error" ||
        snapshot.status === "idle" ||
        snapshot.status === "available"
      ) {
        isDownloadingRef.current = false;
      }
    },
    [t],
  );

  const downloadUpdate = useCallback(
    async (expectedVersion?: string): Promise<boolean> => {
      if (isPortableRef.current || isDownloadingRef.current) return false;
      const seq = ++downloadSeqRef.current;
      isDownloadingRef.current = true;
      setDownloadStatus("downloading");
      setDownloadError(null);

      try {
        const info = await downloadAppUpdate(expectedVersion);
        if (downloadSeqRef.current !== seq) return false;
        if (!info) {
          setHasUpdate(false);
          setUpdateInfo(null);
          setDownloadStatus("idle");
          setDownloadProgress(null);
          return false;
        }
        setHasUpdate(true);
        setUpdateInfo({ ...info, isDownloaded: true });
        setDownloadStatus("ready");
        return true;
      } catch (err) {
        if (downloadSeqRef.current !== seq) return false;
        const msg = extractErrorMessage(err) || "下载更新失败";
        console.warn("[UpdateContext] 后台下载更新失败:", err);
        setDownloadStatus("error");
        setDownloadError(msg);
        return false;
      } finally {
        if (downloadSeqRef.current === seq) {
          isDownloadingRef.current = false;
        }
      }
    },
    [],
  );

  const cancelDownload = useCallback(async () => {
    downloadSeqRef.current += 1;
    try {
      await cancelAppUpdate();
      isDownloadingRef.current = false;
      setDownloadStatus((prev) =>
        prev === "downloading" ? "available" : prev,
      );
      setDownloadProgress(null);
      setDownloadError(null);
    } catch (err) {
      console.warn("[UpdateContext] 取消下载更新失败:", err);
    }
  }, []);

  const checkUpdate = useCallback(async () => {
    if (isCheckingRef.current) return false;
    isCheckingRef.current = true;
    lastCheckAtRef.current = Date.now();
    setIsChecking(true);
    setError(null);

    try {
      const result = await checkForUpdate({ timeout: 30000 });

      if (result.status === "available") {
        setHasUpdate(true);
        setUpdateInfo(result.info);
        setIsDismissed(readDismissedVersion() === result.info.availableVersion);

        if (result.info.isDownloaded) {
          setDownloadStatus("ready");
          setDownloadError(null);
        } else if (!isDownloadingRef.current) {
          setDownloadStatus("available");
          // 检测到新版本后，若非便携版且开启了后台自动下载，则静默在后台拉取更新包
          if (!isPortableRef.current && autoDownloadRef.current) {
            void downloadUpdate(result.info.availableVersion);
          }
        }
        return true;
      }

      setHasUpdate(false);
      setUpdateInfo(null);
      setIsDismissed(false);
      setDownloadStatus("idle");
      setDownloadProgress(null);
      setDownloadError(null);
      return false;
    } catch (err) {
      console.error("检查更新失败:", err);
      setError(extractErrorMessage(err) || "检查更新失败");
      // 离线/超时失败时不要清空已知或已下载的新版本状态
      throw err;
    } finally {
      setIsChecking(false);
      isCheckingRef.current = false;
    }
  }, [downloadUpdate]);

  const dismissUpdate = useCallback(() => {
    setIsDismissed(true);
    if (updateInfo?.availableVersion) {
      localStorage.setItem(DISMISSED_VERSION_KEY, updateInfo.availableVersion);
      localStorage.removeItem(LEGACY_DISMISSED_KEY);
    }
  }, [updateInfo?.availableVersion]);

  const resetDismiss = useCallback(() => {
    setIsDismissed(false);
    localStorage.removeItem(DISMISSED_VERSION_KEY);
    localStorage.removeItem(LEGACY_DISMISSED_KEY);
  }, []);

  const installUpdate = useCallback(async () => {
    if (isPortableRef.current || isInstallingRef.current) return false;
    isInstallingRef.current = true;
    setIsInstalling(true);
    setDownloadError(null);
    resetDismiss();

    try {
      const installed = await settingsApi.installUpdateAndRestart();
      if (!installed) {
        setHasUpdate(false);
        setUpdateInfo(null);
        setDownloadStatus("idle");
        setDownloadProgress(null);
      }
      return installed;
    } catch (err) {
      const msg = extractErrorMessage(err) || "安装更新失败";
      console.error("[UpdateContext] 安装更新失败:", err);
      setDownloadStatus("error");
      setDownloadError(msg);
      throw err;
    } finally {
      isInstallingRef.current = false;
      setIsInstalling(false);
    }
  }, [resetDismiss]);
  installUpdateRef.current = installUpdate;

  const setAutoDownloadEnabled = useCallback(
    (enabled: boolean) => {
      autoDownloadRef.current = enabled;
      setAutoDownloadEnabledState(enabled);
      const current = updateInfoRef.current;
      if (
        enabled &&
        current &&
        !current.isDownloaded &&
        !isPortableRef.current &&
        !isDownloadingRef.current
      ) {
        void downloadUpdate(current.availableVersion);
      }
    },
    [downloadUpdate],
  );

  // 订阅后端更新状态事件，并在桌面端启动时与常驻期间自动检查更新
  useEffect(() => {
    if (!isTauri()) return;

    let cancelled = false;
    let unlisten: (() => void) | null = null;

    let initialTimer: ReturnType<typeof setTimeout> | null = null;
    let intervalTimer: ReturnType<typeof setInterval> | null = null;

    const bootstrap = async () => {
      try {
        const [portable, settings, snapshot] = await Promise.all([
          settingsApi.isPortable().catch(() => false),
          settingsApi.get().catch(() => null),
          getAppUpdateState().catch(() => null),
        ]);
        if (cancelled) return;
        isPortableRef.current = portable;
        setIsPortable(portable);
        const autoDownload = settings?.autoDownloadUpdates ?? true;
        autoDownloadRef.current = autoDownload;
        setAutoDownloadEnabledState(autoDownload);
        if (snapshot) {
          applySnapshot(snapshot);
        }
      } catch (err) {
        console.warn("[UpdateContext] 初始化更新状态失败:", err);
      }

      if (cancelled) return;
      try {
        const off = await listen<UpdateStateSnapshot>(
          UPDATE_STATE_CHANGED_EVENT,
          (event) => {
            if (!cancelled) {
              applySnapshot(event.payload);
            }
          },
        );
        if (cancelled) {
          off();
          return;
        }
        unlisten = off;
      } catch (err) {
        console.warn("[UpdateContext] 订阅更新状态事件失败:", err);
      }

      if (cancelled) return;
      initialTimer = setTimeout(() => {
        if (!cancelled) {
          checkUpdate().catch((err) => {
            console.warn("[UpdateContext] 启动自动检查更新失败:", err);
          });
        }
      }, AUTO_CHECK_INITIAL_DELAY_MS);

      intervalTimer = setInterval(() => {
        if (!cancelled) {
          checkUpdate().catch((err) => {
            console.warn("[UpdateContext] 定时检查更新失败:", err);
          });
        }
      }, AUTO_CHECK_INTERVAL_MS);
    };

    const maybeCheckOnWake = () => {
      if (cancelled || document.visibilityState === "hidden") return;
      if (Date.now() - lastCheckAtRef.current < WAKE_CHECK_COOLDOWN_MS) return;
      checkUpdate().catch((err) => {
        console.warn("[UpdateContext] 唤醒检查更新失败:", err);
      });
    };
    window.addEventListener("online", maybeCheckOnWake);
    document.addEventListener("visibilitychange", maybeCheckOnWake);

    void bootstrap();

    return () => {
      cancelled = true;
      window.removeEventListener("online", maybeCheckOnWake);
      document.removeEventListener("visibilitychange", maybeCheckOnWake);
      if (initialTimer) clearTimeout(initialTimer);
      if (intervalTimer) clearInterval(intervalTimer);
      unlisten?.();
    };
  }, [applySnapshot, checkUpdate]);

  const isDownloading = downloadStatus === "downloading";
  const isReadyToInstall = downloadStatus === "ready";

  const value: UpdateContextValue = {
    hasUpdate,
    updateInfo,
    isChecking,
    error,
    downloadStatus,
    downloadProgress,
    downloadError,
    isDownloading,
    isReadyToInstall,
    isInstalling,
    isPortable,
    autoDownloadEnabled,
    isDismissed,
    dismissUpdate,
    checkUpdate,
    downloadUpdate,
    cancelDownload,
    installUpdate,
    setAutoDownloadEnabled,
    resetDismiss,
  };

  return (
    <UpdateContext.Provider value={value}>
      {children}
      <UpdateReadyDialog />
    </UpdateContext.Provider>
  );
}

export function useUpdate() {
  const context = useContext(UpdateContext);
  if (!context) {
    throw new Error("useUpdate must be used within UpdateProvider");
  }
  return context;
}
