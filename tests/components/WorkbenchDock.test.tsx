import { afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import i18n from "i18next";
import zh from "@/i18n/locales/zh.json";
import {
  readDock,
  WorkspaceDock,
  useWorkspaceDock,
  DockSelect,
} from "@/components/workspace/WorkspaceDock";
import RemoteJobs from "@/components/workspace/RemoteJobs";
import LiveBrowser from "@/components/plugins/visual/LiveBrowser";
import * as api from "@/lib/api/workbench";

beforeAll(async () => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
  await i18n.changeLanguage("zh");
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});
function Layout({
  root,
  browser = false,
}: {
  root: string;
  browser?: boolean;
}) {
  const layout = useWorkspaceDock(root);
  return (
    <>
      <DockSelect layout={layout} browser={browser} />
      <WorkspaceDock
        root={root}
        tab="chat"
        layout={layout}
        browser={browser}
        render={(tab) => <div>{tab} content</div>}
      >
        <span>primary</span>
      </WorkspaceDock>
    </>
  );
}
it("restores a split by root and supports keyboard resizing", () => {
  const view = render(<Layout root="one" />);
  expect(screen.queryByRole("option", { name: zh.dock.browser })).toBeNull();
  fireEvent.change(screen.getByLabelText(zh.dock.choose), {
    target: { value: "files" },
  });
  fireEvent.keyDown(screen.getByRole("separator"), { key: "ArrowLeft" });
  fireEvent.click(screen.getByText(zh.dock.vertical));
  expect(readDock("one")).toEqual({ panel: "files", size: 55, vertical: true });
  view.rerender(<Layout root="two" />);
  expect(screen.queryByText("files content")).toBeNull();
  view.rerender(<Layout root="one" />);
  expect(screen.getByText("files content")).toBeTruthy();
  fireEvent.click(screen.getByLabelText(zh.dock.close));
  expect(readDock("one").panel).toBe("");
});
it("restores SSH identity without auto-execution, logs or credentials", async () => {
  const call = vi.spyOn(api, "remoteJob").mockResolvedValue({
    version: 1,
    id: "case",
    job: "demo",
    outputBase64: btoa("unique console output"),
    nextCursor: 21,
    more: false,
    cancelRequested: false,
    status: "succeeded",
    exitCode: 0,
  });
  localStorage.setItem(
    "phi.job.v1:repo",
    JSON.stringify({ alias: "dev", job: "demo", id: "case" }),
  );
  render(<RemoteJobs root="repo" />);
  expect(call).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(zh.jobs.resume));
  await screen.findByText("unique console output");
  expect(call).toHaveBeenCalledWith(
    { alias: "dev", job: "demo", id: "case" },
    "status",
    0,
  );
  expect(localStorage.getItem("phi.job.v1:repo")).not.toContain("console");
});
it("requires explicit browser start and closes on unmount", async () => {
  const send = vi
    .spyOn(api, "browserAction")
    .mockResolvedValueOnce({ image: "AA==", width: 390, height: 780 })
    .mockResolvedValue(null);
  const view = render(<LiveBrowser />);
  fireEvent.change(screen.getByLabelText(zh.visual.localAddress), {
    target: { value: "http://localhost:5173/" },
  });
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(zh.live.start));
  await screen.findByAltText(zh.live.title);
  view.unmount();
  await waitFor(() =>
    expect(send).toHaveBeenLastCalledWith(send.mock.calls[0][0], {
      op: "close",
    }),
  );
});

it("lists approved jobs on demand without dispatch and clears choices on host change", async () => {
  const list = vi.spyOn(api, "remoteJobCatalog").mockResolvedValue(["check"]);
  const dispatch = vi.spyOn(api, "remoteJob");
  render(<RemoteJobs root="catalog" />);
  const host = screen.getByLabelText(zh.jobs.alias);
  fireEvent.change(host, { target: { value: "dev" } });
  expect(list).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(zh.jobs.catalog));
  const select = await screen.findByLabelText(zh.jobs.available);
  fireEvent.change(select, { target: { value: "check" } });
  expect(screen.getByLabelText(zh.jobs.job)).toHaveValue("check");
  expect(dispatch).not.toHaveBeenCalled();
  fireEvent.change(host, { target: { value: "other" } });
  expect(screen.queryByLabelText(zh.jobs.available)).toBeNull();
});

