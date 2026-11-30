import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { superAgentApi, type ControlAuditEntry } from "@/lib/api/superAgent";

/**
 * 这张卡是被谁改的（R-CT-3）。
 *
 * 只列控制面的调用，不列人自己的操作：人点了什么，界面上本来就有反馈；
 * 而智能体改了什么，不查就完全看不见。
 *
 * 没有记录时**整块不渲染**：一张从没被智能体碰过的卡，多一行「暂无记录」只是噪音。
 */
export function TaskAuditSection({
  root,
  taskId,
  fingerprint,
}: {
  root: string | null;
  taskId: string;
  /** 卡片指纹变了就重读：调用记录跟着调用一起变。 */
  fingerprint: string;
}) {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<ControlAuditEntry[]>([]);

  useEffect(() => {
    if (!root) return;
    let alive = true;
    superAgentApi
      .taskAudit(root, taskId, 8)
      .then((value) => {
        if (alive) setEntries(value);
      })
      .catch(() => {
        if (alive) setEntries([]);
      });
    return () => {
      alive = false;
    };
  }, [root, taskId, fingerprint]);

  if (entries.length === 0) return null;

  return (
    <section aria-label={t("tasks.audit.title")} className="space-y-1.5">
      <h3 className="m-0 text-body font-medium text-fg-1">
        {t("tasks.audit.title")}
      </h3>
      <ul className="m-0 flex list-none flex-col gap-1 p-0 text-caption">
        {entries.map((entry, index) => (
          <li
            key={`${entry.at}-${index}`}
            className="flex min-w-0 items-baseline gap-2"
          >
            <span
              aria-hidden
              className={
                entry.ok ? "shrink-0 text-fg-3" : "shrink-0 text-danger-text"
              }
            >
              {entry.ok ? "·" : "✗"}
            </span>
            <span className="min-w-0 flex-1 break-words text-fg-2">
              <span className="font-mono">{entry.callerId}</span>
              {" · "}
              <span className="font-mono">{entry.tool}</span>
              {entry.error ? (
                <span className="ml-1 text-danger-text">{entry.error}</span>
              ) : null}
            </span>
            <time
              className="shrink-0 tabular-nums text-fg-3"
              dateTime={new Date(entry.at).toISOString()}
            >
              {new Date(entry.at).toLocaleTimeString()}
            </time>
          </li>
        ))}
      </ul>
    </section>
  );
}
