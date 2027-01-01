import LiveBrowser from "./LiveBrowser";
import { DesignPreview } from "./DesignPreview";
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { MonitorSmartphone } from "@/components/icons/phiIconSet";
import { type VisualHost } from "./contract";
import {
  crop,
  formats,
  point,
  readScreenshot,
  region,
  type Region,
  type Point,
} from "./image";

export default function VisualStudio({ host }: { host: VisualHost }) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<"image" | "html" | "live">("image");
  const web = mode !== "image";
  const [sample, setSample] = useState("");
  const [source, setSource] = useState<HTMLImageElement>();
  const [after, setAfter] = useState<HTMLImageElement>();
  const [box, setBox] = useState<Region | null>(null);
  const [note, setNote] = useState("");
  const [botId, setBot] = useState("");
  const [root, setRoot] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const target = useRef<"source" | "after">("source");
  const drag = useRef<{ start: Point; id: number } | null>(null);
  const job = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      job.current?.abort();
      job.current = null;
    },
    [],
  );
  const ready =
    (web ? sample : source) &&
    !busy &&
    note.trim() &&
    host.bots.some((b) => b.id === botId) &&
    host.workspaces.some((w) => w.root === root);

  async function run(
    action: (signal: AbortSignal) => Promise<void>,
    failure: string,
  ) {
    if (job.current) return;
    const controller = new AbortController();
    job.current = controller;
    setBusy(true);
    setError("");
    try {
      await action(controller.signal);
    } catch {
      if (!controller.signal.aborted) setError(failure);
    } finally {
      if (job.current === controller) {
        job.current = null;
        setBusy(false);
      }
    }
  }

  function load(file: File, slot: "source" | "after") {
    void run(async (signal) => {
      const image = await readScreenshot(file);
      if (signal.aborted) return;
      if (slot === "source") {
        setSource(image);
        setBox(null);
        setAfter(undefined);
        drag.current = null;
      } else setAfter(image);
    }, t("visual.invalid"));
  }

  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (web) return;
    function paste(event: ClipboardEvent) {
      const file = event.clipboardData?.files[0];
      if (!file || job.current || event.defaultPrevented) return;
      if (
        event.target instanceof Element &&
        event.target.closest(
          '[role="dialog"], [contenteditable="true"], input, textarea, select',
        )
      )
        return;
      event.preventDefault();
      loadRef.current(file, "source");
    }
    window.addEventListener("paste", paste);
    return () => window.removeEventListener("paste", paste);
  }, [web]);

  function choose(slot: "source" | "after") {
    target.current = slot;
    input.current?.click();
  }
  function position(e: PointerEvent<HTMLDivElement>) {
    return point(
      e.clientX,
      e.clientY,
      e.currentTarget.getBoundingClientRect(),
      source!,
    );
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== e.pointerId) return;
    // 单击或零面积拖动不能把局部附件意外改成整图。
    const next = region(drag.current.start, position(e));
    if (next) setBox(next);
  }
  function prepare() {
    if (!ready) return;
    if (web) {
      void run(
        (signal) =>
          host.prepareDraft(
            {
              botId,
              root,
              text: note.trim() + "\n\n" + t("visual.web") + "\n" + sample,
            },
            signal,
          ),
        t("visual.failed"),
      );
      return;
    }
    if (!source) return;
    const selection = box ?? {
      x: 0,
      y: 0,
      width: source.naturalWidth,
      height: source.naturalHeight,
    };
    void run(async (signal) => {
      const text =
        note.trim() +
        "\n\n" +
        t("visual.context", {
          ...selection,
          w: source.naturalWidth,
          h: source.naturalHeight,
        });
      await host.prepareDraft(
        { botId, root, text, png: crop(source, selection) },
        signal,
      );
    }, t("visual.failed"));
  }

  return (
    <div className="space-y-4 pb-6">
      <div className="flex flex-wrap gap-2">
        {(["image", "html", "live"] as const).map((next) => (
          <Button
            key={next}
            disabled={busy}
            size="compact"
            variant={mode === next ? "default" : "outline"}
            aria-pressed={mode === next}
            onClick={() => {
              if (mode !== next) {
                setMode(next);
                setSample("");
                setError("");
              }
            }}
          >
            {t(
              next === "live"
                ? "live.title"
                : next === "html"
                  ? "visual.web"
                  : "visual.screenshot",
            )}
          </Button>
        ))}
      </div>
      {mode === "live" ? (
        <LiveBrowser onChange={setSample} disabled={busy} />
      ) : web ? (
        <DesignPreview value={sample} onChange={setSample} disabled={busy} />
      ) : (
        <>
          <input
            hidden
            ref={input}
            type="file"
            accept={formats.join(",")}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) load(file, target.current);
            }}
          />
          {!source ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => choose("source")}
              className="flex min-h-56 w-full flex-col items-center justify-center gap-2 rounded-panel border border-dashed border-border-strong px-4 text-center hover:bg-subtle"
            >
              <MonitorSmartphone className="mb-2 h-8 w-8 text-fg-2" />
              <span className="text-section">{t("visual.pick")}</span>
              <span className="text-caption text-fg-3">
                {t("visual.paste")}
              </span>
            </button>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="compact"
                  variant="outline"
                  disabled={busy}
                  onClick={() => choose("source")}
                >
                  {t("visual.replace")}
                </Button>
                <Button
                  size="compact"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    after ? setAfter(undefined) : choose("after")
                  }
                >
                  {t(after ? "visual.hide" : "visual.compare")}
                </Button>
                <Button
                  size="compact"
                  variant="ghost"
                  disabled={!box || busy}
                  onClick={() => setBox(null)}
                >
                  {t("visual.clear")}
                </Button>
                <span
                  className="ms-auto text-caption tabular-nums text-fg-2"
                  role="status"
                >
                  {box
                    ? `x ${box.x} · y ${box.y} · ${box.width} × ${box.height} px`
                    : t("visual.full")}
                </span>
              </div>
              <div className={after ? "grid gap-3 md:grid-cols-2" : ""}>
                <figure className="min-w-0">
                  <figcaption className="mb-2 text-caption text-fg-2">
                    {t("visual.drag")} · {source.naturalWidth} ×{" "}
                    {source.naturalHeight}
                  </figcaption>
                  <div className="max-h-[52vh] overflow-auto rounded-panel border border-border bg-subtle">
                    <div
                      className="relative cursor-crosshair touch-none select-none"
                      onPointerDown={(e) => {
                        if (busy || !e.isPrimary || e.button !== 0) return;
                        e.currentTarget.setPointerCapture(e.pointerId);
                        drag.current = { id: e.pointerId, start: position(e) };
                      }}
                      onPointerMove={move}
                      onPointerUp={(e) => {
                        move(e);
                        if (drag.current?.id === e.pointerId)
                          drag.current = null;
                      }}
                      onLostPointerCapture={() => {
                        drag.current = null;
                      }}
                    >
                      <img
                        src={source.src}
                        alt={t("visual.original")}
                        draggable={false}
                        className="pointer-events-none block w-full"
                      />
                      {box && (
                        <div
                          className="pointer-events-none absolute border-2 border-action ring-1 ring-white"
                          style={{
                            left: (box.x / source.naturalWidth) * 100 + "%",
                            top: (box.y / source.naturalHeight) * 100 + "%",
                            width:
                              (box.width / source.naturalWidth) * 100 + "%",
                            height:
                              (box.height / source.naturalHeight) * 100 + "%",
                          }}
                        />
                      )}
                    </div>
                  </div>
                </figure>
                {after && (
                  <figure className="min-w-0">
                    <figcaption className="mb-2 text-caption text-fg-2">
                      {t("visual.local")} · {after.naturalWidth} ×{" "}
                      {after.naturalHeight}
                    </figcaption>
                    <div className="max-h-[52vh] overflow-auto rounded-panel border border-border bg-subtle">
                      <img
                        src={after.src}
                        alt={t("visual.local")}
                        className="block w-full"
                      />
                    </div>
                  </figure>
                )}
              </div>
            </>
          )}
        </>
      )}
      {(web ? sample : source) && (
        <>
          <Textarea
            value={note}
            disabled={busy}
            onChange={(e) => setNote(e.target.value)}
            aria-label={t("visual.note")}
            placeholder={t("visual.note")}
          />
          <div className="flex flex-wrap gap-2">
            <select
              className="h-9 min-w-0 flex-1 rounded-control border border-border-strong bg-surface px-2"
              disabled={busy}
              aria-label={t("visual.workspace")}
              value={root}
              onChange={(e) => setRoot(e.target.value)}
            >
              <option value="">{t("visual.workspace")}</option>
              {host.workspaces.map((w) => (
                <option key={w.root} value={w.root}>
                  {w.name} · {w.root}
                </option>
              ))}
            </select>
            <select
              className="h-9 min-w-0 flex-1 rounded-control border border-border-strong bg-surface px-2"
              disabled={busy}
              aria-label={t("visual.bot")}
              value={botId}
              onChange={(e) => setBot(e.target.value)}
            >
              <option value="">{t("visual.bot")}</option>
              {host.bots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
            <Button disabled={!ready} onClick={prepare}>
              {t("visual.draft")}
            </Button>
          </div>
          <p className="text-caption text-fg-2">
            {t(
              !host.workspaces.length || !host.bots.length
                ? "visual.setup"
                : web
                  ? "visual.sampleHint"
                  : "visual.privacy",
            )}
          </p>
        </>
      )}
      {busy && <p role="status">{t("common.loading")}</p>}
      {error && (
        <p role="alert" className="text-body text-danger-text">
          {error}
        </p>
      )}
    </div>
  );
}
