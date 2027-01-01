import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseBlueprintFromText,
  stripBlueprintBlock,
} from "@/lib/api/autogov";

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("protocol tag parsing and card persistence parity (r06)", () => {
  it("ignores inline mentions and code-fenced examples, strips all valid blueprint spans, and preserves invalid blocks", () => {
    const bp1 = JSON.stringify({
      id: "bp-1",
      summary: "初稿",
      scenario: "sc",
      bots: [{ name: "A", description: "d", appId: "claude", canEscalateToUser: false }],
      groups: [],
    });
    const bp2 = JSON.stringify({
      id: "bp-2",
      summary: "修订版",
      scenario: "sc",
      bots: [{ name: "B", description: "d", appId: "codex", canEscalateToUser: false }],
      groups: [],
    });
    const reply = [
      "没看到 `[[TEAM_BLUEPRINT]]` 吗？示例：",
      "````markdown",
      `[[TEAM_BLUEPRINT]]\n${bp1}\n[[/TEAM_BLUEPRINT]]`,
      "````",
      "下面是正式方案 1：",
      `[[TEAM_BLUEPRINT]]\n${bp1}\n[[/TEAM_BLUEPRINT]]`,
      "修订版方案 2：",
      `[[TEAM_BLUEPRINT]]\n\`\`\`json\n${bp2}\n\`\`\`\n[[/TEAM_BLUEPRINT]]`,
    ].join("\n");

    const parsed = parseBlueprintFromText(reply);
    expect(parsed?.id).toBe("bp-2");
    expect(parsed?.bots[0].name).toBe("B");

    const stripped = stripBlueprintBlock(reply);
    expect(stripped).toContain("`[[TEAM_BLUEPRINT]]`");
    expect(stripped).toContain("修订版方案 2：");
    expect(stripped).not.toContain('"id":"bp-2"');
    // Multiple valid spans outside code fences are both stripped
    expect((stripped.match(/"id":"bp-1"/g) ?? []).length).toBe(1);

    const broken = "异常：\n[[TEAM_BLUEPRINT]]{broken[[/TEAM_BLUEPRINT]]";
    expect(parseBlueprintFromText(broken)).toBeNull();
    expect(stripBlueprintBlock(broken)).toBe(broken);
  });

  it("wires inline blueprint persistence, streaming strip, Arena strip, attachedPaths, and clears pendingTaskDraft on switch", () => {
    const botChat = read("src/components/bots/BotChatPage.tsx");
    expect(botChat).toContain("phi:blueprint-state:v1");
    expect(botChat).toContain("inlineBlueprint");
    expect(botChat).toContain("attachedPaths");
    expect(botChat).not.toContain('r.content.includes("[[AWAIT_USER]]")');
    expect(botChat).toContain("setPendingTaskDraft(null)");

    const rBot = read("src/components/net/RemoteBotChatView.tsx");
    expect(rBot).toContain("stripBlueprintBlock");
    expect(rBot).not.toContain("if (!overrideText && attachments.length === 0)");

    const rGroup = read("src/components/net/RemoteGroupChatView.tsx");
    expect(rGroup).toContain("stripBlueprintBlock");
    expect(rGroup).toContain("setPendingTaskDraft(null)");

    const rStore = read("src/components/net/remoteChatStore.ts");
    expect(rStore).toContain("attachments?:");

    const transport = read("src-tauri/src/net/transport.rs");
    expect(transport).toContain('"attachments": m.attachments');
  });
});
