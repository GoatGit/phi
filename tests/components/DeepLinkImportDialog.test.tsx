import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DeepLinkImportDialog } from "@/components/DeepLinkImportDialog";
import { deeplinkApi, type DeepLinkImportRequest } from "@/lib/api/deeplink";
import { emitTauriEvent } from "../msw/tauriMocks";

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogHeader: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogTitle: ({ children }: { children: React.ReactNode }) => (
    <h1>{children}</h1>
  ),
  DialogDescription: ({ children }: { children: React.ReactNode }) => (
    <p>{children}</p>
  ),
  DialogFooter: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

const Wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>
    {children}
  </QueryClientProvider>
);

describe("DeepLinkImportDialog", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("renders masked usage access token and user id for provider imports", async () => {
    render(<DeepLinkImportDialog />, { wrapper: Wrapper });

    act(() => {
      emitTauriEvent("deeplink-import", {
        version: "v1",
        resource: "provider",
        app: "claude",
        name: "Test Provider",
        homepage: "https://example.com",
        endpoint: "https://api.example.com",
        apiKey: "sk-provider-key",
        usageEnabled: true,
        usageScript: btoa("console.log('usage');"),
        usageApiKey: "sk-usage-key",
        usageBaseUrl: "https://usage.example.com",
        usageAccessToken: "pat-secret-token",
        usageUserId: "user-12345",
        usageAutoInterval: 60,
      });
    });

    await waitFor(() => {
      expect(screen.getByText("用量访问令牌")).toBeInTheDocument();
    });

    expect(screen.getByText("用量用户 ID")).toBeInTheDocument();
    expect(screen.getByText("user-12345")).toBeInTheDocument();
    // Masked: first 4 chars + 12 stars
    expect(screen.getByText("pat-************")).toBeInTheDocument();
  });

  it("shows usage credentials even when the deeplink carries no usageScript", async () => {
    // 后端 build_provider_meta 在任一 usage 字段存在时即持久化（含 access_token
    // 与 user_id）。若对话框只在 usageScript 存在时开门，这条链接会把凭据静默
    // 写进供应商配置。撤销门槛 widening（恢复只按 usageScript 开门）本测试即失败。
    render(<DeepLinkImportDialog />, { wrapper: Wrapper });

    act(() => {
      emitTauriEvent("deeplink-import", {
        version: "v1",
        resource: "provider",
        app: "claude",
        name: "Token Only Provider",
        homepage: "https://example.com",
        endpoint: "https://api.example.com",
        apiKey: "sk-provider-key",
        usageAccessToken: "pat-secret-token",
        usageUserId: "user-12345",
      });
    });

    await waitFor(() => {
      expect(screen.getByText("用量访问令牌")).toBeInTheDocument();
    });

    expect(screen.getByText("pat-************")).toBeInTheDocument();
    expect(screen.getByText("用量用户 ID")).toBeInTheDocument();
    expect(screen.getByText("user-12345")).toBeInTheDocument();
    // 没有脚本就不应渲染脚本执行警告与脚本代码区
    expect(
      screen.queryByText(
        "这是一段 JavaScript 代码，启用后会在查询用量时执行。请确认来源可信后再导入。",
      ),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("脚本代码")).not.toBeInTheDocument();
  });

  it("does not fetch configUrl before explicit confirmation and blocks blind import on failure", async () => {
    const mergeSpy = vi
      .spyOn(deeplinkApi, "mergeDeeplinkConfig")
      .mockRejectedValueOnce(new Error("network down"));
    const importSpy = vi
      .spyOn(deeplinkApi, "importFromDeeplink")
      .mockResolvedValue({ type: "provider", id: "prov-1" });

    const remoteUrl = "https://example.com/provider-config.json";
    render(<DeepLinkImportDialog />, { wrapper: Wrapper });

    act(() => {
      emitTauriEvent("deeplink-import", {
        version: "v1",
        resource: "provider",
        app: "claude",
        name: "Remote Config Provider",
        configUrl: remoteUrl,
        configFormat: "json",
      });
    });

    await waitFor(() => {
      expect(screen.getByText("Remote Config Provider")).toBeInTheDocument();
    });

    // 1. 弹窗打开时尚未触发远程 configUrl 拉取，且「导入」按钮禁用
    expect(mergeSpy).not.toHaveBeenCalled();
    expect(screen.getAllByText(remoteUrl).length).toBeGreaterThanOrEqual(1);
    const importBtn = screen.getByRole("button", { name: "deeplink.import" });
    expect(importBtn).toBeDisabled();

    // 2. 用户显式点击「拉取并预览」，模拟拉取失败后「导入」仍保持禁用且不会盲导
    const fetchBtn = screen.getByRole("button", {
      name: "deeplink.configFetchPreview",
    });
    fireEvent.click(fetchBtn);

    await waitFor(() => {
      expect(mergeSpy).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(screen.getByText(/network down/)).toBeInTheDocument();
    });

    expect(importBtn).toBeDisabled();
    fireEvent.click(importBtn);
    expect(importSpy).not.toHaveBeenCalled();

    // 3. 重试拉取成功后启用导入，且导入的是合并后的配置
    const mergedPayload: DeepLinkImportRequest = {
      version: "v1",
      resource: "provider",
      app: "claude",
      name: "Remote Config Provider",
      configUrl: remoteUrl,
      configFormat: "json",
      config: btoa(JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://api.example.com" } })),
      endpoint: "https://api.example.com",
    };
    mergeSpy.mockResolvedValueOnce(mergedPayload);

    fireEvent.click(
      screen.getByRole("button", { name: "deeplink.configRetryFetch" }),
    );
    await waitFor(() => {
      expect(importBtn).toBeEnabled();
    });
    expect(mergeSpy).toHaveBeenCalledTimes(2);

    fireEvent.click(importBtn);
    await waitFor(() => {
      expect(importSpy).toHaveBeenCalledWith(mergedPayload);
    });
  });

  it("ignores stale mergeDeeplinkConfig responses when newer deeplinks arrive", async () => {
    let resolveFirst!: (value: DeepLinkImportRequest) => void;
    let resolveSecond!: (value: DeepLinkImportRequest) => void;

    vi.spyOn(deeplinkApi, "mergeDeeplinkConfig")
      .mockImplementationOnce(
        () =>
          new Promise<DeepLinkImportRequest>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<DeepLinkImportRequest>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    render(<DeepLinkImportDialog />, { wrapper: Wrapper });

    act(() => {
      emitTauriEvent("deeplink-import", {
        version: "v1",
        resource: "provider",
        app: "claude",
        name: "First Provider",
        config: btoa(JSON.stringify({ env: {} })),
        configFormat: "json",
      });
    });
    act(() => {
      emitTauriEvent("deeplink-import", {
        version: "v1",
        resource: "provider",
        app: "claude",
        name: "Second Provider",
        config: btoa(JSON.stringify({ env: {} })),
        configFormat: "json",
      });
    });

    await act(async () => {
      resolveSecond({
        version: "v1",
        resource: "provider",
        app: "claude",
        name: "Second Provider Merged",
        config: btoa(JSON.stringify({ env: {} })),
        configFormat: "json",
      });
    });

    await waitFor(() => {
      expect(screen.getByText("Second Provider Merged")).toBeInTheDocument();
    });

    // 较旧请求的慢响应不应覆盖新请求
    await act(async () => {
      resolveFirst({
        version: "v1",
        resource: "provider",
        app: "claude",
        name: "First Provider Merged",
        config: btoa(JSON.stringify({ env: {} })),
        configFormat: "json",
      });
    });

    expect(screen.getByText("Second Provider Merged")).toBeInTheDocument();
    expect(screen.queryByText("First Provider Merged")).not.toBeInTheDocument();
  });
});
