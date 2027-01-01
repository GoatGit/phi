import { describe, expect, it } from "vitest";
import {
  findLanguageDescription,
  hasLanguageSupport,
} from "@/components/workspace/codeLanguage";

describe("codeLanguage", () => {
  it.each([
    ["src/app.py", "Python"],
    ["main.rs", "Rust"],
    ["server.go", "Go"],
    ["App.java", "Java"],
    ["lib.c", "C"],
    ["lib.cpp", "C++"],
    ["index.tsx", "TSX"],
    ["util.ts", "TypeScript"],
    ["a.js", "JavaScript"],
    ["style.css", "CSS"],
    ["query.sql", "SQL"],
    ["config.yaml", "YAML"],
    ["Cargo.toml", "TOML"],
    ["run.sh", "Shell"],
    ["init.zsh", "Shell"],
    ["page.html", "HTML"],
    ["data.xml", "XML"],
    ["Main.kt", "Kotlin"],
    ["App.swift", "Swift"],
    ["script.rb", "Ruby"],
    ["index.php", "PHP"],
    ["Dockerfile", "Dockerfile"],
    ["tsconfig.jsonc", "JSON"],
    ["README.md", "Markdown"],
  ])("%s → %s", (path, lang) => {
    expect(findLanguageDescription(path)?.name).toBe(lang);
  });

  it("returns null for plain text-like files", () => {
    expect(hasLanguageSupport("notes.txt")).toBe(false);
    expect(hasLanguageSupport("NEON-歌词.lrc")).toBe(false);
  });
});
