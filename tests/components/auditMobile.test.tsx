import { afterEach, expect, it, vi } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { TasksTab } from "../../mobile/src/components/TasksTab";
import { mobileApi } from "../../mobile/src/lib/api";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

async function start(fail = false) {
  vi.spyOn(mobileApi, "remoteWorkspaces").mockResolvedValue({
    workspaces: [
      { name: "alpha", root: "A", openTasks: 1, doneTasks: 0 },
      { name: "beta", root: "B", openTasks: 0, doneTasks: 1 },
    ],
  });
  vi.spyOn(mobileApi, "remoteTaskSpecs").mockImplementation(async () => {
    if (fail) throw Error("offline");
    return { specs: [] };
  });
  vi.spyOn(mobileApi, "remoteTasks").mockResolvedValue({
    tasks: [{ id: "one", title: "ready task", status: "In Review" }],
  });
  render(
    <TasksTab node={{ nodeId: "N", permissions: { tasks: true } } as any} />,
  );
  await screen.findByText("alpha");
}
it("audit: typed second draft survives prior creation", async () => {
  let finish: any;
  vi.spyOn(mobileApi, "createTask").mockReturnValue(
    new Promise((r) => (finish = r)),
  );
  await start();
  const input = screen.getByLabelText("新建任务标题");
  fireEvent.change(input, { target: { value: "first" } });
  fireEvent.click(screen.getByText("添加"));
  fireEvent.change(input, { target: { value: "second" } });
  await act(async () => finish({}));
  expect(input).toHaveValue("second");
});
it("audit: board survives schedule endpoint failure", async () => {
  await start(true);
  await screen.findByText("ready task");
});
it("audit: flash should preserve last paragraph", async () => {
  const send = vi.spyOn(mobileApi, "promoteTask").mockResolvedValue({} as any);
  await start();
  fireEvent.click(screen.getByLabelText(/闪念建卡/));
  fireEvent.change(screen.getByLabelText("闪念任务内容"), {
    target: { value: "a".repeat(15001) + "last-line" },
  });
  await act(async () => fireEvent.click(screen.getByText("创建并执行")));
  expect(send).not.toHaveBeenCalled();
  expect(screen.getByText(/超出 10 个字符/)).toBeTruthy();
  expect(screen.getByLabelText("闪念任务内容")).toHaveValue(
    "a".repeat(15001) + "last-line",
  );
});
it("audit: draft cannot leak when changing workspace", async () => {
  await start();
  const input = screen.getByLabelText("新建任务标题");
  fireEvent.change(input, {
    target: { value: "project A confidential draft" },
  });
  fireEvent.click(screen.getByLabelText("选择工作区"));
  fireEvent.click(await screen.findByText("beta"));
  const create = vi.spyOn(mobileApi, "createTask").mockResolvedValue({} as any);
  await act(async () => fireEvent.click(screen.getByText("添加")));
  expect(create).not.toHaveBeenCalled();
  expect(input).toHaveValue("");
  fireEvent.click(screen.getByLabelText("选择工作区"));
  fireEvent.click(await screen.findByText("alpha"));
  expect(input).toHaveValue("project A confidential draft");
});

it("audit: control board with healthy specs", async () => {
  await start();
  expect(await screen.findByText("ready task")).toBeTruthy();
});
it("audit: control normal flash", async () => {
  const send = vi.spyOn(mobileApi, "promoteTask").mockResolvedValue({} as any);
  await start();
  fireEvent.click(screen.getByLabelText(/闪念建卡/));
  fireEvent.change(screen.getByLabelText("闪念任务内容"), {
    target: { value: "a".repeat(150) + "last-line" },
  });
  await act(async () => fireEvent.click(screen.getByText("创建并执行")));
  expect(
    send.mock.calls[0]?.[1]?.content?.endsWith(
      "last-line\n</untrusted_external>",
    ),
  ).toBe(true);
});

