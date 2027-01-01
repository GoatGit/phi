import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";
import {
  installRemoteRuntime,
  remoteJob,
  remoteJobCatalog,
  type JobAction,
  type JobIdentity,
  type JobReply,
} from "@/lib/api/workbench";

import RemoteModel from "./RemoteModel";
import RemoteFlow, { jobName, lastFlow } from "./RemoteFlow";
export { jobName };
const maxChars = 128 * 1024;
const running = (result?: JobReply) =>
  result?.status === "running" || result?.status === "starting";
const maxHistory = 12;
const retryDelays = [2000, 4000, 8000];
const retryable = new Set([
  "ssh-failed",
  "ssh-timeout",
  "ssh-read",
  "ssh-write",
  "busy",
]);
function sameRun(a: JobIdentity, b: JobIdentity) {
  return a.alias === b.alias && a.job === b.job && a.id === b.id;
}
function restore(key: string): JobIdentity[] {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? "null");
    return (Array.isArray(raw) ? raw : [raw])
      .slice(0, maxHistory)
      .flatMap((v) =>
        ["alias", "job", "id"].every(
          (k) => typeof v?.[k] === "string" && jobName.test(v[k]),
        )
          ? [{ alias: v.alias, job: v.job, id: v.id }]
          : [],
      );
  } catch {
    return [];
  }
}

export default function RemoteJobs({ root }: { root: string }) {
  return <ProjectJobs key={root} root={root} />;
}

