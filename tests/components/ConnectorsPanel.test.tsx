import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { ConnectorsPanel } from "@/components/connectors/ConnectorsPanel";
import { CONNECTOR_CATALOG } from "@/config/connectors";
import { mcpApi } from "@/lib/api/mcp";
import type { McpServersMap } from "@/types";

function renderPanel(initialServers: McpServersMap = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  vi.spyOn(mcpApi, "getAllServers").mockResolvedValue(initialServers);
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

describe("ConnectorsPanel 工具箱连接器", () => {
  it("展示全量聚合网关与高频精选连接器，并支持按分类与关键词筛选", async () => {
    expect(CONNECTOR_CATALOG.length).toBeGreaterThanOrEqual(10);
    const ids = new Set<string>();
    for (const c of CONNECTOR_CATALOG) {
      expect(ids.has(c.id)).toBe(false);
      ids.add(c.id);
    }

    renderPanel();

    expect(await screen.findByText("OpenConnector")).toBeTruthy();
    expect(screen.getByText("Composio / Rube")).toBeTruthy();
    expect(screen.getByText("Activepieces")).toBeTruthy();
    expect(screen.getByText("GitHub")).toBeTruthy();
    expect(screen.getByText("飞书 / Lark")).toBeTruthy();
    expect(screen.getByText("Telegram")).toBeTruthy();

    const search = screen.getByPlaceholderText(/搜索连接器/);
    await userEvent.type(search, "飞书");
    expect(screen.getByText("飞书 / Lark")).toBeTruthy();
    expect(screen.queryByText("OpenConnector")).toBeNull();
  });

  it("点击连接 OpenConnector 并保存时，写入统一 MCP 配置并同步所选引擎", async () => {
    const upsertSpy = vi
      .spyOn(mcpApi, "upsertUnifiedServer")
      .mockResolvedValue(undefined);

    renderPanel();
    await screen.findByText("OpenConnector");

    const connectButtons = screen.getAllByRole("button", { name: "连接" });
    await userEvent.click(connectButtons[0]);

    const urlInput = screen.getByLabelText(/MCP Endpoint URL/) as HTMLInputElement;
    await userEvent.clear(urlInput);
    await userEvent.type(urlInput, "http://127.0.0.1:4100/mcp");

    const tokenInput = screen.getByLabelText(/Access Token/);
    await userEvent.type(tokenInput, "oc_secret_token");

    await userEvent.click(screen.getByRole("button", { name: "保存并启用" }));

    await waitFor(() => {
      expect(upsertSpy).toHaveBeenCalledTimes(1);
    });
    const saved = upsertSpy.mock.calls[0][0];
    expect(saved.id).toBe("connector-openconnector");
    expect(saved.source).toBe("connector");
    expect(saved.server.type).toBe("http");
    expect(saved.server.url).toBe("http://127.0.0.1:4100/mcp");
    expect(saved.server.headers?.Authorization).toBe("Bearer oc_secret_token");
    expect(saved.apps.claude).toBe(true);
    expect(saved.apps.codex).toBe(true);
  });

  it("已连接的连接器显示状态与配置/断开按钮，确认断开会删除对应 MCP 条目", async () => {
    const deleteSpy = vi
      .spyOn(mcpApi, "deleteUnifiedServer")
      .mockResolvedValue(true);

    renderPanel({
      "connector-github": {
        id: "connector-github",
        name: "GitHub",
        source: "connector",
        server: {
          type: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_test" },
        },
        apps: {
          claude: true,
          codex: true,
          gemini: false,
          opencode: false,
          openclaw: false,
          hermes: false,
        },
      },
    });

    expect(await screen.findByText("已同步至 2 个引擎")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "断开" }));
    const confirmButtons = screen.getAllByRole("button", { name: "断开" });
    await userEvent.click(confirmButtons[confirmButtons.length - 1]);

    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith("connector-github");
    });
  });
});
