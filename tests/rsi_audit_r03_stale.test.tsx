import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const invokeMock = vi.fn();
const readFileMock = vi.fn();
const agentMemoryMock = vi.fn();
const getModelsDevSyncConfigMock = vi.fn();
const stableT = (k: string, d?: string) => (typeof d === "string" ? d : k);
const stableI18n = { language: "zh" };

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  isTauri: () => true,
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: stableT, i18n: stableI18n }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

vi.mock("@/lib/api/workspace", () => ({
  workspaceApi: {
    readFile: (...args: unknown[]) => readFileMock(...args),
    writeFile: vi.fn(() => Promise.resolve()),
    listDailyMemoryFiles: vi.fn(() => Promise.resolve([])),
    readDailyMemoryFile: vi.fn(() => Promise.resolve("")),
  },
}));

vi.mock("@/lib/api/superAgent", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/api/superAgent")>();
  return {
    ...mod,
    superAgentApi: {
      ...mod.superAgentApi,
      agentMemory: (...args: unknown[]) => agentMemoryMock(...args),
      saveAgentMemory: vi.fn(() => Promise.resolve()),
    },
  };
});

vi.mock("@/lib/api/usage", () => ({
  usageApi: {
    getModelsDevSyncConfig: (...args: unknown[]) =>
      getModelsDevSyncConfigMock(...args),
    recordModelsDevSyncResult: vi.fn(() => Promise.resolve()),
    importModelsDevPricing: vi.fn(() => Promise.resolve({ imported: 0 })),
  },
}));

describe("R3: stale response overwrites, cache generation, rejected promise cache & Windows root path", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    readFileMock.mockReset();
    agentMemoryMock.mockReset();
    getModelsDevSyncConfigMock.mockReset();
  });

  it("connectorsApi.invalidateConnectorCache discards in-flight stale catalog responses", async () => {
    let resolveFirst!: (v: unknown) => void;
    let callIdx = 0;
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "openconnector_catalog") {
        callIdx += 1;
        if (callIdx === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve({
          items: [{ service: "linear", connected: true }],
          total: 1,
          filteredTotal: 1,
          connectedCount: 1,
          categories: [],
          running: true,
        });
      }
      if (cmd === "openconnector_connect_credential") {
        return Promise.resolve("ok");
      }
      return Promise.resolve(null);
    });

    const { connectorsApi } = await import("@/lib/api/connectors");
    const firstPromise = connectorsApi.openConnectorCatalog({
      query: "r3-gen",
      filter: "all",
      offset: 0,
      limit: 10,
    });
    await connectorsApi.openConnectorConnectCredential({
      service: "linear",
      authType: "api_key",
      values: { apiKey: "k" },
    });
    resolveFirst({
      items: [{ service: "linear", connected: false }],
      total: 1,
      filteredTotal: 1,
      connectedCount: 0,
      categories: [],
      running: true,
    });
    await firstPromise;

    const after = await connectorsApi.openConnectorCatalog({
      query: "r3-gen",
      filter: "all",
      offset: 0,
      limit: 10,
    });
    expect(after.connectedCount).toBe(1);
  });

  it("syncModelsDevPricingOnStartup does not permanently cache a rejected promise", async () => {
    getModelsDevSyncConfigMock
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({
        config: {
          autoSyncEnabled: false,
          lastSyncAt: null,
          lastError: null,
        },
        excludedModels: [],
      });
    const { syncModelsDevPricingOnStartup } = await import(
      "@/lib/modelsDevAutoSync"
    );
    await expect(syncModelsDevPricingOnStartup()).rejects.toThrow("offline");
    const retry = await syncModelsDevPricingOnStartup();
    expect(retry.skipped).toBe(true);
  });

  it("workspaceShell.setWorkspaceShellOverride preserves Windows drive root C:\\", async () => {
    const {
      setWorkspaceShellOverride,
      listWorkspaceShellOverrides,
      getWorkspaceShellOverride,
    } = await import("@/lib/workspaceShell");
    setWorkspaceShellOverride("C:\\", { shell: "wsl", wslDistro: "Ubuntu" });
    const all = listWorkspaceShellOverrides();
    expect(Object.keys(all)).toContain("C:\\");
    expect(getWorkspaceShellOverride("C:\\").shell).toBe("wsl");
  });

  it("AgentMemorySection ignores stale response when agentId changes", async () => {
    let resolveA!: (v: { persona: string; memory: string }) => void;
    let resolveB!: (v: { persona: string; memory: string }) => void;
    agentMemoryMock.mockImplementation((_root: string, agentId: string) => {
      if (agentId === "a") {
        return new Promise((resolve) => {
          resolveA = resolve;
        });
      }
      return new Promise((resolve) => {
        resolveB = resolve;
      });
    });

    const { AgentMemorySection } = await import(
      "@/components/tasks/AgentMemorySection"
    );
    const { rerender } = render(
      <AgentMemorySection root="/repo" agentId="a" agentName="A" />,
    );
    rerender(<AgentMemorySection root="/repo" agentId="b" agentName="B" />);

    await act(async () => {
      resolveB({ persona: "persona-B", memory: "mem-B" });
      await Promise.resolve();
    });
    await act(async () => {
      resolveA({ persona: "persona-A", memory: "mem-A" });
      await Promise.resolve();
    });

    const toggle = screen.getByRole("button");
    fireEvent.click(toggle);
    expect(screen.getByDisplayValue("persona-B")).toBeTruthy();
    expect(screen.queryByDisplayValue("persona-A")).toBeNull();
  });

  it("WorkspaceFileEditor ignores stale readFile response when filename changes", async () => {
    let resolveA!: (v: string) => void;
    let resolveB!: (v: string) => void;
    readFileMock.mockImplementation((name: string) => {
      if (name === "AGENTS.md") {
        return new Promise((resolve) => {
          resolveA = resolve;
        });
      }
      return new Promise((resolve) => {
        resolveB = resolve;
      });
    });

    const WorkspaceFileEditor = (
      await import("@/components/workspace/WorkspaceFileEditor")
    ).default;
    const { rerender } = render(
      <WorkspaceFileEditor filename="AGENTS.md" isOpen onClose={() => {}} />,
    );
    rerender(
      <WorkspaceFileEditor filename="SOUL.md" isOpen onClose={() => {}} />,
    );

    await act(async () => {
      resolveB("CONTENT_SOUL");
      await Promise.resolve();
    });
    await act(async () => {
      resolveA("CONTENT_AGENTS");
      await Promise.resolve();
    });

    expect(screen.getByText("CONTENT_SOUL")).toBeTruthy();
    expect(screen.queryByText("CONTENT_AGENTS")).toBeNull();
  });
});
