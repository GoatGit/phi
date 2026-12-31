import { forceParsing } from "@codemirror/language";
import { afterEach, describe, expect, it } from "vitest";
import { EditorView, basicSetup } from "codemirror";
import { EditorState } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { loadLanguageExtension } from "@/components/workspace/codeLanguage";

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
});

async function highlightedSpans(path: string, doc: string, dark: boolean) {
  const lang = await loadLanguageExtension(path);
  expect(lang).not.toBeNull();
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [basicSetup, dark ? oneDark : [], lang!],
    }),
    parent,
  });
  // 首帧只分配有限的解析时间，繁忙时第二行可能仍在等待解析。
  expect(forceParsing(view, doc.length, 1000)).toBe(true);
  // 语法高亮会给 token 包上带 class 的 span
  return parent.querySelectorAll(".cm-line span[class]").length;
}

describe("code highlighting", () => {
  it("colors TypeScript tokens (light)", async () => {
    const n = await highlightedSpans(
      "a.ts",
      "import { x } from './y'\nconst a: number = 1 // hi\n",
      false,
    );
    expect(n).toBeGreaterThan(3);
  });

  it("colors Python tokens (dark)", async () => {
    const n = await highlightedSpans(
      "a.py",
      "def foo(x):\n    return 'hi'  # c\n",
      true,
    );
    expect(n).toBeGreaterThan(2);
  });
});
