import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

describe("RSI Orca-Win B2 R3: RepoFilesBrowser & TaskBoardPage guards", () => {
  it("resets previewLoading on root switch, keeps executeCloseTab updater pure, guards handleSave draft, and handles copyText failure", () => {
    const src = fs.readFileSync(
      path.resolve("src/components/workspace/RepoFilesBrowser.tsx"),
      "utf8",
    );
    const resetIdx = src.indexOf("readReqRef.current += 1;");
    expect(resetIdx).toBeGreaterThan(-1);
    expect(src.slice(resetIdx, resetIdx + 320)).toContain("setPreviewLoading(false)");

    const closeIdx = src.indexOf("const executeCloseTab");
    expect(closeIdx).toBeGreaterThan(-1);
    const closeSlice = src.slice(closeIdx, closeIdx + 420);
    // setActiveTabPath must not be called inside setOpenTabs((prev) => ...)
    const updaterStart = closeSlice.indexOf("setOpenTabs((prev)");
    const updaterEnd = closeSlice.indexOf("});", updaterStart);
    expect(updaterStart).toBeGreaterThan(-1);
    expect(closeSlice.slice(updaterStart, updaterEnd)).not.toContain("setActiveTabPath");

    const saveIdx = src.indexOf("const handleSave");
    expect(saveIdx).toBeGreaterThan(-1);
    expect(src.slice(saveIdx, saveIdx + 700)).toContain("activeTabPathRef.current === savedPath");

    const copyIdx = src.indexOf("copyText(snippet)");
    expect(copyIdx).toBeGreaterThan(-1);
    expect(src.slice(copyIdx, copyIdx + 180)).toContain(".catch(");
  });

  it("guards handleSendDiscussion and handleSayDiscussion against unmount or drawer switch", () => {
    const src = fs.readFileSync(
      path.resolve("src/components/tasks/TaskBoardPage.tsx"),
      "utf8",
    );
    const sendIdx = src.indexOf("const handleSendDiscussion");
    const sayIdx = src.indexOf("const handleSayDiscussion");
    expect(sendIdx).toBeGreaterThan(-1);
    expect(sayIdx).toBeGreaterThan(-1);
    expect(src.slice(sendIdx, sayIdx)).toContain("openTaskIdRef.current === taskId");
    expect(src.slice(sendIdx, sayIdx)).toContain("mountedRef.current");
    expect(src.slice(sayIdx, sayIdx + 900)).toContain("openTaskIdRef.current === taskId");
  });
});
