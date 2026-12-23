/**
 * Diff 批注快捷键统一判定与提示（I-056）。
 */

export const DIFF_NOTE_SUBMIT_HINT = "⌘/Ctrl+Enter 保存 · Esc 取消";

export function isDiffNoteSubmitShortcut(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  nativeEvent?: { isComposing?: boolean };
  keyCode?: number;
}): boolean {
  if (event.nativeEvent?.isComposing || event.keyCode === 229) return false;
  return event.key === "Enter" && (event.metaKey || event.ctrlKey);
}

export function isDiffNoteCancelShortcut(event: {
  key: string;
  nativeEvent?: { isComposing?: boolean };
  keyCode?: number;
}): boolean {
  if (event.nativeEvent?.isComposing || event.keyCode === 229) return false;
  return event.key === "Escape";
}
