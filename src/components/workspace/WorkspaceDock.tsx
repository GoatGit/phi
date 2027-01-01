import { lazy, Suspense, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { WorkspaceTab } from "@/lib/navigation";
const RemoteJobs = lazy(() => import("./RemoteJobs"));
const LiveBrowser = lazy(() => import("../plugins/visual/LiveBrowser"));
const panels = [
  "chat",
  "board",
  "review",
  "files",
  "terminal",
  "ssh",
  "browser",
] as const;
type Panel = (typeof panels)[number];
type Dock = { panel: Panel | ""; size: number; vertical: boolean };
const limit = (n: number) => Math.min(75, Math.max(25, n));
export function readDock(root: string): Dock {
  try {
    const value = JSON.parse(
      localStorage.getItem("phi.dock.v1:" + root) ?? "null",
    );
    if (
      value &&
      (panels.includes(value.panel) || value.panel === "") &&
      Number.isFinite(value.size) &&
      typeof value.vertical === "boolean"
    )
      return {
        panel: value.panel,
        size: limit(value.size),
        vertical: value.vertical,
      };
  } catch {
    /* Leave the primary workspace usable. */
  }
  return { panel: "", size: 50, vertical: false };
}
export function useWorkspaceDock(root: string) {
  const [saved, set] = useState(() => ({ root, settings: readDock(root) }));
  const settings = saved.root === root ? saved.settings : readDock(root);
  function change(values: Partial<Dock>) {
    set((prev) => {
      const current = prev.root === root ? prev.settings : readDock(root);
      const next = { ...current, ...values };
      try {
        localStorage.setItem("phi.dock.v1:" + root, JSON.stringify(next));
      } catch {
        /* session only */
      }
      return { root, settings: next };
    });
  }
  return { settings, change };
}
type Layout = ReturnType<typeof useWorkspaceDock>;
export function DockSelect({
  layout,
  browser,
}: {
  layout: Layout;
  browser: boolean;
}) {
  const { t } = useTranslation();
  return (
    <select
      className="h-7 max-w-32 rounded-control border border-border bg-surface px-1 text-caption text-fg-2"
      aria-label={t("dock.choose")}
      value={
        !browser && layout.settings.panel === "browser"
          ? ""
          : layout.settings.panel
      }
      onChange={(e) => layout.change({ panel: e.target.value as Panel | "" })}
    >
      <option value="">{t("dock.choose")}</option>
      {panels
        .filter((p) => p !== "browser" || browser)
        .map((p) => (
          <option key={p} value={p}>
            {t(`dock.${p}`)}
          </option>
        ))}
    </select>
  );
}
export function WorkspaceDock({
  root,
  layout,
  tab,
  browser,
  render,
  children,
}: {
  root: string;
  layout: Layout;
  tab: WorkspaceTab;
  browser: boolean;
  render: (tab: WorkspaceTab) => ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const { panel, vertical, size } = layout.settings;
  const show = panel && panel !== tab && (panel !== "browser" || browser);
  return (
    <div
      className={
        "flex min-h-0 min-w-0 flex-1 overflow-hidden " +
        (vertical ? "flex-col" : "flex-row")
      }
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {children}
      </div>
      {show && (
        <>
          <div
            role="separator"
            aria-label={t("dock.resize")}
            aria-orientation={vertical ? "horizontal" : "vertical"}
            aria-valuemin={25}
            aria-valuemax={75}
            aria-valuenow={size}
            tabIndex={0}
            className={
              "shrink-0 touch-none bg-border/60 hover:bg-border-strong focus-visible:outline " +
              (vertical ? "h-1.5 cursor-row-resize" : "w-1.5 cursor-col-resize")
            }
            onPointerDown={(e) =>
              e.currentTarget.setPointerCapture(e.pointerId)
            }
            onPointerMove={(e) => {
              if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
              const rect =
                e.currentTarget.parentElement?.getBoundingClientRect();
              if (!rect) return;
              const span = vertical ? rect.height : rect.width;
              if (span <= 0) return;
              const fraction = vertical
                ? (rect.bottom - e.clientY) / span
                : (rect.right - e.clientX) / span;
              layout.change({ size: limit(Math.round(fraction * 100)) });
            }}
            onKeyDown={(e) => {
              if (
                ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(
                  e.key,
                )
              ) {
                e.preventDefault();
                layout.change({
                  size: limit(
                    size + (["ArrowUp", "ArrowLeft"].includes(e.key) ? 5 : -5),
                  ),
                });
              }
            }}
          />
          <aside
            key={root + ":" + panel}
            className="flex min-h-0 min-w-0 shrink-0 flex-col overflow-hidden"
            style={{ flexBasis: size + "%" }}
          >
            <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1 text-caption">
              <strong className="mr-auto truncate">{t(`dock.${panel}`)}</strong>
              <button
                className="py-1 text-fg-2"
                onClick={() => layout.change({ vertical: !vertical })}
              >
                {t(vertical ? "dock.horizontal" : "dock.vertical")}
              </button>
              <button
                className="p-1 text-fg-2"
                onClick={() => layout.change({ panel: "" })}
                aria-label={t("dock.close")}
              >
                ×
              </button>
            </div>
            {panel === "ssh" || panel === "browser" ? (
              <div className="min-h-0 flex-1 overflow-auto p-3">
                <Suspense fallback={t("common.loading")}>
                  {panel === "ssh" ? (
                    <RemoteJobs root={root} />
                  ) : (
                    <LiveBrowser />
                  )}
                </Suspense>
              </div>
            ) : (
              render(panel)
            )}
          </aside>
        </>
      )}
    </div>
  );
}
