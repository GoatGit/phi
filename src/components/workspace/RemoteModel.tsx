import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";
import {
  remoteModel,
  remoteModelCatalog,
  type RemoteModelResult,
} from "@/lib/api/workbench";

export default function RemoteModel({
  root,
  alias,
}: {
  root: string;
  alias: string;
}) {
  const { t } = useTranslation();
  const key = "phi.model.v1:" + JSON.stringify([root, alias]);
  const [id, setId] = useState(() => {
    try {
      const last = localStorage.getItem(key);
      return last && /^[a-f0-9]{32}$/.test(last) ? last : "";
    } catch {
      return "";
    }
  });
  const [models, setModels] = useState<string[]>();
  const [targets, setTargets] = useState<string[]>([]);
  const historyKey = key + ".history";
  const [history, setHistory] = useState<string[]>(() => {
    try {
      const values = JSON.parse(localStorage.getItem(historyKey) ?? "[]");
      return Array.isArray(values)
        ? values
            .filter((x) => typeof x === "string" && /^[a-f0-9]{32}$/.test(x))
            .slice(0, 20)
        : [];
    } catch {
      return [];
    }
  });
  const [projects, setProjects] = useState<string[]>([]);
  const [repair, setRepair] = useState(false);
  const [target, setTarget] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [writeFailed, setWriteFailed] = useState(false);
  const [model, setModel] = useState("");
  const [prompt, setPrompt] = useState("");
  const [result, setResult] = useState<RemoteModelResult>();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const review = result?.review;
  const project = projects.includes(target);
  const approvalTitle = review?.base
    ? t("jobs.deliverBranch")
    : t(review?.applied ? "jobs.undoChange" : "jobs.writeChange");
  const running = result?.status === "running";
  const canWrite =
    !id ||
    (!review && !failed && result?.status === "succeeded" && result.turn < 16);
  const tooLong = new TextEncoder().encode(prompt).length > 8192;
  function remember(value: string) {
    setId(value);
    const recent = Array.from(
      new Set([value, id, ...history].filter(Boolean)),
    ).slice(0, 20);
    setHistory(recent);
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
      localStorage.setItem(historyKey, JSON.stringify(recent));
    } catch {
      /* Optional. */
    }
  }
  const busyRef = useRef(false);
  async function execute(
    action: "catalog" | "status" | "send" | "apply" | "undo" | "deliver",
  ) {
    if (busy || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setWriteFailed(false);
    try {
      if (action === "catalog") {
        const reply = await remoteModelCatalog(alias);
        if (mounted.current) {
          setModels(reply.models);
          setTargets(reply.targets ?? []);
          setProjects(reply.projects ?? []);
          setTarget("");
          setModel("");
          setFailed(false);
        }
        return;
      }
      const session = id || crypto.randomUUID().replaceAll("-", "");
      if (action === "send") remember(session);
      const reply = await remoteModel(
        alias,
        action === "apply" || action === "undo" || action === "deliver"
          ? { action, id: session, digest: review!.digest }
          : action === "send" && project
            ? {
                action: "project",
                id: session,
                model,
                target,
                repair,
                turn: 1,
                prompt: prompt.trim(),
              }
            : action === "send" && target
              ? {
                  action: "propose",
                  id: session,
                  target,
                  model,
                  turn: 1,
                  prompt: prompt.trim(),
                }
              : action === "send"
                ? {
                    action,
                    id: session,
                    model,
                    turn: (result?.turn ?? 0) + 1,
                    prompt: prompt.trim(),
                  }
                : { action, id: session },
      );
      if (!mounted.current) return;
      setModel(reply.model);
      setResult(reply);
      setFailed(false);
      if (
        reply.status !== "failed" &&
        reply.status !== "interrupted" &&
        ((action === "send" &&
          (reply.status === "running" || reply.status === "succeeded")) ||
          reply.turn > (result?.turn ?? 0))
      ) {
        setPrompt("");
      }
    } catch (error) {
      console.warn("[RemoteModel] action failed", {
        action,
        error: String(error),
      });
      if (mounted.current) {
        setFailed(true);
        setWriteFailed(
          action === "apply" || action === "undo" || action === "deliver",
        );
      }
    } finally {
      busyRef.current = false;
      if (mounted.current) {
        setBusy(false);
        setConfirm(false);
      }
    }
  }
  useEffect(() => {
    if (!open || failed || busy || !running) return;
    const timer = setTimeout(() => void execute("status"), 2500);
    return () => clearTimeout(timer);
  }, [open, failed, busy, running, id]);
  return (
    <details
      className="rounded-control border border-border px-3 py-2 text-caption"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="cursor-pointer font-medium">
        {t("jobs.modelTask")}
      </summary>
      <div className="mt-3 space-y-3">
        <p className="text-fg-2">{t("jobs.modelHint", { host: alias })}</p>
        {!id && history.length > 0 && (
          <select
            className="block h-9 w-full rounded-control border border-border bg-surface px-2"
            value=""
            aria-label={t("jobs.recentSessions")}
            disabled={busy || Boolean(prompt)}
            onChange={(e) => {
              remember(e.target.value);
              setModel("");
              setTarget("");
              setFailed(false);
            }}
          >
            <option value="" disabled>
              {t("jobs.recentSessions")}
            </option>
            {history.map((session) => (
              <option key={session} value={session}>
                {session}
              </option>
            ))}
          </select>
        )}
        {!id && !models?.length && (
          <Button
            size="compact"
            variant="outline"
            disabled={busy}
            onClick={() => void execute("catalog")}
          >
            {t("jobs.loadModels")}
          </Button>
        )}
        {!id && models?.length === 0 && (
          <p role="status">{t("jobs.noModels")}</p>
        )}
        {!id && !!models?.length && (
          <select
            aria-label={t("jobs.modelChoice")}
            className="block h-9 w-full rounded-control border border-border bg-surface px-2"
            value={model}
            disabled={busy}
            onChange={(e) => setModel(e.target.value)}
          >
            <option disabled value="">
              {t("jobs.modelChoice")}
            </option>
            {models.map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        )}
        {!id && model && targets.length + projects.length > 0 && (
          <label className="block space-y-1 text-fg-2">
            <span>{t("jobs.editTarget")}</span>
            <select
              aria-label={t("jobs.editTarget")}
              className="block h-9 w-full rounded-control border border-border bg-surface px-2 text-fg-1"
              value={target}
              disabled={busy}
              onChange={(e) => {
                setTarget(e.target.value);
                setRepair(false);
              }}
            >
              <option value="">{t("jobs.chatOnly")}</option>
              {projects.length > 0 && (
                <optgroup label={t("jobs.projectGroup")}>
                  {projects.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </optgroup>
              )}
              {targets.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </label>
        )}
        {!id && project && (
          <div className="space-y-2 rounded-control bg-subtle p-3">
            <p className="break-words text-fg-2">
              {t("jobs.projectHint", { target })}
            </p>
            <label className="flex cursor-pointer items-start gap-2">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={repair}
                disabled={busy}
                onChange={(e) => setRepair(e.target.checked)}
              />
              <span>{t("jobs.allowRepair")}</span>
            </label>
          </div>
        )}
        {!id && target && !project && (
          <p className="break-words text-fg-2">
            {t("jobs.editHint", { target })}
          </p>
        )}
        {result && (
          <div className="space-y-2 rounded-control bg-subtle p-3">
            <div className="break-all font-medium">
              {result.model} · {result.turn}/16
            </div>
            {review && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong className="break-all">{review.target}</strong>
                  <span
                    className={review.passed ? "text-fg-1" : "text-danger-text"}
                  >
                    {t(
                      review.reverted
                        ? "jobs.reverted"
                        : review.applied
                          ? review.base
                            ? "jobs.delivered"
                            : "jobs.written"
                          : review.passed
                            ? "jobs.checkPassed"
                            : "jobs.checkFailed",
                    )}
                  </span>
                </div>
                {review.base && (
                  <div className="space-y-1">
                    <p className="text-fg-2">
                      {t("jobs.projectBase", {
                        base: review.base.slice(0, 10),
                        attempts: review.attempts,
                      })}
                    </p>
                    {review.branch && (
                      <code className="block select-all break-all rounded-control bg-surface p-2">
                        {review.branch}
                      </code>
                    )}
                  </div>
                )}
                <pre className="max-h-64 select-text overflow-auto rounded-control border border-border bg-surface p-2 font-mono text-xs leading-5">
                  {result.answer?.split("\n").map((line, i) => (
                    <span
                      key={i}
                      className={
                        line.startsWith("+")
                          ? "bg-green-500/15"
                          : line.startsWith("-")
                            ? "bg-red-500/15"
                            : "text-fg-2"
                      }
                    >
                      {line}
                      {"\n"}
                    </span>
                  ))}
                </pre>
                {review.passed &&
                  !review.branch &&
                  !review.reverted &&
                  !failed && (
                    <Button
                      size="compact"
                      variant={review.applied ? "outline" : "default"}
                      disabled={busy}
                      onClick={() => setConfirm(true)}
                    >
                      {approvalTitle}
                    </Button>
                  )}
                <ConfirmDialog
                  isOpen={confirm}
                  pending={busy}
                  title={approvalTitle}
                  message={t(
                    review.base
                      ? "jobs.deliverHint"
                      : review.applied
                        ? "jobs.undoHint"
                        : "jobs.writeHint",
                    { host: alias, target: review.target },
                  )}
                  confirmText={t("jobs.confirmChange")}
                  onCancel={() => setConfirm(false)}
                  onConfirm={() =>
                    void execute(
                      review.base
                        ? "deliver"
                        : review.applied
                          ? "undo"
                          : "apply",
                    )
                  }
                />
              </div>
            )}
            {!review && result.answer && (
              <div className="max-h-64 select-text overflow-auto whitespace-pre-wrap break-words text-sm leading-relaxed">
                {result.answer}
              </div>
            )}
            <p role="status" className="text-fg-2">
              {running
                ? t("jobs.running")
                : result.status === "succeeded"
                  ? result.usage
                    ? t("jobs.modelUsage", { ...result.usage })
                    : t("jobs.unknownUsage")
                  : t("jobs.modelStopped")}
            </p>
            {result.unknownAttempts && (
              <p className="text-fg-2">
                {t("jobs.unknownAttempts", { count: result.unknownAttempts })}
              </p>
            )}
            {result.knownUsage && !result.usage && (
              <p className="text-fg-2">
                {t("jobs.knownUsage", { ...result.knownUsage })}
              </p>
            )}
          </div>
        )}
        {failed && (
          <p role="alert" className="text-danger-text">
            {t(
              writeFailed
                ? "jobs.writeFailed"
                : id
                  ? "jobs.modelUncertain"
                  : "jobs.modelUnavailable",
            )}
          </p>
        )}
        {canWrite && model && (
          <textarea
            aria-label={t("jobs.modelPrompt")}
            placeholder={t("jobs.modelPrompt")}
            rows={3}
            className="block w-full resize-y rounded-control border border-border-strong bg-surface p-2 text-sm"
            value={prompt}
            disabled={busy}
            onChange={(e) => setPrompt(e.target.value)}
          />
        )}
        {tooLong && <p role="alert">{t("jobs.modelLimit")}</p>}
        <div className="flex flex-wrap items-center gap-2">
          {canWrite && model && (
            <Button
              size="compact"
              disabled={busy || tooLong || !prompt.trim()}
              onClick={() => void execute("send")}
            >
              {t(target ? "jobs.propose" : "jobs.modelSend")}
            </Button>
          )}
          {id && (
            <Button
              variant="outline"
              size="compact"
              disabled={busy}
              onClick={() => void execute("status")}
            >
              {t("jobs.modelCheck")}
            </Button>
          )}
          {id && (
            <Button
              variant="ghost"
              size="compact"
              disabled={busy || (running && !failed)}
              onClick={() => {
                remember("");
                setRepair(false);
                setTarget("");
                setWriteFailed(false);
                setModel("");
                setPrompt("");
                setResult(undefined);
                setFailed(false);
              }}
            >
              {t("jobs.newSession")}
            </Button>
          )}
          {busy && <span role="status">{t("jobs.connecting")}</span>}
        </div>
      </div>
    </details>
  );
}
