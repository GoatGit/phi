import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

const listNodesMock = vi.fn();
const allRemoteBotsMock = vi.fn();
const allRemoteGroupsMock = vi.fn();
const allRemoteWorkspacesMock = vi.fn();

vi.mock("@/lib/api/net", () => ({
  netApi: {
    listNodes: (...args: unknown[]) => listNodesMock(...args),
    allRemoteBots: (...args: unknown[]) => allRemoteBotsMock(...args),
    allRemoteGroups: (...args: unknown[]) => allRemoteGroupsMock(...args),
    allRemoteWorkspaces: (...args: unknown[]) => allRemoteWorkspacesMock(...args),
  },
}));

describe("useRemoteNodes relay throttling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    listNodesMock.mockReset().mockResolvedValue([{ nodeId: "n1", platform: "macos" }]);
    allRemoteBotsMock.mockReset().mockResolvedValue([{ nodeId: "n1", ok: true, bots: [] }]);
    allRemoteGroupsMock.mockReset().mockResolvedValue([{ nodeId: "n1", ok: true, groups: [] }]);
    allRemoteWorkspacesMock.mockReset().mockResolvedValue([{ nodeId: "n1", ok: true, workspaces: [] }]);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("pauses 25s interval polling while hidden and throttles rapid focus wakes", async () => {
    const { useRemoteNodes } = await import("@/hooks/useRemoteNodes");
    renderHook(() => useRemoteNodes(25_000));

    await act(async () => {
      await Promise.resolve();
    });
    expect(listNodesMock).toHaveBeenCalledTimes(1);

    // Hide window: interval ticks must NOT fire RPCs
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    await act(async () => {
      vi.advanceTimersByTime(60_000);
      await Promise.resolve();
    });
    expect(listNodesMock).toHaveBeenCalledTimes(1);

    // Show window and spam focus/online within 5s: only ONE refresh fires
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(listNodesMock).toHaveBeenCalledTimes(2);

    // After 5s cooldown, a new focus triggers refresh
    await act(async () => {
      vi.advanceTimersByTime(5_100);
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(listNodesMock).toHaveBeenCalledTimes(3);
  });
});
