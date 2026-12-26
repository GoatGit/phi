import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(resolve(p), "utf8");

describe("RSI W2 R02: TaskRulesSheet, TaskDetailSheet, GroupEditorDialog, BotEditorDialog guards", () => {
  it("TaskRulesSheet catches listen rejection, uses expandedSpecIdRef in handleRunNow, and guards mounted/open", () => {
    const src = read("src/components/bots/TaskRulesSheet.tsx");
    expect(/listen\("taskspec:updated"[\s\S]{0,260}\.catch\(/.test(src)).toBe(true);
    expect(src.includes("mountedRef")).toBe(true);
    expect(src.includes("openRef")).toBe(true);
    expect(src.includes("if (expandedSpecIdRef.current === spec.id)")).toBe(true);
  });

  it("TaskDetailSheet blocks DiscussionEditor.send while committing and syncs ScheduleSection/DiscussionFormCard props", () => {
    const src = read("src/components/tasks/TaskDetailSheet.tsx");
    expect(src.includes("if (!text || waiting || busy || committing) return;")).toBe(true);
    expect(/function ScheduleSection[\s\S]{0,1400}useEffect\([\s\S]{0,400}\[schedule/.test(src)).toBe(true);
    expect(/function DiscussionFormCard[\s\S]{0,1200}useEffect\([\s\S]{0,400}\[form/.test(src)).toBe(true);
  });

  it("GroupEditorDialog disables cancel while saving and bumps openSessionRef on close", () => {
    const src = read("src/components/bots/GroupEditorDialog.tsx");
    expect(/onClick=\{\(\) => onOpenChange\(false\)\}[\s\S]{0,80}disabled=\{saving\}/.test(src) || /disabled=\{saving\}[\s\S]{0,80}onClick=\{\(\) => onOpenChange\(false\)\}/.test(src)).toBe(true);
    expect(/else\s*\{\s*openSessionRef\.current\s*\+=\s*1;\s*setSaving\(false\);/.test(src)).toBe(true);
  });

  it("BotEditorDialog blocks close/cancel while saving and tracks openSessionRef", () => {
    const src = read("src/components/bots/BotEditorDialog.tsx");
    expect(src.includes("openSessionRef")).toBe(true);
    expect(/onOpenChange=\{\(next\)\s*=>\s*\{\s*if\s*\(!next\s*&&\s*saving\)\s*return;/.test(src)).toBe(true);
    expect(/onClick=\{\(\) => onOpenChange\(false\)\}[\s\S]{0,80}disabled=\{saving\}/.test(src) || /disabled=\{saving\}[\s\S]{0,80}onClick=\{\(\) => onOpenChange\(false\)\}/.test(src)).toBe(true);
  });
});
