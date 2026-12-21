import { useEffect, useRef } from "react";
import { EditorView, basicSetup } from "codemirror";
import { Compartment, EditorState } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { oneDark } from "@codemirror/theme-one-dark";

function languageExtensionFor(path: string) {
  const lower = path.toLowerCase();
  if (lower.endsWith(".json") || lower.endsWith(".jsonc")) return json();
  if (lower.endsWith(".md") || lower.endsWith(".mdx")) return markdown();
  if (
    lower.endsWith(".ts") ||
    lower.endsWith(".tsx") ||
    lower.endsWith(".js") ||
    lower.endsWith(".jsx") ||
    lower.endsWith(".mjs") ||
    lower.endsWith(".cjs")
  ) {
    return javascript({
      jsx: lower.endsWith(".jsx") || lower.endsWith(".tsx"),
      typescript: lower.endsWith(".ts") || lower.endsWith(".tsx"),
    });
  }
  return null;
}

export function CodeFileEditor({
  path,
  value,
  onChange,
  onSave,
}: {
  path: string;
  value: string;
  onChange: (next: string) => void;
  onSave: () => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const themeCompartmentRef = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;

  useEffect(() => {
    const parent = hostRef.current;
    if (!parent) return;
    const themeCompartment = themeCompartmentRef.current;
    const readDark = () => document.documentElement.classList.contains("dark");
    const lang = languageExtensionFor(path);
    const extensions = [
      basicSetup,
      keymap.of([
        {
          key: "Mod-s",
          run: () => {
            onSaveRef.current();
            return true;
          },
        },
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          onChangeRef.current(update.state.doc.toString());
        }
      }),
      EditorView.theme({
        "&": { height: "100%", fontSize: "12px" },
        ".cm-scroller": {
          overflow: "auto",
          fontFamily: "ui-monospace, monospace",
        },
      }),
      themeCompartment.of(readDark() ? oneDark : []),
    ];
    if (lang) extensions.push(lang);

    const view = new EditorView({
      state: EditorState.create({ doc: value, extensions }),
      parent,
    });
    viewRef.current = view;

    const observer = new MutationObserver(() => {
      if (viewRef.current !== view) return;
      view.dispatch({
        effects: themeCompartment.reconfigure(readDark() ? oneDark : []),
      });
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });

    return () => {
      observer.disconnect();
      view.destroy();
      viewRef.current = null;
    };
    // 仅在切换文件时重建编辑器实例，避免每次输入丢失光标
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      });
    }
  }, [value]);

  return <div ref={hostRef} className="min-h-0 flex-1 overflow-hidden" />;
}
