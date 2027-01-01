import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(resolve(p), "utf8");

describe("RSI W2 R06: PricingConfigPanel, form hooks timer cleanup, App checkEnvOnSwitch", () => {
  it("PricingConfigPanel guards toast.error and BillingDefaultsDialog save on mounted state", () => {
    const src = read("src/components/usage/PricingConfigPanel.tsx");
    expect(/catch\s*\(error\)\s*\{\s*if\s*\(isMounted\)\s*toast\.error\(/.test(src)).toBe(true);
    expect(src.includes("mountedRef")).toBe(true);
  });

  it("useBaseUrlState and useCodexConfigState clear pending setTimeout handles on unmount", () => {
    const base = read("src/components/providers/forms/hooks/useBaseUrlState.ts");
    expect(base.includes("clearTimeout")).toBe(true);
    expect(base.includes("resetTimerRef")).toBe(true);
    const codex = read("src/components/providers/forms/hooks/useCodexConfigState.ts");
    expect(codex.includes("clearTimeout")).toBe(true);
    expect(codex.includes("resetTimersRef")).toBe(true);
  });

  it("useApiKeyState drops redundant apiKey dependency from config sync effect", () => {
    const src = read("src/components/providers/forms/hooks/useApiKeyState.ts");
    expect(/\[initialConfig,\s*appType\]/.test(src)).toBe(true);
  });

  it("App.tsx checkEnvOnSwitch guards state updates with cancelled flag", () => {
    const src = read("src/App.tsx");
    expect(/checkEnvOnSwitch[\s\S]{0,600}if\s*\(cancelled\)\s*return/.test(src)).toBe(true);
  });
});
