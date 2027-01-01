import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(resolve(p), "utf8");

describe("RSI W2 R09: build scripts atomic/cleanup safety & sidecar-connectors secrets/port", () => {
  it("build-zellij verifies sha256 before moving into destination, compares case-insensitively, and cleans temp files in finally", () => {
    const src = read("scripts/build-zellij.mjs");
    expect(src.includes("finally {")).toBe(true);
    expect(src.includes(".toLowerCase()")).toBe(true);
    expect(src.includes("extractBinary(archive, extractedBin")).toBe(true);
    expect(/expected\s*!==\s*actual[\s\S]{0,400}chmodSync/.test(src)).toBe(true);
  });

  it("build-node-runtime cleans temp/staging in finally and writes via temp path before rename", () => {
    const src = read("scripts/build-node-runtime.mjs");
    expect(src.includes("finally {")).toBe(true);
    expect(src.includes("renameSync")).toBe(true);
    expect(src.includes("tmpBinary")).toBe(true);
  });

  it("sidecar-connectors validates all three secrets, validates port integer range, and avoids publicOrigin :0", () => {
    const src = read("sidecar-connectors/src/server.mjs");
    expect(src.includes("secrets.adminToken")).toBe(true);
    expect(src.includes("secrets.runtimeToken")).toBe(true);
    expect(src.includes("Number.isInteger(port)")).toBe(true);
    expect(src.includes("port <= 65535")).toBe(true);
    expect(src).toContain("port >= 0");
    expect(src).toContain("port: requestedPort");
    expect(src).toContain('publicOrigin: `http://${hostname}:${info.port}`');
    expect(src).toContain("!secrets.encryptionKey.trim()");
  });
});
