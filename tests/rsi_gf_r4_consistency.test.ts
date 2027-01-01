import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("GoldenFinger RSI Round 4 protocol, native safety, TUI & visual consistency", () => {
  it("registers all 4 bot Golden Finger RPC ops in phi-mesh-core protocol::ops", () => {
    const protocol = read("crates/phi-mesh-core/src/protocol.rs");
    for (const sym of [
      "BOT_DISTILL_TASK",
      "BOT_PROMOTE_TASK",
      "BOT_DISTILL_TASK_BATCH",
      "BOT_PROMOTE_TASK_BATCH",
    ]) {
      expect(protocol).toContain(`pub const ${sym}: &str`);
    }
    const commands = read("src-tauri/src/net/commands.rs");
    expect(commands).toContain("protocol::ops::BOT_DISTILL_TASK");
    expect(commands).toContain("protocol::ops::BOT_PROMOTE_TASK_BATCH");
  });

  it("reuses shared distill system prompts with warning logs in net/transport.rs", () => {
    const transport = read("src-tauri/src/net/transport.rs");
    expect(transport).toContain("DISTILL_SYSTEM_PROMPT");
    expect(transport).toContain("DISTILL_BATCH_SYSTEM_PROMPT");
    const commands = read("src-tauri/src/bots/commands.rs");
    expect(commands).toContain("pub(crate) const DISTILL_SYSTEM_PROMPT");
    expect(commands).toContain("pub(crate) const DISTILL_BATCH_SYSTEM_PROMPT");
  });

  it("guards Ghostty Golden Finger capture clipboard location, target view, and composed char boundary", () => {
    const native = read("src-tauri/native/terminal.m");
    expect(native).toContain("capturingGoldenFingerTarget");
    expect(native).toContain("rangeOfComposedCharacterSequenceAtIndex");
    expect(native).toContain("location == GHOSTTY_CLIPBOARD_STANDARD");
  });

  it("zeroes border-radius for rounded elements and tabs inside TUI dialogs", () => {
    const css = read("src/index.css");
    expect(css).toMatch(/html\.tui\s+\[role="dialog"\]\s+\.rounded/);
    expect(css).toMatch(/html\.tui\s+\[role="dialog"\]\s+\[role="tab"\]/);
  });

  it("uses GoldenFinger icon in RemoteBotChatView and WorkspaceGithubPanel promote buttons", () => {
    const remote = read("src/components/net/RemoteBotChatView.tsx");
    expect(remote).toContain("<GoldenFinger");
    const gh = read("src/components/workspace/WorkspaceGithubPanel.tsx");
    expect(gh).toContain("金手指 · 提炼任务");
  });

  it("keeps Golden Finger design doc synced with linear/jira/sentry, capturingGoldenFinger, and 20s timeout", () => {
    const doc = read("docs/design/golden-finger.md");
    expect(doc).toContain('"linear"');
    expect(doc).toContain('"jira"');
    expect(doc).toContain('"sentry"');
    expect(doc).toContain("capturingGoldenFinger");
    expect(doc).toContain("20 秒");
  });
});
