import { Suspense, type ComponentType, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  render,
  screen,
  waitFor,
  fireEvent,
  within,
} from "@testing-library/react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { ThemeProvider } from "@/components/theme-provider";
import { http, HttpResponse } from "msw";
import { providersApi } from "@/lib/api/providers";
import {
  getSettings,
  resetProviderState,
  setCurrentProviderId,
  setLiveProviderIds,
  setProviders,
  setSettings,
} from "../msw/state";
import { emitTauriEvent } from "../msw/tauriMocks";
import { server } from "../msw/server";

const toastSuccessMock = vi.fn();
const toastErrorMock = vi.fn();
const skillsPanelMocks = vi.hoisted(() => ({
  initialViews: [] as string[],
}));

vi.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccessMock(...args),
    error: (...args: unknown[]) => toastErrorMock(...args),
  },
}));

vi.mock("@/components/providers/ProviderList", () => ({
  ProviderList: ({
    providers,
    currentProviderId,
    onSwitch,
    onEdit,
    onDuplicate,
    onConfigureUsage,
    onOpenWebsite,
    onCreate,
    onDelete,
    onRemoveFromConfig,
  }: any) => (
    <div>
      <div data-testid="provider-list">{JSON.stringify(providers)}</div>
      <div data-testid="current-provider">{currentProviderId}</div>
      <button onClick={() => onSwitch(providers[currentProviderId])}>
        switch
      </button>
      <button onClick={() => onEdit(providers[currentProviderId])}>edit</button>
      <button onClick={() => onDuplicate(providers[currentProviderId])}>
        duplicate
      </button>
      <button onClick={() => onConfigureUsage(providers[currentProviderId])}>
        usage
      </button>
      <button onClick={() => onOpenWebsite("https://example.com")}>
        open-website
      </button>
      <button onClick={() => onDelete(Object.values(providers)[0])}>
        delete
      </button>
      <button onClick={() => onRemoveFromConfig?.(Object.values(providers)[0])}>
        remove
      </button>
      <button onClick={() => onCreate?.()}>create</button>
    </div>
  ),
}));

vi.mock("@/components/providers/AddProviderDialog", () => ({
  AddProviderDialog: ({ open, onOpenChange, onSubmit, appId }: any) =>
    open ? (
      <div data-testid="add-provider-dialog">
        <button
          onClick={() =>
            onSubmit({
              name: `New ${appId} Provider`,
              settingsConfig: {},
              category: "custom",
              sortIndex: 99,
            })
          }
        >
          confirm-add
        </button>
        <button onClick={() => onOpenChange(false)}>close-add</button>
      </div>
    ) : null,
}));

vi.mock("@/components/providers/EditProviderDialog", async () => {
  const { useUnsavedChangesTracker } = await vi.importActual<
    typeof import("@/lib/unsavedChanges")
  >("@/lib/unsavedChanges");
  // 和真的编辑页一样登记改动（真的由 FullScreenPanel 的 trackUnsavedChanges 负责）
  const Body = ({ provider, onSubmit, onOpenChange }: any) => (
    <div data-testid="edit-provider-dialog" {...useUnsavedChangesTracker()}>
      <input aria-label="edit-field" />
      <button
        onClick={() =>
          onSubmit({
            provider: {
              ...provider,
              name: `${provider.name}-edited`,
            },
            originalId: provider.id,
          })
        }
      >
        confirm-edit
      </button>
      <button onClick={() => onOpenChange(false)}>close-edit</button>
    </div>
  );
  return {
    EditProviderDialog: (props: any) =>
      props.open ? <Body {...props} /> : null,
  };
});

vi.mock("@/components/UsageScriptModal", () => ({
  default: ({ isOpen, provider, onSave, onClose }: any) =>
    isOpen ? (
      <div data-testid="usage-modal">
        <span data-testid="usage-provider">{provider?.id}</span>
        <button onClick={() => onSave("script-code")}>save-script</button>
        <button onClick={() => onClose()}>close-usage</button>
      </div>
    ) : null,
}));

vi.mock("@/components/ConfirmDialog", () => ({
  ConfirmDialog: ({ isOpen, message, onConfirm, onCancel }: any) =>
    isOpen ? (
      <div data-testid="confirm-dialog">
        <div data-testid="confirm-message">{message}</div>
        <button onClick={() => onConfirm()}>confirm-delete</button>
        <button onClick={() => onCancel()}>cancel-delete</button>
      </div>
    ) : null,
}));

vi.mock("@/contexts/UpdateContext", () => ({
  useUpdate: () => ({ hasUpdate: false, updateInfo: null }),
}));

// 设置页要 ThemeProvider，这里只看导航进去时发生了什么
vi.mock("@/components/settings/SettingsPage", () => ({
  SettingsPage: () => <div data-testid="settings-page" />,
}));

