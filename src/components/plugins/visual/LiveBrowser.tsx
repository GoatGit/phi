import { useState, useRef, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  browserAction,
  type BrowserAction,
  type BrowserFrame,
  type BrowserSample,
} from "@/lib/api/workbench";

const fields = [
  "display",
  "color",
  "background-color",
  "font-size",
  "font-weight",
  "line-height",
  "padding",
  "margin",
  "gap",
  "border-radius",
];

export function describeSample(sample: BrowserSample, width: number) {
  const [, , w, h] = sample.rect;
  return [
    "body > " + sample.path,
    w + " × " + h + " px @ " + width + "px",
    ...fields.map((name, i) => name + ": " + sample.styles[i]),
  ].join("\n");
}

function compareSamples(before: BrowserSample, after: BrowserSample) {
  const old = [...before.rect.map((v) => v + "px"), ...before.styles];
  const current = [...after.rect.map((v) => v + "px"), ...after.styles];
  return ["x", "y", "width", "height", ...fields].flatMap((key, i) =>
    old[i] === current[i] ? [] : [{ key, before: old[i], after: current[i] }],
  );
}

export default function LiveBrowser({
  onChange,
  disabled = false,
}: {
  onChange?: (value: string) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const [session] = useState(() => crypto.randomUUID());
  const alive = useRef(true);
  const [address, setAddress] = useState("");
  const [frame, setFrame] = useState<BrowserFrame>();
  const [changes, setChanges] = useState<ReturnType<typeof compareSamples>>();
  const [sample, setSample] = useState<BrowserSample>();
  const [width, setWidth] = useState(390);
  const [includeStructure, setIncludeStructure] = useState(false);
  const [interactive, setInteractive] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const busy = loading || disabled;
  const input =
    "h-9 min-w-0 flex-auto rounded-control border border-border-strong bg-surface px-3 text-sm";
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      void browserAction(session, { op: "close" }).catch(() => {});
    };
  }, [session]);
  function clear() {
    setIncludeStructure(false);
    setChanges(undefined);
    setSample(undefined);
    onChange?.("");
    setError("");
  }
  async function send(request: BrowserAction) {
    if (busy) return;
    if (request.op !== "recheck") clear();
    else {
      setIncludeStructure(false);
      onChange?.("");
      setError("");
    }
    setLoading(true);
    try {
      const data = await browserAction(session, request);
      if (!alive.current) return;
      if (!data) {
        clear();
        setFrame(undefined);
        setInteractive(false);
      } else if ("image" in data) {
        setFrame(data);
        setWidth(data.width);
        if (request.op === "recheck") {
          const updated = data.rechecked;
          if (
            sample &&
            updated &&
            sample.path === updated.path &&
            width === data.width
          ) {
            setChanges(compareSamples(sample, updated));
            setSample(updated);
            onChange?.(describeSample(updated, data.width));
          } else {
            clear();
            setError(t("live.reselect"));
          }
        }
      } else if ("sample" in data) {
        setChanges(undefined);
        setSample(data.sample);
        onChange?.(describeSample(data.sample, width));
      } else {
        clear();
        setError(t("live.pickAgain"));
      }
    } catch {
      if (alive.current) {
        clear();
        setError(t("live.failed"));
        if (request.op === "start" || request.op === "close") {
          setFrame(undefined);
          setInteractive(false);
          if (request.op === "start") {
            void browserAction(session, { op: "close" }).catch(() => {});
          }
        }
      }
    } finally {
      if (alive.current) setLoading(false);
    }
  }
  return (
    <section className="space-y-3" aria-busy={loading}>
      <p className="text-caption text-fg-2">
        {t("live.hint")} {t("live.limits")}
      </p>
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!frame && address.trim())
            void send({ op: "start", address: address.trim(), width });
        }}
      >
        <input
          className={input}
          type="url"
          required
          autoComplete="off"
          disabled={busy || !!frame}
          spellCheck={false}
          aria-label={t("visual.localAddress")}
          placeholder="http://localhost:5173/"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
        />
        {frame ? (
          <Button
            type="button"
            disabled={busy}
            variant="outline"
            onClick={() => void send({ op: "close" })}
          >
            {t("live.close")}
          </Button>
        ) : (
          <Button type="submit" disabled={busy || !address.trim()}>
            {loading ? t("visual.reading") : t("live.start")}
          </Button>
        )}
      </form>
      <div className="flex flex-wrap items-center gap-1">
        {[390, 768, 1280].map((w) => (
          <Button
            key={w}
            size="compact"
            variant={w === width ? "outline" : "ghost"}
            disabled={busy}
            aria-pressed={w === width}
            onClick={() => {
              if (frame) void send({ op: "resize", width: w });
              else setWidth(w);
            }}
          >
            {w}px
          </Button>
        ))}
        {frame && (
          <>
            <Button
              size="compact"
              disabled={busy}
              variant="outline"
              onClick={() => {
                clear();
                setInteractive((v) => !v);
              }}
              aria-pressed={interactive}
            >
              {interactive ? t("live.click") : t("live.pick")}
            </Button>
            {interactive &&
              (["tab", "backTab", "escape", "testInput"] as const).map((op) => (
                <Button
                  key={op}
                  size="compact"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void send({ op })}
                >
                  {op === "testInput"
                    ? t("live.testInput")
                    : { tab: "Tab", backTab: "Shift+Tab", escape: "Esc" }[op]}
                </Button>
              ))}
            {sample && (
              <Button
                size="compact"
                disabled={busy}
                onClick={() => void send({ op: "recheck" })}
              >
                {t("live.recheck")}
              </Button>
            )}
            {(["up", "down", "capture", "reload"] as const).map((op) => (
              <Button
                key={op}
                size="compact"
                variant="ghost"
                disabled={busy}
                onClick={() => void send({ op })}
              >
                {t(`live.${op}`)}
              </Button>
            ))}
          </>
        )}
      </div>
      {changes && (
        <div
          role="status"
          className="space-y-1 rounded-control border border-border p-3 text-caption"
        >
          <p className="font-semibold">
            {changes.length ? t("live.differences") : t("live.unchanged")}
          </p>
          {changes.map((change) => (
            <div
              key={change.key}
              className="flex flex-wrap gap-x-2 break-all font-mono"
            >
              <span>{change.key}</span>
              <span className="text-fg-2">{change.before}</span>
              <span>→</span>
              <strong>{change.after}</strong>
            </div>
          ))}
        </div>
      )}
      {error && (
        <p role="alert" className="text-danger-text">
          {error}
        </p>
      )}
      {frame && (
        <div className="max-h-[55vh] overflow-auto rounded-panel border border-border bg-subtle">
          <div
            className="relative mx-auto"
            style={{ width: frame.width, height: frame.height }}
          >
            <img
              draggable={false}
              alt={t("live.title")}
              className="block max-w-none"
              style={{
                cursor: busy ? "wait" : interactive ? "pointer" : "crosshair",
              }}
              src={"data:image/jpeg;base64," + frame.image}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                void send({
                  op: interactive ? "click" : "pick",
                  x: Math.floor(((e.clientX - r.left) * frame.width) / r.width),
                  y: Math.floor(
                    ((e.clientY - r.top) * frame.height) / r.height,
                  ),
                });
              }}
            />
            {sample && (
              <span
                className="pointer-events-none absolute border-2 border-orange-500 bg-orange-400/10"
                style={{
                  left: sample.rect[0],
                  top: sample.rect[1],
                  width: sample.rect[2],
                  height: sample.rect[3],
                }}
              />
            )}
          </div>
        </div>
      )}
      {sample && !!sample.structure?.length && (
        <label className="flex items-start gap-2 break-all text-caption text-fg-2">
          <input
            type="checkbox"
            checked={includeStructure}
            disabled={busy}
            onChange={(e) => {
              const checked = e.target.checked;
              setIncludeStructure(checked);
              onChange?.(
                describeSample(sample, width) +
                  (checked
                    ? "\nchildren: " + sample.structure?.join(", ")
                    : ""),
              );
            }}
          />
          {t("live.structure")} · {sample.structure.join(", ")}
        </label>
      )}
      {sample && (
        <pre className="overflow-auto whitespace-pre-wrap break-words rounded-panel bg-subtle p-3 text-caption">
          {describeSample(sample, width)}
        </pre>
      )}
    </section>
  );
}
