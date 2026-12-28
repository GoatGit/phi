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
  const running = result?.status === "running";
  const canWrite =
    !id ||
    (!review && !failed && result?.status === "succeeded" && result.turn < 16);
  const tooLong = new TextEncoder().encode(prompt).length > 8192;
  function remember(value: string) {
    setId(value);
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    } catch {
      /* Optional. */
    }
  }
  async function execute(
    action: "catalog" | "status" | "send" | "apply" | "undo",
  ) {
    if (busy) return;
    setBusy(true);
    setWriteFailed(false);
    try {
      if (action === "catalog") {
        const reply = await remoteModelCatalog(alias);
        if (mounted.current) {
          setModels(reply.models);
          setTargets(reply.targets ?? []);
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
        action === "apply" || action === "undo"
          ? { action, id: session, digest: review!.digest }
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
      if (action === "send" || reply.turn > (result?.turn ?? 0)) setPrompt("");
    } catch {
      if (mounted.current) {
        setFailed(true);
        setWriteFailed(action === "apply" || action === "undo");
      }
    } finally {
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
        {!id && model && targets.length > 0 && (
          <label className="block space-y-1 text-fg-2">
            <span>{t("jobs.editTarget")}</span>
            <select
              aria-label={t("jobs.editTarget")}
              className="block h-9 w-full rounded-control border border-border bg-surface px-2 text-fg-1"
              value={target}
              disabled={busy}
              onChange={(e) => setTarget(e.target.value)}
            >
              <option value="">{t("jobs.chatOnly")}</option>
              {targets.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </label>
        )}
        {!id && target && (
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
                          ? "jobs.written"
                          : review.passed
                            ? "jobs.checkPassed"
                            : "jobs.checkFailed",
                    )}
                  </span>
                </div>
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
                {review.passed && !review.reverted && !failed && (
                  <Button
                    size="compact"
                    variant={review.applied ? "outline" : "default"}
                    disabled={busy}
                    onClick={() => setConfirm(true)}
                  >
                    {t(review.applied ? "jobs.undoChange" : "jobs.writeChange")}
                  </Button>
                )}
                <ConfirmDialog
                  isOpen={confirm}
                  pending={busy}
                  title={t(
                    review.applied ? "jobs.undoChange" : "jobs.writeChange",
                  )}
                  message={t(
                    review.applied ? "jobs.undoHint" : "jobs.writeHint",
                    { host: alias, target: review.target },
                  )}
                  confirmText={t("jobs.confirmChange")}
                  onCancel={() => setConfirm(false)}
                  onConfirm={() =>
                    void execute(review.applied ? "undo" : "apply")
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
