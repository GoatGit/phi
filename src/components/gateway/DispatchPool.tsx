import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { dispatchApi, type PoolPolicy } from "@/lib/api/dispatch";
import { botsApi } from "@/lib/api/bots";
import type { AccessBinding } from "@/lib/api/access";

export function DispatchPool({
  bindings: keys,
}: {
  bindings: AccessBinding[];
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const bots = useQuery({
    queryKey: ["dispatch-bots"],
    queryFn: () => botsApi.listBots(),
    enabled: open,
    retry: false,
  });
  const bindings = [
    ...(bots.data ?? []).map((b) => ({ id: "bot:" + b.id, name: b.name })),
    ...keys,
  ];
  const [draft, setDraft] = useState<PoolPolicy>();
  const savingRef = useRef(false);
  const cache = useQueryClient();
  const key = ["dispatch-pool"];
  const query = useQuery({
    queryKey: key,
    queryFn: () => dispatchApi.pool(),
    enabled: open,
    refetchInterval: open ? 15000 : false,
  });
  const save = useMutation({
    mutationFn: (policy: PoolPolicy) => dispatchApi.pool(policy),
    onSuccess: (s) => {
      cache.setQueryData(key, s);
      setDraft(undefined);
    },
    onSettled: () => {
      savingRef.current = false;
    },
  });
  const s = query.data;
  const p = draft ?? s?.policy;
  const patch = (update: Partial<PoolPolicy>) => {
    if (p) setDraft({ ...p, ...update });
  };
  function field(
    k: Exclude<
      keyof PoolPolicy,
      "revision" | "enabled" | "rules" | "anchor" | "countOnly"
    >,
  ) {
    if (!p) return null;
    const numeric = typeof p[k] === "number";
    return (
      <label className="grid min-w-0 gap-1 text-xs" key={k}>
        {t(`pool.${k}`)}
        <Input
          className="h-8"
          value={numeric && !Number.isFinite(p[k]) ? "" : p[k]}
          required={k !== "model" || Number(p.factor) !== 1}
          type={numeric ? "number" : "text"}
          inputMode={k === "model" ? "text" : "decimal"}
          step={numeric ? 1 : undefined}
          min={numeric ? (k === "hours" ? 1 : 0) : undefined}
          max={
            k === "hours"
              ? 744
              : k === "peakStart"
                ? 23
                : k === "peakEnd"
                  ? 24
                  : undefined
          }
          onChange={(e) => {
            if (numeric) {
              const raw = e.currentTarget.valueAsNumber;
              patch({ [k]: Number.isFinite(raw) ? raw : 0 });
            } else {
              patch({ [k]: e.currentTarget.value });
            }
          }}
        />
      </label>
    );
  }
  return (
    <details
      className="rounded-lg border border-border bg-subtle p-3 text-sm"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="cursor-pointer font-medium">
        {t("pool.title")}
      </summary>
      {open && (
        <div className="mt-3 space-y-3">
          {query.isLoading && t("pool.loading")}
          {bots.isError && (
            <button type="button" onClick={() => void bots.refetch()}>
              {t("pool.retry")}
            </button>
          )}
          {query.isError && (
            <button type="button" onClick={() => void query.refetch()}>
              {t("pool.retry")}
            </button>
          )}
          {p && s && (
            <>
              {!s.policy.countOnly && (
                <div className="grid grid-cols-3 gap-2">
                  {(["spent", "held", "available"] as const).map((k) => (
                    <div
                      className="min-w-0 rounded-md bg-background p-2"
                      key={k}
                    >
                      <div className="text-xs text-muted-foreground">
                        {t(`pool.${k}`)}
                      </div>
                      <strong className="break-all tabular-nums">
                        ${s[k]}
                      </strong>
                    </div>
                  ))}
                </div>
              )}
              <div className="text-xs">
                {t("pool.reset")} {new Date(s.reset).toLocaleString()} ·{" "}
                {s.count} / {s.policy.requests || "∞"} {t("pool.calls")}
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (savingRef.current || save.isPending) return;
                  savingRef.current = true;
                  save.mutate(p);
                }}
              >
                <fieldset
                  disabled={save.isPending}
                  className="min-w-0 space-y-3"
                >
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={p.enabled}
                      onChange={(e) => patch({ enabled: e.target.checked })}
                    />
                    {t("pool.enabled")}
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={p.countOnly}
                      onChange={(e) =>
                        patch({ countOnly: e.currentTarget.checked })
                      }
                    />
                    {t("pool.countOnly")}
                  </label>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {t(p.countOnly ? "pool.countHint" : "pool.hint")}
                  </p>
                  {!p.countOnly && (
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                      {field("limit")}
                      {field("reserve")}
                      {field("estimate")}
                    </div>
                  )}
                  <div className="space-y-2">
                    <strong>{t("pool.bots")}</strong>
                    <p className="text-xs text-muted-foreground">
                      {t("pool.keys")}
                    </p>
                    {bindings.map((b) => {
                      const rule = p.rules.find((r) => r.binding === b.id);
                      const rest = p.rules.filter((r) => r.binding !== b.id);
                      return (
                        <div
                          key={b.id}
                          className="flex flex-wrap items-center gap-2 rounded border border-border p-2 text-xs"
                        >
                          <label className="flex min-w-0 flex-1 items-center gap-2 break-all">
                            <input
                              type="checkbox"
                              checked={!!rule}
                              onChange={(e) =>
                                patch({
                                  rules: e.target.checked
                                    ? [
                                        ...rest,
                                        {
                                          binding: b.id,
                                          cap: p.limit,
                                          paused: false,
                                        },
                                      ]
                                    : rest,
                                })
                              }
                            />
                            {b.name}
                          </label>
                          {rule && (
                            <>
                              {p.countOnly ? (
                                <span>
                                  {s.calls[b.id] ?? 0} {t("pool.calls")}
                                </span>
                              ) : (
                                <>
                                  <span>${s.byKey[b.id] ?? "0"} /</span>
                                  <Input
                                    className="h-7 w-24"
                                    aria-label={b.name + " " + t("pool.cap")}
                                    required
                                    value={rule.cap}
                                    onChange={(e) =>
                                      patch({
                                        rules: p.rules.map((r) =>
                                          r === rule
                                            ? { ...rule, cap: e.target.value }
                                            : r,
                                        ),
                                      })
                                    }
                                  />
                                </>
                              )}
                              <label className="flex items-center gap-1">
                                <input
                                  type="checkbox"
                                  checked={rule.paused}
                                  onChange={(e) =>
                                    patch({
                                      rules: p.rules.map((r) =>
                                        r === rule
                                          ? {
                                              ...rule,
                                              paused: e.target.checked,
                                            }
                                          : r,
                                      ),
                                    })
                                  }
                                />
                                {t("pool.pause")}
                              </label>
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  <details open={p.countOnly || undefined}>
                    <summary className="cursor-pointer">
                      {t("pool.window")}
                    </summary>
                    <p className="my-2 text-xs text-muted-foreground">
                      {t("pool.windowHint")}
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      {field("hours")}
                      {field("requests")}
                      {field("protected")}
                      <label className="grid gap-1 text-xs">
                        {t("pool.anchor")}
                        <Input
                          className="h-8"
                          type="datetime-local"
                          value={
                            Number.isFinite(p.anchor) &&
                            p.anchor >= 0 &&
                            p.anchor <= 4102444800000
                              ? new Date(p.anchor).toISOString().slice(0, 16)
                              : ""
                          }
                          onChange={(e) => {
                            if (!e.target.value) {
                              patch({ anchor: 0 });
                              return;
                            }
                            const parsed = Date.parse(e.target.value + "Z");
                            if (
                              Number.isFinite(parsed) &&
                              parsed >= 0 &&
                              parsed <= 4102444800000
                            ) {
                              patch({ anchor: parsed });
                            }
                          }}
                        />
                      </label>
                    </div>
                  </details>
                  {!p.countOnly && (
                    <details>
                      <summary className="cursor-pointer">
                        {t("pool.peak")}
                      </summary>
                      <div className="mt-2 grid grid-cols-2 gap-2">
                        {field("model")}
                        {field("factor")}
                        {field("peakStart")}
                        {field("peakEnd")}
                      </div>
                    </details>
                  )}
                  {save.isError && (
                    <p role="alert" className="text-xs text-destructive">
                      {t("pool.invalid")}
                    </p>
                  )}
                  <div className="flex gap-2">
                    <Button size="sm" type="submit" disabled={!draft}>
                      {t("pool.save")}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      type="button"
                      onClick={() => {
                        setDraft(undefined);
                        save.reset();
                        void query.refetch();
                      }}
                    >
                      {t("pool.reload")}
                    </Button>
                  </div>
                </fieldset>
              </form>
              <strong className="block">{t("pool.recent")}</strong>
              <div className="max-h-72 space-y-2 overflow-auto">
                {!s.recent.length && (
                  <p className="text-xs text-muted-foreground">
                    {t("pool.empty")}
                  </p>
                )}
                {s.recent.map((d, i) => (
                  <div
                    key={d.request + i}
                    className="space-y-1 break-all rounded-md border border-border p-2 text-xs"
                  >
                    <div className="flex flex-wrap justify-between gap-1">
                      <b>
                        {bindings.find((b) => b.id === d.binding)?.name ??
                          d.binding}{" "}
                        · {d.model}
                      </b>
                      <span>{new Date(d.at).toLocaleString()}</span>
                    </div>
                    <p>
                      {d.provider} {d.account} · {d.request.slice(0, 8)}
                    </p>
                    <p>
                      {t(`pool.${d.reason.split(" · ")[0]}`, {
                        defaultValue: d.reason.split(" · ")[0],
                      })}{" "}
                      {d.reason.split(" · ")[1]} {d.outcome}
                    </p>
                    <p>
                      {d.countOnly ? (
                        <>
                          {d.available} {t("pool.left")}
                        </>
                      ) : (
                        <>
                          {t("pool.free")} ${d.available} · {t("pool.estimate")}{" "}
                          ${d.estimate} (×{d.rate}) · {t("pool.spent")}{" "}
                          {d.actual === null ? "—" : "$" + d.actual}
                        </>
                      )}
                    </p>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </details>
  );
}
