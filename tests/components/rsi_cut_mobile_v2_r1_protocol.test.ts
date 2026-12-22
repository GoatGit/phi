import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("RSI Cut V2-R1: workspaceRoot binding & remote skills RPC contract", () => {
  it("validates and honors optional workspaceRoot in desktop group.send and bot.invoke", () => {
    const transport = read("src-tauri/src/net/transport.rs");
    expect(transport).toContain("fn resolve_requested_workspace(");
    expect(transport).toContain("crate::tasks::commands::open_in(db,");
    const groupIdx = transport.indexOf("ops::GROUP_SEND =>");
    const botIdx = transport.indexOf("ops::BOT_INVOKE =>");
    const wsListIdx = transport.indexOf("ops::WORKSPACE_LIST =>");
    expect(transport.slice(groupIdx, botIdx)).toContain("resolve_requested_workspace");
    expect(transport.slice(botIdx, wsListIdx)).toContain("resolve_requested_workspace");
  });

  it("exposes mobile_remote_skills using ops::SKILL_LIST and forwards workspaceRoot on send", () => {
    const mobile = read("mobile/src-tauri/src/lib.rs");
    expect(mobile).toContain("async fn mobile_remote_skills(");
    expect(mobile).toContain("ops::SKILL_LIST");
    expect(mobile).toContain("mobile_remote_skills,");
    expect(mobile).toContain("workspace_root: Option<String>");
    expect(mobile).toContain('"workspaceRoot":');
  });

  it("extends mobile api.ts with remoteSkills, workspaceRoot, and maxHops", () => {
    const api = read("mobile/src/lib/api.ts");
    expect(api).toContain("export interface RemoteSkill");
    expect(api).toContain("remoteSkills:");
    expect(api).toContain("workspaceRoot?: string | null;");
    expect(api).toContain("maxHops?: number;");
  });
});
