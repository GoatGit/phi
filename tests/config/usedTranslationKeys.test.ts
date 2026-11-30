import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import en from "@/i18n/locales/en.json";
import ja from "@/i18n/locales/ja.json";
import zhTW from "@/i18n/locales/zh-TW.json";
import zh from "@/i18n/locales/zh.json";

type TranslationTree = Record<string, unknown>;

function flattenStrings(
  value: unknown,
  prefix: string[] = [],
  result = new Set<string>(),
): Set<string> {
  if (typeof value === "string") {
    result.add(prefix.join("."));
  } else if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      flattenStrings(child, [...prefix, key], result);
    }
  }
  return result;
}

const localeTrees: Array<[string, TranslationTree]> = [
  ["zh", zh as TranslationTree],
  ["zh-TW", zhTW as TranslationTree],
  ["en", en as TranslationTree],
  ["ja", ja as TranslationTree],
];

const sourceRoot = path.resolve(process.cwd(), "src");
const ignoredDirectories = new Set([
  "node_modules",
  "locales",
  "__snapshots__",
]);

function sourceFiles(directory: string, result: string[] = []): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!ignoredDirectories.has(entry.name)) sourceFiles(target, result);
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      result.push(target);
    }
  }
  return result;
}

/**
 * Code 里以字面量写死的 `t("a.b")` 是唯一能被静态核对的部分；
 * 拼接出来的键（`t(\`x.${y}\`)`）没法在这里判断，故只收双引号字面量。
 */
function literalTranslationKeys(file: string): string[] {
  const source = readFileSync(file, "utf8");
  return Array.from(
    source.matchAll(/\bt\(\s*"([a-zA-Z0-9_.\-]+)"/g),
    ([, key]) => key,
  );
}

describe("translation keys used in source", () => {
  const used = new Map<string, string>();
  for (const file of sourceFiles(sourceRoot)) {
    for (const key of literalTranslationKeys(file)) {
      if (!used.has(key)) used.set(key, path.relative(sourceRoot, file));
    }
  }

  it("finds the literal keys it is meant to check", () => {
    expect(used.size).toBeGreaterThan(1000);
  });

  it.each(localeTrees)(
    "defines every key used in source for %s",
    (_name, tree) => {
      const available = flattenStrings(tree);
      const missing = [...used]
        .filter(([key]) => !available.has(key))
        .map(([key, file]) => `${key} (${file})`);

      expect(missing).toEqual([]);
    },
  );
});
