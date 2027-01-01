import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_NOTIFY_CHIME_PREFS,
  loadNotifyChimePrefs,
  playNotifyChime,
  saveNotifyChimePrefs,
} from "@/lib/notifyChime";

describe("notifyChime (I-054)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("defaults all event types to off and persists updates", () => {
    expect(loadNotifyChimePrefs()).toEqual(DEFAULT_NOTIFY_CHIME_PREFS);
    expect(playNotifyChime("done")).toBe(false);

    saveNotifyChimePrefs({
      needsYou: "ping",
      done: "soft",
      error: "alert",
    });
    expect(loadNotifyChimePrefs()).toEqual({
      needsYou: "ping",
      done: "soft",
      error: "alert",
    });
  });

  it("sanitizes unknown profiles to off", () => {
    localStorage.setItem(
      "phi:notify-chime-prefs:v1",
      JSON.stringify({ needsYou: "bogus", done: "soft" }),
    );
    expect(loadNotifyChimePrefs()).toEqual({
      needsYou: "off",
      done: "soft",
      error: "off",
    });
  });
});
