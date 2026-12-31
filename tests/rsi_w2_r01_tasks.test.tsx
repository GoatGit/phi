import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  isTauri: () => true,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
}));

const tMock = (k: string, opts?: Record<string, unknown>) =>
  opts?.count !== undefined ? `${k}:${opts.count}` : k;
const i18nMock = { t: tMock };
vi.mock("react-i18next", () => ({
  useTranslation: () => i18nMock,
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

describe("RSI W2 R01: TaskBoardPage & ReviewQueue stale async guards", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("ReviewQueue ignores stale reloadItem notes after switching cards", async () => {
    const { ReviewQueue } = await import("@/components/tasks/ReviewQueue");

    let resolveStaleNotes: ((v: unknown[]) => void) | null = null;
    let aNotesCalls = 0;

    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "router_review_pending") return Promise.resolve([]);
      if (cmd === "router_review_queue") {
        return Promise.resolve([
          {
            root: "/repo",
            taskId: "T-A",
            title: "Card A",
            state: "done",
            files: 0,
            added: 0,
            deleted: 0,
            notes: 0,
            unsentNotes: 0,
            branch: null,
            detail: null,
            durationMs: 100,
            exitCode: 0,
            evidence: null,
            acceptance: [],
          },
          {
            root: "/repo",
            taskId: "T-B",
            title: "Card B",
            state: "done",
            files: 0,
            added: 0,
            deleted: 0,
            notes: 0,
            unsentNotes: 0,
            branch: null,
            detail: null,
            durationMs: 100,
            exitCode: 0,
            evidence: null,
            acceptance: [],
          },
        ]);
      }
      if (cmd === "router_arena_compare") {
        return Promise.resolve(null);
      }
      if (cmd === "router_review_notes") {
        if (args?.taskId === "T-A") {
          aNotesCalls += 1;
          if (aNotesCalls === 1) return Promise.resolve([]);
          return new Promise((resolve) => {
            resolveStaleNotes = resolve;
          });
        }
        return Promise.resolve([]);
      }
      if (cmd === "router_resolve_review") {
        return Promise.resolve();
      }
      return Promise.resolve(null);
    });

    render(<ReviewQueue activeRoot="/repo" refreshKey={0} busy={false} onOpenTask={() => {}} />);

    await waitFor(() => {
      expect(screen.getAllByText("Card A").length).toBeGreaterThan(0);
    });

    // Trigger run() on T-A -> calls reloadItem() -> second router_review_notes(T-A)
    fireEvent.keyDown(window, { key: "p" });
    await waitFor(() => {
      expect(resolveStaleNotes).not.toBeNull();
    });

    // Switch selection to T-B before stale reloadItem resolves
    fireEvent.keyDown(window, { key: "j" });
    await waitFor(() => {
      expect(
        invokeMock.mock.calls.some(
          (c) => c[0] === "router_review_notes" && (c[1] as { taskId?: string })?.taskId === "T-B",
        ),
      ).toBe(true);
    });

    // Resolve stale T-A notes with 3 unsent notes — must NOT leak onto T-B
    resolveStaleNotes!([
      { id: 1, root: "/repo", taskId: "T-A", file: null, line: null, side: "new", body: "a1", author: "user", createdAt: "2026-12-26T00:00:00Z", sent: false },
      { id: 2, root: "/repo", taskId: "T-A", file: null, line: null, side: "new", body: "a2", author: "user", createdAt: "2026-12-26T00:00:00Z", sent: false },
      { id: 3, root: "/repo", taskId: "T-A", file: null, line: null, side: "new", body: "a3", author: "user", createdAt: "2026-12-26T00:00:00Z", sent: false },
    ]);

    await new Promise((r) => setTimeout(r, 40));
    expect(screen.queryByText(/tasks\.review\.sendCount:3|tasks\.review\.unsent:3/)).toBeNull();
    // Unsent notes > 0 enables the send bar showing count 3
    expect(document.body.textContent ?? "").not.toContain(":3");
  });

  it("TaskBoardPage attaches catch handler to taskspec:updated listener and guards stale async loads", () => {
    const src = readFileSync(
      resolve("src/components/tasks/TaskBoardPage.tsx"),
      "utf8",
    );
    expect(/listen\("taskspec:updated"[\s\S]{0,260}\.catch\(/.test(src)).toBe(true);
    expect(src.includes("boardSeqRef")).toBe(true);
    expect(src.includes("taskSpecsSeqRef")).toBe(true);
    expect(src.includes("detailSeqRef")).toBe(true);
    expect(src.includes("activeRootRef")).toBe(true);
    expect(src.includes("mountedRef")).toBe(true);
  });

  it("ReviewQueue guards mountedRef, queueSeqRef, and notesSeqRef across async actions", () => {
    const src = readFileSync(
      resolve("src/components/tasks/ReviewQueue.tsx"),
      "utf8",
    );
    expect(src.includes("mountedRef")).toBe(true);
    expect(src.includes("queueSeqRef")).toBe(true);
    expect(src.includes("notesSeqRef")).toBe(true);
  });
});
