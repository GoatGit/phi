import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_PINNED_PLUGINS,
  MAX_PINNED_PLUGINS,
  PINNED_PLUGINS_STORAGE_KEY,
  readPinnedPlugins,
  storePinnedPlugins,
  togglePinnedPlugin,
} from "@/lib/pluginPins";

describe("pluginPins", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("侧栏改为工作区列表后，首次打开不再默认钉住 Super Agent", () => {
    expect(readPinnedPlugins()).toEqual([]);
    expect(DEFAULT_PINNED_PLUGINS).toEqual([]);
  });

  it("自动过滤已退役的 Super Agent (task-board) 旧钉住记录，并支持手动钉住与取消其他插件", () => {
    localStorage.setItem(
      PINNED_PLUGINS_STORAGE_KEY,
      JSON.stringify(["task-board", "report-card"]),
    );
    expect(readPinnedPlugins()).toEqual(["report-card"]);

    const unpinned = togglePinnedPlugin(readPinnedPlugins(), "report-card");
    storePinnedPlugins(unpinned);
    expect(readPinnedPlugins()).toEqual([]);
  });

  it("roundtrips pinned plugin ids", () => {
    storePinnedPlugins(["report-card", "session-baton"]);
    expect(readPinnedPlugins()).toEqual(["report-card", "session-baton"]);
    expect(localStorage.getItem(PINNED_PLUGINS_STORAGE_KEY)).toBe(
      '["report-card","session-baton"]',
    );
  });

  it("读不懂的存储当作空列表，不套默认值", () => {
    localStorage.setItem(PINNED_PLUGINS_STORAGE_KEY, "{not json");
    expect(readPinnedPlugins()).toEqual([]);
  });

  it("drops invalid and duplicate ids instead of failing", () => {
    localStorage.setItem(
      PINNED_PLUGINS_STORAGE_KEY,
      JSON.stringify([
        "report-card",
        "../escape",
        42,
        "report-card",
        "lessons",
      ]),
    );
    expect(readPinnedPlugins()).toEqual(["report-card", "lessons"]);
  });

  it("caps the list at the sidebar limit", () => {
    const ids = Array.from(
      { length: MAX_PINNED_PLUGINS + 3 },
      (_, index) => `plugin-${index}`,
    );
    localStorage.setItem(PINNED_PLUGINS_STORAGE_KEY, JSON.stringify(ids));
    expect(readPinnedPlugins()).toHaveLength(MAX_PINNED_PLUGINS);
  });

  it("toggles add and remove, and refuses to grow past the cap", () => {
    expect(togglePinnedPlugin([], "report-card")).toEqual(["report-card"]);
    expect(togglePinnedPlugin(["report-card"], "report-card")).toEqual([]);

    const full = Array.from(
      { length: MAX_PINNED_PLUGINS },
      (_, index) => `plugin-${index}`,
    );
    expect(togglePinnedPlugin(full, "one-more")).toBe(full);
  });
});
