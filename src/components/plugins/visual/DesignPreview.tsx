import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { readVisualPage } from "@/lib/api/plugins";
import { Button } from "@/components/ui/button";
import {
  maxHtmlBytes,
  previewShell,
  renderSnapshot,
  sampleElement,
} from "./design";

export function DesignPreview({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const [doc, setDoc] = useState<Document | null>(null);
  const [html, setHtml] = useState("");
  const [width, setWidth] = useState(390);
  const [error, setError] = useState(false);
  const [address, setAddress] = useState("");
  const [loadedAddress, setLoadedAddress] = useState("");
  const [localError, setLocalError] = useState(false);
  const [loading, setLoading] = useState(false);
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  function reset() {
    setError(false);
    setLocalError(false);
    setLoadedAddress("");
    onChange("");
    setHtml("");
    doc?.body.replaceChildren();
  }

  async function refresh() {
    const id = ++generation.current;
    reset();
    setLoading(true);
    try {
      const text = await readVisualPage(address.trim());
      if (id !== generation.current) return;
      if (!text?.trim()) throw new Error("empty");
      setLoadedAddress(address.trim());
      setHtml(text);
    } catch {
      if (id === generation.current) setLocalError(true);
    } finally {
      if (id === generation.current) setLoading(false);
    }
  }

  async function open(file: File) {
    const id = ++generation.current;
    reset();
    setAddress("");
    setLoading(true);
    try {
      if (
        !file.size ||
        file.size > maxHtmlBytes ||
        !/\.html?$/i.test(file.name)
      )
        throw new Error("html-size-or-type");
      const text = await file.text();
      if (id === generation.current) setHtml(text);
    } catch {
      if (id === generation.current) setError(true);
    } finally {
      if (id === generation.current) setLoading(false);
    }
  }
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    if (!doc || !html) return;
    try {
      renderSnapshot(doc, html);
    } catch {
      setError(true);
      setHtml("");
      return;
    }
    function pick(event: MouseEvent) {
      event.preventDefault();
      const element = event.target as Element;
      if (
        element === doc?.body ||
        element === doc?.documentElement ||
        element.nodeType !== 1
      )
        return;
      onChangeRef.current(sampleElement(element));
    }
    doc.addEventListener("click", pick, true);
    return () => doc.removeEventListener("click", pick, true);
  }, [doc, html]);
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <input
          hidden
          ref={input}
          type="file"
          accept=".htm,.html"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void open(file);
          }}
        />
        <Button
          disabled={disabled || loading}
          onClick={() => input.current?.click()}
        >
          {t("visual.openHtml")}
        </Button>
        {[390, 768, 1280].map((w) => (
          <Button
            key={w}
            size="compact"
            variant={w === width ? "outline" : "ghost"}
            disabled={disabled || loading}
            aria-pressed={width === w}
            onClick={() => {
              setWidth(w);
              onChange("");
            }}
          >
            {w}px
          </Button>
        ))}
      </div>
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (address.trim() && !loading && !disabled) void refresh();
        }}
      >
        <input
          className="h-9 min-w-0 flex-auto rounded-control border border-border-strong bg-surface px-3 text-sm"
          type="url"
          autoComplete="off"
          spellCheck={false}
          aria-label={t("visual.localAddress")}
          placeholder="http://localhost:5173/"
          value={address}
          disabled={disabled || loading}
          onChange={(event) => {
            reset();
            setAddress(event.target.value);
          }}
        />
        <Button
          type="submit"
          variant="outline"
          disabled={disabled || loading || !address.trim()}
        >
          {loading
            ? t("visual.reading")
            : loadedAddress
              ? t("visual.refreshPage")
              : t("visual.readPage")}
        </Button>
      </form>
      <p className="text-caption text-fg-2">{t("visual.offline")}</p>
      {localError && (
        <p role="alert" className="text-danger-text">
          {t("visual.localError")}
        </p>
      )}
      {error && (
        <p role="alert" className="text-danger-text">
          {t("visual.htmlError")}
        </p>
      )}
      <div
        className={
          html
            ? "overflow-auto rounded-panel border border-border bg-subtle p-2"
            : "hidden"
        }
      >
        <iframe
          className="mx-auto block h-[44vh] max-w-none border-0 bg-white"
          title={t("visual.web")}
          style={{ width, pointerEvents: disabled ? "none" : undefined }}
          sandbox="allow-same-origin"
          srcDoc={previewShell}
          onLoad={(e) => setDoc(e.currentTarget.contentDocument)}
        />
      </div>
      {value && (
        <pre className="overflow-auto whitespace-pre-wrap break-words rounded-panel bg-subtle p-3 text-caption">
          {value}
        </pre>
      )}
    </section>
  );
}
