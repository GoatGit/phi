import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  peerCall: vi.fn(),
  remoteThreadList: vi.fn(),
  remoteThreadMessages: vi.fn(),
  remoteWorkspaces: vi.fn(),
  remoteEngines: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock("@/lib/api/net", () => ({
  formatRemotePeerError: (err: unknown, fallback: string) =>
    err instanceof Error ? err.message : fallback,
  netApi: {
    peerCall: mocks.peerCall,
    remoteThreadList: mocks.remoteThreadList,
    remoteThreadMessages: mocks.remoteThreadMessages,
    remoteWorkspaces: mocks.remoteWorkspaces,
    remoteEngines: mocks.remoteEngines,
    remoteRunCancel: vi.fn(),
    remoteFsList: vi.fn(),
    remoteTaskList: vi.fn(async () => []),
  },
}));

vi.mock("@/components/bots/VoiceInputButton", () => ({
  VoiceInputButton: () => null,
}));

vi.mock("@/components/bots/BotMemoryDialog", () => ({
  BotMemoryDialog: () => null,
}));

vi.mock("@/components/net/RemotePtyPanel", () => ({
  RemotePtyPanel: () => null,
}));

import { RemoteWorkspaceView } from "@/components/net/RemoteWorkspaceView";
import { RemoteBotChatView } from "@/components/net/RemoteBotChatView";
import { patchBotState } from "@/components/net/remoteChatStore";

describe("Remote workspace thread navigation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
    patchBotState("node-1:bot-1", () => ({
      messages: [],
      threadId: null,
      sending: false,
      activeRequestId: null,
    }));
  });

  it("opens the clicked remote workspace thread with its target metadata", async () => {
    const onOpenThread = vi.fn();
    mocks.peerCall.mockImplementation(async (_nodeId: string, op: string) => {
      if (op === "bot.threads_for_workspace") {
        return {
          threads: [
            {
              id: "th-hello",
              title: "你好",
              targetKind: "bot",
              targetId: "bot-1",
              updatedAt: 1766549297000,
            },
          ],
        };
      }
      return { tasks: [] };
    });

    render(
      <RemoteWorkspaceView
        workspace={{
          nodeId: "node-1",
          nodeName: "Macmini1",
          name: "semibot-v3",
          root: "/Users/me/semibot-v3",
          portableKey: "semibot-v3",
          openTasks: 0,
          doneTasks: 0,
        }}
        onOpenThread={onOpenThread}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /^对话$/ }));
    const threadBtn = await screen.findByRole("button", { name: /你好/ });
    fireEvent.click(threadBtn);

    expect(onOpenThread).toHaveBeenCalledTimes(1);
    expect(onOpenThread).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "th-hello",
        targetKind: "bot",
        targetId: "bot-1",
      }),
    );
  });

  it("loads preferredThreadId messages without cancelling when consumed", async () => {
    mocks.remoteThreadList.mockResolvedValue([
      {
        id: "th-latest",
        title: "最新话题",
        workspaceRoot: null,
        updatedAt: 2000,
      },
      {
        id: "th-target",
        title: "目标话题",
        workspaceRoot: "/Users/me/semibot-v3",
        updatedAt: 1000,
      },
    ]);
    mocks.remoteThreadMessages.mockImplementation(
      async (_nodeId: string, tid: string) => {
        if (tid === "th-target") {
          return [
            {
              id: "m-1",
              senderKind: "user",
              content: "来自工作区的目标会话消息",
              durationMs: null,
              status: "ok",
            },
          ];
        }
        return [
          {
            id: "m-latest",
            senderKind: "user",
            content: "不应该被错误加载的默认会话",
            durationMs: null,
            status: "ok",
          },
        ];
      },
    );
    mocks.remoteWorkspaces.mockResolvedValue({ ok: true, workspaces: [] });
    mocks.remoteEngines.mockResolvedValue({ ok: true, engines: [] });
    mocks.peerCall.mockResolvedValue({ status: { branch: "main" } });

    function Wrapper() {
      const [preferred, setPreferred] = useState<string | null>("th-target");
      return (
        <RemoteBotChatView
          bot={{
            nodeId: "node-1",
            nodeName: "Macmini1",
            id: "bot-1",
            name: "Lead",
            avatar: "",
            appId: "antigravity",
            description: "",
          }}
          preferredThreadId={preferred}
          onConsumedPreferredThread={() => setPreferred(null)}
        />
      );
    }

    render(<Wrapper />);

    expect(
      await screen.findByText("来自工作区的目标会话消息"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("不应该被错误加载的默认会话"),
    ).not.toBeInTheDocument();
    await waitFor(() => {
      expect(mocks.remoteThreadList).toHaveBeenCalledTimes(1);
      expect(mocks.remoteThreadMessages).toHaveBeenCalledTimes(1);
      expect(mocks.remoteThreadMessages).toHaveBeenCalledWith(
        "node-1",
        "th-target",
      );
    });
  });
});
