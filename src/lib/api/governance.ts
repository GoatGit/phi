import { invoke } from "@tauri-apps/api/core";

export type MemoryCategory =
  | "policy"
  | "postmortem"
  | "finops"
  | "hr"
  | "routing";

export type MemoryStatus = "active" | "archived";

export interface OrgMemoryEntry {
  id: string;
  category: MemoryCategory;
  title: string;
  content: string;
  source: string;
  confidence: number;
  status: MemoryStatus;
  createdAt: number;
  updatedAt: number;
}

export interface OrgPolicy {
  dailyBudgetWarnPct: number;
  minSampleForScorecard: number;
  highReworkThresholdPct: number;
  highFailureThresholdPct: number;
  autoDigestEnabled: boolean;
  digestHour: number;
  digestMinute: number;
  digestPushMobile: boolean;
}

export interface DailyDigestRecord {
  date: string;
  generatedAt: number;
  completed: number;
  failed: number;
  needsYou: number;
  running: number;
  costUsd: number;
  tldr: string;
  exceptions: string[];
  budgetNote: string;
}

export interface CompanyBrain {
  policy: OrgPolicy;
  memories: OrgMemoryEntry[];
  digests: DailyDigestRecord[];
  dismissedProposalIds: string[];
}

export interface PatrolSummary {
  healthScore: number;
  totalRuns: number;
  running: number;
  queued: number;
  needsYou: number;
  failed: number;
  done: number;
  paused: number;
}

export interface AuditSummary {
  doneTotal: number;
  verifiedPass: number;
  verificationFailed: number;
  missingEvidence: number;
  highReworkRuns: number;
  verifiedDoneRatePct: number;
}

export interface FinopsSummary {
  todayCostUsd: number;
  dailyCostBudgetUsd: number | null;
  budgetUsagePct: number | null;
  todayDispatches: number;
  dispatchesPerDay: number;
  todayJudgeCalls: number;
  judgeCallsPerDay: number;
  wastedAttempts: number;
}

export type BotRating =
  | "star"
  | "healthy"
  | "watch"
  | "retire_candidate"
  | "insufficient_data";

export interface BotScorecardRow {
  agentId: string;
  agentName: string;
  appId: string | null;
  model: string | null;
  totalRuns: number;
  doneCount: number;
  failedCount: number;
  needsYouCount: number;
  firstPassRatePct: number;
  reworkRatePct: number;
  failureRatePct: number;
  avgDurationMs: number | null;
  rating: BotRating;
}

export interface GovernanceProposal {
  id: string;
  category: MemoryCategory;
  title: string;
  evidence: string;
  suggestedContent: string;
  severity: "high" | "medium" | string;
}

export interface GovernanceSnapshot {
  generatedAt: number;
  patrol: PatrolSummary;
  audit: AuditSummary;
  finops: FinopsSummary;
  scorecard: BotScorecardRow[];
  proposals: GovernanceProposal[];
  brain: CompanyBrain;
}

export const governanceApi = {
  snapshot: () => invoke<GovernanceSnapshot>("governance_snapshot"),
  generateDigest: () =>
    invoke<DailyDigestRecord>("governance_generate_digest"),
  updatePolicy: (policy: OrgPolicy) =>
    invoke<OrgPolicy>("governance_update_policy", { policy }),
  promoteProposal: (proposalId: string) =>
    invoke<OrgMemoryEntry>("governance_promote_proposal", { proposalId }),
  dismissProposal: (proposalId: string) =>
    invoke<void>("governance_dismiss_proposal", { proposalId }),
  addMemory: (category: MemoryCategory, title: string, content: string) =>
    invoke<OrgMemoryEntry>("governance_add_memory", {
      category,
      title,
      content,
    }),
  deleteMemory: (id: string) =>
    invoke<boolean>("governance_delete_memory", { id }),
};
