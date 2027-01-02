import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import i18n from "@/i18n";
import {
  LocalCmdConfirmBar,
  parseExplicitLocalCommand,
} from "@/components/bots/LocalCmdPanel";
import {
  groupModeForSlashCommand,
  normalizeLeadingSlash,
  parseSlashTaskInput,
  syncDraftPrefixForGroupMode,
} from "@/components/bots/taskCommands";
import {
  classifyThreadAttention,
  buildSnoozePresets,
} from "@/components/bots/ThreadAttentionControls";
import { AttachmentSnapshotBadge } from "@/components/bots/AttachmentSnapshotBadge";
import { botsApi, type BotThread } from "@/lib/api/bots";

vi.mock("@/lib/api/bots", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/bots")>("@/lib/api/bots");
  return {
    ...actual,
    botsApi: {
      ...actual.botsApi,
      verifyAttachmentSnapshot: vi.fn(),
    },
  };
});

function wrap(node: React.ReactElement) {
  return <I18nextProvider i18n={i18n}>{node}</I18nextProvider>;
}

describe("Discussion #127: explicit !command parsing & guards", () => {
  it("accepts single-line explicit !command and rejects pasted multi-line/empty input", () => {
    expect(parseExplicitLocalCommand("!git status")).toBe("git status");
    expect(parseExplicitLocalCommand("  !ls -la  ")).toBe("ls -la");
    expect(parseExplicitLocalCommand("！git pull")).toBe("git pull");
    expect(parseExplicitLocalCommand("  ！ git pull  ")).toBe("git pull");
    expect(parseExplicitLocalCommand("！")).toBeNull();
    expect(parseExplicitLocalCommand("！   ")).toBeNull();
    expect(parseExplicitLocalCommand("!")).toBeNull();
    expect(parseExplicitLocalCommand("!   ")).toBeNull();
    expect(parseExplicitLocalCommand("git status")).toBeNull();
    expect(parseExplicitLocalCommand("!echo hi\n!rm -rf /")).toBeNull();
    expect(parseExplicitLocalCommand("！echo hi\n！rm -rf /")).toBeNull();
    expect(parseExplicitLocalCommand("line1\r\n!cmd")).toBeNull();
  });

  it("normalizes full-width slash command prefix without mutating arguments", () => {
    expect(normalizeLeadingSlash("／task 清理缓存")).toBe("/task 清理缓存");
    expect(normalizeLeadingSlash("  ／arena 对比方案／细节")).toBe(
      "  /arena 对比方案／细节",
    );
    expect(parseSlashTaskInput("／task 写文档")?.pattern).toBe("solo");
    expect(parseSlashTaskInput("／arena 对比 A／B")?.prompt).toBe("对比 A／B");
    expect(groupModeForSlashCommand("／relay 接力排查")).toBe("relay");
    expect(syncDraftPrefixForGroupMode("／arena 写测试", "relay")).toBe(
      "/relay 写测试",
    );
  });

  it("blocks remote sessions and missing workspace in confirm bar", () => {
    const { rerender } = render(
      wrap(
        <LocalCmdConfirmBar
          command="git status"
          host="remote-node"
          workspaceRoot="/repo"
          isRemote={true}
          running={false}
          onConfirm={() => {}}
          onCancel={() => {}}
        />,
      ),
    );
    const runBtn = screen.getByRole("button", {
      name: /bots\.localCmd\.runAndShare|运行并发送给 Bot|Run & share/,
    });
    expect(runBtn).toBeDisabled();
    expect(
      screen.getByText(/bots\.localCmd\.remoteBlocked|远端会话/),
    ).toBeInTheDocument();

    rerender(
      wrap(
        <LocalCmdConfirmBar
          command="git status"
          host="local"
          workspaceRoot={null}
          isRemote={false}
          running={false}
          onConfirm={() => {}}
          onCancel={() => {}}
        />,
      ),
    );
    expect(
      screen.getByRole("button", {
        name: /bots\.localCmd\.runAndShare|运行并发送给 Bot|Run & share/,
      }),
    ).toBeDisabled();
    expect(
      screen.getByText(/bots\.localCmd\.workspaceRequired|未绑定本地工作区/),
    ).toBeInTheDocument();
  });
});

describe("Discussion #129: thread attention classification", () => {
  const base: BotThread = {
    id: "thr-1",
    targetKind: "bot",
    targetId: "lead",
    title: "Test",
    workspaceRoot: null,
    createdAt: 1,
    updatedAt: 1,
  };

  it("classifies active, snoozed, expired snooze, and done accurately", () => {
    expect(classifyThreadAttention(base, 1000)).toBe("active");
    expect(classifyThreadAttention({ ...base, snoozedUntil: 5000 }, 1000)).toBe(
      "snoozed",
    );
    expect(classifyThreadAttention({ ...base, snoozedUntil: 500 }, 1000)).toBe(
      "active",
    );
    expect(
      classifyThreadAttention(
        { ...base, snoozedUntil: 9999, doneAt: 200 },
        1000,
      ),
    ).toBe("done");
  });

  it("builds future snooze presets", () => {
    const now = Date.UTC(2026, 11, 30, 10, 0, 0);
    const presets = buildSnoozePresets(now);
    expect(presets.map((p) => p.key)).toEqual(["15m", "1h", "3h", "tomorrow"]);
    for (const p of presets) {
      expect(p.ts).toBeGreaterThan(now);
    }
  });
});

describe("Discussion #130: attachment snapshot integrity badge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("surfaces explicit mismatch status instead of silently substituting", async () => {
    vi.mocked(botsApi.verifyAttachmentSnapshot).mockResolvedValue({
      snapshot: {
        id: "att-1",
        threadId: "thr-1",
        origName: "shot.png",
        mime: "image/png",
        sha256: "abcdef0123456789",
        sizeBytes: 12,
        snapshotPath: "/tmp/shot.png",
        sourcePath: null,
        derivedFromId: null,
        deletedReason: null,
        createdAt: 1,
        retentionUntil: null,
      },
      status: "mismatch",
      actualSha256: "000000",
      actualSizeBytes: 6,
    });

    render(
      wrap(
        <AttachmentSnapshotBadge
          attachmentId="att-1"
          origName="shot.png"
          sha256="abcdef0123456789"
        />,
      ),
    );

    await waitFor(() => {
      const el = screen.getByTitle(/shot\.png/);
      expect(el).toHaveAttribute("data-attachment-status", "mismatch");
    });
  });

  it("reports verification error separately instead of misreporting missing", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(botsApi.verifyAttachmentSnapshot).mockRejectedValue(
      new Error("ipc boom"),
    );

    render(
      wrap(
        <AttachmentSnapshotBadge
          attachmentId="att-err"
          origName="shot.png"
          sha256="abcdef0123456789"
        />,
      ),
    );

    await waitFor(() => {
      const el = screen.getByTitle(/shot\.png/);
      expect(el).toHaveAttribute("data-attachment-status", "error");
    });
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
