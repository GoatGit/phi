import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { dispatchApi, type ArchiveEntry } from "@/lib/api/dispatch";

export function WorktreeArchives({ root }: { root: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <details
      className="border-t border-border pt-2 text-xs"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="cursor-pointer font-medium break-all">
        {t("pool.trees")} · {root}
      </summary>
      {open && <ArchiveList root={root} />}
    </details>
  );
}

function ArchiveList({ root }: { root: string }) {
  const { t } = useTranslation();
  const [selected, select] = useState<ArchiveEntry>();
  const key = ["worktree-archives", root];
  const client = useQueryClient();
  const query = useQuery({
    queryKey: key,
    queryFn: () => dispatchApi.archives(root),

    retry: false,
  });
  const change = useMutation({
    mutationFn: (entry: ArchiveEntry) => dispatchApi.archives(root, entry),
    onSuccess: (entries) => client.setQueryData(key, entries),
    onError: () => void query.refetch(),
    onSettled: () => select(undefined),
  });
  const action = (e: ArchiveEntry) =>
    t(e.archived ? "pool.restore" : "pool.archive");
  return (
    <>
      <div className="mt-2 space-y-2">
        <p className="text-muted-foreground">{t("pool.treeHint")}</p>
        <button
          type="button"
          className="underline"
          disabled={query.isFetching || change.isPending}
          onClick={() => {
            change.reset();
            void query.refetch();
          }}
        >
          {t(query.isFetching ? "pool.loading" : "pool.refresh")}
        </button>
        {(query.isError || change.isError) && (
          <p role="alert" className="text-destructive">
            {t("pool.changed")}
          </p>
        )}
        {query.data?.length === 0 && <p>{t("pool.none")}</p>}
        {query.data?.map((e) => (
          <div
            className="space-y-1 rounded-md border border-border bg-background p-2"
            key={e.name}
          >
            <div className="flex flex-wrap items-center justify-between gap-1">
              <strong className="break-all">
                {e.task} · {e.branch}
              </strong>
              <Button
                size="sm"
                variant="outline"
                type="button"
                disabled={
                  !!e.skip ||
                  change.isPending ||
                  query.isFetching ||
                  query.isError
                }
                onClick={() => select(e)}
              >
                {action(e)}
              </Button>
            </div>
            <div className="break-all">{e.path}</div>
            <div className="break-all font-mono">{e.commit}</div>
            <div>
              {e.archived
                ? t("pool.saved")
                : t("pool.release") +
                  " " +
                  (e.bytes / 1048576).toFixed(2) +
                  " MiB"}
            </div>
            {e.skip && (
              <p className="text-warning">
                {t(`pool.${e.skip}`, { defaultValue: t("pool.unknown") })}
              </p>
            )}
          </div>
        ))}
      </div>
      {selected && (
        <ConfirmDialog
          isOpen
          title={action(selected)}
          confirmText={action(selected)}
          variant={selected.archived ? "info" : "destructive"}
          pending={change.isPending}
          message={[
            t(selected.archived ? "pool.restoreHint" : "pool.archiveHint"),
            selected.path,
            selected.branch,
            selected.commit,
          ].join(" · ")}
          onCancel={() => select(undefined)}
          onConfirm={() => change.mutate(selected)}
        />
      )}
    </>
  );
}
