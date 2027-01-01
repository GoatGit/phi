import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import i18n from "i18next";
import zh from "@/i18n/locales/zh.json";
import { TrayPanel } from "@/components/tray/TrayPanel";
import { trayPanelApi, type TraySnapshot } from "@/lib/api/trayPanel";
import { usageApi } from "@/lib/api/usage";
import { gatewayApi } from "@/lib/api/gateway";
import { proxyApi } from "@/lib/api/proxy";
import { tasksApi } from "@/lib/api/tasks";
import { netApi } from "@/lib/api/net";
import { botsApi } from "@/lib/api/bots";
import { createTestQueryClient } from "../utils/testQueryClient";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  isTauri: () => false,
}));

const snapshot: TraySnapshot = {
  agents: [
    {
      id: "claude",
      name: "Claude Code",
      mode: "direct",
      connected: false,
      gateway: false,
      canConnect: true,
      providerName: "Acme",
      providers: [
        { id: "prov:claude:a", label: "Acme", enabled: true, selected: true },
        { id: "gateway:claude", label: "PHI", enabled: true, selected: false },
      ],
      models: ["sonnet", "opus"],
      modelOptions: [
        {
          id: 'model:claude:["a","sonnet"]',
          label: "sonnet",
          enabled: true,
          selected: true,
        },
        {
          id: 'model:claude:["a","opus"]',
          label: "opus",
          enabled: true,
          selected: false,
        },
      ],
      quota: [],
      quotaError: null,
      attention: false,
    },
    {
      id: "codex",
      name: "Codex",
      mode: "direct",
      connected: false,
      gateway: false,
      canConnect: true,
      providerName: null,
      providers: [],
      models: [],
      modelOptions: [],
      quota: [],
      quotaError: null,
      attention: false,
    },
  ],
  problems: [],
  feedback: null,
  routingInUse: false,
  profiles: [],
  updatedAt: 1,
};

function mount() {
  const client = createTestQueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <TrayPanel />
    </QueryClientProvider>,
  );
  return { ...view, client };
}

async function openGatewayTab() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole("tab", { name: /网关/ }));
  await screen.findByText("Claude Code");
  return user;
}

