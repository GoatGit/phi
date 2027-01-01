import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import i18n from "i18next";
import zh from "@/i18n/locales/zh.json";
import { DispatchPool } from "@/components/gateway/DispatchPool";
import { WorktreeArchives } from "@/components/tasks/WorktreeArchives";
import { botsApi } from "@/lib/api/bots";
import {
  dispatchApi,
  type PoolSnapshot,
  type ArchiveEntry,
} from "@/lib/api/dispatch";
import { renderWithQueryClient } from "../utils/testQueryClient";

const snapshot: PoolSnapshot = {
  policy: {
    countOnly: false,
    revision: 4,
    enabled: false,
    limit: "10",
    reserve: "4",
    estimate: "4",
    rules: [],
    hours: 24,
    requests: 0,
    protected: 0,
    anchor: 0,
    model: "",
    factor: "1",
    peakStart: 0,
    peakEnd: 14,
  },
  spent: "1",
  held: "0",
  available: "5",
  count: 1,
  reset: 86400000,
  calls: {},
  byKey: {},
  recent: [],
};
beforeEach(() => {
  vi.restoreAllMocks();
  i18n.addResourceBundle(
    i18n.language,
    "translation",
    { pool: zh.pool },
    true,
    true,
  );
});
it("only saves selected bots after explicit confirmation and preserves their identity", async () => {
  const pool = vi.spyOn(dispatchApi, "pool").mockResolvedValue(snapshot);
  vi.spyOn(botsApi, "listBots").mockResolvedValue([
    { name: "Reviewer", id: "rev" },
  ] as Awaited<ReturnType<typeof botsApi.listBots>>);
  renderWithQueryClient(<DispatchPool bindings={[]} />);
  expect(pool).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(zh.pool.title));
  fireEvent.click(await screen.findByLabelText("Reviewer"));
  fireEvent.click(screen.getByLabelText(zh.pool.pause));
  fireEvent.click(screen.getByLabelText(zh.pool.enabled));
  expect(pool).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText(zh.pool.save));
  await waitFor(() =>
    expect(pool).toHaveBeenLastCalledWith({
      ...snapshot.policy,
      enabled: true,
      rules: [{ binding: "bot:rev", paused: true, cap: "10" }],
    }),
  );
});
it("confirms the exact worktree preview and disables blocked entries", async () => {
  const entry: ArchiveEntry = {
    task: "T",
    name: "t",
    path: "/test/.worktrees/t",
    branch: "phi/t",
    commit: "a".repeat(40),
    instance: "original",
    updated: 1,
    bytes: 128,
    archived: false,
    skip: null,
  };
  const archives = vi
    .spyOn(dispatchApi, "archives")
    .mockResolvedValue([
      entry,
      { ...entry, task: "B", name: "b", skip: "active" },
    ]);
  renderWithQueryClient(<WorktreeArchives root="/test" />);
  fireEvent.click(screen.getByText(zh.pool.trees + " · /test"));
  const buttons = await screen.findAllByRole("button", {
    name: zh.pool.archive,
  });
  expect(buttons[1]).toBeDisabled();
  fireEvent.click(buttons[0]);
  expect(archives).toHaveBeenCalledTimes(1);
  const dialog = await screen.findByRole("dialog");
  expect(dialog).toHaveTextContent(entry.commit);
  fireEvent.click(
    within(dialog).getByRole("button", { name: zh.pool.archive }),
  );
  await waitFor(() =>
    expect(archives).toHaveBeenLastCalledWith("/test", entry),
  );
});

it("shows subscription attempts without presenting an invented USD balance", async () => {
  vi.spyOn(botsApi, "listBots").mockResolvedValue([]);
  const pool = vi
    .spyOn(dispatchApi, "pool")
    .mockResolvedValue({
      ...snapshot,
      count: 7,
      policy: {
        ...snapshot.policy,
        countOnly: true,
        enabled: true,
        requests: 10,
        protected: 2,
      },
    });
  renderWithQueryClient(<DispatchPool bindings={[]} />);
  fireEvent.click(screen.getByText(zh.pool.title));
  expect(await screen.findByLabelText(zh.pool.countOnly)).toBeChecked();
  expect(screen.queryByText(zh.pool.available)).not.toBeInTheDocument();
  expect(screen.queryByLabelText(zh.pool.estimate)).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText(zh.pool.protected), {
    target: { value: "3" },
  });
  fireEvent.click(screen.getByText(zh.pool.save));
  await waitFor(() =>
    expect(pool).toHaveBeenLastCalledWith(
      expect.objectContaining({ protected: 3, requests: 10, countOnly: true }),
    ),
  );
});