it("confirms the exact host before installation and never auto-starts jobs", async () => {
  const install = vi
    .spyOn(api, "installRemoteRuntime")
    .mockResolvedValue({ installed: true, configured: true });
  const run = vi.spyOn(api, "remoteJob");
  vi.spyOn(api, "remoteJobCatalog").mockResolvedValue(["self-check"]);
  render(<RemoteJobs root="setup" />);
  fireEvent.change(screen.getByLabelText(zh.jobs.alias), {
    target: { value: "testbox.local" },
  });
  fireEvent.click(screen.getByText(zh.jobs.install));
  expect(screen.getByRole("dialog")).toHaveTextContent("testbox.local");
  expect(install).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(zh.jobs.confirmInstall));
  await screen.findByText(zh.jobs.ready);
  expect(install).toHaveBeenCalledWith("testbox.local");
  expect(screen.getByLabelText(zh.jobs.job)).toHaveValue("self-check");
  expect(run).not.toHaveBeenCalled();
});

it("recovers another run after remount without sending its log to storage", async () => {
  const run = vi
    .spyOn(api, "remoteJob")
    .mockImplementation(async ({ id, job }) => ({
      id,
      job,
      version: 1,
      nextCursor: 6,
      outputBase64: btoa("secret"),
      more: false,
      cancelRequested: false,
      status: "succeeded",
      exitCode: 0,
    }));
  const view = render(<RemoteJobs root="project" />);
  fireEvent.change(screen.getByLabelText(zh.jobs.alias), {
    target: { value: "lab" },
  });
  fireEvent.change(screen.getByLabelText(zh.jobs.job), {
    target: { value: "demo" },
  });
  const first = (screen.getByLabelText(zh.jobs.id) as HTMLInputElement).value;
  for (let i = 0; i < 2; i++) {
    if (i) fireEvent.click(screen.getByText(zh.jobs.new));
    fireEvent.click(screen.getByText(zh.jobs.start));
    await screen.findByText("secret");
  }
  view.unmount();
  const second = render(<RemoteJobs root="other" />);
  expect(screen.queryByLabelText(zh.jobs.history)).toBeNull();
  second.unmount();
  render(<RemoteJobs root="project" />);
  const history = screen.getByLabelText(zh.jobs.history);
  const option = Array.from(history.querySelectorAll("option")).find((item) =>
    item.textContent?.includes(first),
  );
  expect(option).toBeTruthy();
  fireEvent.change(history, { target: { value: option!.value } });
  expect(screen.getByLabelText(zh.jobs.id)).toHaveValue(first);
  expect(run).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(localStorage)).not.toContain("secret");
});

it("shows only changed measurements and discards a missing target on recheck", async () => {
  const sample = {
    path: "button:nth-of-type(1)",
    rect: [0, 0, 90, 30] as [number, number, number, number],
    styles: Array(10).fill("initial"),
  };
  const frame = { image: "AA==", width: 390, height: 780 };
  const onChange = vi.fn();
  vi.spyOn(api, "browserAction")
    .mockResolvedValueOnce(frame)
    .mockResolvedValueOnce({ sample })
    .mockResolvedValueOnce({
      ...frame,
      rechecked: { ...sample, rect: [0, 0, 120, 30] },
    })
    .mockResolvedValueOnce({ ...frame, rechecked: null })
    .mockResolvedValue(null);
  render(<LiveBrowser onChange={onChange} />);
  fireEvent.change(screen.getByLabelText(zh.visual.localAddress), {
    target: { value: "http://localhost:5173/" },
  });
  fireEvent.click(screen.getByText(zh.live.start));
  fireEvent.click(await screen.findByAltText(zh.live.title));
  fireEvent.click(await screen.findByText(zh.live.recheck));
  await screen.findByText(zh.live.differences);
  expect(screen.getByRole("status")).toHaveTextContent("90px");
  expect(screen.getByRole("status")).toHaveTextContent("120px");
  expect(screen.getByRole("status")).not.toHaveTextContent("initial");
  expect(onChange.mock.lastCall?.[0]).toContain("120 × 30");
  fireEvent.click(screen.getByText(zh.live.recheck));
  await screen.findByText(zh.live.reselect);
  expect(onChange).toHaveBeenLastCalledWith("");
  expect(screen.queryByText(zh.live.recheck)).toBeNull();
});

