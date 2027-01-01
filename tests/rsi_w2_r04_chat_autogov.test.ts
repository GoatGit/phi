import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(resolve(p), "utf8");

describe("RSI W2 R04: BotChatPage, TeamBlueprintCard & GovernanceCenterPage", () => {
  it("TeamBlueprintCard disables inputs while submitting, guards empty selection, warns on canEscalateToUser, and deduplicates names", () => {
    const src = read("src/components/bots/TeamBlueprintCard.tsx");
    expect(src.includes("disabled={submitting}")).toBe(true);
    expect(src.includes("hasDuplicateNames")).toBe(true);
    expect(src.includes("bot.canEscalateToUser")).toBe(true);
    expect(src.includes("直达用户")).toBe(true);
    expect(/chosenGroups\.length === 0 &&\s*!\(blueprint\.policy && applyPolicy\)/.test(src)).toBe(true);
  });

  it("BotChatPage prevents cross-thread draft overwrite, avoids engineCatalog cascade, keys TeamBlueprintCard, guards /team, and catches listen errors", () => {
    const src = read("src/components/bots/BotChatPage.tsx");
    expect(src.includes("draftOwnerThreadRef")).toBe(true);
    expect(src.includes("activeCatalogModel")).toBe(true);
    expect(src.includes("key={pendingBlueprint.id}")).toBe(true);
    expect(src.includes("blueprintSeqRef")).toBe(true);
    expect(src.includes("blueprintSubmittingRef")).toBe(true);
    expect(/listen<[\s\S]{0,600}"bot:stream-delta"[\s\S]{0,500}\.catch\(/.test(src)).toBe(true);
    expect(/listen<[\s\S]{0,600}"bot:thread-updated"[\s\S]{0,900}\.catch\(/.test(src)).toBe(true);
    expect(/autogovApi\.draftBlueprint\([\s\S]{0,300}setDraft\(""\)/.test(src)).toBe(true);
  });

  it("GovernanceCenterPage surfaces controlAudit errors instead of swallowing them silently", () => {
    const src = read("src/components/tasks/GovernanceCenterPage.tsx");
    expect(src.includes("auditError")).toBe(true);
    expect(src.includes('controlAudit(50).catch(() => []')).toBe(false);
  });
});
