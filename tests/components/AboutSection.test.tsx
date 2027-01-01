import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AboutSection } from "@/components/settings/AboutSection";
import { toast } from "@/lib/toast";

const mockCheckUpdate = vi.fn();
const mockInstallUpdate = vi.fn();
const mockSetAutoDownloadEnabled = vi.fn();
const mockCheckUpdatesFallback = vi.fn();
const mockOpenExternal = vi.fn();

const mockUpdateState = {
  hasUpdate: false,
  updateInfo: null as null | {
    currentVersion: string;
    availableVersion: string;
    notes?: string;
    isDownloaded?: boolean;
  },
  isChecking: false,
  error: null as string | null,
  downloadStatus: "idle" as
    | "idle"
    | "checking"
    | "available"
    | "downloading"
    | "ready"
    | "installing"
    | "error",
  downloadProgress: null as null | { downloaded: number; total: number | null },
  downloadError: null as string | null,
  isDownloading: false,
  isReadyToInstall: false,
  isInstalling: false,
  isPortable: false,
  autoDownloadEnabled: true,
  isDismissed: false,
  dismissUpdate: vi.fn(),
  checkUpdate: mockCheckUpdate,
  downloadUpdate: vi.fn(),
  cancelDownload: vi.fn(),
  installUpdate: mockInstallUpdate,
  setAutoDownloadEnabled: mockSetAutoDownloadEnabled,
  resetDismiss: vi.fn(),
};

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn().mockResolvedValue("2.0.1"),
}));

vi.mock("@/contexts/UpdateContext", () => ({
  useUpdate: () => mockUpdateState,
}));

vi.mock("@/lib/api", () => ({
  settingsApi: {
    checkUpdates: (...args: unknown[]) => mockCheckUpdatesFallback(...args),
    openExternal: (...args: unknown[]) => mockOpenExternal(...args),
  },
}));

vi.mock("@/lib/toast", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

describe("AboutSection", () => {
  beforeEach(() => {
    Object.assign(mockUpdateState, {
      hasUpdate: false,
      updateInfo: null,
      isChecking: false,
      error: null,
      downloadStatus: "idle",
      downloadProgress: null,
      downloadError: null,
      isDownloading: false,
      isReadyToInstall: false,
      isInstalling: false,
      isPortable: false,
      autoDownloadEnabled: true,
    });
    mockCheckUpdate.mockReset();
    mockInstallUpdate.mockReset();
    mockSetAutoDownloadEnabled.mockReset();
    mockCheckUpdatesFallback.mockReset();
    mockOpenExternal.mockReset();
    vi.mocked(toast.success).mockReset();
    vi.mocked(toast.error).mockReset();
  });

  it("checks for updates in-app instead of opening GitHub", async () => {
    mockCheckUpdate.mockResolvedValueOnce(false);
    render(<AboutSection isPortable={false} />);

    fireEvent.click(
      screen.getByRole("button", { name: "settings.checkForUpdates" }),
    );

    await waitFor(() => {
      expect(mockCheckUpdate).toHaveBeenCalledTimes(1);
    });
    expect(mockCheckUpdatesFallback).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith("settings.upToDate", {
      closeButton: true,
    });
  });

  it("shows download progress when background downloading", () => {
    Object.assign(mockUpdateState, {
      hasUpdate: true,
      updateInfo: {
        currentVersion: "2.0.1",
        availableVersion: "2.1.0",
        notes: "Bug fixes",
      },
      downloadStatus: "downloading",
      isDownloading: true,
      downloadProgress: {
        downloaded: 5 * 1024 * 1024,
        total: 10 * 1024 * 1024,
      },
    });

    render(<AboutSection isPortable={false} />);

    const btn = screen.getByRole("button", {
      name: "settings.downloadingPercent",
    });
    expect(btn).toBeDisabled();
    expect(screen.getByText("5.0 MB / 10.0 MB")).toBeInTheDocument();
  });

  it("restarts to install directly when background download is ready", async () => {
    Object.assign(mockUpdateState, {
      hasUpdate: true,
      updateInfo: {
        currentVersion: "2.0.1",
        availableVersion: "2.1.0",
        isDownloaded: true,
      },
      downloadStatus: "ready",
      isReadyToInstall: true,
    });
    mockInstallUpdate.mockResolvedValueOnce(true);

    render(<AboutSection isPortable={false} />);

    expect(screen.getByText("settings.updateReadyHint")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "settings.restartToUpdate" }),
    );

    await waitFor(() => {
      expect(mockInstallUpdate).toHaveBeenCalledTimes(1);
    });
    expect(mockCheckUpdatesFallback).not.toHaveBeenCalled();
  });

  it("shows error toast on install failure without redirecting to GitHub", async () => {
    Object.assign(mockUpdateState, {
      hasUpdate: true,
      updateInfo: {
        currentVersion: "2.0.1",
        availableVersion: "2.1.0",
      },
      downloadStatus: "error",
      downloadError: "network timeout",
    });
    mockInstallUpdate.mockRejectedValueOnce(new Error("network timeout"));

    render(<AboutSection isPortable={false} />);

    expect(screen.getByText("network timeout")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "settings.updateTo" }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("settings.updateFailed", {
        description: "network timeout",
        closeButton: true,
      });
    });
    expect(mockCheckUpdatesFallback).not.toHaveBeenCalled();
  });

  it("toggles background auto-download setting and saves it", () => {
    const onAutoSave = vi.fn();
    render(
      <AboutSection
        isPortable={false}
        autoDownloadUpdates={true}
        onAutoSave={onAutoSave}
      />,
    );

    fireEvent.click(
      screen.getByRole("switch", { name: "settings.autoDownloadUpdates" }),
    );

    expect(mockSetAutoDownloadEnabled).toHaveBeenCalledWith(false);
    expect(onAutoSave).toHaveBeenCalledWith({ autoDownloadUpdates: false });
  });

  it("hides auto-download toggle and shows manual download in portable mode", async () => {
    Object.assign(mockUpdateState, {
      hasUpdate: true,
      updateInfo: {
        currentVersion: "2.0.1",
        availableVersion: "2.1.0",
      },
    });
    mockCheckUpdatesFallback.mockResolvedValueOnce(undefined);

    render(<AboutSection isPortable={true} />);

    expect(
      screen.queryByRole("switch", { name: "settings.autoDownloadUpdates" }),
    ).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "settings.manualDownload" }),
    );
    await waitFor(() => {
      expect(mockCheckUpdatesFallback).toHaveBeenCalledTimes(1);
    });
    expect(mockInstallUpdate).not.toHaveBeenCalled();
  });
});