it("reconnects only by status after a lost SSH start response", async () => {
  vi.useFakeTimers();
  try {
    const run = vi
      .spyOn(api, "remoteJob")
      .mockRejectedValueOnce("ssh-timeout")
      .mockImplementation(async ({ id, job }) => ({
        id,
        job,
        version: 1,
        status: "succeeded",
        exitCode: 0,
        outputBase64: btoa("recovered"),
        nextCursor: 9,
        more: false,
        cancelRequested: false,
      }));
    const target = { alias: "lab", job: "check", id: "case" };
    localStorage.setItem("phi.job.v1:project", JSON.stringify(target));
    render(<RemoteJobs root="project" />);
    await act(async () => {
      fireEvent.click(screen.getByText(zh.jobs.start));
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(run.mock.calls).toEqual([
      [target, "start", 0],
      [target, "status", 0],
    ]);
    expect(screen.getByText("recovered")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("bounds reconnects and stops retrying when paused", async () => {
  vi.useFakeTimers();
  try {
    const run = vi.spyOn(api, "remoteJob").mockRejectedValue("ssh-failed");
    localStorage.setItem(
      "phi.job.v1:repo",
      JSON.stringify({ alias: "lab", job: "check", id: "case" }),
    );
    render(<RemoteJobs root="repo" />);
    await act(async () => {
      fireEvent.click(screen.getByText(zh.jobs.resume));
    });
    for (const delay of [2000, 4000, 8000, 30000]) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    }
    expect(run).toHaveBeenCalledTimes(4);
    expect(screen.getByRole("alert")).toHaveTextContent(zh.jobs.failedHint);
    await act(async () => {
      fireEvent.click(screen.getByText(zh.jobs.resume));
    });
    fireEvent.click(screen.getByText(zh.jobs.pause));
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(run).toHaveBeenCalledTimes(5);
  } finally {
    vi.useRealTimers();
  }
});

it("submits an ordered flow once and opens logs using the returned step ID", async () => {
  const flow = vi
    .spyOn(api, "remoteFlow")
    .mockImplementation(async (_, __, id) => ({
      id,
      version: 1,
      status: "succeeded",
      cancelRequested: false,
      steps: ["build", "review"].map((job) => ({
        job,
        id: "step-" + job,
        status: "succeeded",
        exitCode: 0,
      })),
    }));
  const run = vi.spyOn(api, "remoteJob").mockResolvedValue({
    version: 1,
    id: "step-review",
    job: "review",
    status: "succeeded",
    cancelRequested: false,
    exitCode: 0,
    outputBase64: btoa("reviewed"),
    nextCursor: 8,
    more: false,
  });
  const view = render(<RemoteJobs root="flow-test" />);
  fireEvent.change(screen.getByLabelText(zh.jobs.alias), {
    target: { value: "lab" },
  });
  for (const name of ["build", "review"]) {
    fireEvent.change(screen.getByLabelText(zh.jobs.job), {
      target: { value: name },
    });
    fireEvent.click(screen.getByText(zh.jobs.addStep));
  }
  fireEvent.click(screen.getByText(zh.jobs.startFlow));
  await waitFor(() => expect(flow).toHaveBeenCalledTimes(1));
  const id = flow.mock.calls[0][2];
  expect(flow).toHaveBeenCalledWith("lab", "start", id, ["build", "review"]);
  fireEvent.click((await screen.findAllByText(zh.jobs.stepLog))[1]);
  await screen.findByText("reviewed");
  expect(run).toHaveBeenCalledWith(
    { alias: "lab", id: "step-review", job: "review" },
    "status",
    0,
  );
  view.unmount();
  render(<RemoteJobs root="flow-test" />);
  expect(screen.getByLabelText(zh.jobs.flowId)).toHaveValue(id);
  expect(flow).toHaveBeenCalledTimes(1);
});

it("selects a model explicitly, follows the session and stores no conversation content", async () => {
  const model = "deepseek-v4.1-flash-1214";
  const catalog = vi
    .spyOn(api, "remoteModelCatalog")
    .mockResolvedValue({ models: [model] });
  const send = vi
    .spyOn(api, "remoteModel")
    .mockImplementation(async (_, r) => ({
      id: r.id,
      model,
      turn: r.action === "send" ? r.turn : 1,
      status: "succeeded",
      answer: "private answer",
      usage: { input: 12, output: 3, total: 15 },
    }));
  const view = render(<RemoteJobs root="session" />);
  fireEvent.change(screen.getByLabelText(zh.jobs.alias), {
    target: { value: "lab" },
  });
  fireEvent.click(screen.getByText(zh.jobs.modelTask));
  expect(catalog).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(zh.jobs.loadModels));
  const select = await screen.findByLabelText(zh.jobs.modelChoice);
  expect(select).toHaveValue("");
  fireEvent.change(select, { target: { value: model } });
  fireEvent.change(screen.getByLabelText(zh.jobs.modelPrompt), {
    target: { value: "private question" },
  });
  fireEvent.click(screen.getByText(zh.jobs.modelSend));
  await screen.findByText("private answer");
  const id = send.mock.calls[0][1].id;
  expect(send).toHaveBeenCalledWith("lab", {
    action: "send",
    id,
    turn: 1,
    model,
    prompt: "private question",
  });
  expect(JSON.stringify(localStorage)).not.toContain("private");
  view.unmount();
  render(<RemoteJobs root="session" />);
  fireEvent.change(screen.getByLabelText(zh.jobs.alias), {
    target: { value: "lab" },
  });
  fireEvent.click(screen.getByText(zh.jobs.modelTask));
  expect(send).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText(zh.jobs.modelCheck));
  await screen.findByText("private answer");
  expect(send).toHaveBeenLastCalledWith("lab", { action: "status", id });
  fireEvent.change(screen.getByLabelText(zh.jobs.modelPrompt), {
    target: { value: "continue" },
  });
  fireEvent.click(screen.getByText(zh.jobs.modelSend));
  await waitFor(() =>
    expect(send).toHaveBeenLastCalledWith("lab", {
      action: "send",
      id,
      turn: 2,
      model,
      prompt: "continue",
    }),
  );
  fireEvent.change(screen.getByLabelText(zh.jobs.alias), {
    target: { value: "elsewhere" },
  });
  expect(screen.queryByText("private answer")).toBeNull();
});

it("keeps an uncertain model turn locked until an explicit status query", async () => {
  const model = "deepseek-v4.1-flash-1214";
  vi.spyOn(api, "remoteModelCatalog").mockResolvedValue({ models: [model] });
  const call = vi
    .spyOn(api, "remoteModel")
    .mockRejectedValueOnce("ssh-timeout")
    .mockImplementation(async (_, r) => ({
      id: r.id,
      model,
      turn: 1,
      status: "succeeded",
      answer: "found",
      usage: null,
    }));
  render(<RemoteJobs root="reconnect" />);
  fireEvent.change(screen.getByLabelText(zh.jobs.alias), {
    target: { value: "lab" },
  });
  fireEvent.click(screen.getByText(zh.jobs.modelTask));
  fireEvent.click(screen.getByText(zh.jobs.loadModels));
  fireEvent.change(await screen.findByLabelText(zh.jobs.modelChoice), {
    target: { value: model },
  });
  fireEvent.change(screen.getByLabelText(zh.jobs.modelPrompt), {
    target: { value: "draft" },
  });
  fireEvent.click(screen.getByText(zh.jobs.modelSend));
  await screen.findByText(zh.jobs.modelUncertain);
  expect(screen.queryByText(zh.jobs.modelSend)).toBeNull();
  fireEvent.click(screen.getByText(zh.jobs.modelCheck));
  await screen.findByText(zh.jobs.unknownUsage);
  expect(screen.getByLabelText(zh.jobs.modelPrompt)).toHaveValue("");
  expect(call.mock.calls.map(([, r]) => r.action)).toEqual(["send", "status"]);
  const previous = call.mock.calls[0][1].id;
  fireEvent.click(screen.getByText(zh.jobs.newSession));
  fireEvent.change(await screen.findByLabelText(zh.jobs.recentSessions), {
    target: { value: previous },
  });
  fireEvent.click(screen.getByText(zh.jobs.modelCheck));
  await screen.findByText("found");
  expect(call.mock.calls.at(-1)?.[1]).toEqual({
    action: "status",
    id: previous,
  });
});

it("requires a separate approval bound to the checked remote change", async () => {
  const model = "deepseek-v4.1-flash-1214";
  const digest = "a".repeat(64);
  vi.spyOn(api, "remoteModelCatalog").mockResolvedValue({
    models: [model],
    targets: ["billing"],
  });
  const send = vi
    .spyOn(api, "remoteModel")
    .mockImplementation(async (_, r) => ({
      id: r.id,
      model,
      turn: 1,
      status: "succeeded",
      answer: "-old\n+new",
      usage: null,
      review: {
        target: "billing",
        passed: true,
        applied: r.action === "apply",
        reverted: r.action === "undo",
        digest,
      },
    }));
  render(<RemoteJobs root="review" />);
  fireEvent.change(screen.getByLabelText(zh.jobs.alias), {
    target: { value: "lab" },
  });
  fireEvent.click(screen.getByText(zh.jobs.modelTask));
  fireEvent.click(screen.getByText(zh.jobs.loadModels));
  fireEvent.change(await screen.findByLabelText(zh.jobs.modelChoice), {
    target: { value: model },
  });
  fireEvent.change(screen.getByLabelText(zh.jobs.editTarget), {
    target: { value: "billing" },
  });
  fireEvent.change(screen.getByLabelText(zh.jobs.modelPrompt), {
    target: { value: "fix" },
  });
  fireEvent.click(screen.getByText(zh.jobs.propose));
  await screen.findByText(zh.jobs.checkPassed);
  expect(send.mock.calls[0][1]).toMatchObject({
    action: "propose",
    target: "billing",
    prompt: "fix",
  });
  fireEvent.click(screen.getByText(zh.jobs.writeChange));
  expect(send).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("dialog")).toHaveTextContent("billing");
  fireEvent.click(screen.getByText(zh.jobs.confirmChange));
  await screen.findByText(zh.jobs.undoChange);
  expect(send.mock.calls[1][1]).toEqual({
    id: send.mock.calls[0][1].id,
    action: "apply",
    digest,
  });
  expect(screen.queryByLabelText(zh.jobs.modelPrompt)).toBeNull();
});

it("opts into one repair and publishes only the approved project branch", async () => {
  const model = "deepseek-v4.1-flash-1214";
  const digest = "f".repeat(64);
  vi.spyOn(api, "remoteModelCatalog").mockResolvedValue({
    models: [model],
    projects: ["invoice"],
  });
  const call = vi
    .spyOn(api, "remoteModel")
    .mockImplementation(async (_, r) => ({
      id: r.id,
      model,
      turn: 1,
      status: "succeeded",
      answer: "-old\n+fixed",
      usage: { input: 10, output: 10, total: 20 },
      review: {
        target: "invoice",
        passed: true,
        applied: r.action === "deliver",
        reverted: false,
        digest,
        base: "a".repeat(40),
        attempts: 2,
        branch: r.action === "deliver" ? "phi/review-" + r.id : undefined,
      },
    }));
  render(<RemoteJobs root="project-review" />);
  fireEvent.change(screen.getByLabelText(zh.jobs.alias), {
    target: { value: "lab" },
  });
  fireEvent.click(screen.getByText(zh.jobs.modelTask));
  fireEvent.click(screen.getByText(zh.jobs.loadModels));
  fireEvent.change(await screen.findByLabelText(zh.jobs.modelChoice), {
    target: { value: model },
  });
  fireEvent.change(screen.getByLabelText(zh.jobs.editTarget), {
    target: { value: "invoice" },
  });
  const repair = screen.getByRole("checkbox", { name: zh.jobs.allowRepair });
  expect(repair).not.toBeChecked();
  fireEvent.click(repair);
  fireEvent.change(screen.getByLabelText(zh.jobs.modelPrompt), {
    target: { value: "fix pair" },
  });
  fireEvent.click(screen.getByText(zh.jobs.propose));
  await screen.findByText(zh.jobs.checkPassed);
  expect(call.mock.calls[0][1]).toMatchObject({
    action: "project",
    repair: true,
    target: "invoice",
  });
  fireEvent.click(screen.getByText(zh.jobs.deliverBranch));
  expect(call).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("dialog")).toHaveTextContent("invoice");
  fireEvent.click(screen.getByText(zh.jobs.confirmChange));
  await screen.findByText("phi/review-" + call.mock.calls[0][1].id);
  expect(call.mock.calls[1][1]).toEqual({
    id: call.mock.calls[0][1].id,
    action: "deliver",
    digest,
  });
  expect(screen.queryByText(zh.jobs.undoChange)).toBeNull();
});

it.each([
  "ssh-auth",
  "ssh-host-key",
  "ssh-runtime",
  "ssh-host",
  "ssh-python",
] as const)("offers a specific recovery step for %s", async (code) => {
  const call = vi.spyOn(api, "remoteJob").mockRejectedValue(code);
  localStorage.setItem(
    "phi.job.v1:repo",
    JSON.stringify({ alias: "lab", job: "check", id: "case" }),
  );
  render(<RemoteJobs root="repo" />);
  fireEvent.click(screen.getByText(zh.jobs.resume));
  expect(await screen.findByRole("alert")).toHaveTextContent(zh.jobs[code]);
  expect(call).toHaveBeenCalledTimes(1);
});
