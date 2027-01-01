import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";

const invokeMock = vi.fn();
const listenMock = vi.fn<(...args: unknown[]) => Promise<() => void>>();
const onResizedMock = vi.fn<(...args: unknown[]) => Promise<() => void>>();
const listNodesMock = vi.fn();
const allRemoteBotsMock = vi.fn();
const allRemoteGroupsMock = vi.fn();
const allRemoteWorkspacesMock = vi.fn();
const stableT = (k: string, d?: string) => (typeof d === "string" ? d : k);
const stableI18n = { language: "zh" };

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  isTauri: () => true,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: unknown[]) => listenMock(...args),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    isMaximized: () => Promise.resolve(false),
    onResized: (...args: unknown[]) => onResizedMock(...args),
    minimize: () => Promise.resolve(),
    toggleMaximize: () => Promise.resolve(),
    close: () => Promise.resolve(),
  }),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: stableT, i18n: stableI18n }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

vi.mock("@/lib/api/net", () => ({
  netApi: {
    listNodes: (...args: unknown[]) => listNodesMock(...args),
    allRemoteBots: (...args: unknown[]) => allRemoteBotsMock(...args),
    allRemoteGroups: (...args: unknown[]) => allRemoteGroupsMock(...args),
    allRemoteWorkspaces: (...args: unknown[]) =>
      allRemoteWorkspacesMock(...args),
  },
}));

describe("R2: async listener/timer/unmount leaks & updater purity", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    listenMock.mockReset();
    onResizedMock.mockReset();
    listNodesMock.mockReset();
    allRemoteBotsMock.mockReset();
    allRemoteGroupsMock.mockReset();
    allRemoteWorkspacesMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("WindowControls calls unlisten if unmounted before onResized resolves", async () => {
    let resolveListen!: (fn: () => void) => void;
    const unlistenSpy = vi.fn();
    onResizedMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveListen = resolve;
        }),
    );

    const { WindowControls } = await import(
      "@/components/shell/WindowControls"
    );
    const { unmount } = render(<WindowControls />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    unmount();
    await act(async () => {
      resolveListen(unlistenSpy);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(unlistenSpy).toHaveBeenCalledTimes(1);
  });

  it("useRemoteNodes does not schedule retry timer after unmount while load is pending", async () => {
    vi.useFakeTimers();
    let resolveBots!: (v: unknown[]) => void;
    listNodesMock.mockResolvedValue([
      {
        nodeId: "n1",
        displayName: "Remote",
        brokerOrigin: "",
        pairedAt: 0,
      },
    ]);
    allRemoteBotsMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveBots = resolve;
        }),
    );
    allRemoteGroupsMock.mockResolvedValue([]);
    allRemoteWorkspacesMock.mockResolvedValue([]);

    const { useRemoteNodes } = await import("@/hooks/useRemoteNodes");
    const { unmount } = renderHook(() => useRemoteNodes(25_000));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(listNodesMock).toHaveBeenCalledTimes(1);
    unmount();

    await act(async () => {
      resolveBots([]);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(3500);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listNodesMock).toHaveBeenCalledTimes(1);
  });

  it("VoiceInputButton cancels recording and does not leak interval when unmounted mid-start", async () => {
    vi.useFakeTimers();
    let resolveStart!: () => void;
    listenMock.mockResolvedValue(() => {});
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "voice_start_recording") {
        return new Promise<void>((resolve) => {
          resolveStart = resolve;
        });
      }
      return Promise.resolve(null);
    });

    const { VoiceInputButton } = await import(
      "@/components/bots/VoiceInputButton"
    );
    const { unmount } = render(<VoiceInputButton onTranscribed={() => {}} />);
    const btn = screen.getByRole("button");
    fireEvent.click(btn);
    unmount();
    invokeMock.mockClear();

    await act(async () => {
      resolveStart();
      await vi.advanceTimersByTimeAsync(0);
    });
    const cancelCalls = invokeMock.mock.calls.filter(
      (c) => c[0] === "voice_cancel_recording",
    ).length;
    expect(cancelCalls).toBeGreaterThanOrEqual(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("useTemplateValues invokes onConfigChange only once under StrictMode", async () => {
    const { useTemplateValues } = await import(
      "@/components/providers/forms/hooks/useTemplateValues"
    );
    const onConfigChange = vi.fn();
    let latestUpdate!: (k: string, v: string) => void;
    const presetEntries = [
      {
        id: "p1",
        preset: {
          name: "Preset",
          websiteUrl: "",
          settingsConfig: { env: { ANTHROPIC_BASE_URL: "${HOST}" } },
          templateValues: {
            HOST: { label: "Host", placeholder: "", defaultValue: "a.example", editorValue: "" },
          },
        },
      },
    ];
    const initialSettings = JSON.stringify({
      env: { ANTHROPIC_BASE_URL: "a.example" },
    });

    function Probe() {
      const api = useTemplateValues({
        selectedPresetId: "p1",
        presetEntries,
        settingsConfig: initialSettings,
        onConfigChange,
      });
      latestUpdate = api.handleTemplateValueChange;
      return null;
    }

    render(
      <StrictMode>
        <Probe />
      </StrictMode>,
    );
    onConfigChange.mockClear();
    act(() => {
      latestUpdate("HOST", "b.example");
    });
    expect(onConfigChange).toHaveBeenCalledTimes(1);
  });

  it("EmbeddedConnectorCatalog cleans up deferred listen on unmount", async () => {
    let resolveListen!: (fn: () => void) => void;
    const unlistenSpy = vi.fn();
    listenMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveListen = resolve;
        }),
    );
    invokeMock.mockResolvedValue({
      items: [],
      total: 0,
      filteredTotal: 0,
      connectedCount: 0,
      categories: [],
      running: false,
    });

    const { EmbeddedConnectorCatalog } = await import(
      "@/components/connectors/EmbeddedConnectorCatalog"
    );
    const { unmount } = render(<EmbeddedConnectorCatalog />);
    unmount();
    await act(async () => {
      resolveListen(unlistenSpy);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(unlistenSpy).toHaveBeenCalledTimes(1);
  });
});