import { ChatTab } from "../../mobile/src/components/ChatTab";
import * as audio from "../../mobile/src/lib/useVoiceRecorder";
it.each([true, false])(
  "wake selects only the verified thread, available=%s",
  async (present) => {
    const resolved = vi.fn();
    vi.spyOn(mobileApi, "remoteBots").mockResolvedValue({
      bots: [{ id: "b", name: "B" }],
      focus: { kind: "bot", id: "b", threadId: "old" },
    } as any);
    vi.spyOn(mobileApi, "remoteGroups").mockResolvedValue({ groups: [] });
    vi.spyOn(mobileApi, "remoteWorkspaces").mockResolvedValue({
      workspaces: [],
    });
    vi.spyOn(mobileApi, "remoteThreads").mockResolvedValue({
      threads: present ? [{ id: "recent" }, { id: "old" }] : [{ id: "recent" }],
    } as any);
    const load = vi
      .spyOn(mobileApi, "remoteMessages")
      .mockResolvedValue({ messages: [] });
    render(
      <ChatTab
        node={{ nodeId: "N", permissions: { chat: true } } as any}
        wakeEventId="notice"
        onWakeResolved={resolved}
      />,
    );
    if (present) {
      await vi.waitFor(() => expect(resolved).toHaveBeenCalledOnce());
      expect(load).toHaveBeenCalledWith("N", "old");
    } else {
      await screen.findByText(/通知对应的话题已不可用/);
      expect(load).not.toHaveBeenCalled();
      expect(resolved).not.toHaveBeenCalled();
    }
  },
);
it("late voice results cannot send after a switch, even when transcription ignores abort", async () => {
  const cancel = vi.fn();
  vi.spyOn(audio, "useVoiceRecorder").mockReturnValue({
    recording: true,
    stop: () => ({}),
    cancel,
    levelsRef: { current: [] },
    elapsedSeconds: 1,
  } as any);
  let finish!: (s: string) => void;
  const transcribe = vi.spyOn(audio, "transcribeMobileAudio").mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const promote = vi.spyOn(mobileApi, "promoteTask");
  await start();
  fireEvent.click(screen.getByLabelText(/闪念建卡/));
  fireEvent.click(screen.getByLabelText("完成并发送"));
  fireEvent.click(screen.getByLabelText("选择工作区"));
  fireEvent.click(await screen.findByText("beta"));
  expect(transcribe.mock.calls[0][2]?.aborted).toBe(true);
  await act(async () => finish("secret"));
  expect(promote).not.toHaveBeenCalled();
});

it.each([
  ["zh-CN", "新建任务标题", "刷新任务"],
  ["zh-Hant", "新任務標題", "重新整理任務"],
  ["en-US", "New task title", "Refresh tasks"],
  ["ja-JP", "新しいタスク名", "タスクを更新"],
])("localizes task actions in %s", async (lang, title, refresh) => {
  const previous = document.documentElement.lang;
  try {
    document.documentElement.lang = lang;
    await start();
    expect(screen.getByLabelText(title)).toBeVisible();
    expect(screen.getByLabelText(refresh)).toBeVisible();
  } finally {
    document.documentElement.lang = previous;
  }
});

it("previews a safe prefix without auto-running, and restores the original", async () => {
  const send = vi.spyOn(mobileApi, "promoteTask").mockResolvedValue({} as any);
  await start();
  fireEvent.click(screen.getByLabelText(/闪念建卡/));
  const input = screen.getByLabelText("闪念任务内容");
  const source = "a".repeat(14999) + "😀end";
  fireEvent.change(input, { target: { value: source } });
  fireEvent.click(screen.getByText("预览精简内容"));
  expect(screen.getByText("😀end")).toBeTruthy();
  fireEvent.click(screen.getByText("采用精简内容"));
  expect(input).toHaveValue("a".repeat(14999));
  expect(screen.getByText("创建并执行")).not.toBeDisabled();
  fireEvent.click(screen.getByText("恢复全文"));
  expect(input).toHaveValue(source);
  expect(send).not.toHaveBeenCalled();
});
