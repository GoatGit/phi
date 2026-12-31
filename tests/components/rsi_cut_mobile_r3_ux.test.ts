import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as pairing from "../../mobile/src/lib/pairing";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("RSI Cut R3: mobile DTO alignment, error formatting, cancel requestId & 9-key pairing", () => {
  it("exposes formatMobileError, stripAwaitUserMarker, and parseGitStatusFiles helpers", () => {
    const mod = pairing as Record<string, unknown>;
    expect(typeof mod.formatMobileError).toBe("function");
    expect(typeof mod.stripAwaitUserMarker).toBe("function");
    expect(typeof mod.parseGitStatusFiles).toBe("function");

    const fmt = mod.formatMobileError as (err: unknown) => string;
    const strip = mod.stripAwaitUserMarker as (s: string) => string;
    const parseStatus = mod.parseGitStatusFiles as (
      raw?: string,
    ) => Array<{ status: string; path: string }>;

    expect(fmt("unsupported-op:bots_list")).not.toContain("unsupported-op");
    expect(fmt("permission-denied:chat")).toContain("对话权限");
    expect(fmt("permission-denied:tasks")).toContain("任务权限");
    expect(strip("请确认方案 [[AWAIT_USER]]")).toBe("请确认方案");
    expect(
      parseStatus(
        "## main...origin/main\n M src/a.ts\n?? src/new.ts\nD  old.ts\n",
      ),
    ).toEqual([
      { status: "M", path: "src/a.ts" },
      { status: "??", path: "src/new.ts" },
      { status: "D", path: "old.ts" },
    ]);
  });

  it("aligns mobile api.ts DTOs and IPC params with desktop Rust handlers", () => {
    const api = read("mobile/src/lib/api.ts");
    // TaskSpec uses title / lastStatus (not name / lastRunStatus)
    expect(api).toContain("title: string;");
    expect(api).toContain("lastStatus?: string | null;");
    expect(api).not.toContain("lastRunStatus?:");
    // TaskSummary uses assignees: string[] (not singular assignee)
    expect(api).toContain("assignees?: string[];");
    // GitDiff matches desktop { isRepo, status, diff, truncated }
    expect(api).toContain("isRepo?: boolean;");
    expect(api).toContain("status?: string;");
    // IPC param names match Round 2 mobile Rust commands
    expect(api).toContain("description?: string");
    expect(api).toContain("{ nodeId, id, enabled }");
    expect(api).toContain("{ nodeId, id }");
    expect(api).toContain("path?: string");
    expect(api).toContain("requestId?: string");
    expect(api).toContain("removeMobileCache");
  });

  it("fixes unpaired tab highlight and isolates per-PC tab state in App.tsx", () => {
    const app = read("mobile/src/App.tsx");
    expect(app).toContain("const effectiveTab");
    expect(app).toContain('effectiveTab === "chat"');
    expect(app).toContain('effectiveTab === "devices"');
    expect(app).toContain(
      "<ChatTab key={JSON.stringify([activeNode.nodeId, wakeAttempt])}",
    );
    expect(app).toMatch(
      /<TasksTab\s+key=\{activeNode\.nodeId \+ ":" \+ \(taskWake\?\.id \?\? ""\)\}/,
    );
    expect(app).toContain("taskWake?.fromNodeId === activeNode.nodeId");
    expect(app).toContain("<ReviewTab key={activeNode.nodeId}");
    expect(app).toContain('removeMobileCache("selected-node")');
  });

  it("uses 9-key numeric OTP pairing input and syncs async prefs + safe revoke in DevicesTab", () => {
    const devices = read("mobile/src/components/DevicesTab.tsx");
    expect(devices).toContain('inputMode="numeric"');
    expect(devices).toContain('pattern="[0-9]*"');
    expect(devices).toContain('autoComplete="one-time-code"');
    expect(devices).toContain("useEffect");
    expect(devices).toContain("confirmRevokeId");
    expect(devices).toContain("formatMobileError");
    // Must use real PHI pairing flow: toggleable URI input for phi://pair?...
    expect(devices).toContain("粘贴配对链接");
  });

  it("sends real requestId for cancellation and handles errors cleanly in Chat/Tasks/Review", () => {
    const chat = read("mobile/src/components/ChatTab.tsx");
    const tasks = read("mobile/src/components/TasksTab.tsx");
    const review = read("mobile/src/components/ReviewTab.tsx");

    expect(chat).toContain("activeRequestIdRef");
    expect(chat).not.toContain("cancelRun(node.nodeId, selected.id)");
    expect(chat).toContain("stripAwaitUserMarker");
    expect(chat).toContain("isComposing");
    expect(chat).toContain("formatMobileError");

    expect(tasks).toContain("spec.title");
    expect(tasks).not.toContain("spec.name");
    expect(tasks).toContain("assignees");
    expect(tasks).toContain("formatMobileError");
    expect(tasks).toContain("STATUS_LABELS");

    expect(review).toContain("parseGitStatusFiles");
    expect(review).toContain("isRepo === false");
    expect(review).toContain("formatMobileError");
  });
});
