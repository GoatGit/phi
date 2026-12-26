import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(resolve(p), "utf8");

describe("RSI W2 R08: mobile lifecycle, wake storm, unregister error, and stale guards", () => {
  it("ChatTab includes loadedDraftKey in persist deps, removes dead loadedDraftKeyRef, and resets voice on node switch", () => {
    const src = read("mobile/src/components/ChatTab.tsx");
    expect(src.includes("loadedDraftKeyRef")).toBe(false);
    expect(/\[draftCacheKey,\s*draft,\s*loadedDraftKey\]/.test(src)).toBe(true);
    expect(/\[selected\?\.kind,\s*selected\?\.id,\s*node\.nodeId\]/.test(src)).toBe(true);
  });

  it("mobile App.tsx separates visibility reconnect vs poll wake guards and guards markConnected on unmount", () => {
    const src = read("mobile/src/App.tsx");
    expect(src.includes("pollWakeInFlightRef")).toBe(true);
    expect(src.includes("mountedRef")).toBe(true);
    expect(src.includes("await mobileApi.reconnectAll()")).toBe(false);
    expect(/visibilityInFlightRef\.current\s*=\s*true;[\s\S]{0,600}Promise\.allSettled/.test(src)).toBe(true);
  });

  it("DevicesTab only blames cloud unregister when error includes remote_unregister_failed", () => {
    const src = read("mobile/src/components/DevicesTab.tsx");
    expect(src.includes("remote_unregister_failed")).toBe(true);
  });

  it("TasksTab guards transcribeFlashAudio finally on current controller and includes onConnected dep", () => {
    const src = read("mobile/src/components/TasksTab.tsx");
    expect(/if\s*\(voiceAbortRef\.current\s*===\s*controller\)\s*\{\s*voiceAbortRef\.current\s*=\s*null;\s*setTranscribing\(false\);\s*\}/.test(src)).toBe(true);
    expect(/\[node\.nodeId,\s*activeRoot,\s*onConnected\]/.test(src)).toBe(true);
  });

  it("ReviewTab includes onConnected dep in loadDiff", () => {
    const src = read("mobile/src/components/ReviewTab.tsx");
    expect(/\[node\.nodeId,\s*activeRoot,\s*onConnected\]/.test(src)).toBe(true);
  });
});
