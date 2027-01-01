/**
 * 终端/提交输入框的 ↑/↓ 历史回溯状态工具（I-055）。
 */

export interface InputHistoryState {
  entries: string[];
  /** -1 表示当前处于最新草稿位置；0..entries.length-1 为从最新往最旧索引。 */
  cursor: number;
  stash: string;
}

export function createInputHistory(entries: string[] = []): InputHistoryState {
  return { entries: [...entries], cursor: -1, stash: "" };
}

export function pushInputHistory(
  state: InputHistoryState,
  value: string,
  maxEntries = 50,
): InputHistoryState {
  const clean = value.trim();
  if (!clean) return { ...state, cursor: -1, stash: "" };
  const deduped = state.entries.filter((item) => item !== clean);
  const next = [clean, ...deduped].slice(0, Math.max(1, maxEntries));
  return { entries: next, cursor: -1, stash: "" };
}

export function stepInputHistoryUp(
  state: InputHistoryState,
  currentValue: string,
): { state: InputHistoryState; value: string } {
  if (state.entries.length === 0) return { state, value: currentValue };
  const nextCursor = Math.min(state.entries.length - 1, state.cursor + 1);
  const stash = state.cursor === -1 ? currentValue : state.stash;
  return {
    state: { ...state, cursor: nextCursor, stash },
    value: state.entries[nextCursor],
  };
}

export function stepInputHistoryDown(
  state: InputHistoryState,
  currentValue: string,
): { state: InputHistoryState; value: string } {
  if (state.cursor === -1) return { state, value: currentValue };
  if (state.cursor === 0) {
    return {
      state: { ...state, cursor: -1, stash: "" },
      value: state.stash,
    };
  }
  const nextCursor = state.cursor - 1;
  return {
    state: { ...state, cursor: nextCursor },
    value: state.entries[nextCursor],
  };
}
