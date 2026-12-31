import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const WT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(WT, rel), "utf8");

describe("RSI Cut V5-R2: cross-context race safety, smart scroll & markdown memoization", () => {
  it("resets active run and increments threadSeqRef on target/new-chat/workspace switches in ChatTab", () => {
    const chat = read("mobile/src/components/ChatTab.tsx");
    expect(chat).toMatch(/const resetActiveRun\s*=/);
    expect(chat).toMatch(/handleWorkspaceChange[\s\S]{0,280}threadSeqRef\.current\+\+/);
    expect(chat).toMatch(/handleWorkspaceChange[\s\S]{0,280}resetActiveRun\(/);
    expect(chat).toMatch(/newChatToken[\s\S]{0,360}resetActiveRun\(/);
    // Catch must not overwrite new target's draft/attachments/error
    expect(chat).toMatch(/if\s*\(targetKeyRef\.current\s*===\s*reqTargetKey\)\s*\{[\s\S]{0,260}setDraft/);
  });

  it("uses smart near-bottom auto-scroll and memoizes SimpleMarkdown + awaitingMsg + fmtMention", () => {
    const chat = read("mobile/src/components/ChatTab.tsx");
    const md = read("mobile/src/components/SimpleMarkdown.tsx");

    expect(chat).toMatch(/isNearBottomRef/);
    expect(chat).toMatch(/onScroll=/);
    expect(chat).toContain("回到底部");
    expect(chat).toMatch(/const awaitingMsg\s*=\s*useMemo\(/);
    expect(chat).toMatch(/const fmtMention\s*=\s*useCallback\(/);

    expect(md).toMatch(/memo\s*\(/);
    expect(md).toMatch(/useMemo\s*\(/);
  });

  it("clears stale board/diff on workspace change and guards against double-submit in TasksTab & ReviewTab", () => {
    const tasks = read("mobile/src/components/TasksTab.tsx");
    const review = read("mobile/src/components/ReviewTab.tsx");

    // TasksTab clears stale tasks/specs when activeRoot changes, disables refresh while loading, disables busy items
    expect(tasks).toMatch(/setTasks\(\[\]\);[\s\S]{0,60}setSpecs\(\[\]\);/);
    expect(tasks).toMatch(/const \[loading,\s*setLoading\]/);
    expect(tasks).toMatch(/disabled=\{loading\s*\|\|\s*wsLoading\}/);
    expect(tasks).toMatch(/aria-label=\{label\("新建任务标题"\)\}/);
    expect(tasks).toMatch(/role="alert"/);
    expect(tasks).toMatch(/busyIds/);

    // ReviewTab clears stale diff/tasks when activeRoot changes, disables busy decisions
    expect(review).toMatch(/setStatusRaw\(""\);[\s\S]{0,80}setRawDiff\(""\);[\s\S]{0,80}setReviewTasks\(\[\]\);/);
    expect(review).toMatch(/busyTaskIds/);
    expect(review).toMatch(/role="alert"/);
  });
});
