import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import i18n from "i18next";
import zh from "@/i18n/locales/zh.json";
import {
  isVisualPanel,
  visualId,
  type VisualHost,
} from "@/components/plugins/visual/contract";
import * as image from "@/components/plugins/visual/image";
import VisualStudio from "@/components/plugins/visual/VisualStudio";
import type { PluginSummary } from "@/lib/api/plugins";

beforeAll(async () => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
  await i18n.changeLanguage("zh");
});
afterEach(() => vi.restoreAllMocks());

it("拒绝同名磁盘插件与不匹配的挂载点", () => {
  const p: PluginSummary = {
    id: visualId,
    name: "Visual Studio",
    kind: "feature",
    builtin: true,
    enabled: true,
    version: "1",
    description: null,
    priority: 1,
    author: null,
    sourceDir: "builtin",
    hooks: ["panel"],
    panel: { entry: visualId },
    ruleCount: 0,
  };
  expect(isVisualPanel(p)).toBe(true);
  expect(isVisualPanel({ ...p, builtin: false })).toBe(false);
  expect(isVisualPanel({ ...p, panel: { entry: "report-card" } })).toBe(false);
  expect(isVisualPanel({ ...p, hooks: ["request"] })).toBe(false);
});

it("缩放后的反向拖动以原图像素计算，越界截断", () => {
  const bounds = new DOMRect(10, 20, 400, 200);
  const source = { naturalWidth: 800, naturalHeight: 400 } as HTMLImageElement;
  const a = image.point(210, 330, bounds, source);
  const b = image.point(-10, 60, bounds, source);
  expect(image.region(a, b)).toEqual({ x: 0, y: 80, width: 400, height: 320 });
  expect(image.region(a, a)).toBeNull();
});

it("拒绝脚本图片和超限文件", async () => {
  await expect(
    image.readScreenshot(
      new File(["<svg/>"], "x.svg", { type: "image/svg+xml" }),
    ),
  ).rejects.toThrow("invalid-image");
  await expect(
    image.readScreenshot({
      type: "image/png",
      size: image.maxBytes + 1,
    } as File),
  ).rejects.toThrow("invalid-image");
});

it("只导出选区，输出坐标从零开始", () => {
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage,
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
    "data:image/png;base64,QQ==",
  );
  const src = new Image();
  expect(image.crop(src, { x: 40, y: 20, width: 200, height: 100 })).toBe(
    "QQ==",
  );
  expect(drawImage).toHaveBeenCalledWith(src, 40, 20, 200, 100, 0, 0, 200, 100);
});

describe("截图草稿", () => {
  it("明确选择后才创建，失败可重试，卸载取消后续跳转", async () => {
    const prepareDraft = vi
      .fn<VisualHost["prepareDraft"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(() => new Promise<void>(() => {}));
    const host = {
      bots: [{ id: "b", name: "Bot" }],
      workspaces: [{ root: "/r", name: "repo" }],
      prepareDraft,
    };
    const src = new Image();
    Object.defineProperties(src, {
      naturalWidth: { value: 250 },
      naturalHeight: { value: 200 },
    });
    vi.spyOn(image, "readScreenshot").mockResolvedValue(src);
    vi.spyOn(image, "crop").mockReturnValue("PNG");
    const { unmount } = render(<VisualStudio host={host} />);
    fireEvent.paste(window, {
      clipboardData: { files: [new File([""], "s.png")] },
    });
    const btn = await screen.findByText(zh.visual.draft);
    expect(btn).toHaveProperty("disabled", true);
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "调整间距" },
    });
    const [workspace, bot] = screen.getAllByRole("combobox");
    fireEvent.change(workspace, { target: { value: "/r" } });
    fireEvent.change(bot, { target: { value: "b" } });
    fireEvent.click(btn);
    await screen.findByRole("alert");
    expect(prepareDraft.mock.calls[0][0]).toMatchObject({
      botId: "b",
      root: "/r",
      png: "PNG",
      text: expect.stringContaining("调整间距"),
    });
    fireEvent.click(btn);
    await waitFor(() => expect(prepareDraft).toHaveBeenCalledTimes(2));
    expect(btn).toHaveProperty("disabled", true);
    unmount();
    expect(prepareDraft.mock.calls[1][1].aborted).toBe(true);
  });
});
