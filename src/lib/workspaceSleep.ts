/**
 * 工作区手动休眠态持久化与自动恢复拦截原语（I-058）。
 */

const STORAGE_KEY = "phi:sleeping-workspaces:v1";

function normalizeRoot(root: string): string {
  return root.trim().replace(/[\\/]+$/, "");
}

export function listSleepingWorkspaces(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    );
  } catch {
    return [];
  }
}

export function isWorkspaceSleeping(root: string): boolean {
  const key = normalizeRoot(root);
  if (!key) return false;
  return listSleepingWorkspaces().includes(key);
}

export function setWorkspaceSleeping(
  root: string,
  sleeping: boolean,
): string[] {
  const key = normalizeRoot(root);
  if (!key) return listSleepingWorkspaces();
  const current = new Set(listSleepingWorkspaces());
  if (sleeping) {
    current.add(key);
  } else {
    current.delete(key);
  }
  const next = Array.from(current).sort();
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 忽略配额异常
  }
  return next;
}

/** 若工作区处于手动休眠态，硬拦截后台自动恢复（--resume）。 */
export function canAutoResumeWorkspace(root: string): boolean {
  return !isWorkspaceSleeping(root);
}
