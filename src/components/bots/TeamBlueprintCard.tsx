import { useMemo, useState } from "react";
import { ShieldCheck, Users, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import type { TeamBlueprint } from "@/lib/api/autogov";

const MODE_LABELS: Record<string, string> = {
  mention: "@点名",
  arena: "同题竞跑",
  relay: "自动接力",
};

export function TeamBlueprintCard({
  blueprint,
  submitting,
  onConfirm,
  onCancel,
}: {
  blueprint: TeamBlueprint;
  submitting: boolean;
  onConfirm: (finalBlueprint: TeamBlueprint) => void;
  onCancel: () => void;
}) {
  const [selectedBots, setSelectedBots] = useState<boolean[]>(() =>
    blueprint.bots.map(() => true),
  );
  const [botNames, setBotNames] = useState<string[]>(() =>
    blueprint.bots.map((b) => b.name),
  );
  const [applyPolicy, setApplyPolicy] = useState<boolean>(
    Boolean(blueprint.policy?.autoDigestEnabled),
  );

  const chosenBots = useMemo(
    () =>
      blueprint.bots
        .map((b, idx) => ({
          ...b,
          name: (botNames[idx] ?? b.name).trim(),
          selected: selectedBots[idx] ?? true,
        }))
        .filter((b) => b.selected && b.name.length > 0),
    [blueprint.bots, botNames, selectedBots],
  );

  const hasDuplicateNames = useMemo(() => {
    const seen = new Set<string>();
    for (const b of chosenBots) {
      const k = b.name.toLowerCase();
      if (seen.has(k)) return true;
      seen.add(k);
    }
    return false;
  }, [chosenBots]);

  const chosenNameSet = useMemo(
    () => new Set(chosenBots.map((b) => b.name)),
    [chosenBots],
  );

  const chosenGroups = useMemo(
    () =>
      blueprint.groups
        .map((g) => ({
          ...g,
          memberNames: Array.from(
            new Set(
              g.memberNames.map((origName) => {
                const idx = blueprint.bots.findIndex(
                  (b) => b.name === origName,
                );
                return idx >= 0 ? (botNames[idx] ?? origName).trim() : origName;
              }),
            ),
          ).filter((n) => chosenNameSet.has(n)),
        }))
        .filter((g) => g.memberNames.length > 0),
    [blueprint.bots, blueprint.groups, botNames, chosenNameSet],
  );

  const handleConfirm = () => {
    onConfirm({
      ...blueprint,
      bots: chosenBots.map(({ selected: _s, ...rest }) => rest),
      groups: chosenGroups,
      policy: blueprint.policy
        ? {
            ...blueprint.policy,
            autoDigestEnabled: applyPolicy,
          }
        : null,
    });
  };

  return (
    <div
      data-testid="team-blueprint-card"
      className="space-y-3 rounded-panel border border-action bg-surface p-3.5 text-[12px]"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <ShieldCheck aria-hidden className="h-4 w-4 text-action" />
            <span className="font-semibold text-fg-1">
              自动治理 · 建队方案（需你确认后创建）
            </span>
          </div>
          <p className="m-0 mt-0.5 text-[11.5px] text-fg-2">
            {blueprint.summary}
          </p>
        </div>
        <button
          type="button"
          aria-label="取消建队蓝图"
          disabled={submitting}
          onClick={onCancel}
          className="rounded p-1 text-fg-3 hover:bg-subtle hover:text-fg-1 disabled:opacity-50"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {blueprint.warnings.length > 0 && (
        <div className="rounded-control border border-warning bg-warning-soft px-2.5 py-1.5 text-[11px] text-warning-text">
          {blueprint.warnings.join("；")}
        </div>
      )}

      <div className="space-y-1.5">
        <div className="text-[11px] font-medium text-fg-3">
          拟创建 Bot（可勾选/改名，默认仅向 Lead 汇报）
        </div>
        {blueprint.bots.map((bot, idx) => (
          <div
            key={`${bot.name}-${idx}`}
            className="flex flex-wrap items-center gap-2 rounded-control border border-border bg-subtle px-2.5 py-2"
          >
            <input
              type="checkbox"
              aria-label={`选择创建 ${bot.name}`}
              disabled={submitting}
              checked={selectedBots[idx] ?? true}
              onChange={(e) =>
                setSelectedBots((prev) =>
                  prev.map((v, i) => (i === idx ? e.target.checked : v)),
                )
              }
              className="h-3.5 w-3.5 rounded border-border accent-action"
            />
            <Input
              aria-label={`Bot 名称 ${idx + 1}`}
              disabled={submitting}
              value={botNames[idx] ?? bot.name}
              onChange={(e) =>
                setBotNames((prev) =>
                  prev.map((v, i) => (i === idx ? e.target.value : v)),
                )
              }
              className="h-6 w-28 bg-surface px-2 text-[11.5px] font-medium"
            />
            <span className="min-w-0 flex-1 truncate text-[11px] text-fg-2">
              {bot.description}
            </span>
            <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-[10px] text-fg-3">
              {bot.appId}
              {bot.chatModel ? ` · ${bot.chatModel}` : ""}
            </span>
            {bot.canEscalateToUser ? (
              <span className="rounded bg-danger-soft px-1.5 py-0.5 text-[10px] font-medium text-danger-text">
                ⚠ 可直达用户
              </span>
            ) : (
              <span className="rounded bg-action-soft px-1.5 py-0.5 text-[10px] text-action">
                仅向 Lead 汇报
              </span>
            )}
          </div>
        ))}
      </div>

      {chosenGroups.length > 0 && (
        <div className="space-y-1">
          <div className="flex items-center gap-1 text-[11px] font-medium text-fg-3">
            <Users aria-hidden className="h-3 w-3" />
            <span>同步创建协作群（Lead 自动担任群主）</span>
          </div>
          {chosenGroups.map((g) => (
            <div
              key={g.name}
              className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border bg-subtle px-2.5 py-1.5 text-[11px]"
            >
              <span className="font-medium text-fg-1">{g.name}</span>
              <span className="text-fg-3">
                {MODE_LABELS[g.mode] ?? g.mode} · 最多自动接力 {g.maxHops} 轮 ·{" "}
                {g.memberNames.join("、")}
              </span>
            </div>
          ))}
        </div>
      )}

      {blueprint.policy && (
        <label className="flex cursor-pointer items-center justify-between gap-2 rounded-control border border-border bg-subtle px-2.5 py-1.5 text-[11px] text-fg-2">
          <span>
            同步开启每日{" "}
            <span className="font-mono">
              {String(blueprint.policy.digestHour).padStart(2, "0")}:
              {String(blueprint.policy.digestMinute).padStart(2, "0")}
            </span>{" "}
            自动生成 1 页纸治理日报
          </span>
          <Switch
            size="sm"
            checked={applyPolicy}
            disabled={submitting}
            onCheckedChange={setApplyPolicy}
          />
        </label>
      )}

      {hasDuplicateNames && (
        <div className="rounded-control border border-warning bg-warning-soft px-2.5 py-1.5 text-[11px] text-warning-text">
          存在重名 Bot，请先调整名称后再组建。
        </div>
      )}

      <div className="flex items-center justify-end gap-2 pt-0.5">
        <Button
          type="button"
          variant="ghost"
          size="compact"
          disabled={submitting}
          onClick={onCancel}
        >
          取消
        </Button>
        <Button
          type="button"
          size="compact"
          disabled={
            submitting ||
            hasDuplicateNames ||
            (chosenBots.length === 0 &&
              chosenGroups.length === 0 &&
              !(blueprint.policy && applyPolicy))
          }
          onClick={handleConfirm}
        >
          {submitting
            ? "组建中…"
            : `一键组建（${chosenBots.length} Bot · ${chosenGroups.length} 群）`}
        </Button>
      </div>
    </div>
  );
}
