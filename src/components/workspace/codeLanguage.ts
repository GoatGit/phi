import type { Extension } from "@codemirror/state";
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";

/** language-data 未覆盖或文件名不规则时的补充映射（扩展名 → 语言名） */
const EXTRA_EXTENSIONS: Record<string, string> = {
  mts: "TypeScript",
  cts: "TypeScript",
  jsonc: "JSON",
  json5: "JSON",
  vue: "Vue",
  svelte: "HTML",
  zsh: "Shell",
  bash: "Shell",
  fish: "Shell",
  env: "Properties files",
  conf: "Properties files",
  ini: "Properties files",
  cfg: "Properties files",
  gradle: "Groovy",
  kts: "Kotlin",
  h: "C",
  hpp: "C++",
  mm: "Objective-C",
  tf: "TOML",
  lock: "TOML",
};

/** 无扩展名的常见文件 */
const EXTRA_FILENAMES: Record<string, string> = {
  dockerfile: "Dockerfile",
  makefile: "CMake",
  gemfile: "Ruby",
  rakefile: "Ruby",
  podfile: "Ruby",
  ".bashrc": "Shell",
  ".zshrc": "Shell",
  ".profile": "Shell",
  ".gitignore": "Properties files",
  ".env": "Properties files",
};

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

export function findLanguageDescription(
  path: string,
): LanguageDescription | null {
  const name = basename(path);
  const lower = name.toLowerCase();
  const direct = LanguageDescription.matchFilename(languages, name);
  if (direct) return direct;
  const byName = EXTRA_FILENAMES[lower];
  if (byName) {
    return LanguageDescription.matchLanguageName(languages, byName, false);
  }
  if (lower.startsWith(".env")) {
    return LanguageDescription.matchLanguageName(
      languages,
      "Properties files",
      false,
    );
  }
  const dot = lower.lastIndexOf(".");
  if (dot >= 0) {
    const mapped = EXTRA_EXTENSIONS[lower.slice(dot + 1)];
    if (mapped) {
      return LanguageDescription.matchLanguageName(languages, mapped, false);
    }
  }
  return null;
}

/** 按文件名懒加载语法高亮扩展；不认识的格式返回 null（按纯文本显示） */
export async function loadLanguageExtension(
  path: string,
): Promise<Extension | null> {
  const desc = findLanguageDescription(path);
  if (!desc) return null;
  try {
    return await desc.load();
  } catch {
    return null;
  }
}

/** 是否有语法高亮支持 */
export function hasLanguageSupport(path: string): boolean {
  return findLanguageDescription(path) !== null;
}
