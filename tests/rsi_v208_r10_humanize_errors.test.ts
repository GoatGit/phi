import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { humanizeError } from "@/utils/errorUtils";

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("centralized humanizeError localization (r10)", () => {
  it("translates known kebab-case backend codes and strips raw machine prefixes", () => {
    expect(humanizeError("invalid-directory")).not.toBe("invalid-directory");
    expect(humanizeError(new Error("main-worktree-dirty"))).toContain("未提交");
    expect(humanizeError("nothing-to-deliver")).toContain("合并");
    expect(humanizeError("p2p-paused")).toContain("暂停");
    expect(humanizeError("terminal-limit")).toContain("上限");
    expect(humanizeError("agy-empty-reply: Antigravity CLI 返回了空内容")).toBe(
      "Antigravity CLI 返回了空内容",
    );
    expect(humanizeError("permission-denied:chat")).toContain("权限");
    expect(humanizeError("cli-not-found:claude")).toContain("claude");
    expect(humanizeError("自定义中文错误")).toBe("自定义中文错误");
  });

  it("wires humanizeError across high-traffic toast sites", () => {
    for (const rel of [
      "src/components/settings/DevicesSection.tsx",
      "src/components/net/RemoteWorkspaceView.tsx",
      "src/components/tasks/ReviewQueue.tsx",
      "src/components/workspace/WorkspacePage.tsx",
      "src/App.tsx",
    ]) {
      expect(read(rel)).toContain("humanizeError");
    }
    expect(read("src/components/bots/BotChatPage.tsx")).toContain(
      "humanizeError(err)",
    );
  });
});
