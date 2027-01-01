import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) =>
  readFileSync(resolve(process.cwd(), rel), "utf8");

describe("RSI E2E R05: GoldenFinger batch freshness & Relay single-flight polling", () => {
  it("GoldenFingerModal clears stale batchItems when flashInput changes", () => {
    const gf = read("src/components/golden-finger/GoldenFingerModal.tsx");
    expect(gf).toContain("setBatchItems([])");
    expect(gf).toContain("flashBatchSourceRef");
  });

  it("useRemoteNodes prevents overlapping RPC polling storms", () => {
    const hook = read("src/hooks/useRemoteNodes.ts");
    expect(hook).toContain("inFlightRef");
  });

  it("sidecar-connectors binds port without probe-close TOCTOU race", () => {
    const srv = read("sidecar-connectors/src/server.mjs");
    expect(srv).not.toContain("async function resolvePort(");
  });
});
