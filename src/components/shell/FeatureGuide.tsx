import { useEffect, useRef, useState } from "react";
import { superAgentApi } from "@/lib/api/superAgent";
import { useTranslation } from "react-i18next";
import {
  ArrowRight,
  Bot,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  Inbox,
  MonitorSmartphone,
  Route,
  Sparkles,
  X,
} from "@/components/icons/phiIconSet";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const slides = [
  {
    id: "bot",
    icon: Bot,
    tint: "from-orange-300/30 via-amber-100/30 to-rose-200/30 dark:from-orange-500/20 dark:via-amber-700/10 dark:to-rose-500/10",
    ink: "text-orange-700 dark:text-orange-300",
  },
  {
    id: "inbox",
    icon: Inbox,
    tint: "from-sky-300/30 via-blue-100/30 to-indigo-200/30 dark:from-sky-500/20 dark:via-blue-700/10 dark:to-indigo-500/10",
    ink: "text-sky-700 dark:text-sky-300",
  },
  {
    id: "routingOverview",
    icon: Route,
    tint: "from-violet-300/30 via-purple-100/30 to-pink-200/30 dark:from-violet-500/20 dark:via-purple-700/10 dark:to-pink-500/10",
    ink: "text-violet-700 dark:text-violet-300",
  },
  {
    id: "devices",
    icon: MonitorSmartphone,
    tint: "from-teal-300/30 via-green-100/30 to-emerald-200/30 dark:from-teal-500/20 dark:via-green-700/10 dark:to-emerald-500/10",
    ink: "text-teal-700 dark:text-teal-300",
  },
] as const;
type Destination = (typeof slides)[number]["id"];
const key = "phi.featureGuide.v1";
const ignoredKey = `${key}.ignored`;
const maxIgnored = 3;
function recordInteraction() {
  try {
    localStorage.removeItem(ignoredKey);
  } catch {
    // Preference storage may be disabled.
  }
}
const week = 7 * 24 * 60 * 60 * 1000;
const delay = 2500;
function nextSlide() {
  try {
    const value = localStorage.getItem(key);
    if (value === "dismissed" || Number(value) > Date.now()) return -1;
    if (Number(localStorage.getItem(ignoredKey)) >= maxIgnored) return -1;
    return slides.findIndex(
      ({ id }) => !localStorage.getItem(`${key}.tried.${id}`),
    );
  } catch {
    return -1;
  }
}

