import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { UpdateProvider, useUpdate } from "@/contexts/UpdateContext";
import { toast } from "@/lib/toast";
import { UPDATE_STATE_CHANGED_EVENT } from "@/lib/updater";

const mockInvoke = vi.fn();
const mockIsTauri = vi.fn(() => true);
let stateEventHandler:
  | ((event: { payload: Record<string, unknown> }) => void)
  | null = null;

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => mockIsTauri(),
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(
    async (
      event: string,
      handler: (event: { payload: Record<string, unknown> }) => void,
    ) => {
      if (event === UPDATE_STATE_CHANGED_EVENT) {
        stateEventHandler = handler;
      }
      return () => {
        if (event === UPDATE_STATE_CHANGED_EVENT) {
          stateEventHandler = null;
        }
      };
    },
  ),
}));

vi.mock("@/lib/toast", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

function StateProbe() {
  const {
    hasUpdate,
    updateInfo,
    downloadStatus,
    isReadyToInstall,
    isPortable,
    autoDownloadEnabled,
  } = useUpdate();
  return (
    <div>
      <span data-testid="hasUpdate">{String(hasUpdate)}</span>
      <span data-testid="version">{updateInfo?.availableVersion ?? ""}</span>
      <span data-testid="status">{downloadStatus}</span>
      <span data-testid="ready">{String(isReadyToInstall)}</span>
      <span data-testid="portable">{String(isPortable)}</span>
      <span data-testid="autoDownload">{String(autoDownloadEnabled)}</span>
    </div>
  );
}

describe("UpdateProvider", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.clear();
    stateEventHandler = null;
    mockIsTauri.mockReturnValue(true);
    mockInvoke.mockReset();
    vi.mocked(toast.info).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("checks update at startup and auto-downloads in background when enabled", async () => {
    const updateInfo = {
      currentVersion: "2.0.1",
      availableVersion: "2.1.0",
      notes: "New release",
      isDownloaded: false,
    };
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "is_portable_mode") return false;
      if (cmd === "get_settings") return { autoDownloadUpdates: true };
      if (cmd === "get_app_update_state") {
        return {
          status: "idle",
          version: null,
          downloaded: 0,
          total: null,
          error: null,
        };
      }
      if (cmd === "check_app_update") return updateInfo;
      if (cmd === "download_app_update") {
        return { ...updateInfo, isDownloaded: true };
      }
      return null;
    });

    render(
      <UpdateProvider>
        <StateProbe />
      </UpdateProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    await waitFor(() => {
      expect(screen.getByTestId("hasUpdate").textContent).toBe("true");
      expect(screen.getByTestId("version").textContent).toBe("2.1.0");
      expect(screen.getByTestId("ready").textContent).toBe("true");
    });

    expect(mockInvoke).toHaveBeenCalledWith("download_app_update", {
      expectedVersion: "2.1.0",
    });
  });

  it("does not auto-download when autoDownloadUpdates is false", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "is_portable_mode") return false;
      if (cmd === "get_settings") return { autoDownloadUpdates: false };
      if (cmd === "get_app_update_state") {
        return {
          status: "idle",
          version: null,
          downloaded: 0,
          total: null,
          error: null,
        };
      }
      if (cmd === "check_app_update") {
        return {
          currentVersion: "2.0.1",
          availableVersion: "2.1.0",
          isDownloaded: false,
        };
      }
      return null;
    });

    render(
      <UpdateProvider>
        <StateProbe />
      </UpdateProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    await waitFor(() => {
      expect(screen.getByTestId("hasUpdate").textContent).toBe("true");
      expect(screen.getByTestId("status").textContent).toBe("available");
    });
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "download_app_update",
      expect.anything(),
    );
  });

  it("does not auto-download in portable mode", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "is_portable_mode") return true;
      if (cmd === "get_settings") return { autoDownloadUpdates: true };
      if (cmd === "get_app_update_state") {
        return {
          status: "idle",
          version: null,
          downloaded: 0,
          total: null,
          error: null,
        };
      }
      if (cmd === "check_app_update") {
        return {
          currentVersion: "2.0.1",
          availableVersion: "2.1.0",
          isDownloaded: false,
        };
      }
      return null;
    });

    render(
      <UpdateProvider>
        <StateProbe />
      </UpdateProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    await waitFor(() => {
      expect(screen.getByTestId("portable").textContent).toBe("true");
      expect(screen.getByTestId("hasUpdate").textContent).toBe("true");
    });
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "download_app_update",
      expect.anything(),
    );
  });

  it("updates state and notifies once when backend emits ready snapshot", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "is_portable_mode") return false;
      if (cmd === "get_settings") return { autoDownloadUpdates: false };
      if (cmd === "get_app_update_state") {
        return {
          status: "idle",
          version: null,
          downloaded: 0,
          total: null,
          error: null,
        };
      }
      if (cmd === "check_app_update") return null;
      return null;
    });

    render(
      <UpdateProvider>
        <StateProbe />
      </UpdateProvider>,
    );

    await waitFor(() => {
      expect(stateEventHandler).not.toBeNull();
    });

    await act(async () => {
      stateEventHandler?.({
        payload: {
          status: "ready",
          version: "2.1.0",
          downloaded: 1024,
          total: 1024,
          error: null,
        },
      });
      stateEventHandler?.({
        payload: {
          status: "ready",
          version: "2.1.0",
          downloaded: 1024,
          total: 1024,
          error: null,
        },
      });
    });

    expect(screen.getByTestId("ready").textContent).toBe("true");
    expect(toast.info).toHaveBeenCalledTimes(1);
  });
});
