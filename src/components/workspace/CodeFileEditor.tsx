import { useEffect, useRef } from "react";
import { EditorView, basicSetup } from "codemirror";
import { Compartment, EditorState } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import { oneDark } from "@codemirror/theme-one-dark";
import { loadLanguageExtension } from "./codeLanguage";

export interface CodeSelectionRange {
  text: string;
  startLine: number;
  endLine: number;
}

export function CodeFileEditor({
  path,
  value,
  onChange,
  onSave,
  onSelectionChange,
  onContextMenuSelection,
  readOnly = false,
  wrap = false,
}: {
  path: string;
  value: string;
  onChange?: (next: string) => void;
  onSave?: () => void;
  onSelectionChange?: (selection: CodeSelectionRange | null) => void;
  onContextMenuSelection?: (
    selection: CodeSelectionRange & { x: number; y: number },
  ) => void;
  readOnly?: boolean;
  wrap?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const themeCompartmentRef = useRef(new Compartment());
  const langCompartmentRef = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const onSelectionChangeRef = useRef(onSelectionChange);
  const onContextMenuSelectionRef = useRef(onContextMenuSelection);
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  onSelectionChangeRef.current = onSelectionChange;
  onContextMenuSelectionRef.current = onContextMenuSelection;

  const extractCurrentSelection = (
    state: EditorState,
  ): CodeSelectionRange | null => {
    const main = state.selection.main;
    if (main.empty) return null;
    const text = state.sliceDoc(main.from, main.to).trim();
    if (text.length < 3) return null;
    const startLine = state.doc.lineAt(main.from).number;
    const endPos = Math.max(main.from, main.to - 1);
    const endLine = state.doc.lineAt(endPos).number;
    return { text, startLine, endLine };
  };

  useEffect(() => {
    const parent = hostRef.current;
    if (!parent) return;
    const themeCompartment = themeCompartmentRef.current;
    const langCompartment = langCompartmentRef.current;
    const readDark = () => document.documentElement.classList.contains("dark");
    const extensions = [
      basicSetup,
      keymap.of([
        {
          key: "Mod-s",
          run: () => {
            onSaveRef.current?.();
            return true;
          },
        },
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          onChangeRef.current?.(update.state.doc.toString());
        }
        if (update.selectionSet || update.docChanged) {
          onSelectionChangeRef.current?.(extractCurrentSelection(update.state));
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
      langCompartment.of([]),
    ];
    if (readOnly) {
      extensions.push(EditorState.readOnly.of(true));
    }
    if (wrap) {
      extensions.push(EditorView.lineWrapping);
    }

    const view = new EditorView({
      state: EditorState.create({ doc: value, extensions }),
      parent,
    });
    viewRef.current = view;

    // 语言包按需懒加载，加载完成后再挂上高亮
    let cancelled = false;
    void loadLanguageExtension(path).then((lang) => {
      if (cancelled || !lang || viewRef.current !== view) return;
      view.dispatch({ effects: langCompartment.reconfigure(lang) });
    });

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
      cancelled = true;
      observer.disconnect();
      view.destroy();
      viewRef.current = null;
    };
    // 仅在切换文件或模式时重建编辑器实例，避免每次输入丢失光标
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, readOnly, wrap]);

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

  return (
    <div
      ref={hostRef}
      className="min-h-0 flex-1 overflow-hidden"
      onContextMenu={(e) => {
        const view = viewRef.current;
        if (!view || !onContextMenuSelectionRef.current) return;
        const sel = extractCurrentSelection(view.state);
        if (!sel) return;
        e.preventDefault();
        onContextMenuSelectionRef.current({
          ...sel,
          x: e.clientX,
          y: e.clientY,
        });
      }}
    />
  );
}
