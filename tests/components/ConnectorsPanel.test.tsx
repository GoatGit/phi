import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { ConnectorsPanel } from "@/components/connectors/ConnectorsPanel";
import { ConnectorLogo } from "@/components/connectors/ConnectorLogo";
import { connectorsApi } from "@/lib/api/connectors";
import { mcpApi } from "@/lib/api/mcp";

function renderPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  vi.spyOn(mcpApi, "getAllServers").mockResolvedValue({});
  vi.spyOn(connectorsApi, "detectGhAuth").mockResolvedValue({
    installed: true,
    loggedIn: true,
    account: "GoatGit",
  });
  vi.spyOn(connectorsApi, "openConnectorStatus").mockResolvedValue({
    installed: false,
    binaryPath: null,
    managedRunning: false,
    managedPid: null,
    endpointUrl: "http://127.0.0.1:38910/mcp",
    reachable: true,
    latencyMs: 5,
    message: "ok",
  });
  return render(
    <QueryClientProvider client={client}>
      <ConnectorsPanel />
    </QueryClientProvider>,
  );
}

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
  i18n.changeLanguage("zh");
});

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("ConnectorsPanel 统一连接器市场", () => {
  it("合并为单一列表，置顶展示精选连接器并统一使用新版一键授权/复用 gh", async () => {
    const catalogSpy = vi
      .spyOn(connectorsApi, "openConnectorCatalog")
      .mockResolvedValue({
        ready: true,
        origin: "http://127.0.0.1:38910",
        mcpUrl: "http://127.0.0.1:38910/mcp",
        totalProviders: 1788,
        filteredTotal: 2,
        connectedCount: 1,
        message: "ok",
        items: [
          {
            service: "github",
            displayName: "GitHub",
            categories: ["Developer Tools"],
            authTypes: ["oauth2"],
            auth: [],
            homepageUrl: "https://github.com",
            actionCount: 50,
            connected: false,
            featured: true,
          },
          {
            service: "gmail",
            displayName: "Gmail",
            categories: ["Productivity"],
            authTypes: ["oauth2"],
            auth: [],
            homepageUrl: "https://mail.google.com",
            actionCount: 47,
            connected: true,
            featured: true,
          },
        ],
      });
    const oauthSpy = vi
      .spyOn(connectorsApi, "startBrokerOAuth")
      .mockResolvedValue({
        started: true,
        authUrl: "https://connect.composio.dev/link/test",
        callbackUrl: "http://127.0.0.1:9999/cb",
        mode: "pool:composio",
        message: "已打开浏览器",
      });

    renderPanel();

    expect(await screen.findByText("GitHub")).toBeTruthy();
    expect(screen.getByText("Gmail")).toBeTruthy();
    expect(screen.queryByText("高频精选")).toBeNull();
    expect(screen.queryByText("全量聚合网关")).toBeNull();

    // 点击 GitHub 展开后支持复用 gh 与新版一键浏览器授权
    await userEvent.click(screen.getByText("GitHub"));
    expect(await screen.findByRole("button", { name: /复用 gh \(GoatGit\)/ })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: /一键浏览器授权/ }));

    await waitFor(() => {
      expect(oauthSpy).toHaveBeenCalledWith("github");
    });
    expect(catalogSpy).toHaveBeenCalled();
  });

  it("非 GitHub 连接器（如飞书/Slack）即使 docsUrl 指向 github.com 也不会回退成 GitHub 图标", () => {
    const { container } = render(
      <ConnectorLogo
        id="connector-feishu"
        name="飞书 / Lark"
        homepageUrl="https://github.com/larksuite/lark-openapi-mcp"
      />,
    );
    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toContain("lark");
    expect(img?.getAttribute("src")).not.toContain("github.com");
  });
});
