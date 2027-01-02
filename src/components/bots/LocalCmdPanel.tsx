import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  Play,
  Square,
  RefreshCw,
  Terminal,
  AlertTriangle,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { botsApi, type LocalCmdResult } from "@/lib/api/bots";
import { cn } from "@/lib/utils";

/**
 * 解析用户在输入框中显式提交的单行 `!命令`（兼容中文输入法全角 `！`）。
 * 严格拒绝多行文本（防止粘贴含 `!` 的日志或 Markdown 被误执行）与空命令。
 */
export function parseExplicitLocalCommand(raw: string): string | null {
  if (!raw || raw.includes("\n") || raw.includes("\r")) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("!") && !trimmed.startsWith("！")) return null;
  const cmd = trimmed.slice(1).trim();
  return cmd.length > 0 ? cmd : null;
}

export function LocalCmdConfirmBar({
  command,
  host,
  workspaceRoot,
  isRemote,
  running,
  onConfirm,
  onCancel,
}: {
  command: string;
  host: string;
  workspaceRoot: string | null;
  isRemote: boolean;
  running: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const blockedReason = isRemote
    ? t("bots.localCmd.remoteBlocked")
    : !workspaceRoot
      ? t("bots.localCmd.workspaceRequired")
      : null;

  return (
    <div
      role="region"
      aria-label={t("bots.localCmd.confirmTitle")}
      className="mx-3 mb-2 rounded-card border border-line-default bg-surface p-2.5 text-caption shadow-v7-xs"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-1.5 font-medium text-fg-1">
            <Terminal className="h-3.5 w-3.5 shrink-0 text-action" />
            <span>{t("bots.localCmd.confirmTitle")}</span>
          </div>
          {/* 禁止单行截断：确认前必须能完整审阅含空白填充的命令尾部 */}
          <code className="block max-h-32 overflow-auto whitespace-pre-wrap break-all rounded bg-subtle px-2 py-1 font-mono text-[11.5px] text-fg-1">
            $ {command}
          </code>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-fg-3">
            <span>
              {t("bots.localCmd.hostLabel")}: {host}
            </span>
            <span className="truncate">
              {t("bots.localCmd.cwdLabel")}: {workspaceRoot || "-"}
            </span>
          </div>
          {blockedReason && (
            <div className="flex items-center gap-1 text-[11px] text-danger-text">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>{blockedReason}</span>
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={onCancel}
          aria-label={t("common.cancel")}
          className="rounded p-1 text-fg-3 hover:bg-subtle hover:text-fg-1"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="mt-2 flex items-center justify-end gap-1.5">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={running || Boolean(blockedReason)}
          onClick={onConfirm}
          className="gap-1"
        >
          <Play className="h-3 w-3" />
          <span>{t("bots.localCmd.runAndShare")}</span>
        </Button>
      </div>
    </div>
  );
}

export function LocalCmdResultCard({ initial }: { initial: LocalCmdResult }) {
  const { t } = useTranslation();
  const [state, setState] = useState<LocalCmdResult>(initial);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setState(initial);
  }, [initial]);

  const handlePoll = async () => {
    setBusy(true);
    try {
      const next = await botsApi.pollLocalCommand(state.handleId);
      setState(next);
    } catch (err) {
      toast.error(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    setBusy(true);
    try {
      await botsApi.cancelLocalCommand(state.handleId);
      let next = await botsApi.pollLocalCommand(state.handleId);
      for (let i = 0; i < 5 && next.status === "running"; i++) {
        await new Promise((r) => setTimeout(r, 100));
        next = await botsApi.pollLocalCommand(state.handleId);
      }
      setState(next);
    } catch (err) {
      toast.error(String(err));
    } finally {
      setBusy(false);
    }
  };

  const statusTone =
    state.status === "done"
      ? "text-emerald-600 dark:text-emerald-400"
      : state.status === "running"
        ? "text-amber-600 dark:text-amber-400"
        : "text-danger-text";

  return (
    <div
      data-local-cmd-card={state.handleId}
      className="max-w-[88%] rounded-card border border-line-default bg-surface p-2.5 text-caption shadow-v7-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-mono text-[11.5px] text-fg-1">
          <Terminal className="h-3.5 w-3.5 shrink-0 text-fg-2" />
          <span className="truncate">$ {state.command}</span>
        </div>
        <span className={cn("text-[11px] font-medium", statusTone)}>
          {t(`bots.localCmd.status.${state.status}`)}
          {state.exitCode !== null && state.exitCode !== undefined
            ? ` (${state.exitCode})`
            : ""}
          {" · "}
          {state.durationMs}ms
        </span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px] text-fg-3">
        <span>{state.host}</span>
        <span className="truncate">{state.cwd}</span>
        <span>{t("bots.localCmd.untrustedEvidence")}</span>
      </div>
      {state.stdout && (
        <pre className="mt-2 max-h-48 overflow-auto rounded bg-subtle p-2 font-mono text-[11px] text-fg-1">
          {state.stdout}
        </pre>
      )}
      {state.stderr && (
        <pre className="mt-1.5 max-h-36 overflow-auto rounded bg-danger-soft p-2 font-mono text-[11px] text-danger-text">
          {state.stderr}
        </pre>
      )}
      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-fg-3">
        <span className="truncate">
          {state.truncated
            ? t("bots.localCmd.truncatedWithLog", { path: state.logPath })
            : t("bots.localCmd.logPath", { path: state.logPath })}
        </span>
        {state.status === "running" && (
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void handlePoll()}
              className="h-6 gap-1 px-1.5 text-[11px]"
            >
              <RefreshCw className="h-3 w-3" />
              <span>{t("bots.localCmd.refresh")}</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void handleCancel()}
              className="h-6 gap-1 px-1.5 text-[11px] text-danger-text"
            >
              <Square className="h-3 w-3" />
              <span>{t("bots.localCmd.stop")}</span>
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
