import { describe, expect, it } from "vitest";
import { resolveStableProviderSessionId } from "@/lib/pluginSessionId";

describe("resolveStableProviderSessionId (I-049)", () => {
  it("prefers providerSessionId, then resumeId, then id", () => {
    expect(
      resolveStableProviderSessionId({
        id: "ui-1",
        resumeId: "res-1",
        providerSessionId: "prov-1",
      }),
    ).toBe("prov-1");
    expect(
      resolveStableProviderSessionId({ id: "ui-1", resumeId: "res-1" }),
    ).toBe("res-1");
    expect(resolveStableProviderSessionId({ id: "ui-1" })).toBe("ui-1");
    expect(resolveStableProviderSessionId(null)).toBeNull();
  });
});
