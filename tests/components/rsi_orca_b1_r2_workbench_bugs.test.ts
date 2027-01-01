import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

describe("RSI Orca-Win B1 R2: workbench reliability bugs", () => {
  it("guards os.killpg against ProcessLookupError in scripts/runtime_jobs.py", () => {
    const py = fs.readFileSync(path.resolve("scripts/runtime_jobs.py"), "utf8");
    expect(py).toContain("ProcessLookupError");
    const matches = py.match(/os\.killpg\(/g) ?? [];
    expect(matches.length).toBeGreaterThanOrEqual(2);
    expect((py.match(/except ProcessLookupError/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("guards zero-size resize and stale closure in WorkspaceDock.tsx", () => {
    const src = fs.readFileSync(
      path.resolve("src/components/workspace/WorkspaceDock.tsx"),
      "utf8",
    );
    expect(src).toMatch(/rect\.height\s*<=\s*0|rect\.width\s*<=\s*0|span\s*<=\s*0/);
    expect(src).toMatch(/set\(\(prev\)\s*=>/);
  });

  it("excludes form controls and stabilizes listener in VisualStudio.tsx paste handler", () => {
    const src = fs.readFileSync(
      path.resolve("src/components/plugins/visual/VisualStudio.tsx"),
      "utf8",
    );
    expect(src).toMatch(/input,\s*textarea,\s*select/);
    expect(src).toContain("loadRef.current");
  });

  it("keeps onChange in a ref and disables viewport buttons while loading in DesignPreview.tsx", () => {
    const src = fs.readFileSync(
      path.resolve("src/components/plugins/visual/DesignPreview.tsx"),
      "utf8",
    );
    expect(src).toContain("onChangeRef.current");
    expect(src).toMatch(/aria-pressed=\{width === w\}[\s\S]{0,40}/);
    const vpIdx = src.indexOf("[390, 768, 1280].map");
    expect(vpIdx).toBeGreaterThan(-1);
    expect(src.slice(vpIdx, vpIdx + 300)).toContain("disabled={disabled || loading}");
  });
});
