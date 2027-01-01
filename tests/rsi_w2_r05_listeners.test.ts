import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(resolve(p), "utf8");

describe("RSI W2 R05: all Tauri listen() promises attach rejection handling", () => {
  it("catches rejection in main, VoiceInputButton, Sidebar, TrayPanel, DeepLinkImportDialog, RemoteWorkspaceView, RemotePtyPanel, useUsageEventBridge", () => {
    expect(/listen\("configLoadError"[\s\S]{0,160}\.catch\(/.test(read("src/main.tsx"))).toBe(true);
    expect(/listen<number>\("voice:level"[\s\S]{0,520}\.catch\(/.test(read("src/components/bots/VoiceInputButton.tsx"))).toBe(true);
    expect(/listen\("bot:thread-updated"[\s\S]{0,260}\.catch\(/.test(read("src/components/shell/Sidebar.tsx"))).toBe(true);
    expect(/listen\("tray-panel-shown",\s*focus\)\.catch\(/.test(read("src/components/tray/TrayPanel.tsx"))).toBe(true);
    expect(read("src/components/DeepLinkImportDialog.tsx").match(/\.catch\(/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(/listen<TerminalChunkEvent>\("net:terminal-chunk"[\s\S]{0,1200}\.catch\(/.test(read("src/components/net/RemoteWorkspaceView.tsx"))).toBe(true);
    expect(/listen<PtyDataEvent>\("net:pty-data"[\s\S]{0,2000}\.catch\(/.test(read("src/components/net/RemotePtyPanel.tsx"))).toBe(true);
    expect(/try\s*\{\s*const off = await listen\("usage-log-recorded"[\s\S]{0,360}\}\s*catch/.test(read("src/hooks/useUsageEventBridge.ts"))).toBe(true);
  });
});
