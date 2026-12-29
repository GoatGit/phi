import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

describe("RSI Orca-Win B4 R1: Mobile & remote continuity bugs", () => {
  it("resets loading, filesLoading, and diffLoading on workspace switch in RemoteWorkspaceView", () => {
    const src = fs.readFileSync(
      path.resolve("src/components/net/RemoteWorkspaceView.tsx"),
      "utf8",
    );
    const resetIdx = src.indexOf("taskReqRef.current += 1;");
    expect(resetIdx).toBeGreaterThan(-1);
    const slice = src.slice(resetIdx, resetIdx + 1200);
    expect(slice).toContain("setLoading(false)");
    expect(slice).toContain("setFilesLoading(false)");
    expect(slice).toContain("setDiffLoading(false)");
  });

  it("guards handleConfirmTask against group switch and preserves draft on /task preview in RemoteGroupChatView", () => {
    const src = fs.readFileSync(
      path.resolve("src/components/net/RemoteGroupChatView.tsx"),
      "utf8",
    );
    const confIdx = src.indexOf("const handleConfirmTask");
    const sendIdx = src.indexOf("const handleSend = () =>");
    expect(confIdx).toBeGreaterThan(-1);
    expect(sendIdx).toBeGreaterThan(confIdx);
    expect(src.slice(confIdx, sendIdx)).toContain("groupKeyRef.current === keyAtStart");
    // /task branch must not clear draft/attachments before user confirms
    const taskBranch = src.slice(sendIdx, sendIdx + 420);
    const parsedIdx = taskBranch.indexOf("if (parsed)");
    expect(parsedIdx).toBeGreaterThan(-1);
    const returnIdx = taskBranch.indexOf("return;", parsedIdx);
    expect(taskBranch.slice(parsedIdx, returnIdx)).not.toContain('setDraft("")');
  });

  it("prevents duplicate pairing submit and IME enter in mobile DevicesTab", () => {
    const src = fs.readFileSync(
      path.resolve("mobile/src/components/DevicesTab.tsx"),
      "utf8",
    );
    const pairIdx = src.indexOf("const handlePair");
    expect(pairIdx).toBeGreaterThan(-1);
    expect(src.slice(pairIdx, pairIdx + 160)).toContain("if (pairing) return;");
    const linkIdx = src.indexOf('placeholder="phi://pair?code=..."');
    expect(linkIdx).toBeGreaterThan(-1);
    expect(src.slice(linkIdx, linkIdx + 240)).toContain("disabled={pairing}");
    expect(src.slice(linkIdx, linkIdx + 240)).toContain("isComposing");
  });
});
