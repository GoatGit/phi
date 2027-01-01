import { invoke } from "@tauri-apps/api/core";

export interface PoolPolicy {
  countOnly: boolean;
  revision: number;
  enabled: boolean;
  limit: string;
  reserve: string;
  estimate: string;
  rules: { binding: string; cap: string; paused: boolean }[];
  model: string;
  peakStart: number;
  peakEnd: number;
  factor: string;
  hours: number;
  anchor: number;
  requests: number;
  protected: number;
}
export interface PoolSnapshot {
  policy: PoolPolicy;
  spent: string;
  held: string;
  available: string;
  reset: number;
  count: number;
  calls: Record<string, number>;
  byKey: Record<string, string>;
  recent: {
    countOnly: boolean;
    request: string;
    model: string;
    provider: string;
    account: string | null;
    binding: string;
    reason: string;
    estimate: string;
    available: string;
    at: number;
    rate: string;
    actual: string | null;
    outcome: string | null;
  }[];
}
export interface ArchiveEntry {
  task: string;
  name: string;
  branch: string;
  path: string;
  commit: string;
  instance: string;
  updated: number;
  bytes: number;
  archived: boolean;
  skip: string | null;
}
export const dispatchApi = {
  pool: (update?: PoolPolicy) =>
    invoke<PoolSnapshot>("dispatch_pool", { update: update ?? null }),
  archives: (root: string, action?: ArchiveEntry) =>
    invoke<ArchiveEntry[]>("router_worktree_archive", {
      root,
      action: action ?? null,
    }),
};
