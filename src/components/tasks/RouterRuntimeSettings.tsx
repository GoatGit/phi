import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Copy, Plus, Trash2 } from "@/components/icons/phiIconSet";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  superAgentApi,
  type EventRecord,
  type EventTrigger,
  type RouterAgent,
  type RouterSettings,
} from "@/lib/api/superAgent";

/**
 * 运行环境那一块设置：worker 后端、控制面、记忆（R-LF / R-CT / R-MEM）。
 *
 * 单独一个文件是因为它跟「派谁、派多少」是两件事：调度策略天天调，
 * 这几项定下来之后基本不动。
 */
export function RuntimeSettingsSection({
  settings,
  busy,
  patch,
}: {
  settings: RouterSettings;
  busy: boolean;
  patch: (change: Partial<RouterSettings>) => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const backend = settings.workerBackend || "auto";

  return (
    <div className="flex flex-col gap-2.5 rounded-[8px] border border-border bg-subtle p-2.5">
      <span className="text-caption font-medium text-fg-1">
        {t("tasks.router.runtime.title")}
      </span>

      <div className="flex items-center justify-between gap-3">
        <span className="text-caption text-fg-2">
          {t("tasks.router.runtime.backend")}
        </span>
        <Select
          value={backend}
          disabled={busy}
          onValueChange={(value) => void patch({ workerBackend: value })}
        >
          <SelectTrigger
            className="h-7 w-[132px] text-caption"
            aria-label={t("tasks.router.runtime.backend")}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {["auto", "zellij", "terminal", "process"].map((value) => (
              <SelectItem key={value} value={value}>
                {t(`tasks.router.runtime.backend_${value}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <p className="m-0 text-caption leading-relaxed text-fg-3">
        {t("tasks.router.runtime.backendHint")}
      </p>

      <label className="flex items-start justify-between gap-3">
        <span className="min-w-0">
          <span className="block text-caption font-medium text-fg-1">
            {t("tasks.router.runtime.control")}
          </span>
          <span className="mt-0.5 block text-caption leading-relaxed text-fg-3">
            {t("tasks.router.runtime.controlHint")}
          </span>
        </span>
        <Switch
          checked={settings.controlEnabled}
          disabled={busy}
          size="sm"
          aria-label={t("tasks.router.runtime.control")}
          onCheckedChange={(value) => void patch({ controlEnabled: value })}
        />
      </label>

      {settings.controlEnabled ? (
        <div className="flex flex-col gap-2 pl-1">
          <label className="flex items-start justify-between gap-3">
            <span className="min-w-0">
              <span className="block text-caption font-medium text-fg-1">
                {t("tasks.router.runtime.controlWrite")}
              </span>
              <span className="mt-0.5 block text-caption leading-relaxed text-fg-3">
                {t("tasks.router.runtime.controlWriteHint")}
              </span>
            </span>
            <Switch
              checked={settings.controlWriteEnabled}
              disabled={busy}
              size="sm"
              aria-label={t("tasks.router.runtime.controlWrite")}
              onCheckedChange={(value) =>
                void patch({ controlWriteEnabled: value })
              }
            />
          </label>
          <div className="flex items-center justify-between gap-3">
            <Label
              htmlFor="router-control-port"
              className="text-caption text-fg-2"
            >
              {t("tasks.router.runtime.controlPort")}
            </Label>
            <Input
              id="router-control-port"
              type="number"
              min={1024}
              max={65535}
              disabled={busy}
              value={settings.controlPort}
              className="h-7 w-[92px] text-caption"
              onChange={(event) =>
                void patch({ controlPort: Number(event.target.value) || 0 })
              }
            />
          </div>
          <div className="flex items-center justify-between gap-3">
            <Label
              htmlFor="router-control-limit"
              className="text-caption text-fg-2"
            >
              {t("tasks.router.runtime.controlLimit")}
            </Label>
            <Input
              id="router-control-limit"
              type="number"
              min={0}
              disabled={busy}
              value={settings.controlWriteLimit}
              className="h-7 w-[92px] text-caption"
              onChange={(event) =>
                void patch({
                  controlWriteLimit: Number(event.target.value) || 0,
                })
              }
            />
          </div>
          <p className="m-0 text-caption leading-relaxed text-fg-3">
            {t("tasks.router.runtime.controlLimitHint")}
          </p>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-[6px] border border-border bg-canvas px-2 py-1 font-mono text-caption text-fg-2">
              {settings.controlToken ||
                t("tasks.router.runtime.controlTokenEmpty")}
            </code>
            <Button
              variant="ghost"
              size="compact"
              onClick={() => {
                void navigator.clipboard
                  .writeText(settings.controlToken)
                  .then(() => toast.success(t("tasks.router.runtime.copied")))
                  .catch(() =>
                    toast.error(t("tasks.router.runtime.copyFailed")),
                  );
              }}
            >
              <Copy data-icon className="h-3.5 w-3.5" strokeWidth={1.5} />
              {t("tasks.router.runtime.copyToken")}
            </Button>
          </div>
          <p className="m-0 text-caption leading-relaxed text-fg-3">
            {t("tasks.router.runtime.mcpHint")}
          </p>
          <code className="block whitespace-pre-wrap rounded-[6px] border border-border bg-canvas px-2 py-1 font-mono text-caption text-fg-2">
            {`claude mcp add phi -- phi mcp\nPHI_CALLER=codex phi mcp`}
          </code>
        </div>
      ) : null}

      <label className="flex items-start justify-between gap-3">
        <span className="min-w-0">
          <span className="block text-caption font-medium text-fg-1">
            {t("tasks.router.runtime.memory")}
          </span>
          <span className="mt-0.5 block text-caption leading-relaxed text-fg-3">
            {t("tasks.router.runtime.memoryHint")}
          </span>
        </span>
        <Switch
          checked={settings.memoryEnabled}
          disabled={busy}
          size="sm"
          aria-label={t("tasks.router.runtime.memory")}
          onCheckedChange={(value) => void patch({ memoryEnabled: value })}
        />
      </label>

      {settings.memoryEnabled ? (
        <div className="flex items-center justify-between gap-3 pl-1">
          <Label
            htmlFor="router-memory-limit"
            className="text-caption text-fg-2"
          >
            {t("tasks.router.runtime.memoryLimit")}
          </Label>
          <Input
            id="router-memory-limit"
            type="number"
            min={0}
            step={500}
            disabled={busy}
            value={settings.memoryLimitChars}
            className="h-7 w-[92px] text-caption"
            onChange={(event) =>
              void patch({ memoryLimitChars: Number(event.target.value) || 0 })
            }
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * 事件触发（R-EV）：外部发生的事自动变成一张卡。
 *
 * 只做成一列「一条规则一行」的表格：真要按照 PR 的全套条件配，应该去 GitHub 上配；
 * 这里只接住「哪种事、哪个仓库、派给谁」。
 */

/** 状态下拉里代表「用看板默认列」的哨兵值：Radix Select 不接受空串。 */
const DEFAULT_STATUS = "__default__";

/**
 * 「必须带这些标签」的输入框。
 *
 * 直接受控于 `labels.join(", ")` 会让打字过程有损：敲下逗号后值立刻被规整回
 * `bug`，光标往后一切，`bug, ci` 就变成 `bugci`。所以这里留一份原始文本，
 * 只有外部真的改了标签（比如换了规则）才覆盖草稿。
 */
function LabelsInput({
  labels,
  disabled,
  placeholder,
  ariaLabel,
  onChange,
}: {
  labels: string[];
  disabled: boolean;
  placeholder: string;
  ariaLabel: string;
  onChange: (labels: string[]) => void;
}) {
  const [draft, setDraft] = useState(() => labels.join(", "));
  const [seen, setSeen] = useState(() => labels.join(", "));
  const incoming = labels.join(", ");
  if (incoming !== seen) {
    // 外部改了标签：以外部为准。
    setSeen(incoming);
    setDraft(incoming);
  }
  return (
    <Input
      value={draft}
      disabled={disabled}
      placeholder={placeholder}
      aria-label={ariaLabel}
      className="h-7 text-caption"
      onChange={(event) => {
        const text = event.target.value;
        setDraft(text);
        const parsed = text
          .split(",")
          .map((label) => label.trim())
          .filter((label) => label !== "");
        setSeen(parsed.join(", "));
        onChange(parsed);
      }}
    />
  );
}

export function EventTriggerSection({
  settings,
  agents,
  statuses,
  roots,
  busy,
  patch,
}: {
  settings: RouterSettings;
  agents: RouterAgent[];
  /** 看板上的列：规则里的落点列只能从这里选，写错的列名建不出卡。 */
  statuses: string[];
  /** 已登记的看板仓库：规则必须落在其中一个上。 */
  roots: string[];
  busy: boolean;
  patch: (change: Partial<RouterSettings>) => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const triggers = settings.eventTriggers ?? [];
  const [recent, setRecent] = useState<EventRecord[]>([]);

  // 事件日志是「它到底动过没有」的唯一凭据：保存设置后顺手刷一次。
  useEffect(() => {
    let alive = true;
    superAgentApi
      .eventLog(5)
      .then((value) => {
        if (alive) setRecent(value);
      })
      .catch(() => {
        if (alive) setRecent([]);
      });
    return () => {
      alive = false;
    };
  }, [triggers.length]);

  const update = (id: string, change: Partial<EventTrigger>) =>
    void patch({
      eventTriggers: triggers.map((trigger) =>
        trigger.id === id ? { ...trigger, ...change } : trigger,
      ),
    });

  const remove = (id: string) =>
    void patch({
      eventTriggers: triggers.filter((trigger) => trigger.id !== id),
    });

  const add = () =>
    void patch({
      eventTriggers: [
        ...triggers,
        {
          id: `ev-${Date.now().toString(36)}`,
          // 默认落在当前看板的仓库上、用看板的默认列：一条刚加的规则
          // 不该因为「仓库为空」「列名写错」而静默不生效（R-EV-4）。
          root: roots[0] ?? "",
          kind: "pr-checks",
          enabled: true,
          repo: "",
          branch: "",
          labels: [],
          status: "",
          agent: agents[0]?.id ?? "",
          title: "[{{reason}}] {{title}}",
          body: "{{url}}",
          dedupeMinutes: 60,
          requireLabels: [],
        },
      ],
    });

  return (
    <div className="flex flex-col gap-2 rounded-[8px] border border-border bg-subtle p-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-caption font-medium text-fg-1">
          {t("tasks.router.events.title")}
        </span>
        <Button
          variant="ghost"
          size="compact"
          disabled={busy}
          onClick={add}
          aria-label={t("tasks.router.events.add")}
        >
          <Plus data-icon className="h-3.5 w-3.5" strokeWidth={1.5} />
          {t("tasks.router.events.add")}
        </Button>
      </div>
      <p className="m-0 text-caption leading-relaxed text-fg-3">
        {t("tasks.router.events.hint")}
      </p>

      {triggers.length === 0 ? (
        <p className="m-0 text-caption text-fg-3">
          {t("tasks.router.events.none")}
        </p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {triggers.map((trigger) => (
            <li
              key={trigger.id}
              className="flex flex-col gap-1.5 rounded-[6px] border border-border bg-canvas p-2"
            >
              <div className="flex items-center gap-2">
                <Select
                  value={trigger.kind}
                  disabled={busy}
                  onValueChange={(value) => update(trigger.id, { kind: value })}
                >
                  <SelectTrigger
                    className="h-7 flex-1 text-caption"
                    aria-label={t("tasks.router.events.kind")}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {["pr-checks", "pr-review", "webhook"].map((kind) => (
                      <SelectItem key={kind} value={kind}>
                        {t(
                          `tasks.router.events.kind_${kind.replace("-", "_")}`,
                        )}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Switch
                  checked={trigger.enabled}
                  disabled={busy}
                  size="sm"
                  aria-label={t("tasks.router.events.enabled")}
                  onCheckedChange={(value) =>
                    update(trigger.id, { enabled: value })
                  }
                />
                <Button
                  variant="ghost"
                  size="compact"
                  disabled={busy}
                  aria-label={t("tasks.router.events.remove")}
                  onClick={() => remove(trigger.id)}
                >
                  <Trash2 data-icon className="h-3.5 w-3.5" strokeWidth={1.5} />
                </Button>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <Select
                  value={trigger.root}
                  disabled={busy || roots.length === 0}
                  onValueChange={(value) => update(trigger.id, { root: value })}
                >
                  <SelectTrigger
                    className="col-span-2 h-7 text-caption"
                    aria-label={t("tasks.router.events.root")}
                  >
                    <SelectValue placeholder={t("tasks.router.events.root")} />
                  </SelectTrigger>
                  <SelectContent>
                    {roots.map((root) => (
                      <SelectItem key={root} value={root}>
                        {root}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Input
                  value={trigger.repo}
                  disabled={busy}
                  placeholder={t("tasks.router.events.repo")}
                  aria-label={t("tasks.router.events.repo")}
                  className="h-7 text-caption"
                  onChange={(event) =>
                    update(trigger.id, { repo: event.target.value })
                  }
                />
                <Input
                  value={trigger.branch}
                  disabled={busy}
                  placeholder={t("tasks.router.events.branch")}
                  aria-label={t("tasks.router.events.branch")}
                  className="h-7 text-caption"
                  onChange={(event) =>
                    update(trigger.id, { branch: event.target.value })
                  }
                />
                <Input
                  value={trigger.title}
                  disabled={busy}
                  placeholder={t("tasks.router.events.titleTemplate")}
                  aria-label={t("tasks.router.events.titleTemplate")}
                  className="col-span-2 h-7 text-caption"
                  onChange={(event) =>
                    update(trigger.id, { title: event.target.value })
                  }
                />
                <Select
                  value={trigger.status || DEFAULT_STATUS}
                  disabled={busy}
                  onValueChange={(value) =>
                    update(trigger.id, {
                      status: value === DEFAULT_STATUS ? "" : value,
                    })
                  }
                >
                  <SelectTrigger
                    className="h-7 text-caption"
                    aria-label={t("tasks.router.events.status")}
                  >
                    <SelectValue
                      placeholder={t("tasks.router.events.status")}
                    />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DEFAULT_STATUS}>
                      {t("tasks.router.events.statusDefault")}
                    </SelectItem>
                    {statuses.map((status) => (
                      <SelectItem key={status} value={status}>
                        {status}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <LabelsInput
                  labels={trigger.requireLabels ?? []}
                  disabled={busy}
                  placeholder={t("tasks.router.events.requireLabels")}
                  ariaLabel={t("tasks.router.events.requireLabels")}
                  onChange={(labels) =>
                    update(trigger.id, { requireLabels: labels })
                  }
                />
                <div className="col-span-2 flex items-center gap-2">
                  <span className="shrink-0 text-caption text-fg-2">
                    {t("tasks.router.events.dedupe")}
                  </span>
                  <Input
                    type="number"
                    min={0}
                    value={trigger.dedupeMinutes}
                    disabled={busy}
                    aria-label={t("tasks.router.events.dedupe")}
                    className="h-7 w-[92px] text-caption"
                    onChange={(event) =>
                      update(trigger.id, {
                        dedupeMinutes: Number(event.target.value) || 0,
                      })
                    }
                  />
                  <span className="text-caption text-fg-3">
                    {t("tasks.router.events.dedupeUnit")}
                  </span>
                </div>
                <Select
                  value={trigger.agent || agents[0]?.id || ""}
                  disabled={busy}
                  onValueChange={(value) =>
                    update(trigger.id, { agent: value })
                  }
                >
                  <SelectTrigger
                    className="col-span-2 h-7 text-caption"
                    aria-label={t("tasks.router.events.agent")}
                  >
                    <SelectValue placeholder={t("tasks.router.events.agent")} />
                  </SelectTrigger>
                  <SelectContent>
                    {agents.map((agent) => (
                      <SelectItem key={agent.id} value={agent.id}>
                        {agent.name || agent.id}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </li>
          ))}
        </ul>
      )}

      <div className="flex items-center justify-between gap-3">
        <Label
          htmlFor="router-webhook-secret"
          className="text-caption text-fg-2"
        >
          {t("tasks.router.events.secret")}
        </Label>
        <Input
          id="router-webhook-secret"
          type="password"
          disabled={busy}
          value={settings.eventWebhookSecret}
          placeholder={t("tasks.router.events.secretPlaceholder")}
          className="h-7 w-[150px] text-caption"
          onChange={(event) =>
            void patch({ eventWebhookSecret: event.target.value })
          }
        />
      </div>
      <p className="m-0 text-caption leading-relaxed text-fg-3">
        {t("tasks.router.events.secretHint")}
      </p>

      {recent.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-caption">
          {recent.map((record, index) => (
            <li
              key={`${record.at}-${index}`}
              className="flex min-w-0 items-baseline gap-2"
            >
              <time
                className="shrink-0 tabular-nums text-fg-3"
                dateTime={new Date(record.at).toISOString()}
              >
                {new Date(record.at).toLocaleTimeString()}
              </time>
              <span className="min-w-0 flex-1 truncate text-fg-2">
                <span className="font-mono">{record.kind}</span>
                {record.taskId ? ` · ${record.taskId}` : ""}
                {record.detail ? ` · ${record.detail}` : ""}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
