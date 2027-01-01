import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { safeHttpUrl } from "@/lib/utils";

const read = (p: string) => readFileSync(resolve(p), "utf8");

describe("RSI Deep R04: frontend & mobile URL safety, queryKey stability, and async race guards", () => {
  it("safeHttpUrl permits only http/https URLs and rejects javascript/data/vbscript", () => {
    expect(safeHttpUrl("https://example.com/auth")).toBe("https://example.com/auth");
    expect(safeHttpUrl("http://127.0.0.1:3000/")).toBe("http://127.0.0.1:3000/");
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(safeHttpUrl("vbscript:msgbox(1)")).toBeNull();
    expect(safeHttpUrl("  ")).toBeNull();
    expect(safeHttpUrl(null)).toBeNull();
  });

  it("connectors & XAI OAuth external links guard href with safeHttpUrl", () => {
    const cp = read("src/components/connectors/ConnectorsPanel.tsx");
    expect(cp).toContain("safeHttpUrl(ocConsoleUrl)");
    expect(cp).not.toMatch(/href=\{ocConsoleUrl\}/);

    const ec = read("src/components/connectors/EmbeddedConnectorCatalog.tsx");
    expect(ec).toContain("safeHttpUrl(selected.homepageUrl)");
    expect(ec).not.toMatch(/href=\{selected\.homepageUrl\}/);

    const xai = read("src/components/providers/forms/XaiOAuthSection.tsx");
    expect(xai).toContain("safeHttpUrl(deviceCode.verification_uri)");
    expect(xai).not.toMatch(/href=\{deviceCode\.verification_uri\}/);
  });

  it("UsageHero stabilizes routeSummaryQuery queryKey and keeps previous data", () => {
    const src = read("src/components/usage/UsageHero.tsx");
    expect(src).toContain("keepPreviousData");
    expect(src).toContain("range.preset");
    expect(src).toContain("range.liveEndTime");
    expect(src).not.toMatch(/queryKey:\s*\[\s*"usage-hero-gateway-summary",\s*appType\s*\?\?\s*"all",\s*traceSinceMs/);
  });

  it("RemoteBotChatView, RemoteGroupChatView, and RemoteWorkspaceView guard async callbacks by key ref", () => {
    const bot = read("src/components/net/RemoteBotChatView.tsx");
    expect(bot).toMatch(/handleNewThread[\s\S]{0,600}botKeyRef\.current\s*!==\s*keyAtStart/);
    expect(bot).toMatch(/handleDeleteThread[\s\S]{0,600}botKeyRef\.current\s*!==\s*keyAtStart/);
    expect(bot).toMatch(/handleConfirmDistill[\s\S]{0,1200}botKeyRef\.current\s*!==\s*keyAtStart/);
    expect(bot).toMatch(/handleConfirmTask[\s\S]{0,1200}botKeyRef\.current\s*!==\s*keyAtStart/);

    const grp = read("src/components/net/RemoteGroupChatView.tsx");
    expect(grp).toContain("groupKeyRef");
    expect(grp).toMatch(/handleMountWorkspace[\s\S]{0,700}groupKeyRef\.current\s*!==\s*keyAtStart/);

    const ws = read("src/components/net/RemoteWorkspaceView.tsx");
    expect(ws).toMatch(/review\.deliver[\s\S]{0,800}wsKeyRef\.current\s*!==\s*keyAtStart/);
  });

  it("RepoFilesBrowser, DailyMemoryPanel, and useRemoteNodes prevent stale state clobbering", () => {
    const rfb = read("src/components/workspace/RepoFilesBrowser.tsx");
    expect(rfb).toContain("rootRef");
    expect(rfb).toContain("gitCountSeqRef");
    expect(rfb).toMatch(/refreshGitCount[\s\S]{0,450}gitCountSeqRef\.current/);
    expect(rfb).toMatch(/toggleExpandDir[\s\S]{0,700}rootRef\.current\s*!==\s*rootAtStart/);
    expect(rfb).toMatch(/handleSave[\s\S]{0,600}rootRef\.current\s*!==\s*rootAtStart/);

    const dmp = read("src/components/workspace/DailyMemoryPanel.tsx");
    expect(dmp).toMatch(/handleCreateToday[\s\S]{0,500}openSeqRef\.current\s*\+=\s*1;[\s\S]{0,120}setLoadingContent\(false\)/);

    const urn = read("src/hooks/useRemoteNodes.ts");
    expect(urn).toMatch(/if\s*\(seq\s*===\s*seqRef\.current\)\s*\{[\s\S]{0,80}inFlightRef\.current\s*=\s*false;/);
    expect(urn).toMatch(/seqRef\.current\s*\+=\s*1;[\s\S]{0,120}inFlightRef\.current\s*=\s*false;/);
  });

  it("useSettings includes hermesConfigDir and reads live query cache for launchOnStartup and skipClaudeOnboarding", () => {
    const src = read("src/hooks/useSettings.ts");
    expect(src).toContain("sanitizeDir(mergedSettings.hermesConfigDir)");
    expect(src).toContain("hermesDirChanged");
    const liveReads = src.match(/queryClient\.getQueryData<Settings>\(\[\s*"settings"\s*,?\s*\]\)/g) ?? [];
    expect(liveReads.length).toBeGreaterThanOrEqual(2);
    expect(src).not.toMatch(/payload\.launchOnStartup\s*!==\s*data\?\.launchOnStartup/);
    expect(src).not.toMatch(/nextSkipClaudeOnboarding\s*!==\s*\(data\?\.skipClaudeOnboarding/);
    expect(src).not.toMatch(/prevSkipClaudeOnboarding\s*=\s*data\?\.skipClaudeOnboarding/);

    const bot = read("src/components/net/RemoteBotChatView.tsx");
    expect(bot).toContain("setDistillSubmitting(false);");
    expect(bot).toContain("setTaskSubmitting(false);");
    const rfb = read("src/components/workspace/RepoFilesBrowser.tsx");
    expect(rfb).toContain("setSaving(false);");
    expect(rfb).toContain("setLoadingDirs(new Set());");
  });

  it("mobile ReviewTab and DevicesTab guard async results on workspace/node switch", () => {
    const rev = read("mobile/src/components/ReviewTab.tsx");
    expect(rev).toContain("activeRootRef");
    expect(rev).toMatch(/decideTask[\s\S]{0,500}activeRootRef\.current\s*===\s*rootAtStart/);
    expect(rev).toMatch(/createTask[\s\S]{0,600}activeRootRef\.current\s*===\s*rootAtStart/);

    const dev = read("mobile/src/components/DevicesTab.tsx");
    expect(dev).toContain("execSeqRef");
    expect(dev).toContain("selectedNodeIdRef");
    expect(dev).toMatch(/setTermOut\(null\)/);
  });
});