vi.mock("@/components/skills/UnifiedSkillsPanel", () => ({
  // v7：Skills 的页头（添加 / 检查更新 / 存储与同步）在面板自己里面；
  // 工具箱的页签行也由面板画在页头，所以这里把 tabs 透出来
  default: ({
    initialView,
    tabs,
  }: {
    initialView?: string;
    tabs?: ReactNode;
  }) => {
    skillsPanelMocks.initialViews.push(initialView ?? "installed");
    return (
      <div data-testid="unified-skills-panel">
        {tabs}
        {initialView ?? "installed"}
      </div>
    );
  },
}));

vi.mock("@/components/mcp/McpPanel", () => ({
  default: ({ open, onOpenChange }: any) =>
    open ? (
      <div data-testid="mcp-panel">
        <button onClick={() => onOpenChange(false)}>close-mcp</button>
      </div>
    ) : (
      <button onClick={() => onOpenChange(true)}>open-mcp</button>
    ),
}));

/** 侧栏里的应用行（v7 侧栏取代了原来页头的应用切换器） */
/** 点侧栏应用现在落在首页九宫格；供应商列表从应用页 ⋯ 菜单进入 */
/** 应用页 ⋯ 菜单里的「供应商」（首页宫格已统一改成「路由」） */
const openAppProviders = async (name: string) => {
  // 侧栏应用列表随 settings 异步加载，等这一行出现再点
  await waitFor(() => expect(sidebarApp(name)).toBeInTheDocument());
  fireEvent.click(sidebarApp(name));
  // 首次启动提示等模态框会把主内容标成 aria-hidden，所以要 hidden: true
  await waitFor(() =>
    fireEvent.keyDown(
      screen.getByRole("button", {
        name: "appPage.moreActions",
        hidden: true,
      }),
      { key: "Enter" },
    ),
  );
  await waitFor(() =>
    fireEvent.click(
      screen.getByRole("menuitem", {
        name: "gateway.providers",
        hidden: true,
      }),
    ),
  );
};

const sidebarApp = (name: string) => {
  // 首次启动提示是模态对话框，会把侧栏标成 aria-hidden，所以带上 hidden
  const nav = document.querySelector("nav") as HTMLElement;
  const find = () => within(nav).queryByRole("button", { name, hidden: true });
  const direct = find();
  if (direct) return direct;
  // 侧栏只露出前几个应用，其余折叠在「展开其余」后面；需要时先展开再找
  const more = within(nav).queryByRole("button", {
    name: /moreApps|展开其余/,
    hidden: true,
  });
  if (more) fireEvent.click(more);
  return within(nav).getByRole("button", { name, hidden: true });
};

/** 用量入口在品牌行：名字是「用量统计 · 今日 $x.xx」，所以按前缀找。 */
const sidebarUsage = () => {
  const nav = document.querySelector("nav") as HTMLElement;
  return within(nav).getByRole("button", { name: /nav\.usage/, hidden: true });
};

const renderApp = (AppComponent: ComponentType) => {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <Suspense fallback={<div data-testid="loading">loading</div>}>
          <AppComponent />
        </Suspense>
      </ThemeProvider>
    </QueryClientProvider>,
  );
};

