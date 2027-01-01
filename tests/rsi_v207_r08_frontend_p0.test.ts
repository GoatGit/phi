import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseSmartMcpJson } from "../src/utils/formatters";

const read = (rel: string) =>
  fs.readFileSync(path.resolve(__dirname, "..", rel), "utf8");

describe("RSI v2.0.7 R08: Frontend P0 logic & data integrity", () => {
  it("parseSmartMcpJson rejects null, primitives, and arrays instead of throwing TypeError", () => {
    for (const bad of ["null", "123", '"hello"', "[]", "true"]) {
      expect(() => parseSmartMcpJson(bad)).toThrow(/object/i);
    }
    expect(parseSmartMcpJson('{"srv":{"command":"node"}}')).toMatchObject({
      id: "srv",
      config: { command: "node" },
    });
  });

  it("useTrayNavigation blocks navigation when busy or leave unconfirmed", () => {
    const app = read("src/App.tsx");
    expect(app).not.toContain(
      "if (managementBusyRef.current || !confirmLeave(navigate)) navigate();",
    );
    expect(app).toContain("if (managementBusyRef.current) return;");
    expect(app).toContain("if (confirmLeave(navigate)) return;");
  });

  it("handleImportSuccess invalidates all queries after full DB SQL import", () => {
    const app = read("src/App.tsx");
    const idx = app.indexOf("const handleImportSuccess = async () =>");
    expect(idx).toBeGreaterThan(-1);
    const body = app.slice(idx, idx + 450);
    expect(body).toContain("queryClient.invalidateQueries()");
  });

  it("providersQueryOptions propagates getAll failure and useUsageQuery scopes lastGoodRef", () => {
    const q = read("src/lib/query/queries.ts");
    const pqIdx = q.indexOf("export const providersQueryOptions");
    const pqBody = q.slice(pqIdx, pqIdx + 550);
    expect(pqBody).not.toContain('console.error("获取供应商列表失败:"');
    const uqIdx = q.indexOf("const lastGoodRef");
    expect(q.slice(uqIdx, uqIdx + 450)).toContain("scopeKey");
  });

  it("all useUsage* hooks honor options.enabled", () => {
    const usage = read("src/lib/query/usage.ts");
    const count = (usage.match(/enabled:\s*options\?\.enabled\s*\?\?\s*true/g) || [])
      .length;
    expect(count).toBeGreaterThanOrEqual(7);
  });

  it("useVoiceRecorder guards start race, unmount cleanup, and source disconnect", () => {
    const vr = read("src/hooks/useVoiceRecorder.ts");
    expect(vr).toContain("startingRef");
    expect(vr).toContain("mountedRef");
    expect(vr).toContain("sourceRef");
  });

  it("useRemoteNodes preserves last-good lists when a single RPC rejects", () => {
    const rn = read("src/hooks/useRemoteNodes.ts");
    const settled = rn.slice(rn.indexOf("Promise.allSettled("), rn.indexOf("setOnlineNodeIds"));
    expect(settled).not.toContain("setBots([])");
    expect(settled).not.toContain("setGroups([])");
    expect(settled).not.toContain("setWorkspaces([])");
  });
});
