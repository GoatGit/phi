import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  BookOpen,
  Check,
  FileText,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  governanceApi,
  type BotRating,
  type GovernanceSnapshot,
  type MemoryCategory,
  type OrgPolicy,
} from "@/lib/api/governance";
import { autogovApi, type AutogovAuditRow } from "@/lib/api/autogov";
import { subscribeRouterUpdated } from "@/lib/routerEvents";
import { cn } from "@/lib/utils";

type GovTab = "overview" | "scorecard" | "proposals" | "brain" | "audit";

const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  policy: "制度门禁",
  postmortem: "复盘教训",
  finops: "财务预算",
  hr: "绩效编制",
  routing: "调度路由",
};

const RATING_META: Record<BotRating, { label: string; cls: string }> = {
  star: { label: "明星", cls: "bg-success-soft text-success-text" },
  healthy: { label: "健康", cls: "bg-action-soft text-action" },
  watch: { label: "观察", cls: "bg-warning-soft text-warning-text" },
  retire_candidate: {
    label: "待复核",
    cls: "bg-danger-soft text-danger-text",
  },
  insufficient_data: { label: "样本不足", cls: "bg-subtle text-fg-3" },
};

function fmtDuration(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1000) return `${ms}ms`;
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m${sec % 60}s`;
}

function fmtDigestTime(hour: number, minute: number): string {
  const h = String(Math.max(0, Math.min(23, hour))).padStart(2, "0");
  const m = String(Math.max(0, Math.min(59, minute))).padStart(2, "0");
  return `${h}:${m}`;
}

export function GovernanceCenterPage({
  onOpenInbox,
  headerTitle,
}: {
  onOpenInbox?: () => void;
  headerTitle?: React.ReactNode;
}) {
  const [tab, setTab] = useState<GovTab>("overview");
  const [snap, setSnap] = useState<GovernanceSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const [newCategory, setNewCategory] = useState<MemoryCategory>("policy");
  const [newTitle, setNewTitle] = useState("");
  const [newContent, setNewContent] = useState("");
  const [auditRows, setAuditRows] = useState<AutogovAuditRow[]>([]);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [timeDraft, setTimeDraft] = useState("18:00");
  const [loadError, setLoadError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const policyInFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async (silent = false) => {
    const seq = ++loadSeqRef.current;
    if (!silent) {
      setLoading(true);
      setLoadError(null);
    }
    try {
      const [next, auditRes] = await Promise.all([
        governanceApi.snapshot(),
        autogovApi.controlAudit(50).then(
          (rows) => ({ ok: true as const, rows }),
          (err: unknown) => ({ ok: false as const, error: String(err) }),
        ),
      ]);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      if (auditRes.ok) {
        setAuditRows(Array.isArray(auditRes.rows) ? auditRes.rows : []);
        setAuditError(null);
      } else {
        setAuditError(auditRes.error);
      }
      setSnap((cur) =>
        policyInFlightRef.current && cur
          ? { ...next, brain: { ...next.brain, policy: cur.brain.policy } }
          : next,
      );
      if (!policyInFlightRef.current) {
        setTimeDraft(
          fmtDigestTime(
            next.brain.policy.digestHour,
            next.brain.policy.digestMinute,
          ),
        );
      }
      setLoadError(null);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      const msg = String(err);
      setLoadError(msg);
      if (!silent) toast.error(msg);
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void load(false);
    return subscribeRouterUpdated(() => void load(true));
  }, [load]);

  const handleGenerateDigest = async () => {
    setBusy(true);
    try {
      await governanceApi.generateDigest();
      await load(true);
      toast.success("已生成并存档今日 1 页纸治理日报");
    } catch (err) {
      toast.error(String(err));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleUpdatePolicy = async (patch: Partial<OrgPolicy>) => {
    if (!snap) return;
    const prevPolicy = snap.brain.policy;
    const nextPolicy: OrgPolicy = { ...prevPolicy, ...patch };
    policyInFlightRef.current = true;
    setSnap((cur) =>
      cur ? { ...cur, brain: { ...cur.brain, policy: nextPolicy } } : cur,
    );
    setBusy(true);
    try {
      const saved = await governanceApi.updatePolicy(nextPolicy);
      if (!mountedRef.current) return;
      setSnap((cur) =>
        cur ? { ...cur, brain: { ...cur.brain, policy: saved } } : cur,
      );
      setTimeDraft(fmtDigestTime(saved.digestHour, saved.digestMinute));
      toast.success("已保存定时日报设置");
    } catch (err) {
      if (!mountedRef.current) return;
      setSnap((cur) =>
        cur ? { ...cur, brain: { ...cur.brain, policy: prevPolicy } } : cur,
      );
      setTimeDraft(
        fmtDigestTime(prevPolicy.digestHour, prevPolicy.digestMinute),
      );
      toast.error(String(err));
    } finally {
      policyInFlightRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  const commitDigestTime = () => {
    if (!snap) return;
    const [rawH, rawM] = timeDraft.split(":");
    const h = Number(rawH);
    const m = Number(rawM);
    if (!Number.isFinite(h) || !Number.isFinite(m) || timeDraft.trim() === "") {
      setTimeDraft(
        fmtDigestTime(
          snap.brain.policy.digestHour,
          snap.brain.policy.digestMinute,
        ),
      );
      return;
    }
    const clampedH = Math.max(0, Math.min(23, Math.trunc(h)));
    const clampedM = Math.max(0, Math.min(59, Math.trunc(m)));
    if (
      clampedH === snap.brain.policy.digestHour &&
      clampedM === snap.brain.policy.digestMinute
    ) {
      return;
    }
    void handleUpdatePolicy({
      digestHour: clampedH,
      digestMinute: clampedM,
    });
  };

  const handlePromote = async (id: string) => {
    setBusy(true);
    try {
      await governanceApi.promoteProposal(id);
      await load(true);
      toast.success("已晋升进独立公司级记忆库");
    } catch (err) {
      toast.error(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDismiss = async (id: string) => {
    setBusy(true);
    try {
      await governanceApi.dismissProposal(id);
      await load(true);
    } catch (err) {
      toast.error(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAddMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim() || !newContent.trim()) {
      toast.error("请填写标题与正文");
      return;
    }
    setBusy(true);
    try {
      await governanceApi.addMemory(
        newCategory,
        newTitle.trim(),
        newContent.trim(),
      );
      setNewTitle("");
      setNewContent("");
      await load(true);
      toast.success("已写入公司级记忆库");
    } catch (err) {
      toast.error(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteMemory = async (id: string) => {
    setBusy(true);
    try {
      await governanceApi.deleteMemory(id);
      await load(true);
    } catch (err) {
      toast.error(String(err));
    } finally {
      setBusy(false);
    }
  };

  const tabs: Array<{ id: GovTab; label: string; count?: number }> = [
    { id: "overview", label: "总览 & 日报" },
    { id: "scorecard", label: "Bot 记分卡", count: snap?.scorecard.length },
    { id: "proposals", label: "RSI 提案", count: snap?.proposals.length },
    {
      id: "brain",
      label: "公司记忆库",
      count: snap?.brain.memories.length,
    },
    {
      id: "audit",
      label: "操作审计",
      count: auditRows.length,
    },
  ];

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      <AppPageHeader
        title={
          headerTitle ?? (
            <span className="inline-flex items-center gap-2">
              <ShieldCheck aria-hidden className="h-4 w-4 text-action" />
              <span>治理中心</span>
              <span className="rounded-full bg-subtle px-2 py-0.5 text-[10.5px] font-normal text-fg-3">
                Company Brain · 六大职能
              </span>
            </span>
          )
        }
        actions={
          <div className="flex items-center gap-1.5">
            {onOpenInbox && (
              <Button variant="ghost" size="compact" onClick={onOpenInbox}>
                查看收件箱
              </Button>
            )}
            <Button
              variant="outline"
              size="compact"
              disabled={busy}
              onClick={() => void handleGenerateDigest()}
            >
              <FileText className="h-3.5 w-3.5" />
              <span>生成今日日报</span>
            </Button>
            <Button
              variant="ghost"
              size="compact"
              disabled={loading}
              aria-label="刷新治理中心"
              onClick={() => void load(false)}
            >
              <RefreshCw
                className={cn("h-3.5 w-3.5", loading && "animate-spin")}
              />
            </Button>
          </div>
        }
      />

      <div className="border-b border-border px-6 pt-2">
        <div
          role="tablist"
          aria-label="治理中心视图"
          className="flex flex-wrap items-center gap-1"
        >
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              onClick={() => setTab(item.id)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-t-md border-b-2 px-3 py-2 text-[12.5px] transition-colors",
                tab === item.id
                  ? "border-action font-medium text-fg-1"
                  : "border-transparent text-fg-3 hover:text-fg-1",
              )}
            >
              <span>{item.label}</span>
              {typeof item.count === "number" && item.count > 0 && (
                <span className="rounded-full bg-subtle px-1.5 py-0 font-mono text-[10px] text-fg-2">
                  {item.count}
                </span>
              )}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        <div className="mx-auto max-w-5xl space-y-5">
          {loading && !snap ? (
            <div className="py-12 text-center text-caption text-fg-3">
              加载治理数据中…
            </div>
          ) : !snap ? (
            <div className="space-y-3 py-12 text-center text-caption text-fg-3">
              <div>{loadError ? `加载失败：${loadError}` : "暂无治理数据"}</div>
              <Button
                variant="outline"
                size="compact"
                onClick={() => void load(false)}
              >
                重试加载
              </Button>
            </div>
          ) : tab === "overview" ? (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <div className="rounded-panel border border-border bg-surface p-4">
                  <div className="text-[11px] text-fg-3">
                    ① 巡检调度官 · 健康分
                  </div>
                  <div className="mt-1 flex items-baseline gap-2">
                    <span
                      className={cn(
                        "font-mono text-[26px] font-bold tabular-nums",
                        snap.patrol.healthScore >= 80
                          ? "text-success-text"
                          : snap.patrol.healthScore >= 50
                            ? "text-warning-text"
                            : "text-danger-text",
                      )}
                    >
                      {snap.patrol.healthScore}
                    </span>
                    <span className="text-[11px] text-fg-3">/ 100</span>
                  </div>
                  <div className="mt-1 text-[11.5px] text-fg-2">
                    败 {snap.patrol.failed} · 等 {snap.patrol.needsYou} · 跑{" "}
                    {snap.patrol.running} · 完 {snap.patrol.done}
                  </div>
                </div>

                <div className="rounded-panel border border-border bg-surface p-4">
                  <div className="text-[11px] text-fg-3">
                    ② 质检审计官 · 真实交付率
                  </div>
                  <div className="mt-1 flex items-baseline gap-2">
                    <span className="font-mono text-[26px] font-bold tabular-nums text-fg-1">
                      {snap.audit.doneTotal === 0
                        ? "—"
                        : `${snap.audit.verifiedDoneRatePct}%`}
                    </span>
                    <span className="text-[11px] text-fg-3">
                      {snap.audit.verifiedPass}/{snap.audit.doneTotal}
                    </span>
                  </div>
                  <div className="mt-1 text-[11.5px] text-fg-2">
                    缺证据 {snap.audit.missingEvidence} · 验证失败{" "}
                    {snap.audit.verificationFailed} · 高返工{" "}
                    {snap.audit.highReworkRuns}
                  </div>
                </div>

                <div className="rounded-panel border border-border bg-surface p-4">
                  <div className="text-[11px] text-fg-3">
                    ③ 财务预算官 · 今日账单
                  </div>
                  <div className="mt-1 flex items-baseline gap-2">
                    <span className="font-mono text-[26px] font-bold tabular-nums text-fg-1">
                      ${snap.finops.todayCostUsd.toFixed(2)}
                    </span>
                    {snap.finops.budgetUsagePct !== null && (
                      <span
                        className={cn(
                          "rounded px-1.5 py-0.5 font-mono text-[10.5px]",
                          snap.finops.budgetUsagePct >= 80
                            ? "bg-warning-soft text-warning-text"
                            : "bg-subtle text-fg-2",
                        )}
                      >
                        {snap.finops.budgetUsagePct}%
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-[11.5px] text-fg-2">
                    派发 {snap.finops.todayDispatches}/
                    {snap.finops.dispatchesPerDay} · 浪费重试{" "}
                    {snap.finops.wastedAttempts} 次
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setTab("proposals")}
                  className="rounded-panel border border-border bg-surface p-4 text-left transition-colors hover:border-border-strong"
                >
                  <div className="text-[11px] text-fg-3">
                    ④ 复盘制度官 · 待晋升提案
                  </div>
                  <div className="mt-1 font-mono text-[26px] font-bold tabular-nums text-fg-1">
                    {snap.proposals.length}
                  </div>
                  <div className="mt-1 text-[11.5px] text-fg-2">
                    基于客观失败与成本自动提炼（点击处理）
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setTab("scorecard")}
                  className="rounded-panel border border-border bg-surface p-4 text-left transition-colors hover:border-border-strong"
                >
                  <div className="text-[11px] text-fg-3">
                    ⑤ 绩效编制官 · 纳入评估 Bot
                  </div>
                  <div className="mt-1 font-mono text-[26px] font-bold tabular-nums text-fg-1">
                    {snap.scorecard.length}
                  </div>
                  <div className="mt-1 text-[11.5px] text-fg-2">
                    待复核{" "}
                    {
                      snap.scorecard.filter(
                        (r) => r.rating === "retire_candidate",
                      ).length
                    }{" "}
                    · 明星{" "}
                    {snap.scorecard.filter((r) => r.rating === "star").length}
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setTab("brain")}
                  className="rounded-panel border border-border bg-surface p-4 text-left transition-colors hover:border-border-strong"
                >
                  <div className="text-[11px] text-fg-3">
                    ⑥ 日报与全局记忆 · Company Brain
                  </div>
                  <div className="mt-1 font-mono text-[26px] font-bold tabular-nums text-fg-1">
                    {snap.brain.memories.length}
                  </div>
                  <div className="mt-1 text-[11.5px] text-fg-2">
                    已存档日报 {snap.brain.digests.length} 天（独立于 Lead
                    模型）
                  </div>
                </button>
              </div>

              <section className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="m-0 text-[13px] font-semibold text-fg-1">
                    1 页纸日报归档
                  </h2>
                </div>
                <div className="space-y-2 rounded-panel border border-border bg-surface p-3.5">
                  <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5">
                    <label className="inline-flex cursor-pointer items-center gap-2 text-[12.5px] font-medium text-fg-1">
                      <Switch
                        size="sm"
                        aria-label="定时自动生成日报"
                        checked={snap.brain.policy.autoDigestEnabled}
                        disabled={busy}
                        onCheckedChange={(checked) =>
                          void handleUpdatePolicy({
                            autoDigestEnabled: checked,
                          })
                        }
                      />
                      <span>定时自动生成日报</span>
                    </label>
                    <label className="inline-flex items-center gap-2 text-[12px] text-fg-2">
                      <span>生成时间</span>
                      <input
                        type="time"
                        aria-label="日报生成时间"
                        value={timeDraft}
                        disabled={busy || !snap.brain.policy.autoDigestEnabled}
                        onChange={(e) => setTimeDraft(e.target.value)}
                        onBlur={commitDigestTime}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.currentTarget.blur();
                          }
                        }}
                        className="h-7 rounded-control border border-border bg-subtle px-2 font-mono text-[12px] text-fg-1 disabled:cursor-not-allowed disabled:opacity-45 focus:border-border-strong focus:outline-none"
                      />
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-fg-2">
                      <Switch
                        size="sm"
                        aria-label="生成后推送唤醒到手机"
                        checked={snap.brain.policy.digestPushMobile}
                        disabled={busy || !snap.brain.policy.autoDigestEnabled}
                        onCheckedChange={(checked) =>
                          void handleUpdatePolicy({ digestPushMobile: checked })
                        }
                      />
                      <span>生成后推送唤醒到手机</span>
                    </label>
                  </div>
                  <p className="m-0 text-[11px] text-fg-3">
                    按本机时间每日落盘一次（依赖后台巡检定时器）。移动端仅发送零正文唤醒信号（复用{" "}
                    <span className="font-mono">task_done</span>
                    ），不包含日报正文或敏感信息；真实 APNs/FCM 投递需部署方配置{" "}
                    <span className="font-mono">PUSH_WEBHOOK_URL</span>。
                  </p>
                </div>
                {snap.brain.digests.length === 0 ? (
                  <div className="rounded-panel border border-dashed border-border bg-surface p-6 text-center text-caption text-fg-3">
                    暂无日报，点击右上角「生成今日日报」即可压缩当前全局状态。
                  </div>
                ) : (
                  <div className="space-y-2">
                    {snap.brain.digests.map((d) => (
                      <div
                        key={d.date}
                        className="rounded-panel border border-border bg-surface p-3.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono text-[12px] font-semibold text-fg-1">
                            {d.date}
                          </span>
                          <span className="text-[11px] text-fg-3">
                            {d.budgetNote}
                          </span>
                        </div>
                        <p className="m-0 mt-1.5 text-[12.5px] text-fg-1">
                          {d.tldr}
                        </p>
                        {d.exceptions.length > 0 && (
                          <ul className="m-0 mt-2 list-disc space-y-0.5 ps-5 font-mono text-[11px] text-danger-text">
                            {d.exceptions.map((ex, i) => (
                              <li key={i}>{ex}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </>
          ) : tab === "scorecard" ? (
            <div className="overflow-x-auto rounded-panel border border-border bg-surface">
              {snap.scorecard.length === 0 ? (
                <div className="p-8 text-center text-caption text-fg-3">
                  暂无运行记录可生成记分卡
                </div>
              ) : (
                <table className="w-full border-collapse text-left text-[12px]">
                  <thead>
                    <tr className="border-b border-border bg-subtle text-[11px] text-fg-3">
                      <th className="px-3 py-2 font-medium">Bot</th>
                      <th className="px-3 py-2 font-medium">评级</th>
                      <th className="px-3 py-2 font-medium">总运行</th>
                      <th className="px-3 py-2 font-medium">一次通过率</th>
                      <th className="px-3 py-2 font-medium">返工率</th>
                      <th className="px-3 py-2 font-medium">失败率</th>
                      <th className="px-3 py-2 font-medium">平均耗时</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {snap.scorecard.map((row) => {
                      const meta = RATING_META[row.rating];
                      return (
                        <tr key={row.agentId} className="hover:bg-subtle">
                          <td className="px-3 py-2 font-medium text-fg-1">
                            {row.agentName}
                            {row.model && (
                              <span className="ms-1.5 font-mono text-[10.5px] font-normal text-fg-3">
                                {row.model}
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2">
                            <span
                              className={cn(
                                "rounded px-1.5 py-0.5 text-[10.5px] font-medium",
                                meta.cls,
                              )}
                            >
                              {meta.label}
                            </span>
                          </td>
                          <td className="px-3 py-2 font-mono tabular-nums">
                            {row.totalRuns}
                          </td>
                          <td className="px-3 py-2 font-mono tabular-nums text-success-text">
                            {row.firstPassRatePct}%
                          </td>
                          <td className="px-3 py-2 font-mono tabular-nums text-warning-text">
                            {row.reworkRatePct}%
                          </td>
                          <td className="px-3 py-2 font-mono tabular-nums text-danger-text">
                            {row.failureRatePct}%
                          </td>
                          <td className="px-3 py-2 font-mono tabular-nums text-fg-2">
                            {fmtDuration(row.avgDurationMs)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          ) : tab === "proposals" ? (
            <div className="space-y-2.5">
              {snap.proposals.length === 0 ? (
                <div className="rounded-panel border border-dashed border-border bg-surface p-8 text-center text-caption text-fg-3">
                  当前指标健康，暂无新的 RSI 治理改进提案。
                </div>
              ) : (
                snap.proposals.map((p) => (
                  <div
                    key={p.id}
                    className="rounded-panel border border-border bg-surface p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <Sparkles className="h-3.5 w-3.5 shrink-0 text-action" />
                          <span className="text-[13px] font-semibold text-fg-1">
                            {p.title}
                          </span>
                          <span className="rounded bg-subtle px-1.5 py-0.5 text-[10px] text-fg-3">
                            {CATEGORY_LABELS[p.category]}
                          </span>
                        </div>
                        <div className="mt-1 font-mono text-[11px] text-warning-text">
                          依据：{p.evidence}
                        </div>
                        <p className="m-0 mt-1.5 text-[12px] leading-relaxed text-fg-2">
                          {p.suggestedContent}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          size="compact"
                          disabled={busy}
                          onClick={() => void handlePromote(p.id)}
                        >
                          <Check className="h-3.5 w-3.5" />
                          <span>晋升记忆</span>
                        </Button>
                        <Button
                          size="compact"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => void handleDismiss(p.id)}
                        >
                          忽略
                        </Button>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          ) : tab === "brain" ? (
            <div className="space-y-4">
              <form
                onSubmit={(e) => void handleAddMemory(e)}
                className="space-y-2.5 rounded-panel border border-border bg-surface p-4"
              >
                <div className="flex items-center gap-2 text-[12.5px] font-medium text-fg-1">
                  <BookOpen className="h-3.5 w-3.5 text-action" />
                  <span>新增独立公司级治理记忆</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="记忆分类"
                    value={newCategory}
                    onChange={(e) =>
                      setNewCategory(e.target.value as MemoryCategory)
                    }
                    className="h-8 rounded-control border border-border bg-subtle px-2 text-[12px] text-fg-1"
                  >
                    {Object.entries(CATEGORY_LABELS).map(([k, label]) => (
                      <option key={k} value={k}>
                        {label}
                      </option>
                    ))}
                  </select>
                  <Input
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    placeholder="简洁规则或经验标题…"
                    className="h-8 flex-1 text-[12px]"
                  />
                </div>
                <textarea
                  value={newContent}
                  onChange={(e) => setNewContent(e.target.value)}
                  placeholder="详细内容、适用边界或验证要求…"
                  rows={2}
                  className="w-full rounded-control border border-border bg-subtle px-2.5 py-2 text-[12px] text-fg-1 placeholder:text-fg-3 focus:border-border-strong focus:outline-none"
                />
                <Button type="submit" size="compact" disabled={busy}>
                  <Plus className="h-3.5 w-3.5" />
                  <span>写入公司记忆</span>
                </Button>
              </form>

              <div className="space-y-2">
                {snap.brain.memories.length === 0 ? (
                  <div className="rounded-panel border border-dashed border-border bg-surface p-6 text-center text-caption text-fg-3">
                    公司记忆库为空，可从「RSI 提案」一键晋升或上方手动添加。
                  </div>
                ) : (
                  snap.brain.memories.map((m) => (
                    <div
                      key={m.id}
                      className="flex items-start justify-between gap-3 rounded-panel border border-border bg-surface p-3.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded bg-action-soft px-1.5 py-0.5 text-[10px] font-medium text-action">
                            {CATEGORY_LABELS[m.category]}
                          </span>
                          <span className="text-[12.5px] font-semibold text-fg-1">
                            {m.title}
                          </span>
                          <span className="font-mono text-[10px] text-fg-3">
                            来源：{m.source}
                          </span>
                        </div>
                        <p className="m-0 mt-1 text-[12px] leading-relaxed text-fg-2">
                          {m.content}
                        </p>
                      </div>
                      <button
                        type="button"
                        aria-label={`删除 ${m.title}`}
                        disabled={busy}
                        onClick={() => void handleDeleteMemory(m.id)}
                        className="shrink-0 rounded p-1 text-fg-3 hover:bg-subtle hover:text-danger-text disabled:opacity-50"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-panel border border-border bg-surface">
              {auditError ? (
                <div className="p-8 text-center text-caption text-danger-text">
                  审计记录加载失败：{auditError}
                </div>
              ) : auditRows.length === 0 ? (
                <div className="p-8 text-center text-caption text-fg-3">
                  暂无自动治理或控制面操作记录。
                </div>
              ) : (
                <table className="w-full border-collapse text-left text-[12px]">
                  <thead>
                    <tr className="border-b border-border bg-subtle text-[11px] text-fg-3">
                      <th className="px-3 py-2 font-medium">权限</th>
                      <th className="px-3 py-2 font-medium">工具</th>
                      <th className="px-3 py-2 font-medium">调用者</th>
                      <th className="px-3 py-2 font-medium">摘要</th>
                      <th className="px-3 py-2 font-medium">结果</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {auditRows.map((row, idx) => (
                      <tr
                        key={`${row.at}-${row.tool}-${idx}`}
                        className="hover:bg-subtle"
                      >
                        <td className="px-3 py-2">
                          <span
                            className={cn(
                              "rounded px-1.5 py-0.5 font-mono text-[10px] font-medium",
                              row.tier === "L3"
                                ? "bg-danger-soft text-danger-text"
                                : row.tier === "L2"
                                  ? "bg-warning-soft text-warning-text"
                                  : row.tier === "L1"
                                    ? "bg-action-soft text-action"
                                    : "bg-subtle text-fg-2",
                            )}
                          >
                            {row.tier}
                          </span>
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px] text-fg-1">
                          {row.tool}
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px] text-fg-3">
                          {row.callerKind}:{row.callerId}
                        </td>
                        <td className="max-w-[320px] truncate px-3 py-2 text-fg-2">
                          {row.summary || row.taskId || "—"}
                        </td>
                        <td className="px-3 py-2 text-[11px]">
                          {row.ok ? (
                            <span className="text-success-text">成功</span>
                          ) : (
                            <span
                              className="text-danger-text"
                              title={row.error ?? undefined}
                            >
                              拒绝/失败
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
