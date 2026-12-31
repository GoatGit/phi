import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FeatureGuide } from "@/components/shell/FeatureGuide";
const go = vi.fn((_id: string, opened: () => void) => opened());
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  go.mockClear();
});
afterEach(() => vi.useRealTimers());
function show() {
  act(() => vi.advanceTimersByTime(4000));
}
it("waits for notices, leaves focus alone and snoozes for a week", () => {
  const view = render(
    <>
      <input />
      <FeatureGuide ready={false} onTry={go} />
    </>,
  );
  const field = screen.getByRole("textbox");
  field.focus();
  show();
  expect(screen.queryByRole("region")).toBeNull();
  view.rerender(
    <>
      <input />
      <FeatureGuide ready onTry={go} />
    </>,
  );
  show();
  expect(field).toHaveFocus();
  fireEvent.click(screen.getByText("featureGuide.later"));
  view.unmount();
  const early = render(<FeatureGuide ready onTry={go} />);
  show();
  expect(screen.queryByRole("region")).toBeNull();
  early.unmount();
  vi.advanceTimersByTime(7 * 86400000);
  render(<FeatureGuide ready onTry={go} />);
  show();
  expect(screen.getByRole("region")).toBeTruthy();
});
it("supports dismissal, manual replay and the four real destinations", () => {
  const view = render(<FeatureGuide ready onTry={go} />);
  show();
  fireEvent.click(screen.getByLabelText("featureGuide.dismiss"));
  view.unmount();
  const next = render(<FeatureGuide ready onTry={go} />);
  show();
  expect(screen.queryByRole("region")).toBeNull();
  next.unmount();
  for (const [i, id] of [
    "bot",
    "inbox",
    "routingOverview",
    "devices",
  ].entries()) {
    const card = render(<FeatureGuide ready manual onTry={go} />);
    for (let n = 0; n < i; n++)
      fireEvent.click(screen.getByLabelText("featureGuide.next"));
    fireEvent.click(screen.getByText("featureGuide.try"));
    expect(go).toHaveBeenLastCalledWith(id, expect.any(Function));
    expect(screen.queryByRole("region")).toBeNull();
    card.unmount();
  }
});
it("keeps the app usable when preference storage is blocked", () => {
  const mock = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw Error("blocked");
  });
  try {
    render(<FeatureGuide ready manual onTry={go} />);
    fireEvent.click(screen.getByLabelText("featureGuide.prev"));
    fireEvent.click(screen.getByText("featureGuide.try"));
    expect(go).toHaveBeenCalledWith("devices", expect.any(Function));
  } finally {
    mock.mockRestore();
  }
});
it("rotates untried destinations and retires after all four", () => {
  for (const id of ["bot", "inbox", "routingOverview", "devices"]) {
    const v = render(<FeatureGuide ready onTry={go} />);
    show();
    fireEvent.click(screen.getByText("featureGuide.try"));
    expect(go).toHaveBeenLastCalledWith(id, expect.any(Function));
    v.unmount();
    vi.advanceTimersByTime(7 * 86400000);
  }
  render(<FeatureGuide ready onTry={go} />);
  show();
  expect(screen.queryByRole("region")).toBeNull();
});

it("snoozes exposure even when the app exits before interaction", () => {
  const view = render(<FeatureGuide ready onTry={go} />);
  show();
  expect(screen.getByRole("region")).toBeTruthy();
  view.unmount();
  render(<FeatureGuide ready onTry={go} />);
  show();
  expect(screen.queryByRole("region")).toBeNull();
});
it("only marks a destination after navigation commits", () => {
  const navigate = vi.fn();
  render(<FeatureGuide ready manual onTry={navigate} />);
  fireEvent.click(screen.getByText("featureGuide.try"));
  expect(localStorage.getItem("phi.featureGuide.v1.tried.bot")).toBeNull();
  expect(screen.getByRole("region")).toBeTruthy();
  act(() => navigate.mock.calls[0][1]());
  expect(localStorage.getItem("phi.featureGuide.v1.tried.bot")).toBe("1");
});

it("lets a newcomer review and undo a sample without dispatching a task", () => {
  render(<FeatureGuide ready manual onTry={go} />);
  fireEvent.click(screen.getByText("featureGuide.practice"));
  fireEvent.click(screen.getByText("featureGuide.preview"));
  expect(screen.getByText("+ price * quantity")).toBeTruthy();
  fireEvent.click(screen.getByText("tasks.review.accept"));
  expect(screen.getByText("featureGuide.completed")).toBeTruthy();
  fireEvent.click(screen.getByText("featureGuide.reset"));
  expect(screen.queryByText("+ price * quantity")).toBeNull();
  expect(go).not.toHaveBeenCalled();
});

it("retires after three ignored weeks but still allows manual replay", () => {
  for (let week = 0; week < 3; week++) {
    const view = render(<FeatureGuide ready onTry={go} />);
    show();
    expect(screen.getByRole("region")).toBeTruthy();
    view.unmount();
    vi.advanceTimersByTime(7 * 86400000);
  }
  const automatic = render(<FeatureGuide ready onTry={go} />);
  show();
  expect(screen.queryByRole("region")).toBeNull();
  automatic.unmount();
  render(<FeatureGuide ready manual onTry={go} />);
  expect(screen.getByRole("region")).toBeTruthy();
});

it("shows the Git project patch and lets the user reset it", async () => {
  const { superAgentApi } = await import("@/lib/api/superAgent");
  const sample = vi
    .spyOn(superAgentApi, "practiceProject")
    .mockResolvedValue("diff --git a/cart.ts b/cart.ts");
  try {
    render(<FeatureGuide ready manual onTry={go} />);
    fireEvent.click(screen.getByText("featureGuide.practice"));
    await act(async () => {
      fireEvent.click(screen.getByText("featureGuide.gitDemo"));
    });
    expect(screen.getByText(/diff --git/)).toBeTruthy();
    fireEvent.click(screen.getByText("featureGuide.reset"));
    expect(screen.queryByText(/diff --git/)).toBeNull();
  } finally {
    sample.mockRestore();
  }
});
