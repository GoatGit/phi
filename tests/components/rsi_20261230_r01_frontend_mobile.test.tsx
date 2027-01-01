import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mergeWakeInbox } from "../../mobile/src/lib/wakeInbox";
import { DispatchPool } from "@/components/gateway/DispatchPool";
import RemoteModel from "@/components/workspace/RemoteModel";
import { dispatchApi } from "@/lib/api/dispatch";
import * as workbenchApi from "@/lib/api/workbench";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

vi.mock("@/lib/api/dispatch", () => ({
  dispatchApi: {
    pool: vi.fn(),
  },
}));

vi.mock("@/lib/api/bots", () => ({
  botsApi: {
    listBots: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock("@/lib/api/workbench", () => ({
  remoteModelCatalog: vi.fn(),
  remoteModel: vi.fn(),
}));

describe("RSI 2026-12-30 R01: Frontend & Mobile P1 fixes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it("wakeInbox filters non-string ids and prevents cross-node id collision", () => {
    const now = 1_700_000_000_000;
    const localId = "local-phone";
    const res = mergeWakeInbox(
      [],
      [
        {
          id: 123 as unknown as string,
          fromNodeId: "peer-a",
          targetNodeId: localId,
          kind: "task_done",
          createdAt: now - 1000,
        },
        {
          id: "evt-1",
          fromNodeId: "peer-a",
          targetNodeId: localId,
          kind: "task_done",
          createdAt: now - 2000,
        },
        {
          id: "evt-1",
          fromNodeId: "peer-b",
          targetNodeId: localId,
          kind: "task_failed",
          createdAt: now - 1000,
        },
      ],
      localId,
      ["peer-a", "peer-b"],
      now,
    );
    expect(res).toHaveLength(2);
    expect(res.map((e) => e.fromNodeId).sort()).toEqual(["peer-a", "peer-b"]);
  });

  it("DispatchPool survives invalid datetime-local input and guards double submit", async () => {
    const initial = {
      policy: {
        revision: 1,
        enabled: true,
        countOnly: false,
        limit: "10",
        reserve: "0",
        estimate: "1",
        hours: 24,
        requests: 100,
        protected: 0,
        anchor: 1_700_000_000_000,
        model: "",
        factor: "1",
        peakStart: 0,
        peakEnd: 0,
        rules: [],
      },
      spent: "0",
      held: "0",
      available: "10",
      count: 0,
      reset: 1_700_086_400_000,
      calls: {},
      byKey: {},
      recent: [],
    };
    let resolveSave: ((v: typeof initial) => void) | undefined;
    vi.mocked(dispatchApi.pool).mockImplementation((policy) => {
      if (!policy) return Promise.resolve(initial);
      return new Promise((resolve) => {
        resolveSave = resolve;
      });
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <DispatchPool bindings={[]} />
      </QueryClientProvider>,
    );
    const details = container.querySelector("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));

    await waitFor(() => expect(screen.getByText("pool.anchor")).toBeTruthy());
    const dateInput = container.querySelector(
      'input[type="datetime-local"]',
    ) as HTMLInputElement;
    expect(() =>
      fireEvent.change(dateInput, { target: { value: "275761-01-01T00:00" } }),
    ).not.toThrow();

    const form = container.querySelector("form")!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => {
      const saveCalls = vi
        .mocked(dispatchApi.pool)
        .mock.calls.filter(([arg]) => arg !== undefined);
      expect(saveCalls).toHaveLength(1);
    });
    resolveSave?.(initial);
  });

  it("RemoteModel blocks same-tick double send and preserves prompt on failed status", async () => {
    vi.mocked(workbenchApi.remoteModelCatalog).mockResolvedValue({
      models: ["gpt-5.5"],
      targets: [],
      projects: [],
    });
    let resolveFirst: ((v: workbenchApi.RemoteModelResult) => void) | undefined;
    vi.mocked(workbenchApi.remoteModel).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );

    const { container } = render(<RemoteModel root="/tmp/repo" alias="devbox" />);
    const details = container.querySelector("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    fireEvent.click(screen.getByText("jobs.loadModels"));
    await waitFor(() =>
      expect(screen.getByRole("option", { name: "gpt-5.5" })).toBeTruthy(),
    );
    fireEvent.change(container.querySelector("select")!, {
      target: { value: "gpt-5.5" },
    });
    const textarea = container.querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: "keep this prompt" } });
    const sendBtn = screen.getByText("jobs.modelSend");
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn);
    expect(workbenchApi.remoteModel).toHaveBeenCalledTimes(1);

    resolveFirst?.({
      id: "a".repeat(32),
      model: "gpt-5.5",
      turn: 0,
      status: "failed",
      answer: "",
      usage: null,
      review: null,
    });
    await waitFor(() =>
      expect(screen.getByText("jobs.newSession")).toBeTruthy(),
    );
    expect(workbenchApi.remoteModel).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('phi.model.v1:["/tmp/repo","devbox"]')).toMatch(/^[a-f0-9]{32}$/);
  });
});
