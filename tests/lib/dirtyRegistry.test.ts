import { beforeEach, describe, expect, it } from "vitest";
import {
  clearDirtySources,
  getDirtySources,
  hasAnyDirtySource,
  setDirtySource,
} from "@/lib/dirtyRegistry";

describe("dirtyRegistry (I-038)", () => {
  beforeEach(() => {
    clearDirtySources();
  });

  it("tracks and clears named dirty sources", () => {
    expect(hasAnyDirtySource()).toBe(false);
    setDirtySource("bot-chat", "未发送的 Bot 草稿");
    expect(hasAnyDirtySource()).toBe(true);
    expect(getDirtySources()).toEqual(["未发送的 Bot 草稿"]);

    setDirtySource("bot-chat", null);
    expect(hasAnyDirtySource()).toBe(false);
    expect(getDirtySources()).toEqual([]);
  });
});
