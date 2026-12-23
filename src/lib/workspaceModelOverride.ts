/**
 * 工作区级本地模型覆盖（I-030）。
 * 仅作用于指定工作区，不污染全局默认供应商/模型设置。
 */

const STORAGE_KEY = "phi:workspace-model-overrides:v1";

function normalizeRoot(root: string): string {
  return root.trim().replace(/[\\/]+$/, "");
}

export function listWorkspaceModelOverrides(): Record<string, string> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof k === "string" && typeof v === "string" && v.trim()) {
        out[normalizeRoot(k)] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function getWorkspaceModelOverride(root: string): string | null {
  const key = normalizeRoot(root);
  if (!key) return null;
  return listWorkspaceModelOverrides()[key] ?? null;
}

export function setWorkspaceModelOverride(
  root: string,
  model: string | null,
): Record<string, string> {
  const key = normalizeRoot(root);
  const current = listWorkspaceModelOverrides();
  if (!key) return current;
  const clean = model?.trim() ?? "";
  if (clean) {
    current[key] = clean.slice(0, 128);
  } else {
    delete current[key];
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    // 忽略配额异常
  }
  return current;
}
