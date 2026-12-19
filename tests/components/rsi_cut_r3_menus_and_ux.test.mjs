import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const ROOT = process.cwd();

const botEditor = fs.readFileSync(path.join(ROOT, "src/components/bots/BotEditorDialog.tsx"), "utf8");
assert.match(
  botEditor,
  /onEscapeKeyDown/,
  "BotEditorDialog must intercept Escape when avatar picker or template library is open",
);

const sidebar = fs.readFileSync(path.join(ROOT, "src/components/shell/Sidebar.tsx"), "utf8");
assert.match(
  sidebar,
  /has-\[\[data-state=open\]\]:opacity-100/,
  "Sidebar WorkspaceNavItem action container must stay visible while its DropdownMenu is open",
);

const groupEditor = fs.readFileSync(path.join(ROOT, "src/components/bots/GroupEditorDialog.tsx"), "utf8");
assert.match(
  groupEditor,
  /aria-pressed=\{selected\}/,
  "GroupEditorDialog specialist member buttons must expose aria-pressed",
);
assert.match(
  groupEditor,
  /disabled=\{atMax\}/,
  "GroupEditorDialog specialist member buttons must disable unselected items at the 8-member cap",
);

const botChat = fs.readFileSync(path.join(ROOT, "src/components/bots/BotChatPage.tsx"), "utf8");
assert.match(
  botChat,
  /await navigator\.clipboard\.writeText/,
  "MessageBubble copy button must await clipboard write and report real errors instead of faking Copied",
);
assert.match(
  botChat,
  /copyTimerRef/,
  "MessageBubble copy button must store and clean up its reset timeout on unmount",
);

console.log("ALL_R3_MENU_UX_CUTS_PASSED");
