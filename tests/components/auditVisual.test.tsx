import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import i18n from "i18next";
import zh from "@/i18n/locales/zh.json";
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
it.each(["resize", "reload", "down", "miss"])(
  "audit: invalidation %s",
  async (op) => {
    const sample = {
      path: "button:nth-of-type(1)",
      rect: [0, 0, 90, 30] as [number, number, number, number],
      styles: Array(10).fill("initial"),
      structure: ["span", "svg"],
    };
    const frame = { image: "AA==", width: 390, height: 780 };
    const onChange = vi.fn();
    vi.spyOn(api, "browserAction")
      .mockResolvedValueOnce(frame)
      .mockResolvedValueOnce({ sample })

      .mockResolvedValueOnce(
        op === "miss"
          ? { error: "no-element" }
          : { ...frame, width: op === "resize" ? 768 : 390 },
      )
      .mockResolvedValue(null);
    render(<LiveBrowser onChange={onChange} />);
    fireEvent.change(screen.getByLabelText(zh.visual.localAddress), {
      target: { value: "http://localhost:5173/" },
    });
    fireEvent.click(screen.getByText(zh.live.start));
    fireEvent.click(await screen.findByAltText(zh.live.title));
    await screen.findByText(zh.live.recheck);
    expect(onChange.mock.lastCall?.[0]).not.toContain("children:");
    fireEvent.click(screen.getByRole("checkbox"));
    expect(onChange.mock.lastCall?.[0]).toContain("children: span, svg");
    await act(async () =>
      fireEvent.click(
        op === "miss"
          ? screen.getByAltText(zh.live.title)
          : screen.getByText(
              op === "resize"
                ? "768px"
                : op === "reload"
                  ? zh.live.reload
                  : zh.live.down,
            ),
      ),
    );
    if (op === "resize")
      expect(screen.queryByText(/90 × 30 px @ 768px/)).toBeNull();
    expect(onChange).toHaveBeenLastCalledWith("");
  },
);
