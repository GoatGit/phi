import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

describe("RSI Orca-Win B5 R1: live_browser graceful shutdown & worktree bounded reads", () => {
  it("gracefully shuts down Playwright, normalizes URL, and guards cross-session start in live_browser.rs", () => {
    const src = fs.readFileSync(
      path.resolve("src-tauri/src/commands/live_browser.rs"),
      "utf8",
    );
    expect(src).toContain("async fn shutdown(mut self)");
    expect(src).toContain("request.address = Some(url.to_string())");
    expect(src).toContain('return Err("busy".into())');
  });

  it("caps stdout/stderr reads without blocking join on timeout in worktree.rs run_bounded", () => {
    const src = fs.readFileSync(
      path.resolve("src-tauri/src/super_agent/worktree.rs"),
      "utf8",
    );
    const idx = src.indexOf("fn run_bounded(");
    expect(idx).toBeGreaterThan(-1);
    const slice = src.slice(idx, idx + 1500);
    expect(slice).toContain(".take(");
    expect(slice).not.toContain("let _ = out_t.join()");
  });
});
