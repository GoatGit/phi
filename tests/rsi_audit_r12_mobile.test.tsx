import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) =>
  fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");

describe("R12: mobile draft isolation, voice autoStop/functional update, status normalization & push unregister contract", () => {
  it("ChatTab guards localStorage draft writes until the matching draft key has loaded", () => {
    const src = read("mobile/src/components/ChatTab.tsx");
    expect(src).toContain("setLoadedDraftKey(draftCacheKey)");
    expect(src).toContain(
      "if (!draftCacheKey || loadedDraftKey !== draftCacheKey) return;",
    );
  });

  it("TasksTab uses scoped draft update, passes autoStop callback to voice.start, and normalizes status in OptionSheet", () => {
    const src = read("mobile/src/components/TasksTab.tsx");
    expect(src).toContain(
      "updateDraft({ flash: merged, original: undefined })",
    );
    expect(src).toContain(".start((audio)");
    expect(src).toContain("normalizeTaskStatus(statusTask.status)");
  });

  it("mobile lib.rs surfaces remote push unregister failure instead of returning Ok", () => {
    const src = read("mobile/src-tauri/src/lib.rs");
    const fnBody =
      src
        .split("async fn mobile_register_push_token")[1]
        ?.split("async fn mobile_poll_wake_inbox")[0] ?? "";
    expect(fnBody).toContain("remote_unregister_failed");
  });
});