describe("App integration with MSW", () => {
  beforeEach(() => {
    resetProviderState();
    toastSuccessMock.mockReset();
    toastErrorMock.mockReset();
    skillsPanelMocks.initialViews = [];
    localStorage.setItem("phi-last-view", "providers");
    localStorage.removeItem("phi-last-app");
    if (typeof window.matchMedia !== "function") {
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      });
    }
  });

  // TODO(sidebar-apps): 侧栏改为 Bots/群组 + 工作区后，应用快捷入口（含「展开其余 / 添加应用」）已移除，
  // 这条用例依赖从侧栏点进应用页。等应用页的新入口定下来后，改成从新入口进入再恢复。
  it.skip("covers basic provider flows via real hooks", async () => {
    const { default: App } = await import("@/App");
    renderApp(App);

    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toContain(
        "claude-1",
      ),
    );

    await openAppProviders("Codex");
    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toContain(
        "codex-1",
      ),
    );

    expect(
      within(document.querySelector("header") as HTMLElement).queryByRole(
        "button",
        { name: "provider.addProvider", hidden: true },
      ),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("usage"));
    expect(screen.getByTestId("usage-modal")).toBeInTheDocument();
    fireEvent.click(screen.getByText("save-script"));
    fireEvent.click(screen.getByText("close-usage"));

    fireEvent.click(screen.getByText("create"));
    expect(screen.getByTestId("add-provider-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByText("confirm-add"));
    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toMatch(
        /New codex Provider/,
      ),
    );

    fireEvent.click(screen.getByText("edit"));
    expect(screen.getByTestId("edit-provider-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByText("confirm-edit"));
    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toMatch(
        /-edited/,
      ),
    );

    fireEvent.click(screen.getByText("switch"));
    fireEvent.click(screen.getByText("duplicate"));
    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toMatch(/copy/),
    );

    fireEvent.click(screen.getByText("open-website"));

    emitTauriEvent("provider-switched", {
      appType: "codex",
      providerId: "codex-2",
    });

    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(toastSuccessMock).toHaveBeenCalled();
  }, 10_000);

  // TODO(sidebar-apps): 侧栏改为 Bots/群组 + 工作区后，应用快捷入口（含「展开其余 / 添加应用」）已移除，
  // 这条用例依赖从侧栏点进应用页。等应用页的新入口定下来后，改成从新入口进入再恢复。
  it.skip("uses routing as the app home tile instead of providers", async () => {
    const { default: App } = await import("@/App");
    renderApp(App);

    await waitFor(() => fireEvent.click(sidebarApp("Codex")));
    const main = document.getElementById("main-content") as HTMLElement;

    expect(
      within(main).getByRole("button", {
        name: "gateway.routing",
        hidden: true,
      }),
    ).toBeInTheDocument();
    expect(
      within(main).queryByRole("button", {
        name: "gateway.providers",
        hidden: true,
      }),
    ).not.toBeInTheDocument();
  });

  it("opens the inbox for a fresh profile without a saved page", async () => {
    localStorage.removeItem("phi-last-view");
    const { default: App } = await import("@/App");
    renderApp(App);
    await waitFor(() => expect(localStorage.getItem("phi-last-view")).toBe("inbox"));
    expect(await screen.findByRole("tab", { selected: true, hidden: true, name: /收件箱/ })).toBeVisible();
  });

  it("keeps one sidebar entry for the merged routing page", async () => {
    const { default: App } = await import("@/App");
    renderApp(App);

    const nav = document.querySelector("nav") as HTMLElement;
    const sidebarRouting = await waitFor(() =>
      within(nav).getByRole("button", {
        name: "gateway.routing",
        hidden: true,
      }),
    );
    // 供应商页并进来后，一级导航只剩合并后的「路由」一个入口
    expect(
      within(nav).queryByRole("button", {
        name: "gateway.providers",
        hidden: true,
      }),
    ).not.toBeInTheDocument();

    fireEvent.click(sidebarRouting);
    // 同一个页面里两个页签：路由 + 供应商
    expect(
      await screen.findByRole("tab", {
        name: "gateway.routing",
        hidden: true,
      }),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      screen.getByRole("tab", {
        name: "gateway.providers",
        hidden: true,
      }),
    ).toBeInTheDocument();
  }, 15_000);

  // TODO(sidebar-apps): 侧栏改为 Bots/群组 + 工作区后，应用快捷入口（含「展开其余 / 添加应用」）已移除，
  // 这条用例依赖从侧栏点进应用页。等应用页的新入口定下来后，改成从新入口进入再恢复。
  it.skip("starts with an empty app list and adds or removes a sidebar shortcut on demand", async () => {
    setSettings({ sidebarApps: [] });
    const { default: App } = await import("@/App");
    renderApp(App);

    const nav = document.querySelector("nav") as HTMLElement;
    // 默认不列应用，只留一句空状态和「添加应用」
    await waitFor(() => expect(nav.textContent).toContain("nav.emptyAppsHint"));
    expect(
      within(nav).queryByRole("button", { name: "Codex", hidden: true }),
    ).not.toBeInTheDocument();

    // 首次启动提示是模态对话框，
    // 此时侧栏是 aria-hidden + pointer-events:none，用 pointerdown 直接开菜单
    fireEvent.keyDown(
      within(nav).getByRole("button", { name: "nav.addApp", hidden: true }),
      { key: "Enter" },
    );
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Codex", hidden: true }),
    );

    await waitFor(() => expect(sidebarApp("Codex")).toBeInTheDocument());
    expect(getSettings().sidebarApps).toEqual(["codex"]);

    // 行尾 ⋯ →「从侧栏移除」：只删快捷方式
    fireEvent.keyDown(
      within(nav).getByRole("button", {
        name: "nav.appActions",
        hidden: true,
      }),
      { key: "Enter" },
    );
    fireEvent.click(
      screen.getByRole("menuitem", {
        name: /nav\.removeFromSidebar/,
        hidden: true,
      }),
    );

    await waitFor(() =>
      expect(
        within(nav).queryByRole("button", { name: "Codex", hidden: true }),
      ).not.toBeInTheDocument(),
    );
    expect(getSettings().sidebarApps).toEqual([]);
  }, 15_000);

  // TODO(sidebar-apps): 侧栏改为 Bots/群组 + 工作区后，应用快捷入口（含「展开其余 / 添加应用」）已移除，
  // 这条用例依赖从侧栏点进应用页。等应用页的新入口定下来后，改成从新入口进入再恢复。
  it.skip("opens a config page for route-only apps", async () => {
    const { default: App } = await import("@/App");
    renderApp(App);

    const nav = document.querySelector("nav") as HTMLElement;
    await waitFor(() =>
      expect(
        within(nav).getByRole("button", {
          name: "nav.moreApps",
          hidden: true,
        }),
      ).toBeInTheDocument(),
    );
    fireEvent.click(
      within(nav).getByRole("button", {
        name: "nav.moreApps",
        hidden: true,
      }),
    );
    await waitFor(() => fireEvent.click(sidebarApp("Crush")));

    const main = document.getElementById("main-content") as HTMLElement;
    expect(
      await within(main).findByRole("button", {
        name: "gateway.routing",
        hidden: true,
      }),
    ).toBeInTheDocument();
    expect(within(main).getByText("appPage.routeOnlyHint")).toBeInTheDocument();
    expect(sidebarApp("Crush")).toHaveAttribute("aria-current", "page");
    expect(sidebarApp("Claude Code")).not.toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  // TODO(sidebar-apps): 侧栏改为 Bots/群组 + 工作区后，应用快捷入口（含「展开其余 / 添加应用」）已移除，
  // 这条用例依赖从侧栏点进应用页。等应用页的新入口定下来后，改成从新入口进入再恢复。
  it.skip("resets provider view scroll when switching apps", async () => {
    const { default: App } = await import("@/App");
    const { container } = renderApp(App);

    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toContain(
        "claude-1",
      ),
    );

    const mainScrollContainer = container.querySelector("main") as HTMLElement;
    // 列表的滚动区在模式行下面（切换式应用每个应用一份）
    const providerScrollContainer = () =>
      container.querySelector<HTMLElement>("#main-content");

    expect(mainScrollContainer).not.toBeNull();
    expect(providerScrollContainer()).not.toBeNull();

    mainScrollContainer.scrollTop = 320;
    mainScrollContainer.scrollLeft = 12;
    providerScrollContainer()!.scrollTop = 640;
    providerScrollContainer()!.scrollLeft = 24;

    await openAppProviders("Codex");

    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toContain(
        "codex-1",
      ),
    );

    expect(mainScrollContainer.scrollTop).toBe(0);
    expect(mainScrollContainer.scrollLeft).toBe(0);
    expect(providerScrollContainer()!.scrollTop).toBe(0);
    expect(providerScrollContainer()!.scrollLeft).toBe(0);
  }, 10_000);

  // TODO(sidebar-apps): 侧栏改为 Bots/群组 + 工作区后，应用快捷入口（含「展开其余 / 添加应用」）已移除，
  // 这条用例依赖从侧栏点进应用页。等应用页的新入口定下来后，改成从新入口进入再恢复。
  it.skip("closes provider panels when navigating away from the app page", async () => {
    const { default: App } = await import("@/App");
    renderApp(App);

    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toContain(
        "claude-1",
      ),
    );

    // 面板只盖住内容区，侧栏还能点：切应用时编辑面板必须关掉，否则 Claude 的
    // 供应商会以 appId=codex 保存进 Codex
    fireEvent.click(screen.getByText("edit"));
    expect(screen.getByTestId("edit-provider-dialog")).toBeInTheDocument();
    await openAppProviders("Codex");
    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toContain(
        "codex-1",
      ),
    );
    expect(
      screen.queryByTestId("edit-provider-dialog"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("usage"));
    expect(screen.getByTestId("usage-modal")).toBeInTheDocument();
    fireEvent.click(sidebarUsage());
    await waitFor(() =>
      expect(screen.queryByTestId("usage-modal")).not.toBeInTheDocument(),
    );

    await openAppProviders("Codex");
    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toContain(
        "codex-1",
      ),
    );
    fireEvent.click(screen.getByText("create"));
    expect(screen.getByTestId("add-provider-dialog")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: ",", metaKey: true });
    expect(await screen.findByTestId("settings-page")).toBeInTheDocument();
    expect(screen.queryByTestId("add-provider-dialog")).not.toBeInTheDocument();
  }, 10_000);

  it("shows today's cost in the sidebar brand row instead of a usage nav row", async () => {
    const { default: App } = await import("@/App");
    renderApp(App);

    await waitFor(() =>
      expect(screen.getByTestId("provider-list")).toBeInTheDocument(),
    );

    const nav = document.querySelector("nav") as HTMLElement;
    // 左侧菜单不再有单独的一行「用量统计」，只剩品牌行右侧的金额
    expect(within(nav).queryByText("nav.usage")).not.toBeInTheDocument();
    // 今日费用收成品牌行右侧的图标按钮：金额写进无障碍名称，不再占一行文字。
    const usage = sidebarUsage();
    expect(usage.getAttribute("aria-label")).toContain("nav.todayCost");

    // 首次启动提示是模态对话框，会把内容区标成 aria-hidden，所以带上 hidden
    fireEvent.click(usage);
    await waitFor(() =>
      expect(
        screen.getByRole("tablist", { name: "nav.usage", hidden: true }),
      ).toBeInTheDocument(),
    );
  }, 10_000);

  // TODO(sidebar-apps): 侧栏改为 Bots/群组 + 工作区后，应用快捷入口（含「展开其余 / 添加应用」）已移除，
  // 这条用例依赖从侧栏点进应用页。等应用页的新入口定下来后，改成从新入口进入再恢复。
  it.skip("asks before leaving an editor page with unsaved changes", async () => {
    const { default: App } = await import("@/App");
    renderApp(App);
    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toContain(
        "claude-1",
      ),
    );

    // 没改过：照常离开，不问
    fireEvent.click(screen.getByText("edit"));
    await openAppProviders("Codex");
    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toContain(
        "codex-1",
      ),
    );
    expect(screen.queryByTestId("confirm-dialog")).not.toBeInTheDocument();

    // 改过：先问；继续编辑就留在原页
    // （ConfirmDialog 在这个文件里是 mock：只渲染消息和 confirm-delete / cancel-delete）
    fireEvent.click(screen.getByText("edit"));
    fireEvent.input(screen.getByLabelText("edit-field"), {
      target: { value: "draft" },
    });
    // 有未保存改动：点侧栏应用会被确认框拦下，不进首页
    fireEvent.click(sidebarApp("Claude Code"));
    expect(await screen.findByTestId("confirm-message")).toHaveTextContent(
      "common.unsavedLeaveMessage",
    );
    fireEvent.click(screen.getByText("cancel-delete"));
    expect(screen.getByTestId("edit-provider-dialog")).toBeInTheDocument();
    expect(screen.getByTestId("provider-list").textContent).toContain(
      "codex-1",
    );

    // ⌘, 也问；放弃后才离开
    fireEvent.keyDown(window, { key: ",", metaKey: true });
    expect(await screen.findByTestId("confirm-message")).toHaveTextContent(
      "common.unsavedLeaveMessage",
    );
    fireEvent.click(screen.getByText("confirm-delete"));
    expect(await screen.findByTestId("settings-page")).toBeInTheDocument();
    expect(
      screen.queryByTestId("edit-provider-dialog"),
    ).not.toBeInTheDocument();
  }, 10_000);

  // TODO(sidebar-apps): 侧栏改为 Bots/群组 + 工作区后，应用快捷入口（含「展开其余 / 添加应用」）已移除，
  // 这条用例依赖从侧栏点进应用页。等应用页的新入口定下来后，改成从新入口进入再恢复。
  it.skip("duplicates openclaw providers with a generated key that avoids live-only ids", async () => {
    setProviders("openclaw", {
      deepseek: {
        id: "deepseek",
        name: "DeepSeek",
        settingsConfig: {
          baseUrl: "https://api.deepseek.com",
          apiKey: "test-key",
          api: "openai-completions",
          models: [],
        },
        category: "custom",
        sortIndex: 0,
        createdAt: Date.now(),
      },
    });
    setCurrentProviderId("openclaw", "deepseek");
    setLiveProviderIds("openclaw", ["deepseek-copy"]);

    const { default: App } = await import("@/App");
    renderApp(App);

    await openAppProviders("OpenClaw");

    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toContain(
        "deepseek",
      ),
    );

    fireEvent.click(screen.getByText("duplicate"));

    await waitFor(() => {
      const providerList = screen.getByTestId("provider-list").textContent;
      expect(providerList).toContain("deepseek-copy-2");
      expect(providerList).toContain("DeepSeek copy");
    });

    expect(toastErrorMock).not.toHaveBeenCalledWith(
      expect.stringContaining("Provider key is required for openclaw"),
    );
  });

  it.each([
    { options: { apiKey: "test-key" } },
    { npm: "@ai-sdk/openai-compatible", models: {} },
    { models: { "glm-5": { name: "GLM 5" } } },
  ])(
    "blocks incomplete OpenCode copies before saving or sorting: %j",
    async (settingsConfig) => {
      localStorage.setItem("phi-last-app", "opencode");
      setProviders("opencode", {
        "opencode-go": {
          id: "opencode-go",
          name: "OpenCode Go",
          settingsConfig,
          sortIndex: 0,
        },
        other: { id: "other", name: "Other", settingsConfig: {}, sortIndex: 1 },
      });
      setCurrentProviderId("opencode", "opencode-go");
      setLiveProviderIds("opencode", ["opencode-go"]);
      const add = vi.spyOn(providersApi, "add");
      const sort = vi.spyOn(providersApi, "updateSortOrder");
      try {
        const { default: App } = await import("@/App");
        renderApp(App);
        await waitFor(() =>
          expect(screen.getByTestId("provider-list").textContent).toContain(
            "opencode-go",
          ),
        );
        fireEvent.click(screen.getByText("duplicate"));
        await waitFor(() =>
          expect(toastErrorMock).toHaveBeenCalledWith(
            "opencode.duplicateRequiresDefinition",
          ),
        );
        expect(add).not.toHaveBeenCalled();
        expect(sort).not.toHaveBeenCalled();
        expect(screen.getByTestId("provider-list").textContent).not.toContain(
          "opencode-go-copy",
        );
      } finally {
        add.mockRestore();
        sort.mockRestore();
      }
    },
  );

  it("duplicates complete OpenCode providers using an unused ID", async () => {
    localStorage.setItem("phi-last-app", "opencode");
    setProviders("opencode", {
      custom: {
        id: "custom",
        name: "Custom",
        sortIndex: 0,
        settingsConfig: {
          npm: "@ai-sdk/openai-compatible",
          models: { "glm-5": { name: "GLM 5" } },
        },
      },
    });
    setCurrentProviderId("opencode", "custom");
    setLiveProviderIds("opencode", ["custom-copy"]);
    const { default: App } = await import("@/App");
    renderApp(App);
    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toContain(
        "custom",
      ),
    );
    fireEvent.click(screen.getByText("duplicate"));
    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toContain(
        "custom-copy-2",
      ),
    );
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it.each([
    { settingsConfig: { settings: { baseURL: "https://native.example" } } },
    {
      settingsConfig: { models: { "glm-5": { name: "GLM 5" } } },
      meta: { opencodeConfigFormat: "v2" as const },
    },
  ])(
    "blocks incomplete native OpenCode copies with a V2 message: %j",
    async ({ settingsConfig, meta }) => {
      localStorage.setItem("phi-last-app", "opencode");
      setProviders("opencode", {
        native: {
          id: "native",
          name: "Native",
          settingsConfig,
          meta,
          sortIndex: 0,
        },
      });
      setCurrentProviderId("opencode", "native");
      setLiveProviderIds("opencode", ["native"]);
      const add = vi.spyOn(providersApi, "add");
      try {
        const { default: App } = await import("@/App");
        renderApp(App);
        await waitFor(() =>
          expect(screen.getByTestId("provider-list").textContent).toContain(
            "native",
          ),
        );
        fireEvent.click(screen.getByText("duplicate"));
        await waitFor(() =>
          expect(toastErrorMock).toHaveBeenCalledWith(
            "opencode.duplicateRequiresNativeDefinition",
          ),
        );
        expect(add).not.toHaveBeenCalled();
      } finally {
        add.mockRestore();
      }
    },
  );

  it("duplicates complete native OpenCode providers using an unused ID", async () => {
    localStorage.setItem("phi-last-app", "opencode");
    setProviders("opencode", {
      native: {
        id: "native",
        name: "Native",
        sortIndex: 0,
        settingsConfig: {
          package: "@opencode/ai/providers/openai",
          models: { "gpt-5": { name: "GPT 5" } },
        },
        meta: { opencodeConfigFormat: "v2" },
      },
    });
    setCurrentProviderId("opencode", "native");
    setLiveProviderIds("opencode", ["native-copy"]);
    const { default: App } = await import("@/App");
    renderApp(App);
    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toContain(
        "native",
      ),
    );
    fireEvent.click(screen.getByText("duplicate"));
    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toContain(
        "native-copy-2",
      ),
    );
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it("duplicates MiniMax Code providers under a generated unused key", async () => {
    localStorage.setItem("phi-last-app", "mcode");
    const provider = (id: string, name: string) => ({
      id,
      name,
      settingsConfig: {},
      category: "custom" as const,
      sortIndex: 0,
      createdAt: Date.now(),
    });
    setProviders("mcode", {
      kimi: provider("kimi", "Kimi"),
      "kimi-copy": provider("kimi-copy", "Kimi copy"),
    });
    setCurrentProviderId("mcode", "kimi");

    const { default: App } = await import("@/App");
    renderApp(App);

    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toContain(
        "kimi-copy",
      ),
    );
    fireEvent.click(screen.getByText("duplicate"));

    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toContain(
        "kimi-copy-2",
      ),
    );
    expect(toastErrorMock).not.toHaveBeenCalledWith(
      expect.stringContaining("Provider key is required for mcode"),
    );
  });

  it("refreshes MiniMax Code provider membership after removing it from live config", async () => {
    localStorage.setItem("phi-last-app", "mcode");
    let liveConfigManaged = true;
    let providerRequests = 0;
    server.use(
      http.post("http://tauri.local/get_providers", async ({ request }) => {
        const { app } = (await request.json()) as { app: string };
        if (app !== "mcode") return;
        providerRequests += 1;
        return HttpResponse.json({
          custom: {
            id: "custom",
            name: "Custom MiniMax Code",
            settingsConfig: {},
            meta: { liveConfigManaged },
          },
        });
      }),
      http.post(
        "http://tauri.local/remove_provider_from_live_config",
        async ({ request }) => {
          expect(await request.json()).toEqual({ id: "custom", app: "mcode" });
          liveConfigManaged = false;
          return HttpResponse.json(true);
        },
      ),
    );

    const { default: App } = await import("@/App");
    renderApp(App);

    await waitFor(() =>
      expect(screen.getByTestId("provider-list")).toHaveTextContent(
        '"liveConfigManaged":true',
      ),
    );
    const requestsBeforeRemoval = providerRequests;
    fireEvent.click(screen.getByText("remove"));
    fireEvent.click(screen.getByText("confirm-delete"));

    await waitFor(() =>
      expect(screen.queryByTestId("confirm-dialog")).not.toBeInTheDocument(),
    );
    expect(liveConfigManaged).toBe(false);
    await waitFor(() =>
      expect(screen.getByTestId("provider-list")).toHaveTextContent(
        '"liveConfigManaged":false',
      ),
    );
    expect(providerRequests).toBeGreaterThan(requestsBeforeRemoval);
    expect(screen.getByTestId("provider-list")).toHaveTextContent(
      "Custom MiniMax Code",
    );
  });

  it("warns without blocking when removing Pi's global default provider", async () => {
    localStorage.setItem("phi-last-app", "pi");
    setProviders("pi", {
      custom: {
        id: "custom",
        name: "Custom Pi",
        settingsConfig: {
          baseUrl: "https://api.example.com/v1",
          apiKey: "test-key",
          api: "openai-completions",
          models: [{ id: "model-a" }],
        },
        category: "custom",
        sortIndex: 0,
        createdAt: Date.now(),
      },
    });
    server.use(
      http.post("http://tauri.local/get_pi_current_state", () =>
        HttpResponse.json({
          enabledProviderIds: ["custom"],
          defaultProviderId: "custom",
        }),
      ),
    );

    const { default: App } = await import("@/App");
    renderApp(App);

    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toContain(
        "Custom Pi",
      ),
    );
    fireEvent.click(screen.getByText("remove"));

    expect(screen.getByTestId("confirm-message")).toHaveTextContent(
      "confirm.piDefaultProviderWarning",
    );
    fireEvent.click(screen.getByText("confirm-delete"));
    await waitFor(() =>
      expect(screen.queryByTestId("confirm-dialog")).not.toBeInTheDocument(),
    );
  });

  // TODO(sidebar-apps): 侧栏改为 Bots/群组 + 工作区后，应用快捷入口（含「展开其余 / 添加应用」）已移除，
  // 这条用例依赖从侧栏点进应用页。等应用页的新入口定下来后，改成从新入口进入再恢复。
  it.skip("shows toast when duplicate cannot load live provider ids", async () => {
    setProviders("openclaw", {
      deepseek: {
        id: "deepseek",
        name: "DeepSeek",
        settingsConfig: {
          baseUrl: "https://api.deepseek.com",
          apiKey: "test-key",
          api: "openai-completions",
          models: [],
        },
        category: "custom",
        sortIndex: 0,
        createdAt: Date.now(),
      },
    });
    setCurrentProviderId("openclaw", "deepseek");

    const liveIdsSpy = vi
      .spyOn(providersApi, "getOpenClawLiveProviderIds")
      .mockRejectedValueOnce(new Error("broken config"));

    const { default: App } = await import("@/App");
    renderApp(App);

    await openAppProviders("OpenClaw");

    await waitFor(() =>
      expect(screen.getByTestId("provider-list").textContent).toContain(
        "deepseek",
      ),
    );

    fireEvent.click(screen.getByText("duplicate"));

    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith(
        expect.stringContaining("读取配置中的供应商标识失败"),
      );
    });

    expect(screen.getByTestId("provider-list").textContent).not.toContain(
      "deepseek-copy",
    );

    liveIdsSpy.mockRestore();
  });

  it("renders the Skills page with its own header", async () => {
    localStorage.setItem("phi-last-view", "skills");
    const { default: App } = await import("@/App");
    renderApp(App);

    expect(await screen.findByTestId("unified-skills-panel")).toHaveTextContent(
      "installed",
    );
  });

  // TODO(sidebar-apps): 侧栏改为 Bots/群组 + 工作区后，应用快捷入口（含「展开其余 / 添加应用」）已移除，
  // 这条用例依赖从侧栏点进应用页。等应用页的新入口定下来后，改成从新入口进入再恢复。
  it.skip("navigates OpenClaw and Hermes pages with underline tabs", async () => {
    const { default: App } = await import("@/App");
    renderApp(App);

    // 侧栏应用入口随 settings 异步加载显隐，等按钮出现再点
    // 点侧栏应用落在首页九宫格；页签里能看到自己在首页
    await waitFor(() => fireEvent.click(sidebarApp("OpenClaw")));
    const openclawTabs = await screen.findByRole("tablist", {
      name: "OpenClaw",
      hidden: true,
    });
    const pageTabs = within(openclawTabs).getAllByRole("tab", { hidden: true });
    // 首页 + 供应商 + 工作区；「配置」改为首页九宫格里的弹窗
    expect(pageTabs.map((tab) => tab.textContent)).toEqual([
      "appPage.home",
      "appPage.providers",
      "appPage.workspace",
    ]);
    expect(pageTabs[0]).toHaveAttribute("aria-selected", "true");
    expect(
      screen.queryByRole("group", { name: "OpenClaw", hidden: true }),
    ).not.toBeInTheDocument();

    // 首页宫格「配置」打开 env/tools/agents 弹窗
    fireEvent.click(
      within(document.getElementById("main-content") as HTMLElement).getByRole(
        "button",
        { name: "appPage.openclawConfig", hidden: true },
      ),
    );
    const configTabs = await screen.findByRole("tablist", {
      name: "appPage.openclawConfig",
      hidden: true,
    });
    const subTabs = within(configTabs).getAllByRole("tab", { hidden: true });
    expect(subTabs).toHaveLength(3);
    expect(subTabs[0]).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel", { hidden: true })).toHaveAttribute(
      "aria-labelledby",
      "openclaw-config-env",
    );

    // 从弹窗打开状态切到 Hermes：落首页，记忆/供应商经页签可达
    await waitFor(() => fireEvent.click(sidebarApp("Hermes")));
    const hermesTabs = await screen.findByRole("tablist", {
      name: "Hermes",
      hidden: true,
    });
    const hermesPageTabs = within(hermesTabs).getAllByRole("tab", {
      hidden: true,
    });
    expect(hermesPageTabs.map((tab) => tab.textContent)).toEqual([
      "appPage.home",
      "appPage.providers",
      "appPage.memory",
    ]);
    expect(hermesPageTabs[0]).toHaveAttribute("aria-selected", "true");
    // 供应商页签还能回到列表
    fireEvent.click(hermesPageTabs[1]);
    await waitFor(() =>
      expect(screen.getByTestId("provider-list")).toBeInTheDocument(),
    );

    // 记忆页：页头的 solid 主操作换成「保存」，两份记忆用二级页签
    fireEvent.click(hermesPageTabs[2]);
    const header = document.querySelector("header") as HTMLElement;
    const save = await within(header).findByRole("button", {
      name: "common.save",
      hidden: true,
    });
    expect(save).toHaveAttribute("aria-disabled", "true");
    expect(
      within(header).queryByRole("button", {
        name: /provider.addProvider/,
        hidden: true,
      }),
    ).not.toBeInTheDocument();
    const memoryTabs = await screen.findByRole("tablist", {
      name: "hermes.memory.fileTabs",
      hidden: true,
    });
    expect(
      within(memoryTabs).getAllByRole("tab", { hidden: true }),
    ).toHaveLength(2);
    await waitFor(() =>
      expect(
        screen.getAllByRole("textbox", {
          name: "hermes.memory.editorLabel",
          hidden: true,
        })[0],
      ).toHaveValue("agent notes"),
    );
  });

  it("lands the old skillsDiscovery view on the toolbox Skills tab", async () => {
    localStorage.setItem("phi-last-view", "skillsDiscovery");
    const { default: App } = await import("@/App");
    renderApp(App);

    // 「发现」是 Skills 页签里的二级页签，旧视图只能落到 Skills 页签本身
    const tablist = await screen.findByRole("tablist", {
      name: "nav.toolbox",
      hidden: true,
    });
    expect(
      within(tablist).getByRole("tab", { name: "Skills", hidden: true }),
    ).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("unified-skills-panel")).toBeInTheDocument();
  });
});
