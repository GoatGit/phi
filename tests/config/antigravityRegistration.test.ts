import { describe, expect, it } from "vitest";
import {
  APP_ICON_MAP,
  APP_IDS,
  DEFAULT_VISIBLE_APPS,
  EDITOR_VIEW_APP_IDS,
  isMcpAppId,
  isProxyAppId,
  isRoutableAppId,
  SKILLS_APP_IDS,
} from "@/config/appConfig";
import { APP_DISPLAY_NAME, getAppIconName } from "@/components/shell/AppGlyph";
import {
  DIRECTORY_APPS,
  hasDirectoryOverride,
} from "@/components/settings/DirectorySettings";
import { SIDEBAR_CANDIDATE_APP_IDS } from "@/components/shell/sidebarApps";

/**
 * Antigravity CLI（`agy`）的注册口径：
 * - 经 Attachment::Provider 接入本地网关路由（`/antigravity`），不走模式控制器的文件接管
 * - 接入 MCP（`~/.gemini/config/mcp_config.json`）与 Skills（`~/.gemini/config/skills`）
 * - 不暴露编辑器投影（editor view）与目录覆盖（directory override）
 */
describe("antigravity app registration", () => {
  it("is a first-class app in the sidebar registry", () => {
    expect(APP_IDS).toContain("antigravity");
    expect(SIDEBAR_CANDIDATE_APP_IDS).toContain("antigravity");
    expect(DEFAULT_VISIBLE_APPS.antigravity).toBe(true);
    expect(APP_ICON_MAP.antigravity.label).toBe("Antigravity CLI");
    expect(APP_DISPLAY_NAME.antigravity).toBe("Antigravity CLI");
    expect(getAppIconName("antigravity")).toBe("antigravity");
  });

  it("attaches to gateway routing via provider row, not proxy-mode takeover", () => {
    expect(isProxyAppId("antigravity")).toBe(false);
    expect(isRoutableAppId("antigravity")).toBe(true);
  });

  it("exposes MCP and Skills, without editor view or directory override", () => {
    expect(isMcpAppId("antigravity")).toBe(true);
    expect(SKILLS_APP_IDS).toContain("antigravity");
    expect(EDITOR_VIEW_APP_IDS).not.toContain("antigravity");
    expect(hasDirectoryOverride("antigravity")).toBe(false);
    expect(DIRECTORY_APPS).not.toContain("antigravity");
  });
});
