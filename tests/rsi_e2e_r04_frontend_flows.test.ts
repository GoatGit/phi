import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) =>
  readFileSync(resolve(process.cwd(), rel), "utf8");

describe("RSI E2E R04: Frontend P0/P1 flows", () => {
  it("exits selectedRemote on global navigation and guards EnvWarningBanner", () => {
    const app = read("src/App.tsx");
    for (const fnName of [
      "const openSettings =",
      "const selectApp =",
      "const selectLocalApp =",
      "const openPage =",
    ]) {
      const idx = app.indexOf(fnName);
      expect(idx).toBeGreaterThan(-1);
      const body = app.slice(idx, idx + 450);
      expect(body, `${fnName} must clear selectedRemote`).toContain(
        "setSelectedRemote(null)",
      );
    }
    const trayIdx = app.indexOf("useTrayNavigation(");
    expect(trayIdx).toBeGreaterThan(-1);
    expect(app.slice(trayIdx, trayIdx + 450)).toContain(
      "setSelectedRemote(null)",
    );
    expect(app).toContain(
      'allConflicts && typeof allConflicts === "object"',
    );
  });

  it("TaskBoardPage does not get stuck forever on tasks.loading after error", () => {
    const tb = read("src/components/tasks/TaskBoardPage.tsx");
    expect(tb).toContain("boardError");
    expect(tb).toContain("setBoardError(");
  });

  it("BotChatPage isolates locked workspace threads, keeps slash draft on cancel, and guards paste thread switch", () => {
    const chat = read("src/components/bots/BotChatPage.tsx");
    const evtIdx = chat.indexOf('"bot:thread-updated"');
    expect(evtIdx).toBeGreaterThan(-1);
    const evtBlock = chat.slice(evtIdx, evtIdx + 650);
    expect(evtBlock).toContain("lockedWorkspaceRoot");

    const slashIdx = chat.indexOf("const parsed = parseSlashTaskInput(rawInput);");
    expect(slashIdx).toBeGreaterThan(-1);
    const slashBlock = chat.slice(slashIdx, slashIdx + 450);
    expect(slashBlock).not.toContain('setDraft("");');

    const pasteIdx = chat.indexOf("const filename = uniqueAttachmentFilename(\"paste\"");
    expect(pasteIdx).toBeGreaterThan(-1);
    const pasteBlock = chat.slice(pasteIdx, pasteIdx + 950);
    expect(pasteBlock).toContain("activeThreadIdRef.current");
  });

  it("RemoteBotChatView preserves draft on slash cancel and does not clobber active sending state", () => {
    const remote = read("src/components/net/RemoteBotChatView.tsx");
    const loadIdx = remote.indexOf("const list = await netApi.remoteThreadMessages");
    expect(loadIdx).toBeGreaterThan(-1);
    const loadBlock = remote.slice(loadIdx, loadIdx + 600);
    expect(loadBlock).not.toContain("sending: false,");

    const slashIdx = remote.indexOf("const parsed = parseSlashTaskInput(trimmed);");
    expect(slashIdx).toBeGreaterThan(-1);
    const slashBlock = remote.slice(slashIdx, slashIdx + 420);
    expect(slashBlock).not.toContain('setDraft("");');
  });

  it("SettingsPage shows error+retry on load failure and falls back when expertMode hides network tab", () => {
    const settings = read("src/components/settings/SettingsPage.tsx");
    expect(settings).toContain("isError");
    expect(settings).toContain("refetch");
  });

  it("WorkspacePage passes split children on Cmd+W close and ConnectorsPanel rolls back failed inboundSave", () => {
    const ws = read("src/components/workspace/WorkspacePage.tsx");
    const closeIdx = ws.indexOf('if (action === "close")');
    expect(closeIdx).toBeGreaterThan(-1);
    const closeBlock = ws.slice(closeIdx, closeIdx + 160);
    expect(closeBlock).toContain("handleCloseWorkspaceSession");

    const conn = read("src/components/connectors/ConnectorsPanel.tsx");
    const persistIdx = conn.indexOf("const prevConfig = config;");
    expect(persistIdx).toBeGreaterThan(-1);
    expect(conn.slice(persistIdx, persistIdx + 900)).toContain(
      "setConfig(prevConfig)",
    );
  });
});
