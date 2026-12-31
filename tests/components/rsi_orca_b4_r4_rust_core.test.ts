import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

describe("RSI Orca-Win B4 R4: Rust workbench core hardening", () => {
  it("uses concurrent SSH streams with bounded stdout and diagnostics in remote_jobs.rs", () => {
    const src = fs.readFileSync(
      path.resolve("src-tauri/src/commands/remote_jobs.rs"),
      "utf8",
    );
    expect(src).toContain("tokio::join!(write_fut, read_fut, drain)");
    expect(src).toContain("8192usize.saturating_sub(diagnostics.len())");
    expect(src).toContain(".take(131_072)");
  });

  it("checks URL length before parsing in design_preview.rs", () => {
    const src = fs.readFileSync(
      path.resolve("src-tauri/src/commands/design_preview.rs"),
      "utf8",
    );
    const lenIdx = src.indexOf("input.len() > 2048");
    const parseIdx = src.indexOf("reqwest::Url::parse(input)");
    expect(lenIdx).toBeGreaterThan(-1);
    expect(parseIdx).toBeGreaterThan(lenIdx);
  });

  it("distinguishes missing PR from ambiguous multiple PRs in delivery_gate.rs", () => {
    const src = fs.readFileSync(
      path.resolve("src-tauri/src/super_agent/delivery_gate.rs"),
      "utf8",
    );
    expect(src).toContain("review-ambiguous-pr");
  });
});
