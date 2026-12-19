import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const ROOT = process.cwd();
const botChat = fs.readFileSync(path.join(ROOT, "src/components/bots/BotChatPage.tsx"), "utf8");

// Cut 1: merging sendMessage response must deduplicate by message id (no duplicate user bubble on switch-back)
assert.match(
  botChat,
  /seenIds|new Set\(.*m\.id\)/,
  "BotChatPage handleSend must deduplicate merged messages by id to prevent duplicate user bubbles on switch-back",
);

// Cut 2: shouldClearAwaiting must only clear when at least one reply succeeded (status !== "error")
assert.match(
  botChat,
  /res\.replies\.some\(\(r\)\s*=>\s*r\.status\s*!==\s*"error"\)/,
  "BotChatPage must not clear relay awaiting-user banner when all returned replies are errors",
);

// Cut 3: continueRelay must pass composerMaxHops via sendOptions
assert.match(
  botChat,
  /sendMessage\(\s*sentThreadId,\s*text \|\| null,\s*continueRelay,\s*sendOptions,\s*\)/,
  "BotChatPage continueRelay must pass sendOptions (including maxHops) to botsApi.sendMessage",
);

// Cut 4: onRetry must search backward from the errored message's index, not the entire thread
assert.match(
  botChat,
  /messages\.slice\(0,\s*msgIdx\)/,
  "BotChatPage onRetry must look backward from the errored message index rather than replaying the latest unrelated user message",
);

console.log("ALL_R4_MESSAGING_LIFECYCLE_CUTS_PASSED");
