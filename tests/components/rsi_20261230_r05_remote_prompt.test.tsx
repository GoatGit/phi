import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import RemoteModel from "@/components/workspace/RemoteModel";
import * as workbenchApi from "@/lib/api/workbench";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

vi.mock("@/lib/api/workbench", () => ({
  remoteModelCatalog: vi.fn(),
  remoteModel: vi.fn(),
}));

describe("RSI 2026-12-30 R05: RemoteModel preserves prompt on failed/interrupted turns", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it("keeps prompt text when send returns failed status even if turn incremented", async () => {
    vi.mocked(workbenchApi.remoteModelCatalog).mockResolvedValue({
      models: ["gpt-5.5"],
      targets: [],
      projects: [],
    });
    vi.mocked(workbenchApi.remoteModel)
      .mockResolvedValueOnce({
        id: "b".repeat(32),
        model: "gpt-5.5",
        turn: 1,
        status: "failed",
        answer: "",
        usage: null,
        review: null,
      })
      .mockResolvedValueOnce({
        id: "b".repeat(32),
        model: "gpt-5.5",
        turn: 1,
        status: "succeeded",
        answer: "recovered",
        usage: null,
        review: null,
      });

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
    fireEvent.change(container.querySelector("textarea")!, {
      target: { value: "keep this prompt" },
    });
    fireEvent.click(screen.getByText("jobs.modelSend"));

    await waitFor(() =>
      expect(screen.getByText("jobs.modelCheck")).toBeTruthy(),
    );
    expect(container.querySelector("textarea")).toBeNull();

    // When status recovers to succeeded at the same turn, the remounted textarea keeps the prompt.
    fireEvent.click(screen.getByText("jobs.modelCheck"));
    await waitFor(() =>
      expect(container.querySelector("textarea")).not.toBeNull(),
    );
    expect(container.querySelector("textarea")!.value).toBe("keep this prompt");
  });
});