const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
beforeAll(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterAll(() => {
  HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
});

beforeEach(() => {
  vi.restoreAllMocks();
  i18n.addResourceBundle(
    i18n.language,
    "translation",
    { trayPanel: zh.trayPanel },
    true,
    true,
  );
  vi.spyOn(trayPanelApi, "snapshot").mockResolvedValue(
    structuredClone(snapshot),
  );
  vi.spyOn(trayPanelApi, "action").mockResolvedValue([]);
  vi.spyOn(trayPanelApi, "hide").mockResolvedValue();
  vi.spyOn(trayPanelApi, "refresh").mockResolvedValue();
  vi.spyOn(trayPanelApi, "systemLoad").mockResolvedValue({
    cpuPercent: 23.4,
    memoryUsedBytes: 18.5 * 1024 ** 3,
    memoryTotalBytes: 32 * 1024 ** 3,
  });
  vi.spyOn(usageApi, "getUsageSummary").mockResolvedValue({
    totalRequests: 12,
    totalCost: "0.12",
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheCreationTokens: 0,
    totalCacheReadTokens: 0,
    successRate: 100,
    realTotalTokens: 3456,
    cacheHitRate: 0,
  });
  vi.spyOn(gatewayApi, "connectApp").mockResolvedValue();
  vi.spyOn(gatewayApi, "tracePage").mockResolvedValue({
    active: [],
    traces: [],
    summary: { requests: 0, failovers: 0, p95LatencyMs: 0 },
  } as never);
  vi.spyOn(proxyApi, "setProxyTakeoverForApp").mockResolvedValue();
  vi.spyOn(tasksApi, "inbox").mockResolvedValue([]);
  vi.spyOn(netApi, "listNodes").mockResolvedValue([]);
  vi.spyOn(netApi, "allRemoteWorkspaces").mockResolvedValue([]);
});

describe("menu-bar command panel", () => {
  it("shows inbox, devices and gateway tabs and dispatches quick command to Lead", async () => {
    vi.spyOn(botsApi, "listBots").mockResolvedValue([
      {
        id: "lead",
        name: "Lead",
        appId: "antigravity",
        model: "",
        prompt: "",
        avatar: "",
        description: "",
        maxConcurrency: 1,
        enabled: true,
        defaultWorkspace: null,
        reasoningEffort: null,
        mcpServerIds: [],
        skills: [],
      } as never,
    ]);
    vi.spyOn(botsApi, "createThread").mockResolvedValue({
      id: "thr-quick-1",
    } as never);
    vi.spyOn(botsApi, "sendMessage").mockResolvedValue({} as never);

    mount();
    expect(screen.getByRole("tab", { name: /待办/ })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /设备/ })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /网关/ })).toBeInTheDocument();
    expect(await screen.findByText("没有等你拍板的任务")).toBeInTheDocument();

    const input = screen.getByRole("textbox", { name: "一句话快指令" });
    fireEvent.change(input, { target: { value: "检查今天的任务状态" } });
    fireEvent.click(screen.getByRole("button", { name: "发送快指令" }));

    await waitFor(() => {
      expect(botsApi.createThread).toHaveBeenCalledWith(
        "bot",
        "lead",
        "检查今天的任务状态",
        null,
      );
      expect(botsApi.sendMessage).toHaveBeenCalledWith(
        "thr-quick-1",
        "检查今天的任务状态",
      );
    });
    expect(await screen.findByText("已派给 Lead")).toBeInTheDocument();
  });

  it("shows attention and running tasks in the inbox tab and jumps to main inbox", async () => {
    vi.spyOn(tasksApi, "inbox").mockResolvedValue([
      {
        root: "/repo/phi",
        workspaceName: "phi",
        statuses: [],
        defaultStatus: "Todo",
        task: { id: "T-1", title: "修复托盘双圆角", status: "In Review" },
        run: { state: "needs-you", startedAt: null },
      },
      {
        root: "/repo/phi",
        workspaceName: "phi",
        statuses: [],
        defaultStatus: "Todo",
        task: { id: "T-2", title: "跑全量回归", status: "In Progress" },
        run: { state: "working", startedAt: Date.now() - 65_000 },
      },
    ] as never);

    mount();
    expect(await screen.findByText("修复托盘双圆角")).toBeInTheDocument();
    expect(screen.getByText("跑全量回归")).toBeInTheDocument();
    fireEvent.click(screen.getByText("修复托盘双圆角"));
    await waitFor(() =>
      expect(trayPanelApi.action).toHaveBeenCalledWith("nav:page:inbox"),
    );
  });

  it("generates a 6-digit pairing code directly inside the devices tab", async () => {
    vi.spyOn(netApi, "listNodes").mockResolvedValue([
      {
        nodeId: "n-1",
        displayName: "Macmini1.local",
        platform: "macos",
        pairedAtMs: 1,
        permissions: { chat: true, files: true, terminal: true, tasks: true },
        lastSeenMs: 1,
        lastRttMs: 12,
        lastPath: null,
      } as never,
    ]);
    vi.spyOn(netApi, "allRemoteWorkspaces").mockResolvedValue([
      { nodeId: "n-1", ok: true, workspaces: [] } as never,
    ]);
    vi.spyOn(netApi, "pairCreate").mockResolvedValue({
      code: "123456",
      expiresAt: Date.now() + 60_000,
    } as never);
    vi.spyOn(netApi, "pairPoll").mockResolvedValue({ status: "pending" } as never);

    const user = userEvent.setup();
    mount();
    await user.click(await screen.findByRole("tab", { name: /设备/ }));
    expect(await screen.findByText("Macmini1")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "配对码" }));
    expect(await screen.findByText("123 456")).toBeInTheDocument();
  });

  it("shows two selectors in gateway tab and switches the direct model", async () => {
    mount();
    await openGatewayTab();
    expect(screen.getByText("Codex")).toBeInTheDocument();
    expect(
      screen.getByRole("combobox", { name: "Claude Code 的供应商或 PHI" }),
    ).toHaveTextContent("Acme");
    fireEvent.keyDown(
      screen.getByRole("combobox", { name: "选择 Claude Code 的模型" }),
      { key: "Enter" },
    );
    fireEvent.click(await screen.findByRole("option", { name: "opus" }));
    await waitFor(() =>
      expect(trayPanelApi.action).toHaveBeenCalledWith(
        'model:claude:["a","opus"]',
      ),
    );
  });

  it("selects PHI in the first box and uses route groups in the second box", async () => {
    const agent = snapshot.agents[0];
    const connected = {
      ...agent,
      connected: true,
      gateway: true,
      providerName: "PHI",
      providers: agent.providers.map((p) => ({
        ...p,
        selected: p.id === "gateway:claude",
      })),
      modelOptions: [
        {
          id: "group:claude:one",
          label: "路由一",
          enabled: true,
          selected: true,
        },
        {
          id: "group:claude:two",
          label: "路由二",
          enabled: true,
          selected: false,
        },
      ],
    };
    vi.mocked(trayPanelApi.action).mockImplementation(async (id) => {
      if (id === "gateway:claude") {
        vi.mocked(trayPanelApi.snapshot).mockResolvedValue({
          ...snapshot,
          agents: [connected],
        });
      }
      return [];
    });
    mount();
    await openGatewayTab();
    fireEvent.keyDown(
      await screen.findByRole("combobox", {
        name: "Claude Code 的供应商或 PHI",
      }),
      { key: "Enter" },
    );
    fireEvent.click(await screen.findByRole("option", { name: "PHI" }));
    const groups = await screen.findByRole("combobox", {
      name: "选择 Claude Code 的路由组",
    });
    expect(groups).toHaveTextContent("路由一");
    fireEvent.keyDown(groups, { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "路由二" }));
    await waitFor(() =>
      expect(trayPanelApi.action).toHaveBeenCalledWith("group:claude:two"),
    );
  });

  it("disables an empty model list", async () => {
    mount();
    await openGatewayTab();
    fireEvent.click(await screen.findByRole("button", { name: /Codex/ }));
    expect(
      screen.getByRole("combobox", { name: "选择 Codex 的模型" }),
    ).toBeDisabled();
  });

  it("connects through the shared gateway when offered without optimistic flip", async () => {
    mount();
    await openGatewayTab();
    const toggle = await screen.findByRole("switch", {
      name: "接入 Claude Code",
    });
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(gatewayApi.connectApp).toHaveBeenCalledWith("claude"),
    );
    expect(proxyApi.setProxyTakeoverForApp).not.toHaveBeenCalled();
    expect(toggle).toHaveAttribute("aria-checked", "false");
  });

  it("restores direct mode when disconnecting an agent", async () => {
    vi.mocked(trayPanelApi.snapshot).mockResolvedValue({
      ...snapshot,
      agents: [{ ...snapshot.agents[0], connected: true, gateway: true }],
    });
    mount();
    await openGatewayTab();
    fireEvent.click(
      await screen.findByRole("switch", { name: "接入 Claude Code" }),
    );
    await waitFor(() =>
      expect(proxyApi.setProxyTakeoverForApp).toHaveBeenCalledWith(
        "claude",
        false,
      ),
    );
  });

  it("shows switch failures without inventing a successful state", async () => {
    vi.mocked(gatewayApi.connectApp).mockRejectedValue(
      new Error("connection failed"),
    );
    mount();
    await openGatewayTab();
    fireEvent.click(
      await screen.findByRole("switch", { name: "接入 Claude Code" }),
    );
    await screen.findByText("Error: connection failed");
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");
  });

  it("uses native lifecycle actions for opening, settings, Escape and quit", async () => {
    const { unmount } = mount();
    await screen.findByRole("tab", { name: /待办/ });
    expect(
      screen.queryByRole("button", { name: "轻量模式" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "打开 PHI" }));
    await waitFor(() =>
      expect(trayPanelApi.action).toHaveBeenCalledWith("show_main"),
    );
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    await waitFor(() =>
      expect(trayPanelApi.action).toHaveBeenCalledWith("nav:settings:general"),
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(trayPanelApi.hide).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "退出" }));
    await waitFor(() =>
      expect(trayPanelApi.action).toHaveBeenCalledWith("quit"),
    );
    unmount();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(trayPanelApi.hide).toHaveBeenCalledTimes(1);
  });

  it("shows local cpu/memory load and warns when load is high in gateway tab", async () => {
    vi.spyOn(trayPanelApi, "systemLoad").mockResolvedValue({
      cpuPercent: 96.2,
      memoryUsedBytes: 31 * 1024 ** 3,
      memoryTotalBytes: 32 * 1024 ** 3,
    });
    mount();
    await openGatewayTab();
    expect(await screen.findByText(/96\.2%/)).toBeInTheDocument();
    expect(screen.getByText(/31 \/ 32 GB/)).toBeInTheDocument();
    expect(screen.getByText(zh.trayPanel.loadWarning)).toBeInTheDocument();
  });
});