function ProjectJobs({ root }: { root: string }) {
  const { t } = useTranslation();
  const key = "phi.job.v1:" + root;
  const [history, setHistory] = useState(() => restore(key));
  const [target, setTarget] = useState<JobIdentity>(
    () =>
      history[0] ?? {
        alias: lastFlow(root)?.alias ?? "",
        job: "",
        id: crypto.randomUUID(),
      },
  );
  const [installHost, setInstallHost] = useState("");
  const [setup, setSetup] = useState<
    "ready" | "existing" | "conflict" | "installError" | "unsafe" | null
  >(null);
  function saveHistory(items: JobIdentity[]) {
    setHistory(items);
    try {
      if (items.length) localStorage.setItem(key, JSON.stringify(items));
      else localStorage.removeItem(key);
    } catch {
      /* History is optional. */
    }
  }
  const [result, setResult] = useState<JobReply>();
  const [choices, setChoices] = useState<string[]>();
  const [catalogFailed, setCatalogFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [log, setLog] = useState("");
  const [retry, setRetry] = useState(0);
  const [poll, setPoll] = useState(false);
  const generation = useRef(0);
  const decoder = useRef(new TextDecoder());
  const valid = Object.values(target).every((v) => jobName.test(v));
  const pending = running(result);
  function reset(next: JobIdentity) {
    generation.current++;
    if (target.alias !== next.alias) {
      setChoices(undefined);
      setSetup(null);
    }
    setCatalogFailed(false);
    setTarget(next);
    setResult(undefined);
    setError(false);
    setLog("");
    setRetry(0);
    setPoll(false);
    decoder.current = new TextDecoder();
  }
  async function install() {
    if (!installHost || installHost !== target.alias || busy || poll) return;
    const host = installHost;
    const id = ++generation.current;
    setBusy(true);
    setSetup(null);
    setCatalogFailed(false);
    setError(false);
    try {
      const reply = await installRemoteRuntime(host);
      if (id !== generation.current) return;
      setSetup(reply.configured ? "ready" : "existing");
      try {
        const jobs = await remoteJobCatalog(host);
        if (id !== generation.current) return;
        setChoices(jobs);
        if (reply.configured && !target.job && jobs.includes("self-check")) {
          setTarget({ ...target, job: "self-check", id: crypto.randomUUID() });
        }
      } catch {
        if (id === generation.current) setCatalogFailed(true);
      }
    } catch (error) {
      if (id === generation.current)
        setSetup(
          error === "runtime-conflict"
            ? "conflict"
            : error === "unsafe-path"
              ? "unsafe"
              : "installError",
        );
    } finally {
      if (id === generation.current) {
        setBusy(false);
        setInstallHost("");
      }
    }
  }
  async function catalog() {
    if (busy || poll || !jobName.test(target.alias)) return;
    const id = ++generation.current;
    setBusy(true);
    setCatalogFailed(false);
    setError(false);
    try {
      const jobs = await remoteJobCatalog(target.alias);
      if (id === generation.current) setChoices(jobs);
    } catch {
      if (id === generation.current) {
        setChoices(undefined);
        setCatalogFailed(true);
      }
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }
  async function run(action: JobAction) {
    if (busy || !valid) return;
    const id = ++generation.current;
    setBusy(true);
    setError(false);
    const remember = () =>
      saveHistory(
        [target, ...history.filter((item) => !sameRun(item, target))].slice(
          0,
          maxHistory,
        ),
      );
    // Keep an ambiguous start recoverable even if the SSH response is lost.
    if (action === "start") remember();
    try {
      const reply = await remoteJob(target, action, result?.nextCursor ?? 0);
      if (id !== generation.current) return;
      if (
        action !== "start" &&
        (!history.length || !sameRun(history[0], target))
      )
        remember();
      const bytes = Uint8Array.from(atob(reply.outputBase64), (c) =>
        c.charCodeAt(0),
      );
      const text = decoder.current.decode(bytes, {
        stream: reply.more || running(reply),
      });
      setRetry(0);
      setResult(reply);
      setLog((prev) => (prev + text).slice(-maxChars));
      setPoll(reply.more || running(reply));
    } catch (reason) {
      if (id !== generation.current) return;
      // A lost acknowledgement must never reissue a start or a cancellation.
      if (
        action !== "cancel" &&
        retryable.has(String(reason)) &&
        retry < retryDelays.length
      ) {
        setRetry(retry + 1);
        setPoll(true);
      } else {
        setRetry(0);
        setError(true);
        setPoll(false);
      }
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  useEffect(() => {
    if (!poll || busy) return;
    const timer = setTimeout(
      () => void run("status"),
      retry ? retryDelays[retry - 1] : !result ? 0 : result.more ? 250 : 3000,
    );
    return () => clearTimeout(timer);
  }, [poll, busy, result, retry]);
  return (
    <section aria-label={t("jobs.title")} className="space-y-3">
      <p className="text-caption text-fg-2">{t("jobs.hint")}</p>
      {history.length > 0 && (
        <div className="flex items-center gap-2">
          <select
            className="h-8 min-w-0 flex-1 truncate rounded-control border border-border bg-surface px-2 text-caption"
            aria-label={t("jobs.history")}
            disabled={busy || poll}
            value={history.findIndex((item) => sameRun(item, target))}
            onChange={(e) => {
              const next = history[Number(e.target.value)];
              if (next) reset(next);
            }}
          >
            <option value={-1} disabled>
              {t("jobs.history")}
            </option>
            {history.map((item, index) => (
              <option key={index} value={index}>
                {item.job} · {item.alias} · {item.id}
              </option>
            ))}
          </select>
          <Button
            size="compact"
            variant="ghost"
            disabled={busy || poll}
            onClick={() => saveHistory([])}
          >
            {t("jobs.clear")}
          </Button>
        </div>
      )}
      <div
        className="grid gap-2"
        style={{
          gridTemplateColumns: "repeat(auto-fit,minmax(min(100%, 12rem),1fr))",
        }}
      >
        {(["alias", "job", "id"] as const).map((field) => (
          <label
            key={field}
            className="block min-w-0 space-y-1 text-xs text-fg-2"
          >
            <span>{t(`jobs.${field}`)}</span>
            <input
              className="block h-9 w-full rounded-control border border-border-strong bg-surface px-2 font-mono text-sm text-fg-1"
              autoComplete="off"
              spellCheck={false}
              disabled={busy || poll}
              maxLength={96}
              value={target[field]}
              onChange={(e) => reset({ ...target, [field]: e.target.value })}
            />
          </label>
        ))}
      </div>
      {choices && choices.length > 0 && (
        <select
          className="h-9 w-full rounded-control border border-border-strong bg-surface px-2 text-sm"
          aria-label={t("jobs.available")}
          value={choices.includes(target.job) ? target.job : ""}
          disabled={busy || poll}
          onChange={(e) =>
            reset({ ...target, job: e.target.value, id: crypto.randomUUID() })
          }
        >
          <option value="" disabled>
            {t("jobs.available")}
          </option>
          {choices.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      )}
      {choices?.length === 0 && <p role="status">{t("jobs.empty")}</p>}
      {setup && (
        <p
          role={setup === "ready" || setup === "existing" ? "status" : "alert"}
          className="text-caption"
        >
          {t(`jobs.${setup}`)}
        </p>
      )}
      <ConfirmDialog
        isOpen={!!installHost}
        title={t("jobs.install")}
        message={t("jobs.installDetails", { host: installHost })}
        confirmText={t("jobs.confirmInstall")}
        variant="info"
        pending={busy && !!installHost}
        onCancel={() => setInstallHost("")}
        onConfirm={() => void install()}
      />
      {catalogFailed && (
        <p role="alert" className="text-danger-text">
          {t("jobs.catalogError")}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="compact"
          variant="outline"
          disabled={busy || poll || !jobName.test(target.alias)}
          onClick={() => void catalog()}
        >
          {t("jobs.catalog")}
        </Button>
        <Button
          size="compact"
          disabled={!valid || busy || poll || !!result}
          onClick={() => void run("start")}
        >
          {t("jobs.start")}
        </Button>
        <Button
          size="compact"
          variant="outline"
          disabled={!valid || busy}
          onClick={() => {
            if (!poll) return void run("status");
            setRetry(0);
            setPoll(false);
          }}
        >
          {t(poll ? "jobs.pause" : "jobs.resume")}
        </Button>
        <Button
          size="compact"
          variant="ghost"
          disabled={busy || poll}
          onClick={() => reset({ ...target, id: crypto.randomUUID() })}
        >
          {t("jobs.new")}
        </Button>
        <Button
          size="compact"
          variant="ghost"
          disabled={busy || poll || !jobName.test(target.alias)}
          onClick={() => setInstallHost(target.alias)}
        >
          {t("jobs.install")}
        </Button>
        {pending && (
          <Button
            size="compact"
            variant="outline"
            disabled={busy || result?.cancelRequested}
            onClick={() => void run("cancel")}
          >
            {t("jobs.cancel")}
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-danger-text">
          {t("jobs.failedHint")}
        </p>
      )}
      <p role="status" className="text-caption text-fg-2">
        {retry && !busy
          ? t("jobs.retry", { seconds: retryDelays[retry - 1] / 1000 })
          : result
            ? t(
                `jobs.${pending && result.cancelRequested ? "cancelling" : result.status}`,
              ) + (result.exitCode != null ? " (" + result.exitCode + ")" : "")
            : busy
              ? t("jobs.connecting")
              : ""}
      </p>
      {result?.branch && result.base && (
        <div className="space-y-1 break-all rounded-control bg-subtle p-2 text-xs">
          <strong>{result.branch}</strong>
          <div>{result.base}</div>
          <code>~/.local/share/phi/jobs/{result.id}/checkout</code>
        </div>
      )}
      {jobName.test(target.alias) && (
        <RemoteFlow
          key={target.alias}
          root={root}
          target={target}
          disabled={busy || poll}
          onLog={(step) => {
            reset(step);
            setPoll(true);
          }}
        />
      )}
      {jobName.test(target.alias) && (
        <RemoteModel
          key={"model:" + target.alias}
          root={root}
          alias={target.alias}
        />
      )}
      {log && (
        <pre className="max-h-[55vh] overflow-auto whitespace-pre-wrap break-all rounded-control bg-subtle p-3 text-xs">
          {log}
        </pre>
      )}
    </section>
  );
}
