/**
 * 工作区级 Shell 覆盖配置（I-057 / I-060）。
 * 支持按工作区独立选择 auto / wsl / powershell / cmd / sh 及可选 WSL 发行版名，
 * 并提供跨平台路径互转与安全校验辅助函数。
 */

export type ShellOverride = "auto" | "wsl" | "powershell" | "cmd" | "sh";

export interface WorkspaceShellConfig {
  shell: ShellOverride;
  wslDistro?: string;
}

const STORAGE_KEY = "phi:workspace-shell-overrides:v1";
const VALID_SHELLS = new Set<ShellOverride>([
  "auto",
  "wsl",
  "powershell",
  "cmd",
  "sh",
]);
const WSL_DISTRO_RE = /^[A-Za-z0-9._-]{1,64}$/;

function normalizeRoot(root: string): string {
  const trimmed = root.trim();
  if (/^[A-Za-z]:[\\/]+$/.test(trimmed)) {
    return `${trimmed[0]}:\\`;
  }
  return trimmed.replace(/[\\/]+$/, "");
}

export function isValidWslDistro(distro: string): boolean {
  const clean = distro.trim();
  return clean === "" || WSL_DISTRO_RE.test(clean);
}

export function windowsToWslPath(input: string): string | null {
  const m = input.trim().match(/^([A-Za-z]):(?:[\\/](.*))?$/);
  if (!m) return null;
  const drive = m[1].toLowerCase();
  const rest = (m[2] ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
  return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
}

export function wslToWindowsPath(input: string): string | null {
  const m = input.trim().match(/^\/mnt\/([A-Za-z])(?:\/(.*))?$/);
  if (!m) return null;
  const drive = m[1].toUpperCase();
  const rest = (m[2] ?? "").replace(/\//g, "\\").replace(/^\\+/, "");
  return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
}

export function listWorkspaceShellOverrides(): Record<
  string,
  WorkspaceShellConfig
> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, WorkspaceShellConfig> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (!v || typeof v !== "object") continue;
      const cfg = v as Record<string, unknown>;
      const shell = cfg.shell as ShellOverride;
      if (!VALID_SHELLS.has(shell)) continue;
      const distro =
        typeof cfg.wslDistro === "string" && isValidWslDistro(cfg.wslDistro)
          ? cfg.wslDistro.trim()
          : "";
      out[normalizeRoot(k)] = distro ? { shell, wslDistro: distro } : { shell };
    }
    return out;
  } catch {
    return {};
  }
}

export function getWorkspaceShellOverride(root: string): WorkspaceShellConfig {
  const key = normalizeRoot(root);
  if (!key) return { shell: "auto" };
  return listWorkspaceShellOverrides()[key] ?? { shell: "auto" };
}

export function setWorkspaceShellOverride(
  root: string,
  config: WorkspaceShellConfig,
): Record<string, WorkspaceShellConfig> {
  const key = normalizeRoot(root);
  const current = listWorkspaceShellOverrides();
  if (!key) return current;
  const distro = (config.wslDistro ?? "").trim();
  if (config.shell === "auto" && !distro) {
    delete current[key];
  } else {
    if (!isValidWslDistro(distro)) {
      throw new Error("WSL 发行版名称仅允许字母、数字、点、短横线和下划线");
    }
    current[key] = distro
      ? { shell: config.shell, wslDistro: distro }
      : { shell: config.shell };
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    // 忽略配额异常
  }
  return current;
}
