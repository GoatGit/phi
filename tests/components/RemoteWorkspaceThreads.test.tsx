import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mocks = vi.hoisted(() => ({
  peerCall: vi.fn(),
  remoteThreadList: vi.fn(),
  remoteThreadMessages: vi.fn(),
  remoteWorkspaces: vi.fn(),
  remoteEngines: vi.fn(),
  remoteGroupSend: vi.fn(),
  remoteBotInvoke: vi.fn(),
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
    remoteGroupSend: mocks.remoteGroupSend,
    remoteBotInvoke: mocks.remoteBotInvoke,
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
import { RemoteGroupChatView } from "@/components/net/RemoteGroupChatView";
import {
  patchBotState,
  patchGroupState,
} from "@/components/net/remoteChatStore";

describe("Remote workspace thread navigation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
    patchBotState("node-1:bot-1", () => ({
      messages: [],
      threadId: null,
      workspaceRoot: null,
      sending: false,
      activeRequestId: null,
    }));
    patchGroupState("node-1:grp-1", () => ({
      messages: [],
      threadId: null,
      workspaceRoot: null,
      awaitingUser: false,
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

    fireEvent.click(screen.getByRole("tab", { name: /^对话$/ }));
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

  it("mounts a selected remote workspace in RemoteGroupChatView", async () => {
    const user = userEvent.setup();
    patchGroupState("node-1:grp-1", () => ({
      messages: [],
      threadId: "th-grp-1",
      workspaceRoot: null,
      awaitingUser: false,
      sending: false,
      activeRequestId: null,
    }));
    mocks.remoteWorkspaces.mockResolvedValue({
      ok: true,
      workspaces: [
        {
          nodeId: "node-1",
          nodeName: "Macmini1",
          root: "/Users/me/semibot-v3",
          name: "semibot-v3",
          portableKey: "semibot-v3",
          openTasks: 0,
          doneTasks: 0,
        },
      ],
    });
    mocks.remoteThreadList.mockResolvedValue([
      {
        id: "th-grp-1",
        title: "方案评审",
        workspaceRoot: null,
        updatedAt: 1000,
      },
    ]);
    mocks.peerCall.mockResolvedValue({ thread: { id: "th-grp-1" } });

    render(
      <RemoteGroupChatView
        group={{
          nodeId: "node-1",
          nodeName: "Macmini1",
          id: "grp-1",
          name: "方案评审",
          description: "",
          avatar: "",
          mode: "mention",
          memberBotIds: [],
          leadBotId: null,
          maxHops: 3,
        }}
        remoteBots={[]}
      />,
    );

    const trigger = await screen.findByRole("button", { name: /挂载工作区/ });
    await user.click(trigger);

    const wsItem = await screen.findByRole("menuitem", { name: /semibot-v3/ });
    await user.click(wsItem);

    await waitFor(() => {
      expect(mocks.peerCall).toHaveBeenCalledWith(
        "node-1",
        "thread.mount_workspace",
        {
          threadId: "th-grp-1",
          workspaceRoot: "/Users/me/semibot-v3",
        },
      );
    });
    expect(
      await screen.findByRole("button", { name: /semibot-v3/ }),
    ).toBeInTheDocument();
  });

  it("falls back to remoteWorkspaces prop and retries on menu open when initial fetch fails", async () => {
    const user = userEvent.setup();
    mocks.remoteWorkspaces
      .mockResolvedValueOnce({
        ok: false,
        workspaces: [],
        error: "timeout",
      })
      .mockResolvedValueOnce({
        ok: true,
        workspaces: [
          {
            nodeId: "node-1",
            nodeName: "Macmini1",
            root: "/Users/me/phi",
            name: "phi",
            portableKey: "phi",
            openTasks: 1,
            doneTasks: 0,
          },
        ],
      });

    render(
      <RemoteGroupChatView
        group={{
          nodeId: "node-1",
          nodeName: "Macmini1",
          id: "grp-1",
          name: "方案评审",
          description: "",
          avatar: "",
          mode: "mention",
          memberBotIds: [],
          leadBotId: null,
          maxHops: 3,
        }}
        remoteBots={[]}
        remoteWorkspaces={[
          {
            nodeId: "node-1",
            nodeName: "Macmini1",
            root: "/Users/me/fallback-ws",
            name: "fallback-ws",
            portableKey: "fallback-ws",
            openTasks: 0,
            doneTasks: 0,
          },
        ]}
      />,
    );

    const trigger = await screen.findByRole("button", { name: /挂载工作区/ });
    await user.click(trigger);

    // 首次拉取失败后，打开菜单会展示 fallback 工作区并自动触发重新拉取
    await waitFor(() => {
      expect(mocks.remoteWorkspaces).toHaveBeenCalledTimes(2);
    });
    const refreshedItem = await screen.findByRole("menuitem", { name: /phi/ });
    await user.click(refreshedItem);

    expect(
      await screen.findByRole("button", { name: /phi/ }),
    ).toBeInTheDocument();
  });

  it("clears stale threadId on thread-not-found and sends selected workspaceRoot on next message", async () => {
    const user = userEvent.setup();
    patchGroupState("node-1:grp-1", () => ({
      messages: [],
      threadId: "th-stale",
      workspaceRoot: null,
      awaitingUser: false,
      sending: false,
      activeRequestId: null,
    }));
    mocks.remoteWorkspaces.mockResolvedValue({
      ok: true,
      workspaces: [
        {
          nodeId: "node-1",
          nodeName: "Macmini1",
          root: "/Users/me/phi",
          name: "phi",
          portableKey: "phi",
          openTasks: 0,
          doneTasks: 0,
        },
      ],
    });
    mocks.remoteThreadList.mockResolvedValue([]);
    mocks.peerCall.mockRejectedValueOnce("无效输入: thread-not-found");
    mocks.remoteGroupSend.mockResolvedValue({
      nodeId: "node-1",
      nodeName: "Macmini1",
      threadId: "th-fresh",
      replies: [],
      awaitingUser: false,
    });

    render(
      <RemoteGroupChatView
        group={{
          nodeId: "node-1",
          nodeName: "Macmini1",
          id: "grp-1",
          name: "方案评审",
          description: "",
          avatar: "",
          mode: "mention",
          memberBotIds: [],
          leadBotId: null,
          maxHops: 3,
        }}
        remoteBots={[]}
      />,
    );

    const trigger = await screen.findByRole("button", { name: /挂载工作区/ });
    await user.click(trigger);
    await user.click(await screen.findByRole("menuitem", { name: /phi/ }));

    expect(
      await screen.findByRole("button", { name: /phi/ }),
    ).toBeInTheDocument();

    const input = screen.getByPlaceholderText(/在 方案评审 中发消息/);
    await user.type(input, "开始评审{enter}");

    await waitFor(() => {
      expect(mocks.remoteGroupSend).toHaveBeenCalledWith(
        expect.objectContaining({
          nodeId: "node-1",
          groupId: "grp-1",
          threadId: null,
          workspaceRoot: "/Users/me/phi",
          content: "开始评审",
        }),
      );
    });
  });

  it("forwards selected workspaceRoot when sending in RemoteBotChatView", async () => {
    const user = userEvent.setup();
    mocks.remoteThreadList.mockResolvedValue([]);
    mocks.remoteWorkspaces.mockResolvedValue({
      ok: true,
      workspaces: [
        {
          nodeId: "node-1",
          nodeName: "Macmini1",
          root: "/Users/me/phi",
          name: "phi",
          portableKey: "phi",
          openTasks: 0,
          doneTasks: 0,
        },
      ],
    });
    mocks.remoteEngines.mockResolvedValue({ ok: true, engines: [] });
    mocks.peerCall.mockResolvedValue({ status: { branch: "main" } });
    mocks.remoteBotInvoke.mockResolvedValue({
      nodeId: "node-1",
      nodeName: "Macmini1",
      engineId: "antigravity",
      model: "gemini",
      text: "收到",
      elapsedMs: 100,
      threadId: "th-bot-1",
    });

    render(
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
      />,
    );

    const trigger = await screen.findByRole("button", { name: /挂载工作区/ });
    await user.click(trigger);
    await user.click(await screen.findByRole("menuitem", { name: /phi/ }));

    const input = screen.getByRole("textbox");
    await user.type(input, "检查一下{enter}");

    await waitFor(() => {
      expect(mocks.remoteBotInvoke).toHaveBeenCalledWith(
        expect.objectContaining({
          nodeId: "node-1",
          botId: "bot-1",
          workspaceRoot: "/Users/me/phi",
          prompt: "检查一下",
        }),
      );
    });
  });
});
