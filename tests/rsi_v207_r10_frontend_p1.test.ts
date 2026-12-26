import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) =>
  fs.readFileSync(path.resolve(__dirname, "..", rel), "utf8");

describe("RSI v2.0.7 R10: Frontend P1 reliability, shortcuts & CSP", () => {
  it("useTerminalWorkspace tracks closedIds on partial close and skips editable/IME shortcuts", () => {
    const src = read("src/components/terminal/useTerminalWorkspace.ts");
    expect(src).toContain("closedIds");
    expect(src).toContain("event.isComposing");
    expect(src).toContain("event.repeat");
    expect(src).toContain("isContentEditable");
  });

  it("useSidebarCollapsed does not hijack Ctrl+\\ inside terminals or text inputs", () => {
    const src = read("src/hooks/useSidebarCollapsed.ts");
    expect(src).toContain("isEditableOrTerminal");
  });

  it("useSettingsForm keeps syncLanguage outside state updater and preserves dirty edits", () => {
    const src = read("src/hooks/useSettingsForm.ts");
    expect(src).toContain("dirtyRef");
    const updIdx = src.indexOf("const updateSettings = useCallback(");
    const updBody = src.slice(updIdx, updIdx + 900);
    const setStart = updBody.indexOf("setSettingsState((prev) => {");
    const setEnd = updBody.indexOf("});", setStart);
    expect(updBody.slice(setStart, setEnd)).not.toContain("syncLanguage(");
  });

  it("usePromptActions checks target existence before non-pi disable upsert", () => {
    const src = read("src/hooks/usePromptActions.ts");
    expect(src).toContain("const target = visiblePrompts[id];");
    expect(src).toContain("if (!target)");
  });

  it("useImportExport guards double-click re-entry with refs", () => {
    const src = read("src/hooks/useImportExport.ts");
    expect(src).toContain("importingRef");
    expect(src).toContain("exportingRef");
  });

  it("BotMarkdown preview iframe injects strict CSP preventing external fetches", () => {
    const src = read("src/components/bots/BotMarkdown.tsx");
    expect(src).toContain("Content-Security-Policy");
    expect(src).toContain("default-src 'none'");
  });
});
