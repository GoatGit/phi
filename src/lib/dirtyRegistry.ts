/**
 * 全局未保存/未发送脏状态登记表（I-038）。
 * 用于在更新重启前跨页面检测是否有未保存草稿或编辑内容。
 */

const dirtySources = new Map<string, string>();

export function setDirtySource(key: string, label: string | null): void {
  const cleanKey = key.trim();
  if (!cleanKey) return;
  if (label && label.trim()) {
    dirtySources.set(cleanKey, label.trim());
  } else {
    dirtySources.delete(cleanKey);
  }
}

export function getDirtySources(): string[] {
  return Array.from(dirtySources.values());
}

export function hasAnyDirtySource(): boolean {
  return dirtySources.size > 0;
}

export function clearDirtySources(): void {
  dirtySources.clear();
}
