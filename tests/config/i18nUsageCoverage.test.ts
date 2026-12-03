import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import en from "@/i18n/locales/en.json";
import ja from "@/i18n/locales/ja.json";
import zhTW from "@/i18n/locales/zh-TW.json";
import zh from "@/i18n/locales/zh.json";

/**
 * 源码里写死的 `t("…")` 键必须在四套语言里都存在。
 *
 * 为什么还要这一份：`localeCoverage` 管的是「语言之间齐不齐」，四套语言同时缺同一个键
 * 它看不出来。实际漏过一次——智能体记忆保存成功后弹的 `tasks.memory.saved`
 * 四语全缺，提示框直接把键名显示给了人。这里把「源码用到」当成基准反过来查。
 *
 * 只认字面量键（`t("a.b")`）；模板拼接出来的键（``t(`a.${b}`)``）无法静态求值，跳过。
 */

type TranslationTree = Record<string, unknown>;

function flattenStrings(
  value: unknown,
  path: string[] = [],
  result = new Map<string, string>(),
): Map<string, string> {
  if (typeof value === "string") {
    result.set(path.join("."), value);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      flattenStrings(child, [...path, key], result);
    }
  }
  return result;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}

const KEY_PATTERN = /\bt\(\s*["']([A-Za-z0-9_.\-]+)["']/g;

function usedKeys(): Map<string, string> {
  const keys = new Map<string, string>();
  for (const file of sourceFiles(resolve(process.cwd(), "src"))) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(KEY_PATTERN)) {
      if (!keys.has(match[1])) keys.set(match[1], file);
    }
  }
  return keys;
}

const locales = [
  ["en", en],
  ["ja", ja],
  ["zh-TW", zhTW],
  ["zh", zh],
] as const;

const translations = new Map(
  locales.map(([name, tree]) => [
    name,
    flattenStrings(tree as TranslationTree),
  ]),
);

const used = usedKeys();

describe("translation usage coverage", () => {
  it("finds translation keys in the renderer source", () => {
    // 匹配为空说明扫描本身坏了（目录改名、正则失效），此时下面的断言会假通过。
    expect(used.size).toBeGreaterThan(1000);
  });

  it.each(locales.map(([name]) => name))(
    "defines every statically used key in %s",
    (name) => {
      const table = translations.get(name);
      expect(table).toBeDefined();
      const missing = [...used.entries()]
        .filter(([key]) => !table!.has(key))
        .map(([key, file]) => `${key} (${file.replace(process.cwd(), "")})`);
      expect(missing).toEqual([]);
    },
  );
});
