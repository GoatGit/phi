import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8");

describe("overlay motion system and dialog primitives", () => {
  it("defines asymmetric enter/exit keyframes and reduced-motion guards in index.css", () => {
    const css = read("src/index.css");
    for (const token of [
      "@keyframes phi-overlay-in",
      "@keyframes phi-overlay-out",
      "@keyframes phi-dialog-in",
      "@keyframes phi-dialog-out",
      "@keyframes phi-sheet-in",
      "@keyframes phi-sheet-out",
      "@keyframes phi-popover-in",
      "@keyframes phi-popover-out",
      ".phi-dialog-content[data-state=\"open\"]",
      ".phi-dialog-content[data-state=\"closed\"]",
      ".phi-sheet-content[data-state=\"open\"]",
      ".phi-popover-motion[data-state=\"closed\"]",
      ".phi-tooltip-motion[data-state=\"closed\"]",
      "var(--radix-popover-content-transform-origin",
      ".animate-fade-in",
      ".animate-slide-in-right",
    ]) {
      expect(css).toContain(token);
    }
  });

  it("keeps popover and dropdown menus above dialog top z-index", () => {
    const dialog = read("src/components/ui/dialog.tsx");
    const popover = read("src/components/ui/popover.tsx");
    const dropdown = read("src/components/ui/dropdown-menu.tsx");
    const tooltip = read("src/components/ui/tooltip.tsx");

    expect(dialog).toContain('top: "z-[110]"');
    expect(popover).toContain("z-[120]");
    expect(dropdown).toContain("z-[120]");
    expect(dropdown).toContain("z-[125]");
    expect(tooltip).toContain("z-[130]");
  });

  it("wires unified motion classes and viewport spacing on core primitives", () => {
    const dialog = read("src/components/ui/dialog.tsx");
    const sheet = read("src/components/ui/sheet.tsx");

    expect(dialog).toContain("phi-overlay");
    expect(dialog).toContain("phi-dialog-content");
    expect(dialog).toContain("phi-dialog-fullscreen");
    expect(dialog).toContain("w-[calc(100vw-2rem)]");
    expect(dialog).toContain("overscroll-contain");

    expect(sheet).toContain("phi-overlay");
    expect(sheet).toContain("phi-sheet-content");
    expect(sheet).toContain("phi-dialog-fullscreen");
    expect(sheet).not.toContain("slide-in-from-right-4");
  });

  it("uses DialogBody scroll isolation and avoids rounded-[20px] overrides in patched dialogs", () => {
    for (const file of [
      "src/components/bots/BotEditorDialog.tsx",
      "src/components/bots/GroupEditorDialog.tsx",
      "src/components/bots/BotMemoryDialog.tsx",
      "src/components/bots/ComposerPlusMenu.tsx",
      "src/components/connectors/ConnectorsPanel.tsx",
      "src/components/gateway/TraceSection.tsx",
    ]) {
      const content = read(file);
      expect(content, file).toContain("<DialogBody");
      expect(content, file).not.toContain("rounded-[20px]");
    }
  });

  it("keeps selected+disabled route choices readable without opacity-45 dimming", () => {
    const route = read("src/components/gateway/AppRouteSettingsDialog.tsx");
    expect(route).toContain("selected && option.disabled");
    expect(route).toContain("line-clamp-2");
  });
});
