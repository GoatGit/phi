import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";

/** 已启用签名校验的应用内在线更新通道。 */
export const SIGNED_UPDATES_ENABLED = true;

/** 与后端 `src-tauri/src/commands/settings.rs` 共享的事件名常量。 */
export const UPDATE_DOWNLOAD_PROGRESS_EVENT = "update-download-progress";
export const UPDATE_STATE_CHANGED_EVENT = "update-state-changed";

export type UpdateChannel = "stable" | "beta";

export type UpdateDownloadStatus =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "installing"
  | "error";

export interface UpdateInfo {
  currentVersion: string;
  availableVersion: string;
  notes?: string | null;
  pubDate?: string | null;
  isDownloaded?: boolean;
}

export interface UpdateDownloadProgress {
  downloaded: number;
  total: number | null;
}

export interface UpdateStateSnapshot {
  status: UpdateDownloadStatus;
  version: string | null;
  downloaded: number;
  total: number | null;
  error: string | null;
}

export interface CheckOptions {
  timeout?: number;
  channel?: UpdateChannel;
}

export async function getCurrentVersion(): Promise<string> {
  try {
    return await getVersion();
  } catch {
    return "";
  }
}

export async function checkForUpdate(
  opts: CheckOptions = {},
): Promise<
  | { status: "up-to-date" | "disabled" }
  | { status: "available"; info: UpdateInfo }
> {
  if (!SIGNED_UPDATES_ENABLED) return { status: "disabled" };

  const info = await invoke<UpdateInfo | null>(
    "check_app_update",
    opts.timeout ? { timeoutMs: opts.timeout } : undefined,
  );
  if (!info) {
    return { status: "up-to-date" };
  }

  return { status: "available", info };
}

export async function downloadAppUpdate(
  expectedVersion?: string,
): Promise<UpdateInfo | null> {
  if (!SIGNED_UPDATES_ENABLED) return null;
  return await invoke<UpdateInfo | null>("download_app_update", {
    expectedVersion: expectedVersion ?? null,
  });
}

export async function cancelAppUpdate(): Promise<boolean> {
  return await invoke<boolean>("cancel_app_update");
}

export async function getAppUpdateState(): Promise<UpdateStateSnapshot> {
  return await invoke<UpdateStateSnapshot>("get_app_update_state");
}

export function formatBytesToMB(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1);
}

export function computeDownloadPercent(
  progress: UpdateDownloadProgress | null,
): number | null {
  if (!progress || !progress.total || progress.total <= 0) return null;
  return Math.min(
    100,
    Math.round((progress.downloaded / progress.total) * 100),
  );
}
