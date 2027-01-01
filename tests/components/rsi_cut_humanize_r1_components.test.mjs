import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const ROOT = process.cwd();

const catalog = fs.readFileSync(
  path.join(ROOT, "src/components/connectors/EmbeddedConnectorCatalog.tsx"),
  "utf8",
);
assert.doesNotMatch(
  catalog,
  /<Sparkles\b/,
  "EmbeddedConnectorCatalog must not render cliché decorative Sparkles icon",
);
assert.doesNotMatch(
  catalog,
  /内嵌全量连接器（免 Docker）/,
  "EmbeddedConnectorCatalog must remove redundant '内嵌全量连接器（免 Docker）' heading",
);
assert.doesNotMatch(
  catalog,
  /正在通过内置 phi-node 启动 OpenConnector/,
  "EmbeddedConnectorCatalog loading text must not expose internal phi-node/OpenConnector details",
);
assert.doesNotMatch(
  catalog,
  /已自动启动 · /,
  "EmbeddedConnectorCatalog status pill must be concise without '已自动启动 ·'",
);

const panel = fs.readFileSync(
  path.join(ROOT, "src/components/connectors/ConnectorsPanel.tsx"),
  "utf8",
);
assert.doesNotMatch(
  panel,
  /提示：所有连接器底层与「MCP」页签共享同一配置数据源/,
  "ConnectorsPanel must remove verbose technical disclaimer paragraph at the bottom",
);
assert.doesNotMatch(
  panel,
  /高级设置（端口与验签密钥）/,
  "ConnectorsPanel must simplify '高级设置（端口与验签密钥）' to '高级设置'",
);

const botEditor = fs.readFileSync(
  path.join(ROOT, "src/components/bots/BotEditorDialog.tsx"),
  "utf8",
);
assert.doesNotMatch(
  botEditor,
  /<Sparkles\b/,
  "BotEditorDialog must not render cliché decorative Sparkles icon",
);
assert.doesNotMatch(
  botEditor,
  /<Cpu\b/,
  "BotEditorDialog must not render decorative Cpu icon before engine model label",
);

const botChat = fs.readFileSync(
  path.join(ROOT, "src/components/bots/BotChatPage.tsx"),
  "utf8",
);
assert.doesNotMatch(
  botChat,
  /<Sparkles\b/,
  "BotChatPage must not render cliché decorative Sparkles icon in starter pills",
);

console.log("ALL_HUMANIZE_R1_COMPONENT_CUTS_PASSED");
