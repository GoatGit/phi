import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ShieldCheck, ShieldAlert } from "lucide-react";
import { botsApi, type AttachmentIntegrityStatus } from "@/lib/api/bots";
import { cn } from "@/lib/utils";

export function AttachmentSnapshotBadge({
  attachmentId,
  origName,
  sha256,
}: {
  attachmentId: string;
  origName: string;
  sha256: string;
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<
    AttachmentIntegrityStatus | "checking" | "error"
  >("checking");

  useEffect(() => {
    let active = true;
    botsApi
      .verifyAttachmentSnapshot(attachmentId)
      .then((report) => {
        if (active) setStatus(report.status);
      })
      .catch((err) => {
        console.warn("verifyAttachmentSnapshot failed", attachmentId, err);
        if (active) setStatus("error");
      });
    return () => {
      active = false;
    };
  }, [attachmentId]);

  const ok = status === "ok";
  const checking = status === "checking";

  return (
    <span
      data-attachment-snapshot={attachmentId}
      data-attachment-status={status}
      title={`${origName} · sha256:${sha256.slice(0, 12)}`}
      className={cn(
        "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px]",
        ok
          ? "bg-subtle text-fg-2"
          : checking
            ? "bg-subtle text-fg-3"
            : "bg-danger-soft text-danger-text",
      )}
    >
      {ok || checking ? (
        <ShieldCheck className="h-3 w-3 shrink-0" />
      ) : (
        <ShieldAlert className="h-3 w-3 shrink-0" />
      )}
      <span className="max-w-[140px] truncate">{origName}</span>
      {!checking && !ok && (
        <span className="font-medium">
          · {t(`bots.attachments.status.${status}`)}
        </span>
      )}
    </span>
  );
}
