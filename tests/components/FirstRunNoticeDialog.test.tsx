import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  versions: vi.fn(),
  login: vi.fn(),
  save: vi.fn(),
  settings: undefined as { firstRunNoticeConfirmed?: boolean } | undefined,
}));

vi.mock("@/lib/api", () => ({
  settingsApi: {
    getCliLoginState: mocks.login,
    save: mocks.save,
    getToolVersions: mocks.versions,
  },
}));
vi.mock("@/lib/query", () => ({
  useSettingsQuery: () => ({ data: mocks.settings }),
}));
vi.mock("@tauri-apps/api/app", () => ({
  getVersion: async () => "1.2.3",
}));

import { FirstRunNoticeDialog } from "@/components/FirstRunNoticeDialog";

function Harness({ client }: { client: QueryClient }) {
  return (
    <QueryClientProvider client={client}>
      <FirstRunNoticeDialog />
    </QueryClientProvider>
  );
}

function renderDialog() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return { client, ...render(<Harness client={client} />) };
}

describe("FirstRunNoticeDialog", () => {
  beforeEach(() => {
    mocks.settings = { firstRunNoticeConfirmed: undefined };
    mocks.save.mockReset().mockResolvedValue(true);
  });

  it("keeps the notice open on a write failure and allows a retry", async () => {
    mocks.save
      .mockRejectedValueOnce(Error("offline"))
      .mockResolvedValueOnce(undefined);
    renderDialog();
    const confirm = screen.getByRole("button", {
      name: "firstRunNotice.confirm",
    });
    fireEvent.click(confirm);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "firstRunNotice.saveFailed",
    );
    fireEvent.click(confirm);
    await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("alert")).toBeNull();
  });
  it("shows the two things PHI did on a fresh install", async () => {
    renderDialog();
    expect(await screen.findByText("firstRunNotice.title")).toBeInTheDocument();
    // 说明拆成「分工协作」和「本地优先、原配置不动」两条，标题与解释分开渲染
    expect(screen.getByText("firstRunNotice.botsTitle")).toBeInTheDocument();
    expect(screen.getByText("firstRunNotice.keepTitle")).toBeInTheDocument();
    expect(screen.getByText("firstRunNotice.botsBody")).toBeInTheDocument();
    expect(screen.getByText("firstRunNotice.keepBody")).toBeInTheDocument();
  });

  it("only checks installed versions when requested and does not imply login", async () => {
    mocks.versions.mockResolvedValueOnce([
      { name: "codex", version: "1.2.3" },
      { name: "gemini", version: null, installed_but_broken: true },
    ]);
    renderDialog();
    expect(mocks.versions).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByText("firstSteps.scan"));
    expect(await screen.findByText("1.2.3")).toBeTruthy();
    expect(screen.getByText("firstSteps.broken")).toBeTruthy();
    expect(screen.getByText("firstSteps.ready")).toBeTruthy();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("checks sign-in only on request and skips unsupported or broken tools", async () => {
    mocks.versions.mockResolvedValueOnce([
      { name: "codex", version: "1.0" },
      { name: "gemini", version: "1.2" },
      { name: "claude", version: "2", installed_but_broken: true },
    ]);
    mocks.login.mockResolvedValueOnce("signedIn");
    renderDialog();
    fireEvent.click(await screen.findByText("firstSteps.scan"));
    const button = await screen.findByText("firstSteps.checkLogin");
    expect(screen.getByText("firstSteps.manual")).toBeTruthy();
    expect(screen.getByText("firstSteps.unchecked")).toBeTruthy();
    expect(mocks.login).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(await screen.findByText("firstSteps.signedIn")).toBeTruthy();
    expect(screen.getByText("firstSteps.notTested")).toBeTruthy();
    expect(mocks.login).toHaveBeenCalledTimes(1);
    expect(mocks.login).toHaveBeenCalledWith("codex");
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it("records the confirmation and closes", async () => {
    const view = renderDialog();
    fireEvent.click(
      await screen.findByRole("button", { name: "firstRunNotice.confirm" }),
    );
    await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
    expect(mocks.save).toHaveBeenCalledWith(
      expect.objectContaining({
        firstRunNoticeConfirmed: true,
        newLayoutNoticeConfirmed: true,
        whatsNewSeenVersion: "1.2.3",
      }),
    );
    // 保存后重新读到 confirmed，弹窗不再出现
    mocks.settings = { firstRunNoticeConfirmed: true };
    view.rerender(<Harness client={view.client} />);
    expect(screen.queryByText("firstRunNotice.title")).not.toBeInTheDocument();
  });

  it("stays closed once the user has confirmed", () => {
    mocks.settings = { firstRunNoticeConfirmed: true };
    renderDialog();
    expect(screen.queryByText("firstRunNotice.title")).not.toBeInTheDocument();
    expect(mocks.save).not.toHaveBeenCalled();
  });
});