export function FeatureGuide({
  ready,
  manual = false,
  onTry,
}: {
  ready: boolean;
  manual?: boolean;
  onTry: (destination: Destination, opened: () => void) => void;
}) {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(manual);
  const [index, setIndex] = useState(0);
  const [practice, setPractice] = useState<"ready" | "diff" | "done">("ready");
  const [sample, setSample] = useState("");
  const [gitBusy, setGitBusy] = useState(false);
  const [gitError, setGitError] = useState(false);
  const [elapsed, setElapsed] = useState<number>();
  const started = useRef<number>();
  async function tryProject() {
    if (gitBusy) return;
    const start = started.current ?? performance.now();
    setGitBusy(true);
    setGitError(false);
    try {
      const patch = await superAgentApi.practiceProject();
      setSample(patch);
      setPractice("diff");
      setElapsed(Math.ceil((performance.now() - start) / 1000));
    } catch {
      setGitError(true);
    } finally {
      setGitBusy(false);
    }
  }
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (manual || !ready || nextSlide() < 0) return;
    const handle = window.setTimeout(() => {
      const next = nextSlide();
      if (next < 0) return;
      try {
        localStorage.setItem(key, String(Date.now() + week));
        const count = Number(localStorage.getItem(ignoredKey)) || 0;
        localStorage.setItem(ignoredKey, String(count + 1));
      } catch {
        /* Optional. */
      }
      setIndex(next);
      setVisible(true);
    }, delay);
    return () => window.clearTimeout(handle);
  }, [ready, manual]);
  useEffect(() => {
    if (!manual) return;
    // Let the command palette finish restoring focus first.
    const handle = window.setTimeout(() => panel.current?.focus(), 250);
    return () => window.clearTimeout(handle);
  }, [manual]);
  if (!visible || (!manual && !ready)) return null;
  const { id, icon: Icon, tint, ink } = slides[index];
  function hide(action: "later" | "dismiss" | "try") {
    setVisible(false);
    try {
      if (action === "try") localStorage.setItem(`${key}.tried.${id}`, "1");
      if (action === "dismiss") localStorage.setItem(key, "dismissed");
      else if (localStorage.getItem(key) !== "dismissed")
        localStorage.setItem(key, String(Date.now() + week));
    } catch {
      /* The local state still closes the card. */
    }
  }
  const move = (by: number) =>
    setIndex((n) => (n + slides.length + by) % slides.length);
  const control =
    "inline-flex size-7 shrink-0 items-center justify-center rounded-full text-fg-2 hover:bg-subtle hover:text-fg-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-action";
  return (
    <section
      onClickCapture={manual ? undefined : recordInteraction}
      ref={panel}
      tabIndex={-1}
      aria-label={t("featureGuide.title")}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          hide("later");
        }
        if (e.key === "ArrowLeft") move(-1);
        if (e.key === "ArrowRight") move(1);
      }}
      className="fixed bottom-10 left-3 z-40 max-h-[calc(100dvh-3.5rem)] w-[min(21.5rem,calc(100vw-1.5rem))] overflow-y-auto overscroll-contain rounded-2xl border border-border bg-surface text-fg-1 shadow-2xl outline-none [body:has([role=dialog],[role=alertdialog],[role=menu])_&]:hidden"
    >
      <div className={cn("relative bg-gradient-to-br px-5 pb-4 pt-3", tint)}>
        <div className="mb-3 flex items-center justify-between">
          <span
            className={cn(
              "flex items-center gap-1.5 text-caption font-semibold",
              ink,
            )}
          >
            <Sparkles className="size-4" />
            {t("featureGuide.title")}
          </span>
          <button
            type="button"
            className={control}
            aria-label={t("featureGuide.dismiss")}
            title={t("featureGuide.dismiss")}
            onClick={() => hide("dismiss")}
          >
            <X className="size-4" />
          </button>
        </div>
        <div
          aria-hidden="true"
          className="flex items-center gap-3 rounded-xl border border-border bg-surface px-3 py-3 shadow-sm [@media(max-height:400px)]:hidden"
        >
          <div
            className={cn(
              "grid size-10 shrink-0 place-items-center rounded-[10px] bg-gradient-to-br",
              tint,
              ink,
            )}
          >
            <Icon className="size-6" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-body font-semibold">
              {t(`featureGuide.${id}.sample`)}
            </div>
            <div className="mt-1 flex items-center gap-1 text-caption text-fg-2">
              {id === "devices" ? (
                <Check className={cn("size-3.5", ink)} />
              ) : (
                <CircleDot className={cn("size-3", ink)} />
              )}
              <span className="truncate">{t(`featureGuide.${id}.detail`)}</span>
            </div>
          </div>
        </div>
      </div>
      <div className="px-5 pb-4 pt-4">
        <div aria-live="polite" aria-atomic="true" className="break-words">
          <h2 className="m-0 text-[17px] font-semibold leading-snug">
            {t(`featureGuide.${id}.title`)}
          </h2>
          <p className="mb-0 mt-1.5 min-h-10 text-body leading-5 text-fg-2">
            {t(`featureGuide.${id}.body`)}
          </p>
        </div>
        {(id === "bot" || id === "inbox") && (
          <details
            className="mt-2 text-caption"
            onToggle={(e) => {
              if (e.currentTarget.open) started.current ??= performance.now();
            }}
          >
            <summary className="cursor-pointer font-medium text-action">
              {t("featureGuide.practice")}
            </summary>
            <div className="mt-2 space-y-2 rounded-control bg-subtle p-3">
              <p>{t("featureGuide.gitNote")}</p>
              <p className="font-mono">demo / cart.ts</p>
              <p>{t("featureGuide.exercise")}</p>
              {practice === "ready" ? (
                <div className="flex flex-wrap gap-2">
                  <Button
                    disabled={gitBusy}
                    size="compact"
                    variant="outline"
                    onClick={() => setPractice("diff")}
                  >
                    {t("featureGuide.preview")}
                  </Button>
                  <Button
                    size="compact"
                    disabled={gitBusy}
                    onClick={() => void tryProject()}
                  >
                    {t(
                      gitBusy ? "featureGuide.gitBusy" : "featureGuide.gitDemo",
                    )}
                  </Button>
                  {gitError && <p role="alert">{t("featureGuide.gitError")}</p>}
                </div>
              ) : (
                <>
                  {sample ? (
                    <>
                      <pre className="overflow-auto whitespace-pre-wrap break-words text-xs">
                        {sample}
                      </pre>
                      <p>{t("featureGuide.firstDiff", { n: elapsed })}</p>
                    </>
                  ) : (
                    <pre className="overflow-auto whitespace-pre-wrap break-words text-xs">
                      <span className="text-danger-text">
                        − price + quantity
                      </span>
                      {"\n"}
                      <span className="text-success-text">
                        + price * quantity
                      </span>
                    </pre>
                  )}
                  <p role="status">
                    {practice === "done"
                      ? t("featureGuide.completed")
                      : "3 × 4 = 12"}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {practice === "diff" && (
                      <Button
                        size="compact"
                        onClick={() => setPractice("done")}
                      >
                        {t("tasks.review.accept")}
                      </Button>
                    )}
                    <Button
                      size="compact"
                      variant="ghost"
                      onClick={() => {
                        setPractice("ready");
                        setSample("");
                        setGitError(false);
                        started.current = performance.now();
                      }}
                    >
                      {t("featureGuide.reset")}
                    </Button>
                  </div>
                </>
              )}
            </div>
          </details>
        )}
        <div className="sticky bottom-0 -mx-5 -mb-4 mt-2 flex flex-wrap items-center justify-between gap-2 bg-surface px-5 pb-4 pt-2">
          <div className="-ml-1.5 flex items-center gap-0.5">
            <button
              type="button"
              className={control}
              aria-label={t("featureGuide.prev")}
              onClick={() => move(-1)}
            >
              <ChevronLeft className="size-4" />
            </button>
            <span className="text-caption tabular-nums text-fg-2">
              {index + 1} / {slides.length}
            </span>
            <button
              type="button"
              className={control}
              aria-label={t("featureGuide.next")}
              onClick={() => move(1)}
            >
              <ChevronRight className="size-4" />
            </button>
          </div>
          <div className="ml-auto flex flex-wrap gap-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => hide("later")}
            >
              {t("featureGuide.later")}
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                onTry(id, () => hide("try"));
              }}
            >
              {t("featureGuide.try")}
              <ArrowRight className="size-4" />
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
