import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const ROOT = process.cwd();
const zhRaw = fs.readFileSync(path.join(ROOT, "src/i18n/locales/zh.json"), "utf8");
const zh = JSON.parse(zhRaw);

assert.equal(
  zhRaw.includes("💡"),
  false,
  "zh.json must not contain cliché '💡' emoji prefixes",
);

const forbiddenPhrases = [
  "一次解锁千款应用",
  "叠加该项目的叠加记忆",
  "未来多台设备同步生效",
  "全方位辅助工具",
  "统一编排全局 Bots",
  "正在思考并生成回复…",
  "模型自动跟随引擎配置",
  "工作区不绑死特定智能体",
];
for (const phrase of forbiddenPhrases) {
  assert.equal(
    zhRaw.includes(phrase),
    false,
    `zh.json still contains AI-flavored/redundant phrase: "${phrase}"`,
  );
}

// Keep exact accessible labels required by existing frozen tests
assert.equal(zh.bots.composerEngineSelect, "切换当前 Bot 底层引擎");

console.log("ALL_HUMANIZE_R2_LOCALE_CUTS_PASSED");
