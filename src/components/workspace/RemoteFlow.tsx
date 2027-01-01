import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  remoteFlow,
  type FlowReply,
  type FlowAction,
  type JobIdentity,
} from "@/lib/api/workbench";

export const jobName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;

export function lastFlow(root: string) {
  try {
    const value = JSON.parse(
      localStorage.getItem("phi.flow.v1:" + root) ?? "null",
    );
    if (
      typeof value?.alias === "string" &&
      jobName.test(value.alias) &&
      typeof value.id === "string" &&
      jobName.test(value.id)
    )
      return { alias: value.alias as string, id: value.id as string };
  } catch {
    /* Storage is optional. */
  }
}

export default function RemoteFlow({
  root,
  target,
  disabled,
  onLog,
}: {
  root: string;
  target: JobIdentity;
  disabled: boolean;
  onLog: (target: JobIdentity) => void;
}) {
  const { t } = useTranslation();
  const statuses = {
    pending: t("jobs.pending"),
    dispatching: t("jobs.starting"),
    starting: t("jobs.starting"),
    running: t("jobs.running"),
    succeeded: t("jobs.succeeded"),
    interrupted: t("jobs.interrupted"),
    cancelled: t("jobs.cancelled"),
    failed: t("jobs.failed"),
    limit: t("jobs.limit"),
  };
  const { alias, job } = target;
  const [id, setId] = useState<string>(() => {
    const last = lastFlow(root);
    return last?.alias === alias ? last.id : "";
  });
  const [expanded, setExpanded] = useState(false);
  const [jobs, setJobs] = useState<string[]>([]);
  const [reply, setReply] = useState<FlowReply>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  function edit(value: string) {
    setReply(undefined);
    setId(value);
    setJobs([]);
    setFailed(false);
  }
  async function send(action: FlowAction) {
    if (busy || !jobName.test(alias)) return;
    const key = action === "start" ? crypto.randomUUID() : id;
    if (!jobName.test(key)) return;
    setBusy(true);
    setFailed(false);
    if (action === "start") {
      setId(key);
      remember(key);
    }
    try {
      const data = await remoteFlow(
        alias,
        action,
        key,
        action === "start" ? jobs : [],
      );
      if (!active.current) return;
      setReply(data);
      remember(key);
    } catch {
      if (active.current) setFailed(true);
    } finally {
      if (active.current) setBusy(false);
    }
  }
  function remember(key: string) {
    try {
      localStorage.setItem(
        "phi.flow.v1:" + root,
        JSON.stringify({ alias, id: key }),
      );
    } catch {
      /* Optional. */
    }
  }
  useEffect(() => {
    if (!expanded || busy || failed || reply?.status !== "running") return;
    const timer = setTimeout(() => void send("status"), 3000);
    return () => clearTimeout(timer);
  }, [busy, failed, reply, expanded]);
  const running = reply?.status === "running";
  return (
    <details
      onToggle={(event) => setExpanded(event.currentTarget.open)}
      className="rounded-control border border-border px-3 py-2 text-caption"
    >
      <summary className="cursor-pointer font-medium">
        {t("jobs.flow")}
        {reply && " · " + statuses[reply.status]}
      </summary>
      <div className="mt-2 space-y-2">
        <p className="text-fg-2">{t("jobs.flowHint")}</p>
        {!id && (
          <Button
            size="compact"
            variant="outline"
            disabled={
              busy ||
              !jobName.test(alias) ||
              !jobName.test(job) ||
              jobs.length >= 16
            }
            onClick={() => setJobs([...jobs, job])}
          >
            {t("jobs.addStep")}
          </Button>
        )}
        <ol className="space-y-1">
          {(
            reply?.steps ??
            jobs.map((job) => ({
              job,
              status: "pending" as const,
              id: "",
              exitCode: null,
            }))
          ).map((step, index) => (
            <li
              key={step.id || index}
              className="flex flex-wrap items-center gap-2"
            >
              <span className="min-w-0 flex-1 break-all">
                {index + 1}. {step.job}
              </span>
              {id && (
                <span>
                  {statuses[step.status]}
                  {step.exitCode != null && " (" + step.exitCode + ")"}
                </span>
              )}
              {!id ? (
                <Button
                  size="compact"
                  variant="ghost"
                  onClick={() => setJobs(jobs.filter((_, i) => i !== index))}
                >
                  {t("jobs.removeStep")}
                </Button>
              ) : (
                step.id &&
                !["pending", "dispatching"].includes(step.status) && (
                  <Button
                    size="compact"
                    variant="outline"
                    disabled={disabled}
                    onClick={() => onLog({ alias, id: step.id, job: step.job })}
                  >
                    {t("jobs.stepLog")}
                  </Button>
                )
              )}
            </li>
          ))}
        </ol>
        {!jobs.length || id ? (
          <label className="block text-fg-2">
            {t("jobs.flowId")}
            <input
              className="mt-1 block h-8 w-full rounded-control border border-border bg-surface px-2 font-mono"
              value={id}
              maxLength={96}
              readOnly={busy || (running && !failed)}
              onChange={(e) => edit(e.target.value)}
            />
          </label>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {!id && jobs.length > 0 && (
            <Button
              size="compact"
              disabled={busy}
              onClick={() => void send("start")}
            >
              {t("jobs.startFlow")}
            </Button>
          )}
          {id && (!running || failed) && (
            <Button
              size="compact"
              variant="outline"
              disabled={busy || !jobName.test(id)}
              onClick={() => void send("status")}
            >
              {t("jobs.checkFlow")}
            </Button>
          )}
          {reply?.status === "interrupted" && !failed && (
            <Button
              size="compact"
              disabled={busy}
              onClick={() => void send("resume")}
            >
              {t("jobs.resumeFlow")}
            </Button>
          )}
          {(running || reply?.status === "interrupted") && (
            <Button
              size="compact"
              variant="outline"
              disabled={busy || reply?.cancelRequested}
              onClick={() => void send("cancel")}
            >
              {t(
                reply?.cancelRequested ? "jobs.cancelling" : "jobs.cancelFlow",
              )}
            </Button>
          )}
          {id && (
            <Button
              size="compact"
              variant="ghost"
              disabled={busy || running}
              onClick={() => {
                try {
                  const saved = lastFlow(root);
                  if (saved?.alias === alias && saved.id === id)
                    localStorage.removeItem("phi.flow.v1:" + root);
                } catch {
                  /* Optional. */
                }
                edit("");
              }}
            >
              {t("jobs.newFlow")}
            </Button>
          )}
        </div>
        {failed && (
          <p className="text-danger-text" role="alert">
            {t("jobs.flowError")}
          </p>
        )}
      </div>
    </details>
  );
}
