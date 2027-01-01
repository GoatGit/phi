import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import zh from "@/i18n/locales/zh.json";
import {
  cwdBelongsToWorkspace,
  normalizeWorkspacePath,
} from "@/hooks/useWorkspaces";
import { SplitTerminalArea } from "@/components/terminal/SplitTerminalArea";
import { terminalApi } from "@/lib/api/terminal";
import { TooltipProvider } from "@/components/ui/tooltip";
import { WorkspacePage } from "@/components/workspace/WorkspacePage";
import type { TerminalWorkspace } from "@/components/terminal/useTerminalWorkspace";

vi.mock("@/components/terminal/TerminalPane", () => ({
  TerminalPane: () => <div data-testid="mock-terminal-pane" />,
}));

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
});

describe("RSI UX R02: 工作区终端状态连续性、分屏几何重排与跨上下文快捷键隔离", () => {
  it("P1-6: normalizeWorkspacePath 对 undefined/null 与 Windows 反斜杠路径具备完整空值防御", () => {
    expect(
      normalizeWorkspacePath(undefined as unknown as string),
    ).toBe("");
    expect(normalizeWorkspacePath(null as unknown as string)).toBe("");
    expect(normalizeWorkspacePath("C:\\Users\\dev\\phi\\")).toBe(
      "C:/Users/dev/phi",
    );
    expect(
      cwdBelongsToWorkspace(
        "C:\\Users\\dev\\phi\\.worktrees\\t1",
        "C:\\Users\\dev\\phi",
      ),
    ).toBe(true);
    expect(
      cwdBelongsToWorkspace(undefined as unknown as string, "/Users/dev/phi"),
    ).toBe(false);
  });

  it("P0-1: App.tsx 对全部工作区页签使用稳定 key=\"workspace\"，切页签绝不卸载 WorkspacePage", () => {
    const appSrc = fs.readFileSync(
      path.join(process.cwd(), "src/App.tsx"),
      "utf8",
    );
    expect(appSrc).toMatch(
      /workspaceTabFromView\(currentView\)\s*!==\s*null\s*\?\s*"workspace"/,
    );
  });

  it("P0-2: SplitTerminalArea 拖拽分屏/缩放导致窗格几何变化时必须重新调用 terminalApi.present", async () => {
    const callbacks: ResizeObserverCallback[] = [];
    const OrigRO = globalThis.ResizeObserver;
    class MockResizeObserver {
      cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
        callbacks.push(cb);
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    let leftWidth = 400;
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      const testEl = this as HTMLElement;
      const isArea = testEl.className?.includes("relative flex min-h-0");
      if (isArea) {
        return {
          x: 0,
          y: 0,
          width: 800,
          height: 600,
          top: 0,
          left: 0,
          right: 800,
          bottom: 600,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return {
        x: 0,
        y: 0,
        width: leftWidth,
        height: 600,
        top: 0,
        left: 0,
        right: leftWidth,
        bottom: 600,
        toJSON: () => ({}),
      } as DOMRect;
    };

    const presentSpy = vi
      .spyOn(terminalApi, "present")
      .mockResolvedValue(undefined as never);
    vi.spyOn(terminalApi, "setVisible").mockResolvedValue(undefined as never);

    try {
      const s1 = {
        id: "pane-1",
        appId: "claude" as const,
        title: "Claude",
        launchCwd: "/Users/dev/phi",
        phase: "running" as const,
        exitCode: null,
      };
      const s2 = {
        id: "pane-2",
        appId: "codex" as const,
        title: "Codex",
        launchCwd: "/Users/dev/phi",
        phase: "running" as const,
        exitCode: null,
      };

      render(
        <SplitTerminalArea
          tree={{
            kind: "split",
            axis: "x",
            ratio: 0.5,
            first: { kind: "pane", id: "pane-1" },
            second: { kind: "pane", id: "pane-2" },
          }}
          sessions={[s1 as never, s2 as never]}
          activePaneId="pane-1"
          onFocusPane={vi.fn()}
          onRatioChange={vi.fn()}
          onRestart={vi.fn()}
          onDirectory={vi.fn()}
          onInstall={vi.fn()}
        />,
      );

      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      const initialCalls = presentSpy.mock.calls.length;
      expect(initialCalls).toBeGreaterThan(0);

      // 模拟拖拽分隔条：窗格宽度从 400 变为 520，其他状态完全不变
      leftWidth = 520;
      await act(async () => {
        for (const cb of callbacks) {
          cb([], {} as ResizeObserver);
        }
        await new Promise((r) => setTimeout(r, 30));
      });

      expect(presentSpy.mock.calls.length).toBeGreaterThan(initialCalls);
    } finally {
      globalThis.ResizeObserver = OrigRO;
      HTMLElement.prototype.getBoundingClientRect = origRect;
    }
  });

  it("P0-3: 工作区终端页注册专属快捷键处理器，⌘W 仅关闭当前工作区聚焦终端，绝不误杀其他页终端", async () => {
    const s1 = {
      id: "ws-term-1",
      appId: "claude" as const,
      title: "Claude",
      launchCwd: "/Users/dev/phi",
      phase: "running" as const,
      exitCode: null,
    };
    const requestClose = vi.fn();
    const terminals = {
      sessions: [s1],
      current: null,
      supportedApps: ["claude", "codex"],
      canSpawn: vi.fn(() => true),
      launchSession: vi.fn(async () => s1),
      requestClose,
      restart: vi.fn(),
    } as unknown as TerminalWorkspace;

    let registered: ((action: string, id?: string) => boolean) | null = null;
    render(
      <TooltipProvider>
        <WorkspacePage
          workspace={{
            root: "/Users/dev/phi",
            name: "phi",
            projectName: "PHI",
            statuses: ["Todo"],
            defaultStatus: "Todo",
            taskPrefix: "PHI",
            valid: true,
            error: null,
            isGitRepo: true,
          }}
          tab="terminal"
          onTabChange={vi.fn()}
          terminals={terminals}
          activeWorkspaceTerminalId="ws-term-1"
          onSelectWorkspaceTerminal={vi.fn()}
          onRegisterTerminalAction={(fn) => {
            registered = fn;
          }}
          onRevealWorkspace={vi.fn()}
          onRemoveWorkspace={vi.fn()}
          onWorkspacesChanged={vi.fn()}
          onOpenSettingsApps={vi.fn()}
          onStartSession={vi.fn(async () => "ws-term-2")}
          onOpenSession={vi.fn(async () => true)}
          onOpenWorker={vi.fn(async () => true)}
          liveSessionIds={["ws-term-1"]}
        />
      </TooltipProvider>,
    );

    expect(registered).toBeTypeOf("function");
    const handled = registered!("close");
    expect(handled).toBe(true);
    expect(requestClose).toHaveBeenCalledWith(s1, false, []);

    // 点击新建终端按钮仍正常工作
    await userEvent.click(screen.getByRole("button", { name: "新建终端" }));
  });
});
