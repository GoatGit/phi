import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("RSI Cut V3: ChatGPT iOS full-bleed layout, slide-over drawer & pill composer", () => {
  it("replaces permanent bottom tabbar with floating top glass controls and slide-over drawer", () => {
    const app = read("mobile/src/App.tsx");
    const css = read("mobile/src/styles.css");

    // Drawer navigation shell (ChatGPT iOS push drawer)
    expect(app).toContain("pm-drawer");
    expect(app).toContain("drawerOpen");
    expect(app).toContain("pm-float-btn");
    expect(app).toContain("打开菜单");
    // Pure OLED dark / pure white light canvas tokens
    expect(css).toContain("--bg: #000000;");
    expect(css).toContain("--bg: #ffffff;");
    expect(css).toContain(".pm-drawer");
    expect(css).toContain(".pm-pill-composer");
  });

  it("moves target selection into drawer and uses borderless editorial bot prose + floating pill composer", () => {
    const app = read("mobile/src/App.tsx");
    const chat = read("mobile/src/components/ChatTab.tsx");
    const css = read("mobile/src/styles.css");

    // Drawer hosts Bots & Groups + search + new thread + theme toggle
    expect(app).toContain("drawerQuery");
    expect(app).toContain("新对话");
    // ChatTab accepts externally controlled target & new-chat trigger from drawer
    expect(chat).toContain("selectedTarget");
    expect(chat).toContain("newChatToken");
    // Pill composer + borderless bot prose
    expect(chat).toContain("pm-pill-composer");
    expect(css).toContain(".pm-msg-bot");
    const botBlock = css.slice(css.indexOf(".pm-msg-bot"), css.indexOf("}", css.indexOf(".pm-msg-bot")));
    expect(botBlock).toContain("background: transparent");
  });

  it("fixes misplaced GROUP_SEND requested_bot_ws block in transport.rs", () => {
    const transport = read("src-tauri/src/net/transport.rs");
    const groupIdx = transport.indexOf("ops::GROUP_SEND =>");
    const botIdx = transport.indexOf("ops::BOT_INVOKE =>");
    const groupBody = transport.slice(groupIdx, botIdx);
    expect(groupBody).not.toContain("requested_bot_ws");
    expect(groupBody).not.toContain("is_real_bot");
  });
});
