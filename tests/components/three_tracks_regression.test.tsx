import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  getWorkspaceShellOverride,
  isValidWslDistro,
  setWorkspaceShellOverride,
  windowsToWslPath,
  wslToWindowsPath,
} from "@/lib/workspaceShell";
import { parseApprovalPrompt } from "../../mobile/src/lib/pairing";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string) => k,
  }),
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

describe("workspaceShell helpers (I-057 / I-060)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("translates Windows and WSL paths cleanly", () => {
    expect(windowsToWslPath("C:\\Users\\dev\\my repo")).toBe(
      "/mnt/c/Users/dev/my repo",
    );
    expect(windowsToWslPath("D:/")).toBe("/mnt/d");
    expect(windowsToWslPath("\\\\server\\share")).toBeNull();
    expect(wslToWindowsPath("/mnt/c/Users/dev/my repo")).toBe(
      "C:\\Users\\dev\\my repo",
    );
    expect(wslToWindowsPath("/mnt/d")).toBe("D:\\");
    expect(wslToWindowsPath("/home/user")).toBeNull();
  });

  it("persists per-workspace shell overrides and rejects invalid distro names", () => {
    expect(getWorkspaceShellOverride("/repo/a")).toEqual({ shell: "auto" });
    setWorkspaceShellOverride("/repo/a/", {
      shell: "wsl",
      wslDistro: "Ubuntu-24.04",
    });
    expect(getWorkspaceShellOverride("/repo/a")).toEqual({
      shell: "wsl",
      wslDistro: "Ubuntu-24.04",
    });
    expect(isValidWslDistro("Ubuntu; rm -rf /")).toBe(false);
    expect(() =>
      setWorkspaceShellOverride("/repo/a", {
        shell: "wsl",
        wslDistro: "Ubuntu; rm -rf /",
      }),
    ).toThrow();
    setWorkspaceShellOverride("/repo/a", { shell: "auto" });
    expect(getWorkspaceShellOverride("/repo/a")).toEqual({ shell: "auto" });
  });
});

describe("mobile parseApprovalPrompt (I-062)", () => {
  it("extracts command and flags high-risk operations", () => {
    const res = parseApprovalPrompt(
      "请确认是否清理临时构建目录 [[AWAIT_USER]]\n```sh\nrm -rf ./dist\n```",
    );
    expect(res.summary).toBe("请确认是否清理临时构建目录");
    expect(res.command).toBe("rm -rf ./dist");
    expect(res.highRisk).toBe(true);
  });

  it("handles inline command with normal risk", () => {
    const res = parseApprovalPrompt("准备执行 `pnpm test` 验证改动 [[AWAIT_USER]]");
    expect(res.command).toBe("pnpm test");
    expect(res.highRisk).toBe(false);
  });
});

describe("DevicesSection stop-direct and QR code (F-034)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("shows pause-direct button when running and calls net_stop", async () => {
    const { DevicesSection } = await import(
      "@/components/settings/DevicesSection"
    );
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "net_status") {
        return Promise.resolve({
          running: true,
          nodeId: "a".repeat(64),
          displayName: "My Mac",
          platform: "macos",
          brokerOrigin: "https://broker.example",
          trustedCount: 0,
          lastError: null,
        });
      }
      if (cmd === "net_nodes_list") return Promise.resolve([]);
      if (cmd === "net_stop") {
        return Promise.resolve({
          running: false,
          nodeId: "a".repeat(64),
          displayName: "My Mac",
          platform: "macos",
          brokerOrigin: "https://broker.example",
          trustedCount: 0,
          lastError: null,
        });
      }
      if (cmd === "net_pair_create") {
        return Promise.resolve({
          code: "123456",
          expiresAt: Date.now() + 60_000,
          expiresIn: 60,
        });
      }
      if (cmd === "net_pair_poll") {
        return Promise.resolve({ status: "pending", peer: null });
      }
      return Promise.resolve(null);
    });

    render(<DevicesSection />);
    const pauseBtn = await screen.findByRole("button", { name: /暂停直连/ });
    fireEvent.click(pauseBtn);
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("net_stop"));
    expect(await screen.findByRole("button", { name: /开启直连/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /添加设备/ }));
    expect(await screen.findByRole("img", { name: "手机扫码配对二维码" })).toBeTruthy();
  });
});

describe("RepoFilesBrowser Git diff tab and multi-tab files (F-032)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("opens multiple file tabs and switches to Git changes panel", async () => {
    const { RepoFilesBrowser } = await import(
      "@/components/workspace/RepoFilesBrowser"
    );
    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "workspace_fs_list") {
        return Promise.resolve([
          { name: "a.ts", path: "a.ts", isDir: false, size: 12 },
          { name: "b.ts", path: "b.ts", isDir: false, size: 12 },
        ]);
      }
      if (cmd === "workspace_fs_read") {
        const p = String(args?.path ?? "");
        return Promise.resolve({
          path: p,
          content: `// content of ${p}`,
          truncated: false,
          isBinary: false,
        });
      }
      if (cmd === "workspace_git_diff") {
        return Promise.resolve({
          isRepo: true,
          branch: "main",
          files: [{ status: "M", path: "a.ts" }],
          diff: "diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-old\n+new",
          truncated: false,
        });
      }
      return Promise.resolve(null);
    });

    render(<RepoFilesBrowser root="/repo" />);
    fireEvent.click(await screen.findByRole("button", { name: "a.ts" }));
    expect(await screen.findByRole("button", { name: "关闭 a.ts" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "b.ts" }));
    expect(await screen.findByRole("button", { name: "关闭 b.ts" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "关闭 a.ts" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Git 变更/ }));
    expect(await screen.findByText("main")).toBeTruthy();
    expect(await screen.findByText("+new")).toBeTruthy();
  });
});
