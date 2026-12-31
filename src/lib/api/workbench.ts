import { invoke } from "@tauri-apps/api/core";

export type BrowserAction =
  | { op: "start"; address: string; width: number }
  | { op: "resize"; width: number }
  | { op: "click" | "pick"; x: number; y: number }
  | { op: "tab" | "backTab" | "escape" | "testInput" }
  | { op: "close" | "capture" | "recheck" | "up" | "down" | "reload" };
export interface BrowserSample {
  structure?: string[];
  path: string;
  rect: [number, number, number, number];
  styles: string[];
}
export interface BrowserFrame {
  rechecked?: BrowserSample | null;
  image: string;
  width: number;
  height: number;
}
export type BrowserResult =
  | BrowserFrame
  | { sample: BrowserSample }
  | { error: string }
  | null;
export const browserAction = (session: string, request: BrowserAction) =>
  invoke<BrowserResult>("visual_browser", { session, request });

export interface JobIdentity {
  alias: string;
  job: string;
  id: string;
}
export type JobAction = "start" | "status" | "cancel";
export interface JobReply {
  base?: string;
  branch?: string;
  id: string;
  job: string;
  version: 1;
  status:
    | "starting"
    | "running"
    | "cancelled"
    | "failed"
    | "interrupted"
    | "limit"
    | "succeeded";
  more: boolean;
  nextCursor: number;
  outputBase64: string;
  cancelRequested: boolean;
  exitCode: number | null;
}
export function remoteJob(
  { alias, job, id }: JobIdentity,
  action: JobAction,
  cursor: number,
) {
  return invoke<JobReply>("remote_job", {
    alias,
    request: { version: 1, job, id, action, cursor },
  });
}

export const remoteJobCatalog = (alias: string) =>
  invoke<string[]>("remote_job_catalog", { alias });

export interface RuntimeInstallResult {
  installed: boolean;
  configured: boolean;
}
export const installRemoteRuntime = (
  alias: string,
  upgrade = false,
  rollback = false,
) =>
  invoke<RuntimeInstallResult>("remote_job_install", {
    alias,
    upgrade,
    ...(rollback ? { rollback } : {}),
  });

export interface FlowReply {
  version: 1;
  id: string;
  status: Exclude<JobReply["status"], "starting">;
  cancelRequested: boolean;
  steps: {
    job: string;
    id: string;
    status: JobReply["status"] | "pending" | "dispatching";
    exitCode: number | null;
  }[];
}
export type FlowAction = "start" | "status" | "resume" | "cancel";
export const remoteFlow = (
  alias: string,
  action: FlowAction,
  id: string,
  jobs: string[] = [],
) => invoke<FlowReply>("remote_flow", { alias, action, id, jobs });

export interface RemoteModelResult {
  review?: {
    target: string;
    digest: string;
    passed: boolean;
    applied: boolean;
    reverted: boolean;
    base?: string;
    branch?: string;
    attempts?: number;
  } | null;
  id: string;
  model: string;
  turn: number;
  status: "running" | "succeeded" | "failed" | "interrupted";
  answer: string | null;
  unknownAttempts?: number | null;
  knownUsage?: { input: number; output: number; total: number } | null;
  usage: { input: number; output: number; total: number } | null;
}
export const remoteModelCatalog = (alias: string) =>
  invoke<{ models: string[]; targets?: string[]; projects?: string[] }>(
    "remote_model",
    {
      alias,
      request: { action: "catalog" },
    },
  );
export const remoteModel = (
  alias: string,
  request:
    | { action: "status"; id: string }
    | { action: "apply" | "undo" | "deliver"; id: string; digest: string }
    | {
        action: "project";
        id: string;
        model: string;
        prompt: string;
        target: string;
        repair: boolean;
        turn: 1;
      }
    | {
        action: "propose";
        id: string;
        target: string;
        model: string;
        turn: 1;
        prompt: string;
      }
    | {
        action: "send";
        id: string;
        model: string;
        turn: number;
        prompt: string;
      },
) => invoke<RemoteModelResult>("remote_model", { alias, request });
